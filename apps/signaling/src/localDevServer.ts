import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_INVALID_SIGNALS_PER_PEER,
  MAX_PEERS_PER_ROOM,
  MAX_SIGNAL_BYTES,
  MAX_VALID_SIGNALS_PER_PEER,
  ROOM_TTL_MS,
  STUN_SERVER_URL,
  allocatePeerSlot,
  buildCorsHeaders,
  formatDisplayRoomCode,
  generateRoomCode,
  isOriginAllowed,
  normalizeRoomCode,
  sanitizeCallsign,
  serializeServerSignal,
  validateClientSignal,
  type PeerInfo,
  type ServerSignalMessage,
} from './protocol';
import {
  InMemorySocialDb,
  MAX_DAILY_SUBMIT_BYTES,
  handleSocialRequest,
} from './socialApi';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_HARD_FRAME_BYTES = MAX_SIGNAL_BYTES + 65_536;
const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

interface LocalPeer {
  info: PeerInfo;
  signalCount: number;
  invalidCount: number;
  socket: Rfc6455Connection;
}

interface LocalRoom {
  roomCode: string;
  peers: Map<string, LocalPeer>;
  ttlTimer: ReturnType<typeof setTimeout> | null;
}

export interface LocalSignalingServerOptions {
  host?: string;
  port?: number;
  roomTtlMs?: number;
  allowedOrigins?: string;
}

export interface LocalSignalingServer {
  readonly server: http.Server;
  start(): Promise<{ host: string; port: number; url: string }>;
  stop(): Promise<void>;
  getPort(): number;
  getRoomCount(): number;
  hasRoom(roomCode: string): boolean;
  forceExpireRoom(roomCode: string): boolean;
}

function isValidRfc6455CloseCode(code: number): boolean {
  if (code < 1000 || code >= 5000) {
    return false;
  }
  if (code === 1004 || code === 1005 || code === 1006 || code === 1015) {
    return false;
  }
  if (code >= 1016 && code <= 2999) {
    return false;
  }
  return true;
}

function parseRequestUrl(rawUrl: string | undefined): URL | null {
  try {
    return new URL(rawUrl ?? '/', 'http://localhost');
  } catch {
    return null;
  }
}

/**
 * Minimal, spec-compliant RFC 6455 server-side WebSocket connection over Node Duplex.
 */
class Rfc6455Connection {
  private readonly socket: Duplex;
  private readonly initialHead: Buffer;
  private buffer: Buffer = Buffer.alloc(0);
  private started = false;
  private closed = false;
  private fragOpcode: number | null = null;
  private fragChunks: Buffer[] = [];
  private fragTotalBytes = 0;

  onMessage: ((payload: Buffer, isBinary: boolean) => void) | null = null;
  onClose: ((code: number, reason: string) => void) | null = null;

  constructor(socket: Duplex, initialHead: Buffer) {
    this.socket = socket;
    this.initialHead = initialHead;

    this.socket.on('data', (chunk: Buffer) => {
      if (!this.started) {
        this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
        return;
      }
      this.handleData(chunk);
    });

    this.socket.on('close', () => {
      this.emitClose(1006, 'connection-closed');
    });

    this.socket.on('error', () => {
      this.emitClose(1011, 'socket-error');
    });
  }

  /**
   * Begins processing any pipelined upgrade head bytes and buffered socket data.
   * Must be called AFTER `onMessage` and `onClose` handlers are assigned.
   */
  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    const pending =
      this.initialHead.length > 0 && this.buffer.length > 0
        ? Buffer.concat([this.initialHead, this.buffer])
        : this.initialHead.length > 0
          ? this.initialHead
          : this.buffer;
    this.buffer = Buffer.alloc(0);
    if (pending.length > 0) {
      this.handleData(pending);
    }
  }

  sendText(text: string): void {
    if (this.closed || this.socket.destroyed) {
      return;
    }
    const payload = Buffer.from(text, 'utf8');
    this.writeFrame(0x1, payload);
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) {
      return;
    }
    const safeCode = isValidRfc6455CloseCode(code) ? code : 1000;
    const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123);
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(safeCode, 0);
    reasonBuf.copy(payload, 2);
    try {
      this.writeFrame(0x8, payload);
    } catch {
      // Ignore write errors during shutdown
    }
    this.emitClose(safeCode, reason);
    try {
      this.socket.end();
    } catch {
      // Ignore
    }
  }

  private writeFrame(opcode: number, payload: Buffer): void {
    const length = payload.length;
    let header: Buffer;
    if (length < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = length;
    } else if (length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
  }

  private handleData(chunk: Buffer): void {
    if (this.closed) {
      return;
    }
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 2 && !this.closed) {
      const byte0 = this.buffer[0] ?? 0;
      const byte1 = this.buffer[1] ?? 0;
      const fin = (byte0 & 0x80) !== 0;
      const rsv = byte0 & 0x70;
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLen = byte1 & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        this.close(1002, 'Reserved bits must be zero');
        return;
      }

      if (!masked) {
        this.close(1002, 'Client frames must be masked');
        return;
      }

      const isControl = (opcode & 0x08) !== 0;
      if (isControl && (!fin || payloadLen > 125)) {
        this.close(1002, 'Invalid control frame');
        return;
      }

      if (payloadLen === 126) {
        if (this.buffer.length < 4) {
          return;
        }
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) {
          return;
        }
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_HARD_FRAME_BYTES)) {
          this.close(1009, 'Frame exceeds hard limit');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_HARD_FRAME_BYTES) {
        this.close(1009, 'Frame exceeds hard limit');
        return;
      }

      const frameTotal = offset + 4 + payloadLen;
      if (this.buffer.length < frameTotal) {
        return;
      }

      const maskKey = this.buffer.subarray(offset, offset + 4);
      const maskedPayload = this.buffer.subarray(offset + 4, frameTotal);
      this.buffer = this.buffer.subarray(frameTotal);

      const unmasked = Buffer.alloc(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        unmasked[i] = (maskedPayload[i] ?? 0) ^ (maskKey[i & 3] ?? 0);
      }

      this.dispatchFrame(fin, opcode, unmasked);
    }
  }

  private dispatchFrame(fin: boolean, opcode: number, payload: Buffer): void {
    // Control frames (Close 0x8, Ping 0x9, Pong 0xA)
    if (opcode === 0x8) {
      if (payload.length === 1) {
        this.close(1002, 'Invalid 1-byte close payload');
        return;
      }
      let code = 1000;
      let reason = '';
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        if (!isValidRfc6455CloseCode(code)) {
          this.close(1002, 'Invalid close code');
          return;
        }
        try {
          reason = fatalUtf8Decoder.decode(payload.subarray(2));
        } catch {
          this.close(1007, 'Invalid UTF-8 in close reason');
          return;
        }
      }
      this.close(code, reason);
      return;
    }
    if (opcode === 0x9) {
      this.writeFrame(0xa, payload);
      return;
    }
    if (opcode === 0xa) {
      return;
    }

    // Data frames (Text 0x1, Binary 0x2, Continuation 0x0)
    if (opcode === 0x1 || opcode === 0x2) {
      if (this.fragOpcode !== null) {
        this.close(1002, 'Unexpected data frame during fragmentation');
        return;
      }
      if (fin) {
        if (opcode === 0x1 && !this.isValidUtf8(payload)) {
          this.close(1007, 'Invalid UTF-8 in text frame');
          return;
        }
        this.onMessage?.(payload, opcode === 0x2);
      } else {
        this.fragOpcode = opcode;
        this.fragChunks = [payload];
        this.fragTotalBytes = payload.length;
      }
      return;
    }

    if (opcode === 0x0 && this.fragOpcode !== null) {
      this.fragTotalBytes += payload.length;
      if (this.fragTotalBytes > MAX_HARD_FRAME_BYTES) {
        this.close(1009, 'Fragmented message exceeds hard limit');
        return;
      }
      this.fragChunks.push(payload);
      if (fin) {
        const combined = Buffer.concat(this.fragChunks);
        const origOpcode = this.fragOpcode;
        this.fragOpcode = null;
        this.fragChunks = [];
        this.fragTotalBytes = 0;
        if (origOpcode === 0x1 && !this.isValidUtf8(combined)) {
          this.close(1007, 'Invalid UTF-8 in fragmented text frame');
          return;
        }
        this.onMessage?.(combined, origOpcode === 0x2);
      }
      return;
    }

    this.close(1002, 'Unsupported WebSocket opcode');
  }

  private isValidUtf8(buf: Buffer): boolean {
    try {
      fatalUtf8Decoder.decode(buf);
      return true;
    } catch {
      return false;
    }
  }

  private emitClose(code: number, reason: string): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.onClose?.(code, reason);
  }
}

function writeHttpJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  corsHeaders: Record<string, string>
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload).toString(),
    ...corsHeaders,
  });
  res.end(payload);
}

function writeRawUpgradeRejection(
  socket: Duplex,
  status: number,
  statusText: string,
  body: unknown
): void {
  const payload = JSON.stringify(body);
  const response = [
    `HTTP/1.1 ${status} ${statusText}`,
    'Content-Type: application/json; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(payload)}`,
    'Connection: close',
    '',
    payload,
  ].join('\r\n');
  socket.write(response);
  socket.destroy();
}

export function createLocalSignalingServer(
  options: LocalSignalingServerOptions = {}
): LocalSignalingServer {
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 8787;
  const roomTtlMs = options.roomTtlMs ?? ROOM_TTL_MS;
  const allowedOrigins = options.allowedOrigins ?? '*';

  const rooms = new Map<string, LocalRoom>();
  const socialDb = new InMemorySocialDb();

  function safeSend(peer: LocalPeer, message: ServerSignalMessage): void {
    peer.socket.sendText(serializeServerSignal(message));
  }

  function broadcast(room: LocalRoom, message: ServerSignalMessage, excludePeerId?: string): void {
    const encoded = serializeServerSignal(message);
    for (const [peerId, peer] of room.peers) {
      if (peerId === excludePeerId) {
        continue;
      }
      peer.socket.sendText(encoded);
    }
  }

  function clearRoomTimer(room: LocalRoom): void {
    if (room.ttlTimer !== null) {
      clearTimeout(room.ttlTimer);
      room.ttlTimer = null;
    }
  }

  function expireRoom(roomCode: string): boolean {
    const room = rooms.get(roomCode);
    if (!room) {
      return false;
    }
    clearRoomTimer(room);
    rooms.delete(roomCode);

    const peersSnapshot = Array.from(room.peers.values());
    room.peers.clear();
    for (const peer of peersSnapshot) {
      safeSend(peer, {
        type: 'error',
        code: 'ROOM_EXPIRED',
        message: 'Signaling room expired after 2-minute TTL',
      });
      peer.socket.close(1000, 'Room TTL expired');
    }
    return true;
  }

  function refreshRoomTimer(room: LocalRoom): void {
    clearRoomTimer(room);
    room.ttlTimer = setTimeout(() => {
      expireRoom(room.roomCode);
    }, roomTtlMs);
    room.ttlTimer.unref();
  }

  function createRoom(roomCode: string): LocalRoom {
    const room: LocalRoom = { roomCode, peers: new Map(), ttlTimer: null };
    rooms.set(roomCode, room);
    refreshRoomTimer(room);
    return room;
  }

  function removePeer(room: LocalRoom, peerId: string, reason: string): void {
    const peer = room.peers.get(peerId);
    if (!peer) {
      return;
    }
    room.peers.delete(peerId);

    // Promote lowest-playerId remaining peer if host left
    let newHostPeerId: string | undefined;
    if (peer.info.isHost && room.peers.size > 0) {
      const remaining = Array.from(room.peers.values()).sort(
        (a, b) => a.info.playerId - b.info.playerId
      );
      const nextHost = remaining[0];
      if (nextHost) {
        nextHost.info = { ...nextHost.info, isHost: true };
        newHostPeerId = nextHost.info.peerId;
      }
    }

    const peerLeftMsg: ServerSignalMessage = newHostPeerId
      ? {
          type: 'peer-left',
          peerId: peer.info.peerId,
          playerId: peer.info.playerId,
          reason,
          newHostPeerId,
        }
      : {
          type: 'peer-left',
          peerId: peer.info.peerId,
          playerId: peer.info.playerId,
          reason,
        };

    broadcast(room, peerLeftMsg);

    if (room.peers.size === 0) {
      clearRoomTimer(room);
      rooms.delete(room.roomCode);
    }
  }

  const server = http.createServer((req, res) => {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : null;
    const corsHeaders = buildCorsHeaders(allowedOrigins, origin);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    const url = parseRequestUrl(req.url);
    if (!url) {
      writeHttpJson(res, 400, { ok: false, error: 'Malformed request URL' }, corsHeaders);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/health') {
      writeHttpJson(
        res,
        200,
        {
          ok: true,
          mode: 'pure-stun-signaling',
          stun: STUN_SERVER_URL,
        },
        corsHeaders
      );
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/rooms') {
      let roomCode = generateRoomCode();
      for (let attempt = 0; attempt < 16 && rooms.has(roomCode); attempt++) {
        roomCode = generateRoomCode();
      }
      if (rooms.has(roomCode)) {
        writeHttpJson(
          res,
          503,
          { ok: false, error: 'Unable to allocate unique room code' },
          corsHeaders
        );
        return;
      }
      createRoom(roomCode);
      writeHttpJson(
        res,
        201,
        {
          roomCode,
          displayCode: formatDisplayRoomCode(roomCode),
          wsPath: `/api/rooms/${roomCode}/ws`,
        },
        corsHeaders
      );
      return;
    }

    const wsMatch = /^\/api\/rooms\/([^/]+)\/ws\/?$/.exec(url.pathname);
    if (wsMatch) {
      writeHttpJson(res, 426, { ok: false, error: 'Expected WebSocket upgrade' }, corsHeaders);
      return;
    }

    const isSocialRoute =
      url.pathname === '/api/daily' ||
      url.pathname.startsWith('/api/daily/') ||
      url.pathname === '/api/fortress' ||
      url.pathname.startsWith('/api/fortress/');

    if (isSocialRoute) {
      const hardBodyLimit = MAX_DAILY_SUBMIT_BYTES + 1024;
      const method = req.method ?? 'GET';
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let tooLarge = false;

      req.on('data', (chunk: Buffer) => {
        if (tooLarge) {
          return;
        }
        totalBytes += chunk.length;
        if (totalBytes > hardBodyLimit) {
          tooLarge = true;
          writeHttpJson(
            res,
            413,
            { ok: false, error: `Request body exceeds ${MAX_DAILY_SUBMIT_BYTES} bytes` },
            corsHeaders
          );
          req.resume();
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', () => {
        if (tooLarge || res.writableEnded) {
          return;
        }
        const headers = new Headers();
        for (const [key, val] of Object.entries(req.headers)) {
          if (typeof val === 'string') {
            headers.set(key, val);
          } else if (Array.isArray(val)) {
            headers.set(key, val.join(', '));
          }
        }
        const init: RequestInit = { method, headers };
        if (method !== 'GET' && method !== 'HEAD') {
          const bodyBuf = Buffer.concat(chunks);
          init.body = new Uint8Array(bodyBuf.buffer, bodyBuf.byteOffset, bodyBuf.byteLength);
        }
        const webReq = new Request(url.toString(), init);
        void handleSocialRequest(webReq, socialDb, corsHeaders)
          .then(async (webRes) => {
            if (!webRes) {
              writeHttpJson(res, 404, { ok: false, error: 'Not Found' }, corsHeaders);
              return;
            }
            const outHeaders: Record<string, string> = {};
            webRes.headers.forEach((v, k) => {
              outHeaders[k] = v;
            });
            const bodyText = await webRes.text();
            res.writeHead(webRes.status, outHeaders);
            res.end(bodyText);
          })
          .catch(() => {
            if (!res.writableEnded) {
              writeHttpJson(res, 500, { ok: false, error: 'Internal Server Error' }, corsHeaders);
            }
          });
      });

      req.on('error', () => {
        if (!res.writableEnded) {
          writeHttpJson(res, 400, { ok: false, error: 'Request stream error' }, corsHeaders);
        }
      });
      return;
    }

    writeHttpJson(res, 404, { ok: false, error: 'Not Found' }, corsHeaders);
  });

  server.on('upgrade', (req, socket, head) => {
    const url = parseRequestUrl(req.url);
    if (!url) {
      writeRawUpgradeRejection(socket, 400, 'Bad Request', {
        ok: false,
        error: 'Malformed request URL',
      });
      return;
    }

    const wsMatch = /^\/api\/rooms\/([^/]+)\/ws\/?$/.exec(url.pathname);
    if (!wsMatch || !wsMatch[1]) {
      writeRawUpgradeRejection(socket, 404, 'Not Found', { ok: false, error: 'Not Found' });
      return;
    }

    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : null;
    if (!isOriginAllowed(allowedOrigins, origin)) {
      writeRawUpgradeRejection(socket, 403, 'Forbidden', {
        ok: false,
        code: 'FORBIDDEN_ORIGIN',
        message: 'Origin not allowed',
      });
      return;
    }

    let rawCode: string;
    try {
      rawCode = decodeURIComponent(wsMatch[1]);
    } catch {
      writeRawUpgradeRejection(socket, 400, 'Bad Request', {
        ok: false,
        code: 'INVALID_ROOM_CODE',
        message: 'Malformed room code encoding',
      });
      return;
    }

    const roomCode = normalizeRoomCode(rawCode);
    if (!roomCode) {
      writeRawUpgradeRejection(socket, 400, 'Bad Request', {
        ok: false,
        code: 'INVALID_ROOM_CODE',
        message: 'Invalid 6-char room code',
      });
      return;
    }

    const wsKey = req.headers['sec-websocket-key'];
    if (typeof wsKey !== 'string' || wsKey.length === 0) {
      writeRawUpgradeRejection(socket, 400, 'Bad Request', {
        ok: false,
        error: 'Missing Sec-WebSocket-Key header',
      });
      return;
    }

    // Only rooms explicitly created via POST /api/rooms may be joined
    const room = rooms.get(roomCode);
    if (!room) {
      writeRawUpgradeRejection(socket, 404, 'Not Found', {
        ok: false,
        code: 'ROOM_NOT_FOUND',
        message: 'Signaling room does not exist or has expired',
      });
      return;
    }

    const existingPeers = Array.from(room.peers.values()).map((p) => p.info);
    if (existingPeers.length >= MAX_PEERS_PER_ROOM) {
      writeRawUpgradeRejection(socket, 409, 'Conflict', {
        ok: false,
        code: 'ROOM_FULL',
        message: `Room is at maximum capacity (${MAX_PEERS_PER_ROOM} peers)`,
      });
      return;
    }

    const slot = allocatePeerSlot(existingPeers);
    if (!slot) {
      writeRawUpgradeRejection(socket, 409, 'Conflict', {
        ok: false,
        code: 'ROOM_FULL',
        message: `Room is at maximum capacity (${MAX_PEERS_PER_ROOM} peers)`,
      });
      return;
    }

    const acceptKey = createHash('sha1')
      .update(`${wsKey}${WS_MAGIC_GUID}`)
      .digest('base64');

    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${acceptKey}`,
        '',
        '',
      ].join('\r\n')
    );

    const peerId = randomUUID();
    const fallbackCallsign = slot.isHost ? 'HOST' : `OPERATIVE-${slot.playerId + 1}`;
    const callsign = sanitizeCallsign(url.searchParams.get('callsign'), fallbackCallsign);

    const info: PeerInfo = {
      peerId,
      playerId: slot.playerId,
      teamId: slot.teamId,
      callsign,
      ready: false,
      isHost: slot.isHost,
    };

    const conn = new Rfc6455Connection(socket, head);
    const peer: LocalPeer = { info, signalCount: 0, invalidCount: 0, socket: conn };
    room.peers.set(peerId, peer);
    refreshRoomTimer(room);

    safeSend(peer, {
      type: 'welcome',
      roomCode,
      displayCode: formatDisplayRoomCode(roomCode),
      peerId: info.peerId,
      playerId: info.playerId,
      teamId: info.teamId,
      isHost: info.isHost,
      peers: existingPeers,
    });

    broadcast(room, { type: 'peer-joined', peer: info }, peerId);

    conn.onMessage = (payload) => {
      const validation = validateClientSignal(payload);
      if (!validation.ok) {
        peer.invalidCount += 1;
        safeSend(peer, {
          type: 'error',
          code: validation.code,
          message: validation.message,
        });
        if (peer.invalidCount >= MAX_INVALID_SIGNALS_PER_PEER) {
          safeSend(peer, {
            type: 'error',
            code: 'RATE_LIMITED',
            message: 'Too many invalid signaling frames',
          });
          removePeer(room, peerId, 'rate-limited');
          conn.close(1008, 'Too many invalid signals');
        }
        return;
      }

      const signal = validation.message;
      if (signal.type !== 'leave') {
        peer.signalCount += 1;
        if (peer.signalCount > MAX_VALID_SIGNALS_PER_PEER) {
          safeSend(peer, {
            type: 'error',
            code: 'RATE_LIMITED',
            message: `Signaling message budget (${MAX_VALID_SIGNALS_PER_PEER}) exceeded`,
          });
          removePeer(room, peerId, 'rate-limited');
          conn.close(1008, 'Signaling budget exceeded');
          return;
        }
      }

      refreshRoomTimer(room);

      switch (signal.type) {
        case 'offer': {
          const target =
            signal.targetPeerId === peer.info.peerId
              ? undefined
              : room.peers.get(signal.targetPeerId);
          if (!target) {
            safeSend(peer, {
              type: 'error',
              code: 'TARGET_NOT_FOUND',
              message: `Target peer ${signal.targetPeerId} is not connected`,
            });
            return;
          }
          safeSend(target, {
            type: 'offer',
            fromPeerId: peer.info.peerId,
            sdp: signal.sdp,
          });
          return;
        }

        case 'answer': {
          const target =
            signal.targetPeerId === peer.info.peerId
              ? undefined
              : room.peers.get(signal.targetPeerId);
          if (!target) {
            safeSend(peer, {
              type: 'error',
              code: 'TARGET_NOT_FOUND',
              message: `Target peer ${signal.targetPeerId} is not connected`,
            });
            return;
          }
          safeSend(target, {
            type: 'answer',
            fromPeerId: peer.info.peerId,
            sdp: signal.sdp,
          });
          return;
        }

        case 'ice': {
          const target =
            signal.targetPeerId === peer.info.peerId
              ? undefined
              : room.peers.get(signal.targetPeerId);
          if (!target) {
            safeSend(peer, {
              type: 'error',
              code: 'TARGET_NOT_FOUND',
              message: `Target peer ${signal.targetPeerId} is not connected`,
            });
            return;
          }
          safeSend(target, {
            type: 'ice',
            fromPeerId: peer.info.peerId,
            candidate: signal.candidate,
          });
          return;
        }

        case 'ready': {
          peer.info = { ...peer.info, ready: signal.ready };
          broadcast(room, {
            type: 'ready',
            fromPeerId: peer.info.peerId,
            ready: signal.ready,
          });
          return;
        }

        case 'start': {
          if (!peer.info.isHost) {
            safeSend(peer, {
              type: 'error',
              code: 'HOST_ONLY',
              message: 'Only the room host can start the match',
            });
            return;
          }
          broadcast(room, {
            type: 'start',
            fromPeerId: peer.info.peerId,
            mapId: signal.mapId,
            seed: signal.seed,
          });
          return;
        }

        case 'leave': {
          removePeer(room, peerId, 'client-leave');
          conn.close(1000, 'Client left room');
          return;
        }
      }
    };

    conn.onClose = (_code, reason) => {
      removePeer(room, peerId, reason || 'disconnected');
    };

    // Start processing any pipelined upgrade head bytes only after handlers are wired
    conn.start();
  });

  return {
    server,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(requestedPort, host, () => {
          server.off('error', reject);
          const addr = server.address();
          const boundPort =
            typeof addr === 'object' && addr !== null ? addr.port : requestedPort;
          resolve({
            host,
            port: boundPort,
            url: `http://${host}:${boundPort}`,
          });
        });
      });
    },
    stop() {
      return new Promise((resolve, reject) => {
        for (const roomCode of Array.from(rooms.keys())) {
          expireRoom(roomCode);
        }
        server.close((err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
        server.closeAllConnections();
      });
    },
    getPort() {
      const addr = server.address();
      return typeof addr === 'object' && addr !== null ? addr.port : requestedPort;
    },
    getRoomCount() {
      return rooms.size;
    },
    hasRoom(roomCode: string) {
      const normalized = normalizeRoomCode(roomCode);
      return normalized !== null && rooms.has(normalized);
    },
    forceExpireRoom(roomCode: string) {
      const normalized = normalizeRoomCode(roomCode);
      if (!normalized) {
        return false;
      }
      return expireRoom(normalized);
    },
  };
}

// Auto-start when invoked directly (e.g., `tsx src/localDevServer.ts`)
const currentFile = path.resolve(fileURLToPath(import.meta.url));
const entryFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entryFile === currentFile) {
  const port = Number(process.env['PORT'] ?? '8787');
  const host = process.env['HOST'] ?? '127.0.0.1';
  const instance = createLocalSignalingServer({ host, port });
  instance
    .start()
    .then(({ url }) => {
      console.log(`[zdb-signaling] Local pure-STUN signaling server listening on ${url}`);
    })
    .catch((err: unknown) => {
      console.error('[zdb-signaling] Failed to start local signaling server:', err);
      process.exitCode = 1;
    });
}

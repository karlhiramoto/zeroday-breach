import type {
  CfDurableObjectState,
  CfResponseInit,
  CfWebSocket,
  CfWebSocketPair,
  CfWebSocketPairConstructor,
  SignalingEnv,
} from './cloudflare-env';
import {
  MAX_INVALID_SIGNALS_PER_PEER,
  MAX_PEERS_PER_ROOM,
  MAX_VALID_SIGNALS_PER_PEER,
  ROOM_TTL_MS,
  allocatePeerSlot,
  formatDisplayRoomCode,
  normalizeRoomCode,
  sanitizeCallsign,
  serializeServerSignal,
  toPeerInfo,
  validateClientSignal,
  type PeerAttachment,
  type PeerInfo,
  type ServerSignalMessage,
} from './protocol';

interface RoomMetadata {
  roomCode: string;
  createdAt: number;
}

export interface SignalingRoomRuntime {
  createWebSocketPair?: () => CfWebSocketPair;
  createUpgradeResponse?: (client: CfWebSocket) => Response;
}

const STORAGE_META_KEY = 'room:meta';

function defaultCreateWebSocketPair(): CfWebSocketPair {
  const PairCtor = (globalThis as unknown as { WebSocketPair?: CfWebSocketPairConstructor })
    .WebSocketPair;
  if (!PairCtor) {
    throw new Error('WebSocketPair is not available in this runtime');
  }
  return new PairCtor();
}

function defaultCreateUpgradeResponse(client: CfWebSocket): Response {
  const init: CfResponseInit = { status: 101, webSocket: client };
  return new Response(null, init);
}

function isPeerAttachment(value: unknown): value is PeerAttachment {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const v = value as Record<string, unknown>;
  return (
    typeof v['peerId'] === 'string' &&
    typeof v['playerId'] === 'number' &&
    typeof v['teamId'] === 'number' &&
    typeof v['callsign'] === 'string' &&
    typeof v['ready'] === 'boolean' &&
    typeof v['isHost'] === 'boolean' &&
    typeof v['signalCount'] === 'number' &&
    typeof v['invalidCount'] === 'number'
  );
}

function normalizeCloseCode(code: number): number {
  if (
    !Number.isInteger(code) ||
    code < 1000 ||
    code >= 5000 ||
    code === 1004 ||
    code === 1005 ||
    code === 1006 ||
    code === 1015 ||
    (code >= 1016 && code <= 2999)
  ) {
    return 1000;
  }
  return code;
}

/**
 * Cloudflare Durable Object managing a single ephemeral WebRTC signaling room.
 *
 * Uses the WebSocket Hibernation API (`ctx.acceptWebSocket` + `serializeAttachment`)
 * so peer metadata and rate-limit budgets survive hibernation without in-memory state,
 * and cleans up automatically on disconnect or 2-minute Alarm expiry.
 */
export class SignalingRoom {
  private readonly ctx: CfDurableObjectState;
  protected readonly env: SignalingEnv;
  private readonly runtime: SignalingRoomRuntime;

  constructor(ctx: CfDurableObjectState, env: SignalingEnv, runtime: SignalingRoomRuntime = {}) {
    this.ctx = ctx;
    this.env = env;
    this.runtime = runtime;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // Internal room initialization called exclusively by POST /api/rooms
    if (request.method === 'POST' && url.pathname === '/init') {
      let roomCode: string | null = null;
      try {
        const body = (await request.json()) as { roomCode?: unknown };
        roomCode = normalizeRoomCode(body.roomCode);
      } catch {
        roomCode = null;
      }
      if (!roomCode) {
        return Response.json(
          { ok: false, code: 'INVALID_ROOM_CODE', message: 'Invalid room code' },
          { status: 400 }
        );
      }

      const existing = await this.ctx.storage.get<RoomMetadata>(STORAGE_META_KEY);
      if (existing) {
        return Response.json(
          { ok: false, code: 'ROOM_EXISTS', message: 'Room code already active' },
          { status: 409 }
        );
      }

      const meta: RoomMetadata = { roomCode, createdAt: Date.now() };
      await this.ctx.storage.put(STORAGE_META_KEY, meta);
      await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);

      return Response.json(
        {
          ok: true,
          roomCode,
          displayCode: formatDisplayRoomCode(roomCode),
        },
        { status: 201 }
      );
    }

    // WebSocket upgrade for signaling peers
    const upgradeHeader = request.headers.get('Upgrade');
    if (upgradeHeader?.toLowerCase() !== 'websocket') {
      return Response.json(
        { ok: false, error: 'Expected WebSocket upgrade' },
        { status: 426 }
      );
    }

    // Only rooms explicitly initialized via POST /api/rooms may be joined
    const meta = await this.ctx.storage.get<RoomMetadata>(STORAGE_META_KEY);
    if (!meta) {
      return Response.json(
        {
          ok: false,
          code: 'ROOM_NOT_FOUND',
          message: 'Signaling room does not exist or has expired',
        },
        { status: 404 }
      );
    }

    // Allocate slot synchronously after storage check with zero await gap before acceptWebSocket
    const activePeers = this.getActivePeers();
    if (activePeers.length >= MAX_PEERS_PER_ROOM) {
      return Response.json(
        {
          ok: false,
          code: 'ROOM_FULL',
          message: `Room is at maximum capacity (${MAX_PEERS_PER_ROOM} peers)`,
        },
        { status: 409 }
      );
    }

    const slot = allocatePeerSlot(activePeers);
    if (!slot) {
      return Response.json(
        {
          ok: false,
          code: 'ROOM_FULL',
          message: `Room is at maximum capacity (${MAX_PEERS_PER_ROOM} peers)`,
        },
        { status: 409 }
      );
    }

    const peerId = crypto.randomUUID();
    const fallbackCallsign = slot.isHost ? 'HOST' : `OPERATIVE-${slot.playerId + 1}`;
    const callsign = sanitizeCallsign(url.searchParams.get('callsign'), fallbackCallsign);

    const attachment: PeerAttachment = {
      peerId,
      playerId: slot.playerId,
      teamId: slot.teamId,
      callsign,
      ready: false,
      isHost: slot.isHost,
      signalCount: 0,
      invalidCount: 0,
    };
    const peerInfo = toPeerInfo(attachment);

    const pair = (this.runtime.createWebSocketPair ?? defaultCreateWebSocketPair)();
    const client = pair[0];
    const server = pair[1];

    // Hibernation API: accept via ctx.acceptWebSocket (never server.accept())
    this.ctx.acceptWebSocket(server, [peerId]);
    server.serializeAttachment(attachment);

    // Refresh 2-minute cleanup alarm
    await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);

    // Send welcome to the newly joined peer with existing peers snapshot
    this.safeSend(server, {
      type: 'welcome',
      roomCode: meta.roomCode,
      displayCode: formatDisplayRoomCode(meta.roomCode),
      peerId: peerInfo.peerId,
      playerId: peerInfo.playerId,
      teamId: peerInfo.teamId,
      isHost: peerInfo.isHost,
      peers: activePeers,
    });

    // Notify existing peers of the new joiner
    this.broadcast({ type: 'peer-joined', peer: peerInfo }, server);

    const createUpgrade = this.runtime.createUpgradeResponse ?? defaultCreateUpgradeResponse;
    return createUpgrade(client);
  }

  async webSocketMessage(ws: CfWebSocket, message: string | ArrayBuffer): Promise<void> {
    const sender = this.readAttachment(ws);
    if (!sender) {
      try {
        ws.close(1008, 'Unregistered peer');
      } catch {
        // Ignore close errors on already-closed sockets
      }
      return;
    }

    const validation = validateClientSignal(message);
    if (!validation.ok) {
      const nextInvalid = sender.invalidCount + 1;
      ws.serializeAttachment({ ...sender, invalidCount: nextInvalid });
      this.safeSend(ws, {
        type: 'error',
        code: validation.code,
        message: validation.message,
      });

      if (nextInvalid >= MAX_INVALID_SIGNALS_PER_PEER) {
        this.safeSend(ws, {
          type: 'error',
          code: 'RATE_LIMITED',
          message: 'Too many invalid signaling frames',
        });
        await this.handlePeerDisconnect(ws, 'rate-limited');
        try {
          ws.close(1008, 'Too many invalid signals');
        } catch {
          // Ignore
        }
      }
      return;
    }

    const signal = validation.message;
    if (signal.type !== 'leave') {
      const nextSignalCount = sender.signalCount + 1;
      if (nextSignalCount > MAX_VALID_SIGNALS_PER_PEER) {
        this.safeSend(ws, {
          type: 'error',
          code: 'RATE_LIMITED',
          message: `Signaling message budget (${MAX_VALID_SIGNALS_PER_PEER}) exceeded`,
        });
        await this.handlePeerDisconnect(ws, 'rate-limited');
        try {
          ws.close(1008, 'Signaling budget exceeded');
        } catch {
          // Ignore
        }
        return;
      }
      ws.serializeAttachment({ ...sender, signalCount: nextSignalCount });
    }

    // Refresh 2-minute idle TTL on valid signaling activity
    await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);

    switch (signal.type) {
      case 'offer': {
        this.routeTargetedSignal(ws, sender, signal.targetPeerId, {
          type: 'offer',
          fromPeerId: sender.peerId,
          sdp: signal.sdp,
        });
        return;
      }

      case 'answer': {
        this.routeTargetedSignal(ws, sender, signal.targetPeerId, {
          type: 'answer',
          fromPeerId: sender.peerId,
          sdp: signal.sdp,
        });
        return;
      }

      case 'ice': {
        this.routeTargetedSignal(ws, sender, signal.targetPeerId, {
          type: 'ice',
          fromPeerId: sender.peerId,
          candidate: signal.candidate,
        });
        return;
      }

      case 'ready': {
        const current = this.readAttachment(ws) ?? sender;
        ws.serializeAttachment({ ...current, ready: signal.ready });
        this.broadcast({
          type: 'ready',
          fromPeerId: sender.peerId,
          ready: signal.ready,
        });
        return;
      }

      case 'start': {
        if (!sender.isHost) {
          this.safeSend(ws, {
            type: 'error',
            code: 'HOST_ONLY',
            message: 'Only the room host can start the match',
          });
          return;
        }
        this.broadcast({
          type: 'start',
          fromPeerId: sender.peerId,
          mapId: signal.mapId,
          seed: signal.seed,
        });
        return;
      }

      case 'leave': {
        await this.handlePeerDisconnect(ws, 'client-leave');
        try {
          ws.close(1000, 'Client left room');
        } catch {
          // Ignore if already closed
        }
        return;
      }
    }
  }

  async webSocketClose(
    ws: CfWebSocket,
    code: number,
    reason: string,
    _wasClean: boolean
  ): Promise<void> {
    await this.handlePeerDisconnect(ws, reason || 'disconnected');
    try {
      ws.close(normalizeCloseCode(code), reason);
    } catch {
      // Ignore if already closed
    }
  }

  async webSocketError(ws: CfWebSocket, _error: unknown): Promise<void> {
    await this.handlePeerDisconnect(ws, 'socket-error');
    try {
      ws.close(1011, 'Socket error');
    } catch {
      // Ignore if already closed
    }
  }

  async alarm(): Promise<void> {
    const sockets = this.ctx.getWebSockets();
    for (const ws of sockets) {
      this.safeSend(ws, {
        type: 'error',
        code: 'ROOM_EXPIRED',
        message: 'Signaling room expired after 2-minute TTL',
      });
      try {
        ws.serializeAttachment(null);
      } catch {
        // Ignore
      }
      try {
        ws.close(1000, 'Room TTL expired');
      } catch {
        // Ignore
      }
    }
    await this.ctx.storage.deleteAll();
  }

  private routeTargetedSignal(
    senderWs: CfWebSocket,
    sender: PeerAttachment,
    targetPeerId: string,
    outbound: ServerSignalMessage
  ): void {
    if (targetPeerId === sender.peerId) {
      this.safeSend(senderWs, {
        type: 'error',
        code: 'TARGET_NOT_FOUND',
        message: 'Cannot target self for signaling message',
      });
      return;
    }

    const candidates = this.ctx.getWebSockets(targetPeerId);
    const targetWs = candidates.find((sock) => {
      const att = this.readAttachment(sock);
      return att !== null && att.peerId === targetPeerId;
    });

    if (!targetWs) {
      this.safeSend(senderWs, {
        type: 'error',
        code: 'TARGET_NOT_FOUND',
        message: `Target peer ${targetPeerId} is not connected`,
      });
      return;
    }

    this.safeSend(targetWs, outbound);
  }

  private async handlePeerDisconnect(ws: CfWebSocket, reason: string): Promise<void> {
    const peer = this.readAttachment(ws);
    if (!peer) {
      return;
    }

    // Clear attachment first to guarantee idempotent cleanup if both leave + close fire
    try {
      ws.serializeAttachment(null);
    } catch {
      // Ignore
    }

    // Promote lowest-playerId remaining peer to host if the host disconnected
    let newHostPeerId: string | undefined;
    const remainingEntries = this.getActiveEntries(ws);
    if (peer.isHost && remainingEntries.length > 0) {
      remainingEntries.sort((a, b) => a.att.playerId - b.att.playerId);
      const nextHost = remainingEntries[0];
      if (nextHost) {
        const promoted: PeerAttachment = { ...nextHost.att, isHost: true };
        nextHost.ws.serializeAttachment(promoted);
        newHostPeerId = promoted.peerId;
      }
    }

    const peerLeftMsg: ServerSignalMessage = newHostPeerId
      ? {
          type: 'peer-left',
          peerId: peer.peerId,
          playerId: peer.playerId,
          reason,
          newHostPeerId,
        }
      : {
          type: 'peer-left',
          peerId: peer.peerId,
          playerId: peer.playerId,
          reason,
        };

    this.broadcast(peerLeftMsg, ws);

    if (remainingEntries.length === 0) {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    }
  }

  private getActiveEntries(excludeWs?: CfWebSocket): Array<{ ws: CfWebSocket; att: PeerAttachment }> {
    const entries: Array<{ ws: CfWebSocket; att: PeerAttachment }> = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs) {
        continue;
      }
      const att = this.readAttachment(ws);
      if (att) {
        entries.push({ ws, att });
      }
    }
    return entries;
  }

  private getActivePeers(excludeWs?: CfWebSocket): PeerInfo[] {
    return this.getActiveEntries(excludeWs).map((entry) => toPeerInfo(entry.att));
  }

  private readAttachment(ws: CfWebSocket): PeerAttachment | null {
    try {
      const raw = ws.deserializeAttachment();
      return isPeerAttachment(raw) ? raw : null;
    } catch {
      return null;
    }
  }

  private broadcast(message: ServerSignalMessage, excludeWs?: CfWebSocket): void {
    const encoded = serializeServerSignal(message);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs) {
        continue;
      }
      if (!this.readAttachment(ws)) {
        continue;
      }
      try {
        ws.send(encoded);
      } catch {
        // Ignore broken peer socket during fan-out
      }
    }
  }

  private safeSend(ws: CfWebSocket, message: ServerSignalMessage): void {
    try {
      ws.send(serializeServerSignal(message));
    } catch {
      // Ignore send failure on closing socket
    }
  }
}

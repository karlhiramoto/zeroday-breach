import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  CfDurableObjectId,
  CfDurableObjectNamespace,
  CfDurableObjectState,
  CfDurableObjectStorage,
  CfDurableObjectStub,
  CfWebSocket,
  CfWebSocketPair,
  SignalingEnv,
} from '../src/cloudflare-env';
import worker from '../src/index';
import {
  createLocalSignalingServer,
  type LocalSignalingServer,
} from '../src/localDevServer';
import {
  MAX_INVALID_SIGNALS_PER_PEER,
  MAX_PEERS_PER_ROOM,
  MAX_SIGNAL_BYTES,
  MAX_VALID_SIGNALS_PER_PEER,
  ROOM_CODE_ALPHABET,
  ROOM_TTL_MS,
  STUN_SERVER_URL,
  formatDisplayRoomCode,
  generateRoomCode,
  isValidRoomCode,
  normalizeRoomCode,
  validateClientSignal,
  type ServerSignalMessage,
} from '../src/protocol';
import { SignalingRoom } from '../src/SignalingRoom';

// ---------------------------------------------------------------------------
// Faithful Durable Object WebSocket Hibernation Test Harness
// ---------------------------------------------------------------------------

class FakeCfWebSocket implements CfWebSocket {
  readyState = 1; // OPEN
  attachment: unknown = null;
  readonly received: string[] = [];
  closeInfo: { code?: number; reason?: string } | null = null;
  peer: FakeCfWebSocket | null = null;
  onServerClose?: (code: number, reason: string) => void;

  send(message: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 1) {
      throw new Error('WebSocket is not open');
    }
    const text =
      typeof message === 'string'
        ? message
        : new TextDecoder().decode(
            message instanceof ArrayBuffer
              ? new Uint8Array(message)
              : new Uint8Array(message.buffer, message.byteOffset, message.byteLength)
          );
    if (this.peer) {
      this.peer.received.push(text);
    }
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === 3) {
      return;
    }
    this.readyState = 3; // CLOSED
    this.closeInfo = { code, reason };
    if (this.peer && this.peer.readyState !== 3) {
      this.peer.readyState = 3;
      this.peer.closeInfo = { code, reason };
    }
    this.onServerClose?.(code ?? 1000, reason ?? '');
  }

  serializeAttachment(value: unknown): void {
    this.attachment = value === undefined ? null : structuredClone(value);
  }

  deserializeAttachment(): unknown {
    return this.attachment === null ? null : structuredClone(this.attachment);
  }

  drainJson(): ServerSignalMessage[] {
    const out = this.received.splice(0, this.received.length);
    return out.map((raw) => JSON.parse(raw) as ServerSignalMessage);
  }
}

class FakeDurableObjectStorage implements CfDurableObjectStorage {
  readonly data = new Map<string, unknown>();
  alarmTime: number | null = null;

  async get<T = unknown>(key: string): Promise<T | undefined> {
    const val = this.data.get(key);
    return val === undefined ? undefined : (structuredClone(val) as T);
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.data.set(key, structuredClone(value));
  }

  async delete(key: string): Promise<boolean> {
    return this.data.delete(key);
  }

  async deleteAll(): Promise<void> {
    this.data.clear();
  }

  async getAlarm(): Promise<number | null> {
    return this.alarmTime;
  }

  async setAlarm(scheduledTime: number | Date): Promise<void> {
    this.alarmTime =
      scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
  }

  async deleteAlarm(): Promise<void> {
    this.alarmTime = null;
  }
}

class FakeDurableObjectState implements CfDurableObjectState {
  readonly id: CfDurableObjectId;
  readonly storage = new FakeDurableObjectStorage();
  private readonly sockets: Array<{ ws: FakeCfWebSocket; tags: string[] }> = [];

  constructor(name: string) {
    this.id = {
      name,
      toString: () => `do:${name}`,
      equals: (other) => other.toString() === `do:${name}`,
    };
  }

  async blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
    return await callback();
  }

  waitUntil(_promise: Promise<unknown>): void {
    // No-op in synchronous unit tests
  }

  acceptWebSocket(ws: CfWebSocket, tags: string[] = []): void {
    const fakeWs = ws as FakeCfWebSocket;
    this.sockets.push({ ws: fakeWs, tags: [...tags] });
  }

  getWebSockets(tag?: string): CfWebSocket[] {
    return this.sockets
      .filter((entry) => entry.ws.readyState === 1)
      .filter((entry) => (tag === undefined ? true : entry.tags.includes(tag)))
      .map((entry) => entry.ws);
  }

  getServerSocketForClient(client: FakeCfWebSocket): FakeCfWebSocket {
    const match = this.sockets.find((entry) => entry.ws.peer === client);
    if (!match) {
      throw new Error('Server socket not found for client');
    }
    return match.ws;
  }
}

interface FakeUpgradeResponse extends Response {
  webSocket?: FakeCfWebSocket;
}

function createWorkerTestHarness(allowedOrigins = '*') {
  const instances = new Map<
    string,
    { room: SignalingRoom; state: FakeDurableObjectState }
  >();

  const namespace: CfDurableObjectNamespace = {
    idFromName(name: string): CfDurableObjectId {
      return {
        name,
        toString: () => `do:${name}`,
        equals: (other) => other.toString() === `do:${name}`,
      };
    },
    idFromString(id: string): CfDurableObjectId {
      return {
        toString: () => id,
        equals: (other) => other.toString() === id,
      };
    },
    newUniqueId(): CfDurableObjectId {
      const uid = crypto.randomUUID();
      return {
        toString: () => uid,
        equals: (other) => other.toString() === uid,
      };
    },
    get(id: CfDurableObjectId): CfDurableObjectStub {
      const key = id.name ?? id.toString();
      let entry = instances.get(key);
      if (!entry) {
        const state = new FakeDurableObjectState(key);
        const room = new SignalingRoom(state, env, {
          createWebSocketPair(): CfWebSocketPair {
            const client = new FakeCfWebSocket();
            const server = new FakeCfWebSocket();
            client.peer = server;
            server.peer = client;
            return { 0: client, 1: server };
          },
          createUpgradeResponse(client: CfWebSocket): Response {
            // Node's global Response disallows status 101, so we attach status=101 on a stub object
            const resp = {
              status: 101,
              ok: true,
              headers: new Headers(),
              webSocket: client as FakeCfWebSocket,
            } as unknown as FakeUpgradeResponse;
            return resp;
          },
        });
        entry = { room, state };
        instances.set(key, entry);
      }

      return {
        id,
        name: id.name,
        fetch(input: Request | string | URL, init?: RequestInit): Promise<Response> {
          const req = input instanceof Request ? input : new Request(input, init);
          return entry!.room.fetch(req);
        },
      };
    },
  };

  const env: SignalingEnv = {
    SIGNALING_ROOM: namespace,
    ALLOWED_ORIGINS: allowedOrigins,
  };

  async function connectPeer(
    roomCode: string,
    callsign?: string,
    origin?: string
  ): Promise<{
    response: FakeUpgradeResponse;
    client?: FakeCfWebSocket;
    server?: FakeCfWebSocket;
    room?: SignalingRoom;
    state?: FakeDurableObjectState;
  }> {
    const query = callsign ? `?callsign=${encodeURIComponent(callsign)}` : '';
    const headers: Record<string, string> = { Upgrade: 'websocket' };
    if (origin !== undefined) {
      headers['Origin'] = origin;
    }
    const req = new Request(`https://signal.zdb.dev/api/rooms/${roomCode}/ws${query}`, {
      method: 'GET',
      headers,
    });
    const res = (await worker.fetch(req, env)) as FakeUpgradeResponse;
    const normalized = normalizeRoomCode(roomCode) ?? roomCode;
    const entry = instances.get(normalized);
    if (res.status !== 101 || !res.webSocket || !entry) {
      return { response: res, room: entry?.room, state: entry?.state };
    }
    const client = res.webSocket;
    const server = entry.state.getServerSocketForClient(client);
    return { response: res, client, server, room: entry.room, state: entry.state };
  }

  return { env, instances, connectPeer };
}

// ---------------------------------------------------------------------------
// 1. Protocol & Room Code Unit Tests
// ---------------------------------------------------------------------------

describe('protocol.ts — Room Codes & Strict Signaling Validation', () => {
  it('generates 6-char unambiguous uppercase codes excluding 0, O, 1, I', () => {
    const allowed = new Set(ROOM_CODE_ALPHABET.split(''));
    for (let i = 0; i < 200; i++) {
      const code = generateRoomCode();
      expect(code).toHaveLength(6);
      expect(code).not.toMatch(/[0O1I]/);
      for (const ch of code) {
        expect(allowed.has(ch)).toBe(true);
      }
      expect(isValidRoomCode(code)).toBe(true);
      expect(formatDisplayRoomCode(code)).toBe(`ZDB-${code}`);
    }
  });

  it('normalizes ZDB-XXXXXX and rejects ambiguous or malformed room codes', () => {
    expect(normalizeRoomCode('zdb-ab23cd')).toBe('AB23CD');
    expect(normalizeRoomCode('  AB23CD  ')).toBe('AB23CD');
    expect(normalizeRoomCode('ZDB-0B23CD')).toBeNull(); // 0 forbidden
    expect(normalizeRoomCode('ZDB-OB23CD')).toBeNull(); // O forbidden
    expect(normalizeRoomCode('ZDB-1B23CD')).toBeNull(); // 1 forbidden
    expect(normalizeRoomCode('ZDB-IB23CD')).toBeNull(); // I forbidden
    expect(normalizeRoomCode('AB23C')).toBeNull(); // too short
    expect(normalizeRoomCode('AB23CDE')).toBeNull(); // too long
    expect(normalizeRoomCode('AB23$D')).toBeNull(); // punctuation
  });

  it('validates allowed signaling messages and strips spoofed fields', () => {
    const offer = validateClientSignal(
      JSON.stringify({
        type: 'offer',
        targetPeerId: 'peer-2',
        fromPeerId: 'spoofed-peer',
        sdp: 'v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\n',
      })
    );
    expect(offer.ok).toBe(true);
    if (offer.ok) {
      expect(offer.message).toEqual({
        type: 'offer',
        targetPeerId: 'peer-2',
        sdp: 'v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\n',
      });
      expect('fromPeerId' in offer.message).toBe(false);
    }

    const ice = validateClientSignal(
      JSON.stringify({
        type: 'ice',
        targetPeerId: 'peer-2',
        candidate: { candidate: 'candidate:1 1 UDP 2122252543 192.0.2.1 54400 typ host', sdpMLineIndex: 0 },
      })
    );
    expect(ice.ok).toBe(true);

    const start = validateClientSignal(
      JSON.stringify({ type: 'start', mapId: 'neon-vault-01', seed: 1337 })
    );
    expect(start.ok).toBe(true);
  });

  it('rejects payloads > 32 KB and rejects all gameplay / non-signaling types', () => {
    const huge = JSON.stringify({
      type: 'offer',
      targetPeerId: 'peer-2',
      sdp: 'a'.repeat(MAX_SIGNAL_BYTES + 100),
    });
    const hugeRes = validateClientSignal(huge);
    expect(hugeRes.ok).toBe(false);
    if (!hugeRes.ok) {
      expect(hugeRes.code).toBe('PAYLOAD_TOO_LARGE');
    }

    const forbiddenPayloads = [
      { type: 'command', tick: 10, cmd: 'MOVE' },
      { type: 'state', hash: 'deadbeef' },
      { type: 'gameplay', data: [1, 2, 3] },
      { type: 'chat', text: 'hello' },
      { type: 'ping', x: 1, y: 2 },
    ];
    for (const payload of forbiddenPayloads) {
      const res = validateClientSignal(JSON.stringify(payload));
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('INVALID_SIGNAL');
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Cloudflare Worker + SignalingRoom Durable Object Hibernation Tests
// ---------------------------------------------------------------------------

describe('SignalingRoom Durable Object & Worker Entrypoint', () => {
  it('serves GET /api/health with pure-STUN config and CORS headers', async () => {
    const { env } = createWorkerTestHarness('https://play.zdb.dev');
    const res = await worker.fetch(
      new Request('https://signal.zdb.dev/api/health', {
        headers: { Origin: 'https://play.zdb.dev' },
      }),
      env
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://play.zdb.dev');
    expect(await res.json()).toEqual({
      ok: true,
      mode: 'pure-stun-signaling',
      stun: STUN_SERVER_URL,
    });
  });

  it('creates rooms via POST /api/rooms with 6-char code and 2-minute Alarm', async () => {
    const { env, instances } = createWorkerTestHarness();
    const before = Date.now();
    const res = await worker.fetch(
      new Request('https://signal.zdb.dev/api/rooms', { method: 'POST' }),
      env
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      roomCode: string;
      displayCode: string;
      wsPath: string;
    };
    expect(isValidRoomCode(body.roomCode)).toBe(true);
    expect(body.displayCode).toBe(`ZDB-${body.roomCode}`);
    expect(body.wsPath).toBe(`/api/rooms/${body.roomCode}/ws`);

    const entry = instances.get(body.roomCode);
    expect(entry).toBeDefined();
    const alarm = await entry!.state.storage.getAlarm();
    expect(alarm).not.toBeNull();
    expect(alarm!).toBeGreaterThanOrEqual(before + ROOM_TTL_MS - 50);
  });

  it('routes targeted offer/answer/ice strictly to targetPeerId with authoritative fromPeerId', async () => {
    const { env, connectPeer } = createWorkerTestHarness();
    const createRes = await worker.fetch(
      new Request('https://signal.zdb.dev/api/rooms', { method: 'POST' }),
      env
    );
    const { roomCode } = (await createRes.json()) as { roomCode: string };

    const host = await connectPeer(roomCode, 'HOST-ALPHA');
    const guest1 = await connectPeer(roomCode, 'GUEST-BRAVO');
    const guest2 = await connectPeer(roomCode, 'GUEST-CHARLIE');

    expect(host.response.status).toBe(101);
    expect(guest1.response.status).toBe(101);
    expect(guest2.response.status).toBe(101);

    const hostWelcome = host.client!.drainJson()[0]!;
    expect(hostWelcome.type).toBe('welcome');
    if (hostWelcome.type !== 'welcome') throw new Error('expected welcome');
    expect(hostWelcome.isHost).toBe(true);
    expect(hostWelcome.playerId).toBe(0);
    expect(hostWelcome.teamId).toBe(0);

    const guest1Welcome = guest1.client!.drainJson()[0]!;
    if (guest1Welcome.type !== 'welcome') throw new Error('expected welcome');
    expect(guest1Welcome.isHost).toBe(false);
    expect(guest1Welcome.playerId).toBe(1);
    expect(guest1Welcome.teamId).toBe(1);
    expect(guest1Welcome.peers).toHaveLength(1);

    // Clear join broadcasts
    guest2.client!.drainJson();

    // Host sends targeted offer to guest1 with a spoofed fromPeerId
    await host.room!.webSocketMessage(
      host.server!,
      JSON.stringify({
        type: 'offer',
        targetPeerId: guest1Welcome.peerId,
        fromPeerId: 'evil-spoofed-id',
        sdp: 'v=0-offer-sdp',
      })
    );

    const guest1Msgs = guest1.client!.drainJson();
    expect(guest1Msgs).toEqual([
      {
        type: 'offer',
        fromPeerId: hostWelcome.peerId, // Authoritative from attachment!
        sdp: 'v=0-offer-sdp',
      },
    ]);
    // Guest2 must NEVER receive SDP targeted at guest1
    expect(guest2.client!.drainJson()).toEqual([]);

    // Guest1 sends targeted answer + ICE back to host
    await guest1.room!.webSocketMessage(
      guest1.server!,
      JSON.stringify({
        type: 'answer',
        targetPeerId: hostWelcome.peerId,
        sdp: 'v=0-answer-sdp',
      })
    );
    await guest1.room!.webSocketMessage(
      guest1.server!,
      JSON.stringify({
        type: 'ice',
        targetPeerId: hostWelcome.peerId,
        candidate: { candidate: 'candidate:1 1 udp 1234 10.0.0.1 5000 typ host', sdpMLineIndex: 0 },
      })
    );

    const hostMsgs = host.client!.drainJson();
    expect(hostMsgs).toEqual([
      { type: 'answer', fromPeerId: guest1Welcome.peerId, sdp: 'v=0-answer-sdp' },
      {
        type: 'ice',
        fromPeerId: guest1Welcome.peerId,
        candidate: { candidate: 'candidate:1 1 udp 1234 10.0.0.1 5000 typ host', sdpMLineIndex: 0 },
      },
    ]);
    expect(guest2.client!.drainJson()).toEqual([]);

    // Host-only start check
    await guest1.room!.webSocketMessage(
      guest1.server!,
      JSON.stringify({ type: 'start', mapId: 'grid-1', seed: 42 })
    );
    expect(guest1.client!.drainJson()).toEqual([
      {
        type: 'error',
        code: 'HOST_ONLY',
        message: 'Only the room host can start the match',
      },
    ]);

    await host.room!.webSocketMessage(
      host.server!,
      JSON.stringify({ type: 'start', mapId: 'grid-1', seed: 42 })
    );
    expect(guest1.client!.drainJson()).toEqual([
      { type: 'start', fromPeerId: hostWelcome.peerId, mapId: 'grid-1', seed: 42 },
    ]);
  });

  it('enforces MAX_PEERS_PER_ROOM = 4 capacity cap', async () => {
    const { env, connectPeer } = createWorkerTestHarness();
    const createRes = await worker.fetch(
      new Request('https://signal.zdb.dev/api/rooms', { method: 'POST' }),
      env
    );
    const { roomCode } = (await createRes.json()) as { roomCode: string };

    for (let i = 0; i < MAX_PEERS_PER_ROOM; i++) {
      const peer = await connectPeer(roomCode, `P${i}`);
      expect(peer.response.status).toBe(101);
    }

    const fifth = await connectPeer(roomCode, 'OVERFLOW');
    expect(fifth.response.status).toBe(409);
    const body = (await fifth.response.json()) as { code: string };
    expect(body.code).toBe('ROOM_FULL');
  });

  it('rejects oversized (>32 KB) and gameplay payloads with error frames (zero gameplay relay)', async () => {
    const { env, connectPeer } = createWorkerTestHarness();
    const createRes = await worker.fetch(
      new Request('https://signal.zdb.dev/api/rooms', { method: 'POST' }),
      env
    );
    const { roomCode } = (await createRes.json()) as { roomCode: string };

    const host = await connectPeer(roomCode, 'HOST');
    host.client!.drainJson();

    // Oversized > 32 KB
    await host.room!.webSocketMessage(
      host.server!,
      JSON.stringify({ type: 'offer', targetPeerId: 'p2', sdp: 'x'.repeat(MAX_SIGNAL_BYTES + 1) })
    );
    const oversizedErr = host.client!.drainJson()[0]!;
    expect(oversizedErr.type).toBe('error');
    if (oversizedErr.type === 'error') {
      expect(oversizedErr.code).toBe('PAYLOAD_TOO_LARGE');
    }

    // Gameplay command relay attempt
    await host.room!.webSocketMessage(
      host.server!,
      JSON.stringify({ type: 'command', tick: 99, playerId: 0, action: 'BREACH' })
    );
    const gameplayErr = host.client!.drainJson()[0]!;
    expect(gameplayErr.type).toBe('error');
    if (gameplayErr.type === 'error') {
      expect(gameplayErr.code).toBe('INVALID_SIGNAL');
    }
  });

  it('cleans up room storage & alarm immediately when all peers disconnect', async () => {
    const { env, connectPeer } = createWorkerTestHarness();
    const createRes = await worker.fetch(
      new Request('https://signal.zdb.dev/api/rooms', { method: 'POST' }),
      env
    );
    const { roomCode } = (await createRes.json()) as { roomCode: string };

    const host = await connectPeer(roomCode, 'HOST');
    const guest = await connectPeer(roomCode, 'GUEST');
    host.client!.drainJson();
    guest.client!.drainJson();

    // Simulate WebRTC DataChannel open -> both peers immediately close signaling WS
    host.server!.close(1000, 'p2p-open');
    await host.room!.webSocketClose(host.server!, 1000, 'p2p-open', true);
    expect(host.state!.storage.data.size).toBeGreaterThan(0);

    guest.server!.close(1000, 'p2p-open');
    await guest.room!.webSocketClose(guest.server!, 1000, 'p2p-open', true);

    expect(guest.state!.storage.data.size).toBe(0);
    expect(await guest.state!.storage.getAlarm()).toBeNull();
  });

  it('closes idle sockets and clears storage when 2-minute Alarm fires', async () => {
    const { env, connectPeer } = createWorkerTestHarness();
    const createRes = await worker.fetch(
      new Request('https://signal.zdb.dev/api/rooms', { method: 'POST' }),
      env
    );
    const { roomCode } = (await createRes.json()) as { roomCode: string };

    const host = await connectPeer(roomCode, 'IDLE-HOST');
    host.client!.drainJson();

    await host.room!.alarm();

    const msgs = host.client!.drainJson();
    expect(msgs).toEqual([
      {
        type: 'error',
        code: 'ROOM_EXPIRED',
        message: 'Signaling room expired after 2-minute TTL',
      },
    ]);
    expect(host.client!.readyState).toBe(3); // CLOSED
    expect(host.state!.storage.data.size).toBe(0);
  });

  it('returns 404 ROOM_NOT_FOUND for uncreated or expired rooms and 403 for disallowed WS Origin', async () => {
    const { env, connectPeer } = createWorkerTestHarness('https://play.zdb.dev');

    // Uncreated room code must NOT auto-create
    const missing = await connectPeer('AB23CD', 'GHOST', 'https://play.zdb.dev');
    expect(missing.response.status).toBe(404);
    const missingBody = (await missing.response.json()) as { code: string };
    expect(missingBody.code).toBe('ROOM_NOT_FOUND');

    // Create valid room
    const createRes = await worker.fetch(
      new Request('https://signal.zdb.dev/api/rooms', {
        method: 'POST',
        headers: { Origin: 'https://play.zdb.dev' },
      }),
      env
    );
    const { roomCode } = (await createRes.json()) as { roomCode: string };

    // Disallowed browser Origin rejected with 403
    const forbidden = await connectPeer(roomCode, 'EVIL', 'https://evil.example');
    expect(forbidden.response.status).toBe(403);
    const forbiddenBody = (await forbidden.response.json()) as { code: string };
    expect(forbiddenBody.code).toBe('FORBIDDEN_ORIGIN');

    // Missing Origin (native/non-browser client) allowed
    const nativePeer = await connectPeer(roomCode, 'NATIVE');
    expect(nativePeer.response.status).toBe(101);

    // Expire room via alarm -> subsequent join returns 404 ROOM_NOT_FOUND
    await nativePeer.room!.alarm();
    const afterExpire = await connectPeer(roomCode, 'LATE', 'https://play.zdb.dev');
    expect(afterExpire.response.status).toBe(404);
  });

  it('survives true DO hibernation across fresh SignalingRoom instances, promotes host on leave, and enforces rate limits', async () => {
    const { env, connectPeer } = createWorkerTestHarness();
    const createRes = await worker.fetch(
      new Request('https://signal.zdb.dev/api/rooms', { method: 'POST' }),
      env
    );
    const { roomCode } = (await createRes.json()) as { roomCode: string };

    const host = await connectPeer(roomCode, 'HOST');
    const guest = await connectPeer(roomCode, 'GUEST');
    const hostWelcome = host.client!.drainJson()[0]!;
    const guestWelcome = guest.client!.drainJson()[0]!;
    if (hostWelcome.type !== 'welcome' || guestWelcome.type !== 'welcome') {
      throw new Error('expected welcome');
    }

    // Simulate hibernation: instantiate brand-new SignalingRoom against the same DO state
    const wokenRoom = new SignalingRoom(host.state!, env);

    // ready broadcast works post-hibernation
    await wokenRoom.webSocketMessage(guest.server!, JSON.stringify({ type: 'ready', ready: true }));
    expect(host.client!.drainJson()).toEqual([
      { type: 'ready', fromPeerId: guestWelcome.peerId, ready: true },
    ]);
    guest.client!.drainJson();

    // TARGET_NOT_FOUND & self-targeting checks
    await wokenRoom.webSocketMessage(
      host.server!,
      JSON.stringify({ type: 'offer', targetPeerId: hostWelcome.peerId, sdp: 'self' })
    );
    expect(host.client!.drainJson()[0]).toMatchObject({ type: 'error', code: 'TARGET_NOT_FOUND' });

    await wokenRoom.webSocketMessage(
      host.server!,
      JSON.stringify({ type: 'offer', targetPeerId: 'missing-peer', sdp: 'none' })
    );
    expect(host.client!.drainJson()[0]).toMatchObject({ type: 'error', code: 'TARGET_NOT_FOUND' });

    // Host leaves -> guest is promoted to host via newHostPeerId and can send start
    await wokenRoom.webSocketMessage(host.server!, JSON.stringify({ type: 'leave' }));
    const leftEvent = guest.client!.drainJson()[0]!;
    expect(leftEvent).toMatchObject({
      type: 'peer-left',
      peerId: hostWelcome.peerId,
      newHostPeerId: guestWelcome.peerId,
    });

    await wokenRoom.webSocketMessage(
      guest.server!,
      JSON.stringify({ type: 'start', mapId: 'promoted-grid', seed: 99 })
    );
    expect(guest.client!.drainJson()).toEqual([
      { type: 'start', fromPeerId: guestWelcome.peerId, mapId: 'promoted-grid', seed: 99 },
    ]);

    // Per-peer invalid signal rate limit closes socket with 1008
    for (let i = 0; i < MAX_INVALID_SIGNALS_PER_PEER; i++) {
      await wokenRoom.webSocketMessage(guest.server!, JSON.stringify({ type: 'bad-msg' }));
    }
    const errMsgs = guest.client!.drainJson();
    expect(errMsgs.some((m) => m.type === 'error' && m.code === 'RATE_LIMITED')).toBe(true);
    expect(guest.client!.readyState).toBe(3);
  });

  it('enforces MAX_VALID_SIGNALS_PER_PEER budget on SignalingRoom', async () => {
    const { env, connectPeer } = createWorkerTestHarness();
    const createRes = await worker.fetch(
      new Request('https://signal.zdb.dev/api/rooms', { method: 'POST' }),
      env
    );
    const { roomCode } = (await createRes.json()) as { roomCode: string };

    const host = await connectPeer(roomCode, 'SPAMMER');
    host.client!.drainJson();

    for (let i = 0; i <= MAX_VALID_SIGNALS_PER_PEER; i++) {
      await host.room!.webSocketMessage(host.server!, JSON.stringify({ type: 'ready', ready: i % 2 === 0 }));
    }
    const msgs = host.client!.drainJson();
    expect(msgs.some((m) => m.type === 'error' && m.code === 'RATE_LIMITED')).toBe(true);
    expect(host.client!.readyState).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// 3. Real Local WebSocket Integration Tests (localDevServer.ts)
// ---------------------------------------------------------------------------

function openWsClient(url: string): Promise<{
  ws: WebSocket;
  nextMessage: (timeoutMs?: number) => Promise<ServerSignalMessage>;
  waitForClose: (timeoutMs?: number) => Promise<CloseEvent>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue: ServerSignalMessage[] = [];
    const waiters: Array<(msg: ServerSignalMessage) => void> = [];

    ws.addEventListener('message', (ev) => {
      const parsed = JSON.parse(String(ev.data)) as ServerSignalMessage;
      const waiter = waiters.shift();
      if (waiter) {
        waiter(parsed);
      } else {
        queue.push(parsed);
      }
    });

    ws.addEventListener('open', () => {
      resolve({
        ws,
        nextMessage(timeoutMs = 3000) {
          const existing = queue.shift();
          if (existing) {
            return Promise.resolve(existing);
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error('Timed out waiting for WS message')), timeoutMs);
            waiters.push((msg) => {
              clearTimeout(timer);
              res(msg);
            });
          });
        },
        waitForClose(timeoutMs = 3000) {
          if (ws.readyState === WebSocket.CLOSED) {
            return Promise.resolve({ code: 1000 } as CloseEvent);
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error('Timed out waiting for WS close')), timeoutMs);
            ws.addEventListener(
              'close',
              (ev) => {
                clearTimeout(timer);
                res(ev);
              },
              { once: true }
            );
          });
        },
      });
    });

    ws.addEventListener('error', (err) => {
      reject(err);
    });
  });
}

describe('localDevServer.ts — Real HTTP + RFC6455 WebSocket Integration', () => {
  let server: LocalSignalingServer | null = null;

  afterEach(async () => {
    if (server) {
      await server.stop();
      server = null;
    }
  });

  it('handles full Host + Guest signaling, rejects gameplay/oversized payloads, and cleans up on close', async () => {
    server = createLocalSignalingServer({ host: '127.0.0.1', port: 0 });
    const { url, port } = await server.start();

    // Health check
    const healthRes = await fetch(`${url}/api/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({
      ok: true,
      mode: 'pure-stun-signaling',
      stun: STUN_SERVER_URL,
    });

    // Create room
    const roomRes = await fetch(`${url}/api/rooms`, { method: 'POST' });
    expect(roomRes.status).toBe(201);
    const { roomCode, displayCode, wsPath } = (await roomRes.json()) as {
      roomCode: string;
      displayCode: string;
      wsPath: string;
    };
    expect(isValidRoomCode(roomCode)).toBe(true);
    expect(displayCode).toBe(`ZDB-${roomCode}`);

    const wsBase = `ws://127.0.0.1:${port}${wsPath}`;
    const host = await openWsClient(`${wsBase}?callsign=LOCAL-HOST`);
    const hostWelcome = await host.nextMessage();
    expect(hostWelcome.type).toBe('welcome');
    if (hostWelcome.type !== 'welcome') throw new Error('expected welcome');

    const guest = await openWsClient(`${wsBase}?callsign=LOCAL-GUEST`);
    const guestWelcome = await guest.nextMessage();
    expect(guestWelcome.type).toBe('welcome');
    if (guestWelcome.type !== 'welcome') throw new Error('expected welcome');

    const peerJoined = await host.nextMessage();
    expect(peerJoined.type).toBe('peer-joined');

    // Targeted offer with spoofed fromPeerId
    host.ws.send(
      JSON.stringify({
        type: 'offer',
        targetPeerId: guestWelcome.peerId,
        fromPeerId: 'spoofed',
        sdp: 'v=0-real-ws-offer',
      })
    );
    const receivedOffer = await guest.nextMessage();
    expect(receivedOffer).toEqual({
      type: 'offer',
      fromPeerId: hostWelcome.peerId,
      sdp: 'v=0-real-ws-offer',
    });

    // Reject gameplay payload
    guest.ws.send(JSON.stringify({ type: 'gameplay-command', tick: 1 }));
    const errMsg = await guest.nextMessage();
    expect(errMsg.type).toBe('error');
    if (errMsg.type === 'error') {
      expect(errMsg.code).toBe('INVALID_SIGNAL');
    }

    // Reject oversized (> 32 KB) payload
    guest.ws.send(
      JSON.stringify({
        type: 'answer',
        targetPeerId: hostWelcome.peerId,
        sdp: 'z'.repeat(MAX_SIGNAL_BYTES + 200),
      })
    );
    const sizeErr = await guest.nextMessage();
    expect(sizeErr.type).toBe('error');
    if (sizeErr.type === 'error') {
      expect(sizeErr.code).toBe('PAYLOAD_TOO_LARGE');
    }

    // Close both sockets -> room cleaned up immediately
    host.ws.close(1000, 'p2p-ready');
    guest.ws.close(1000, 'p2p-ready');
    await Promise.all([host.waitForClose(), guest.waitForClose()]);

    // Allow server socket close event loop turn
    await new Promise((r) => setTimeout(r, 50));
    expect(server.hasRoom(roomCode)).toBe(false);
    expect(server.getRoomCount()).toBe(0);
  });

  it('expires idle rooms automatically on TTL and closes connected sockets', async () => {
    server = createLocalSignalingServer({ host: '127.0.0.1', port: 0, roomTtlMs: 120 });
    const { url, port } = await server.start();

    const roomRes = await fetch(`${url}/api/rooms`, { method: 'POST' });
    const { roomCode, wsPath } = (await roomRes.json()) as {
      roomCode: string;
      wsPath: string;
    };

    const peer = await openWsClient(`ws://127.0.0.1:${port}${wsPath}`);
    const welcome = await peer.nextMessage();
    expect(welcome.type).toBe('welcome');

    const expiredMsg = await peer.nextMessage();
    expect(expiredMsg.type).toBe('error');
    if (expiredMsg.type === 'error') {
      expect(expiredMsg.code).toBe('ROOM_EXPIRED');
    }
    await peer.waitForClose();
    expect(server.hasRoom(roomCode)).toBe(false);
  });

  it('rejects unknown rooms (404), disallowed WS Origin (403), malformed Host, and RFC 6455 protocol violations', async () => {
    server = createLocalSignalingServer({
      host: '127.0.0.1',
      port: 0,
      allowedOrigins: 'https://play.zdb.dev',
    });
    const { url, port } = await server.start();

    // Helper for raw TCP HTTP/WS upgrade + frame inspection
    const sendRawTcp = (payload: Buffer | string): Promise<Buffer> =>
      new Promise((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
          sock.write(payload);
        });
        const chunks: Buffer[] = [];
        sock.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        sock.on('end', () => resolve(Buffer.concat(chunks)));
        sock.on('close', () => resolve(Buffer.concat(chunks)));
        sock.on('error', reject);
        setTimeout(() => {
          sock.destroy();
          resolve(Buffer.concat(chunks));
        }, 400);
      });

    const buildMaskedFrame = (
      firstByte: number,
      payload: Buffer,
      masked = true
    ): Buffer => {
      const len = payload.length;
      const maskBit = masked ? 0x80 : 0x00;
      let header: Buffer;
      if (len < 126) {
        header = Buffer.from([firstByte, maskBit | len]);
      } else {
        header = Buffer.alloc(4);
        header[0] = firstByte;
        header[1] = maskBit | 126;
        header.writeUInt16BE(len, 2);
      }
      if (!masked) {
        return Buffer.concat([header, payload]);
      }
      const mask = randomBytes(4);
      const maskedPayload = Buffer.alloc(len);
      for (let i = 0; i < len; i++) {
        maskedPayload[i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0);
      }
      return Buffer.concat([header, mask, maskedPayload]);
    };

    const wsKey = randomBytes(16).toString('base64');

    // 1. Malformed Host header must not crash server
    const badHostResp = await sendRawTcp(
      'GET /api/health HTTP/1.1\r\nHost: bad host:!!\r\nConnection: close\r\n\r\n'
    );
    expect(badHostResp.toString('utf8')).toContain('HTTP/1.1 200');

    // 2. Uncreated room returns 404 ROOM_NOT_FOUND
    const notFoundResp = await sendRawTcp(
      `GET /api/rooms/AB23CD/ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\nOrigin: https://play.zdb.dev\r\n\r\n`
    );
    expect(notFoundResp.toString('utf8')).toContain('404 Not Found');
    expect(notFoundResp.toString('utf8')).toContain('ROOM_NOT_FOUND');

    // Create a valid room
    const roomRes = await fetch(`${url}/api/rooms`, { method: 'POST' });
    const { wsPath } = (await roomRes.json()) as {
      roomCode: string;
      wsPath: string;
    };

    // 3. Disallowed Origin rejected with 403
    const forbiddenResp = await sendRawTcp(
      `GET ${wsPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\nOrigin: https://evil.example\r\n\r\n`
    );
    expect(forbiddenResp.toString('utf8')).toContain('403 Forbidden');

    // 4. Pipelined head frame sent in the SAME TCP segment as HTTP upgrade is processed cleanly
    const readyFrame = buildMaskedFrame(
      0x81,
      Buffer.from(JSON.stringify({ type: 'ready', ready: true }), 'utf8')
    );
    const upgradeReq = Buffer.from(
      `GET ${wsPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\nOrigin: https://play.zdb.dev\r\n\r\n`,
      'utf8'
    );
    const pipelinedResp = await sendRawTcp(Buffer.concat([upgradeReq, readyFrame]));
    const pipelinedText = pipelinedResp.toString('utf8');
    expect(pipelinedText).toContain('101 Switching Protocols');
    expect(pipelinedText).toContain('"type":"welcome"');
    expect(pipelinedText).toContain('"type":"ready"');

    // Re-create room since single peer disconnected above
    const roomRes2 = await fetch(`${url}/api/rooms`, { method: 'POST' });
    const { wsPath: wsPath2 } = (await roomRes2.json()) as { wsPath: string };
    const upgradeReq2 = Buffer.from(
      `GET ${wsPath2} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\nOrigin: https://play.zdb.dev\r\n\r\n`,
      'utf8'
    );

    // 5. Unmasked frame -> server closes with 1002
    const unmaskedFrame = buildMaskedFrame(0x81, Buffer.from('{"type":"leave"}'), false);
    const unmaskedResp = await sendRawTcp(Buffer.concat([upgradeReq2, unmaskedFrame]));
    expect(unmaskedResp.toString('utf8')).toContain('Client frames must be masked');

    // 6. RSV1 bit set -> server closes with 1002
    const roomRes3 = await fetch(`${url}/api/rooms`, { method: 'POST' });
    const { wsPath: wsPath3 } = (await roomRes3.json()) as { wsPath: string };
    const upgradeReq3 = Buffer.from(
      `GET ${wsPath3} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\nOrigin: https://play.zdb.dev\r\n\r\n`,
      'utf8'
    );
    const rsvFrame = buildMaskedFrame(0xc1, Buffer.from('{"type":"leave"}'), true);
    const rsvResp = await sendRawTcp(Buffer.concat([upgradeReq3, rsvFrame]));
    expect(rsvResp.toString('utf8')).toContain('Reserved bits must be zero');

    // 7. Oversized ping (> 125 bytes) -> server closes with 1002
    const roomRes4 = await fetch(`${url}/api/rooms`, { method: 'POST' });
    const { wsPath: wsPath4 } = (await roomRes4.json()) as { wsPath: string };
    const upgradeReq4 = Buffer.from(
      `GET ${wsPath4} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\nOrigin: https://play.zdb.dev\r\n\r\n`,
      'utf8'
    );
    const bigPing = buildMaskedFrame(0x89, Buffer.alloc(130, 0x41), true);
    const bigPingResp = await sendRawTcp(Buffer.concat([upgradeReq4, bigPing]));
    expect(bigPingResp.toString('utf8')).toContain('Invalid control frame');
  });
});

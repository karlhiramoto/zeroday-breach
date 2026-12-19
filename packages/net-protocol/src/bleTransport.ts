/**
 * Cross-Platform Android <-> iOS Bluetooth LE 5.0 GATT Transport for ZERO DAY BREACH.
 *
 * Architectural invariants:
 * - Zero cloud traffic (direct BLE 5.0 proximity play).
 * - Strictly capped to 2-player play (`BLE_MAX_PLAYERS = 2`).
 * - MTU-safe fragmentation & reassembly (4-byte header `[msgIdHi, msgIdLo, seq, total]`)
 *   handling out-of-order, duplicate, truncated, corrupt, and stale chunks safely.
 * - Strict player/team slot and `validateFrameCommandOwnership` enforcement.
 */

import { sanitizeCallsign } from './identity.js';
import {
  BLE_MAX_PLAYERS,
  matchesConfiguredSlot,
  validateFrameCommandOwnership,
  validateLocalSlot,
  validatePlayerSlots,
  type CommandFrame,
  type CommandHandler,
  type LockstepCommand,
  type MatchTransport,
  type PlayerId,
  type StateHashFrame,
  type StateHashHandler,
  type TeamId,
  type TransportConnectionState,
  type TransportKind,
  type TransportPlayerSlot,
  type TransportSessionConfig,
  type Unsubscribe,
} from './transport.js';
import {
  P2P_MAX_CHATS_PER_WINDOW,
  P2P_MAX_PINGS_PER_WINDOW,
  P2P_RATE_LIMIT_WINDOW_MS,
  sanitizeP2pChatText,
  type P2pChatHandler,
  type P2pChatMessage,
  type P2pPingHandler,
  type P2pPingMessage,
  type P2pPingType,
  type PeerLostEvent,
  type PeerLostHandler,
  type StateChangeHandler,
} from './webrtcTransport.js';

export const ZDB_BLE_SERVICE_UUID = '7a646200-4b45-4c50-9a10-000000000001' as const;
export const ZDB_BLE_TX_CHAR_UUID = '7a646200-4b45-4c50-9a10-000000000002' as const;
export const ZDB_BLE_RX_CHAR_UUID = '7a646200-4b45-4c50-9a10-000000000003' as const;

export const BLE_HEADER_BYTES = 4;
export const BLE_MIN_CHUNK_BYTES = 20;
export const BLE_DEFAULT_CHUNK_BYTES = 240;
export const BLE_MAX_MESSAGE_BYTES = 8192;
export const BLE_MAX_CHUNKS = 255;
export const BLE_MAX_CONCURRENT_MESSAGES = 16;
export const BLE_REASSEMBLY_TTL_MS = 5_000;

const VALID_PING_TYPES = new Set<P2pPingType>(['BREACH', 'DEFEND', 'HONEYPOT', 'VAULT']);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

/**
 * Splits a binary message payload into MTU-safe BLE GATT chunks prefixed with a 4-byte header:
 *   `[msgIdHi, msgIdLo, seq, total]`
 */
export function chunkBlePayload(
  msgId: number,
  bytes: Uint8Array,
  maxChunkBytes: number = BLE_DEFAULT_CHUNK_BYTES
): Uint8Array[] {
  if (!Number.isInteger(msgId) || msgId < 0 || msgId > 0xffff) {
    throw new RangeError(`msgId must be an integer in [0, 65535] (received ${msgId}).`);
  }
  if (bytes.byteLength === 0 || bytes.byteLength > BLE_MAX_MESSAGE_BYTES) {
    throw new RangeError(
      `BLE payload length must be 1..${BLE_MAX_MESSAGE_BYTES} bytes (received ${bytes.byteLength}).`
    );
  }
  if (!Number.isInteger(maxChunkBytes) || maxChunkBytes < BLE_MIN_CHUNK_BYTES) {
    throw new RangeError(
      `maxChunkBytes must be an integer >= ${BLE_MIN_CHUNK_BYTES} (received ${maxChunkBytes}).`
    );
  }

  const payloadPerChunk = maxChunkBytes - BLE_HEADER_BYTES;
  const total = Math.ceil(bytes.byteLength / payloadPerChunk);
  if (total > BLE_MAX_CHUNKS) {
    throw new RangeError(
      `Payload requires ${total} chunks, exceeding BLE_MAX_CHUNKS (${BLE_MAX_CHUNKS}).`
    );
  }

  const msgIdHi = (msgId >> 8) & 0xff;
  const msgIdLo = msgId & 0xff;
  const chunks: Uint8Array[] = [];

  for (let seq = 0; seq < total; seq++) {
    const start = seq * payloadPerChunk;
    const end = Math.min(start + payloadPerChunk, bytes.byteLength);
    const slice = bytes.subarray(start, end);
    const packet = new Uint8Array(BLE_HEADER_BYTES + slice.byteLength);
    packet[0] = msgIdHi;
    packet[1] = msgIdLo;
    packet[2] = seq;
    packet[3] = total;
    packet.set(slice, BLE_HEADER_BYTES);
    chunks.push(packet);
  }

  return chunks;
}

export interface BleReassemblerOptions {
  readonly maxConcurrentMessages?: number;
  readonly ttlMs?: number;
  readonly maxMessageBytes?: number;
  readonly now?: () => number;
}

interface PendingBleMessage {
  readonly total: number;
  readonly createdAt: number;
  readonly parts: Map<number, Uint8Array>;
  totalBytes: number;
}

/**
 * Reassembles chunked BLE GATT frames, handling out-of-order delivery, duplicate chunks,
 * corrupt/truncated headers, oversized payloads, stale buffer eviction, and concurrency caps.
 */
export class BleFrameReassembler {
  private readonly maxConcurrentMessages: number;
  private readonly ttlMs: number;
  private readonly maxMessageBytes: number;
  private readonly now: () => number;
  private readonly pending = new Map<number, PendingBleMessage>();

  public constructor(options: BleReassemblerOptions = {}) {
    this.maxConcurrentMessages = options.maxConcurrentMessages ?? BLE_MAX_CONCURRENT_MESSAGES;
    this.ttlMs = options.ttlMs ?? BLE_REASSEMBLY_TTL_MS;
    this.maxMessageBytes = options.maxMessageBytes ?? BLE_MAX_MESSAGE_BYTES;
    this.now = options.now ?? (() => Date.now());
  }

  public push(chunk: Uint8Array): Uint8Array | null {
    const currentNow = this.now();
    this.evictStale(currentNow);

    if (chunk.byteLength <= BLE_HEADER_BYTES) {
      return null;
    }

    const msgIdHi = chunk[0]!;
    const msgIdLo = chunk[1]!;
    const seq = chunk[2]!;
    const total = chunk[3]!;
    const msgId = (msgIdHi << 8) | msgIdLo;

    if (total === 0 || total > BLE_MAX_CHUNKS || seq >= total) {
      return null;
    }

    const payload = chunk.subarray(BLE_HEADER_BYTES);
    if (payload.byteLength > this.maxMessageBytes) {
      return null;
    }

    // Fast path for single-chunk messages
    if (total === 1) {
      this.pending.delete(msgId);
      return new Uint8Array(payload);
    }

    let entry = this.pending.get(msgId);
    if (entry) {
      // Corrupt/inconsistent total header -> discard corrupted entry
      if (entry.total !== total) {
        this.pending.delete(msgId);
        return null;
      }
      // Duplicate chunk -> ignore safely
      if (entry.parts.has(seq)) {
        return null;
      }
    } else {
      // Enforce max concurrent incomplete messages cap by evicting oldest
      if (this.pending.size >= this.maxConcurrentMessages) {
        const oldestKey = this.pending.keys().next().value;
        if (oldestKey !== undefined) {
          this.pending.delete(oldestKey);
        }
      }
      entry = {
        total,
        createdAt: currentNow,
        parts: new Map<number, Uint8Array>(),
        totalBytes: 0,
      };
      this.pending.set(msgId, entry);
    }

    if (entry.totalBytes + payload.byteLength > this.maxMessageBytes) {
      this.pending.delete(msgId);
      return null;
    }

    entry.parts.set(seq, new Uint8Array(payload));
    entry.totalBytes += payload.byteLength;

    if (entry.parts.size < entry.total) {
      return null;
    }

    const reassembled = new Uint8Array(entry.totalBytes);
    let offset = 0;
    for (let i = 0; i < entry.total; i++) {
      const part = entry.parts.get(i);
      if (!part) {
        this.pending.delete(msgId);
        return null;
      }
      reassembled.set(part, offset);
      offset += part.byteLength;
    }

    this.pending.delete(msgId);
    return reassembled;
  }

  public getPendingCount(): number {
    return this.pending.size;
  }

  public clear(): void {
    this.pending.clear();
  }

  private evictStale(currentNow: number): void {
    for (const [msgId, entry] of this.pending.entries()) {
      if (currentNow - entry.createdAt >= this.ttlMs) {
        this.pending.delete(msgId);
      }
    }
  }
}

export interface BleDiscoveredDevice {
  readonly deviceId: string;
  readonly name: string;
  readonly rssi?: number;
}

/**
 * Injectable native bridge for `@capacitor-community/bluetooth-le`
 * and deterministic Node.js Vitest testing.
 */
export interface BleNativeBridge {
  scan(
    serviceUuid: string,
    onDeviceFound: (device: BleDiscoveredDevice) => void
  ): Promise<Unsubscribe>;
  advertise(serviceUuid: string, localName: string): Promise<Unsubscribe>;
  connect(deviceId: string): Promise<{ readonly mtu?: number }>;
  writeCharacteristic(
    deviceId: string,
    serviceUuid: string,
    characteristicUuid: string,
    data: Uint8Array
  ): Promise<void>;
  onNotification(
    deviceId: string,
    serviceUuid: string,
    characteristicUuid: string,
    handler: (data: Uint8Array) => void
  ): Promise<Unsubscribe>;
  disconnect(deviceId: string): Promise<void>;
  onDisconnect?(deviceId: string, handler: (reason?: string) => void): Unsubscribe;
}

export interface BleTransportConfig {
  readonly role: 'host' | 'guest';
  readonly callsign: string;
  readonly bridge: BleNativeBridge;
  /** Target BLE peer deviceId (for guest connecting to host, or host's connected peer). */
  readonly peerDeviceId: string;
  /** Strictly capped to 2 players (`BLE_MAX_PLAYERS`). */
  readonly playerCount?: number;
  readonly maxChunkBytes?: number;
  readonly now?: () => number;
}

/**
 * Cross-platform Android <-> iOS BLE 5.0 GATT MatchTransport (strictly 2-player max).
 */
export class BleGattTransport<TCommand extends LockstepCommand = LockstepCommand>
  implements MatchTransport<TCommand>
{
  private readonly role: 'host' | 'guest';
  private readonly bridge: BleNativeBridge;
  private readonly peerDeviceId: string;
  private readonly localCallsign: string;
  private readonly now: () => number;
  private maxChunkBytes: number;

  private state: TransportConnectionState = 'idle';
  private localPlayerId: PlayerId;
  private localTeamId: TeamId;
  private remotePlayerId: PlayerId;
  private remoteTeamId: TeamId;
  private players: TransportPlayerSlot[];
  private remoteCallsign: string;

  private nextMsgId = 1;
  private writeQueue: Promise<void> = Promise.resolve();
  private closingIntentionally = false;
  private connectGeneration = 0;

  private readonly reassembler: BleFrameReassembler;
  private unsubAdvertise: Unsubscribe | null = null;
  private unsubNotification: Unsubscribe | null = null;
  private unsubDisconnect: Unsubscribe | null = null;

  private readonly commandHandlers = new Set<CommandHandler<TCommand>>();
  private readonly stateHashHandlers = new Set<StateHashHandler>();
  private readonly pingHandlers = new Set<P2pPingHandler>();
  private readonly chatHandlers = new Set<P2pChatHandler>();
  private readonly peerLostHandlers = new Set<PeerLostHandler>();
  private readonly stateChangeHandlers = new Set<StateChangeHandler>();

  private readonly pingTimestamps = new Map<PlayerId, number[]>();
  private readonly chatTimestamps = new Map<PlayerId, number[]>();

  public constructor(config: BleTransportConfig) {
    const playerCount = config.playerCount ?? BLE_MAX_PLAYERS;
    if (!Number.isInteger(playerCount) || playerCount < 2 || playerCount > BLE_MAX_PLAYERS) {
      throw new RangeError(
        `Bluetooth LE GATT supports strictly ${BLE_MAX_PLAYERS} players (received ${playerCount}).`
      );
    }
    const maxChunkBytes = config.maxChunkBytes ?? BLE_DEFAULT_CHUNK_BYTES;
    if (!Number.isInteger(maxChunkBytes) || maxChunkBytes < BLE_MIN_CHUNK_BYTES) {
      throw new RangeError(
        `maxChunkBytes must be an integer >= ${BLE_MIN_CHUNK_BYTES} (received ${maxChunkBytes}).`
      );
    }
    if (config.peerDeviceId.trim().length === 0) {
      throw new Error('BleGattTransport requires a non-empty peerDeviceId.');
    }

    this.role = config.role;
    this.bridge = config.bridge;
    this.peerDeviceId = config.peerDeviceId.trim();
    this.localCallsign = sanitizeCallsign(config.callsign);
    this.maxChunkBytes = maxChunkBytes;
    this.now = config.now ?? (() => Date.now());

    this.localPlayerId = this.role === 'host' ? 0 : 1;
    this.localTeamId = this.localPlayerId;
    this.remotePlayerId = this.role === 'host' ? 1 : 0;
    this.remoteTeamId = this.remotePlayerId;
    this.remoteCallsign = this.role === 'host' ? 'BLE_GUEST' : 'BLE_HOST';

    this.players = [
      {
        playerId: 0,
        teamId: 0,
        callsign: this.role === 'host' ? this.localCallsign : this.remoteCallsign,
      },
      {
        playerId: 1,
        teamId: 1,
        callsign: this.role === 'guest' ? this.localCallsign : this.remoteCallsign,
      },
    ];

    this.reassembler = new BleFrameReassembler({ now: this.now });
  }

  public async connect(session?: TransportSessionConfig): Promise<void> {
    if (this.state === 'connected') {
      return;
    }
    if (this.state === 'connecting') {
      throw new Error('BleGattTransport.connect() is already in progress.');
    }
    if (session) {
      if (session.players.length > BLE_MAX_PLAYERS) {
        throw new RangeError(
          `Bluetooth LE GATT supports at most ${BLE_MAX_PLAYERS} players (session has ${session.players.length}).`
        );
      }
      validatePlayerSlots(session.players);
      validateLocalSlot(session.localPlayerId, session.localTeamId, session.players);
      this.localPlayerId = session.localPlayerId;
      this.localTeamId = session.localTeamId;
      const remoteSlot = session.players.find((s) => s.playerId !== this.localPlayerId);
      if (remoteSlot) {
        this.remotePlayerId = remoteSlot.playerId;
        this.remoteTeamId = remoteSlot.teamId;
        if (remoteSlot.callsign) {
          this.remoteCallsign = sanitizeCallsign(remoteSlot.callsign);
        }
      }
      this.players = session.players.map((s) => ({
        playerId: s.playerId,
        teamId: s.teamId,
        callsign:
          s.playerId === this.localPlayerId
            ? this.localCallsign
            : s.callsign
              ? sanitizeCallsign(s.callsign)
              : this.remoteCallsign,
      }));
    }

    const gen = ++this.connectGeneration;
    this.closingIntentionally = false;
    this.setState('connecting');
    this.reassembler.clear();
    this.pingTimestamps.clear();
    this.chatTimestamps.clear();

    let localUnsubAdv: Unsubscribe | null = null;
    let localUnsubNotif: Unsubscribe | null = null;
    let localConnected = false;

    const releaseLocalOnly = async (): Promise<void> => {
      localUnsubAdv?.();
      localUnsubAdv = null;
      localUnsubNotif?.();
      localUnsubNotif = null;
      if (localConnected) {
        localConnected = false;
        try {
          await this.bridge.disconnect(this.peerDeviceId);
        } catch {
          // ignore
        }
      }
    };

    try {
      if (this.role === 'host') {
        localUnsubAdv = await this.bridge.advertise(
          ZDB_BLE_SERVICE_UUID,
          this.localCallsign
        );
        if (this.connectGeneration !== gen) {
          await releaseLocalOnly();
          throw new Error('BleGattTransport disconnected during advertise.');
        }
      }

      const { mtu } = await this.bridge.connect(this.peerDeviceId);
      localConnected = true;
      if (this.connectGeneration !== gen) {
        await releaseLocalOnly();
        throw new Error('BleGattTransport disconnected during connect.');
      }
      if (typeof mtu === 'number' && Number.isInteger(mtu) && mtu >= BLE_MIN_CHUNK_BYTES + 3) {
        // ATT notification/write payload is MTU - 3 bytes
        this.maxChunkBytes = Math.min(this.maxChunkBytes, mtu - 3);
      }

      const rxChar = this.role === 'host' ? ZDB_BLE_TX_CHAR_UUID : ZDB_BLE_RX_CHAR_UUID;
      localUnsubNotif = await this.bridge.onNotification(
        this.peerDeviceId,
        ZDB_BLE_SERVICE_UUID,
        rxChar,
        (chunk) => {
          if (this.connectGeneration !== gen || this.closingIntentionally) {
            return;
          }
          const full = this.reassembler.push(chunk);
          if (full) {
            this.handleReassembledMessage(full);
          }
        }
      );
      if (this.connectGeneration !== gen) {
        await releaseLocalOnly();
        throw new Error('BleGattTransport disconnected during notification setup.');
      }

      this.unsubAdvertise = localUnsubAdv;
      this.unsubNotification = localUnsubNotif;
      localUnsubAdv = null;
      localUnsubNotif = null;

      if (this.bridge.onDisconnect) {
        this.unsubDisconnect = this.bridge.onDisconnect(this.peerDeviceId, (reason) => {
          if (this.connectGeneration !== gen || this.closingIntentionally) {
            return;
          }
          if (this.state === 'connected') {
            this.closingIntentionally = true;
            this.setState('disconnected');
            this.emitPeerLost({
              peerId: this.peerDeviceId,
              playerId: this.remotePlayerId,
              teamId: this.remoteTeamId,
              reason: reason ?? 'ble-disconnected',
            });
          }
        });
      }

      this.setState('connected');
      // Exchange callsign metadata over BLE once connected
      this.enqueuePayload({ kind: 'HELLO', playerId: this.localPlayerId, callsign: this.localCallsign });
    } catch (err) {
      if (this.connectGeneration === gen) {
        await releaseLocalOnly();
        await this.cleanupNativeResources();
        this.setState('error');
      } else {
        await releaseLocalOnly();
      }
      throw err instanceof Error ? err : new Error(String(err));
    }
  }

  public sendCommands(tick: number, commands: readonly TCommand[]): void {
    this.ensureConnected('sendCommands');
    if (!Number.isInteger(tick) || tick < 0) {
      throw new RangeError(`tick must be a non-negative integer (received ${tick}).`);
    }
    validateFrameCommandOwnership(this.localPlayerId, commands);

    this.enqueuePayload({
      kind: 'COMMANDS',
      tick,
      playerId: this.localPlayerId,
      teamId: this.localTeamId,
      commands: structuredClone(commands),
    });
  }

  public onCommands(handler: CommandHandler<TCommand>): Unsubscribe {
    this.commandHandlers.add(handler);
    return () => {
      this.commandHandlers.delete(handler);
    };
  }

  public sendStateHash(tick: number, hash: number): void {
    this.ensureConnected('sendStateHash');
    if (!Number.isInteger(tick) || tick < 0) {
      throw new RangeError(`tick must be a non-negative integer (received ${tick}).`);
    }
    if (!Number.isInteger(hash)) {
      throw new RangeError(`hash must be an integer (received ${hash}).`);
    }

    this.enqueuePayload({
      kind: 'HASH',
      tick,
      playerId: this.localPlayerId,
      teamId: this.localTeamId,
      hash: hash >>> 0,
    });
  }

  public onStateHash(handler: StateHashHandler): Unsubscribe {
    this.stateHashHandlers.add(handler);
    return () => {
      this.stateHashHandlers.delete(handler);
    };
  }

  public sendPing(tick: number, pingType: P2pPingType, x: number, y: number): boolean {
    this.ensureConnected('sendPing');
    if (!Number.isInteger(tick) || tick < 0) {
      throw new RangeError(`tick must be a non-negative integer (received ${tick}).`);
    }
    if (!VALID_PING_TYPES.has(pingType)) {
      throw new Error(`Invalid pingType "${String(pingType)}".`);
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new RangeError('Ping coordinates must be finite numbers.');
    }
    if (!this.allowRateLimited(this.pingTimestamps, this.localPlayerId, P2P_MAX_PINGS_PER_WINDOW)) {
      return false;
    }

    this.enqueuePayload({
      kind: 'PING',
      tick,
      playerId: this.localPlayerId,
      teamId: this.localTeamId,
      pingType,
      x,
      y,
    });
    return true;
  }

  public onPing(handler: P2pPingHandler): Unsubscribe {
    this.pingHandlers.add(handler);
    return () => {
      this.pingHandlers.delete(handler);
    };
  }

  public sendChat(rawText: string): boolean {
    this.ensureConnected('sendChat');
    const text = sanitizeP2pChatText(rawText);
    if (text.length === 0) {
      return false;
    }
    if (!this.allowRateLimited(this.chatTimestamps, this.localPlayerId, P2P_MAX_CHATS_PER_WINDOW)) {
      return false;
    }

    this.enqueuePayload({
      kind: 'CHAT',
      playerId: this.localPlayerId,
      callsign: this.localCallsign,
      text,
      ts: this.now(),
    });
    return true;
  }

  public onChat(handler: P2pChatHandler): Unsubscribe {
    this.chatHandlers.add(handler);
    return () => {
      this.chatHandlers.delete(handler);
    };
  }

  public onPeerLost(handler: PeerLostHandler): Unsubscribe {
    this.peerLostHandlers.add(handler);
    return () => {
      this.peerLostHandlers.delete(handler);
    };
  }

  public onStateChange(handler: StateChangeHandler): Unsubscribe {
    this.stateChangeHandlers.add(handler);
    return () => {
      this.stateChangeHandlers.delete(handler);
    };
  }

  public async disconnect(): Promise<void> {
    this.connectGeneration++;
    this.closingIntentionally = true;
    await this.cleanupNativeResources();
    this.setState('disconnected');
  }

  private async cleanupNativeResources(): Promise<void> {
    this.unsubAdvertise?.();
    this.unsubAdvertise = null;
    this.unsubNotification?.();
    this.unsubNotification = null;
    this.unsubDisconnect?.();
    this.unsubDisconnect = null;
    this.reassembler.clear();

    try {
      await this.bridge.disconnect(this.peerDeviceId);
    } catch {
      // ignore disconnect errors
    }
  }

  public getKind(): TransportKind {
    return 'ble';
  }

  public getState(): TransportConnectionState {
    return this.state;
  }

  public getLocalPlayerId(): PlayerId {
    return this.localPlayerId;
  }

  public getLocalTeamId(): TeamId {
    return this.localTeamId;
  }

  public getPlayers(): readonly TransportPlayerSlot[] {
    return this.players;
  }

  /** Wait for all queued BLE GATT chunk writes to flush (useful in deterministic tests). */
  public async flushWrites(): Promise<void> {
    await this.writeQueue;
  }

  private enqueuePayload(obj: Record<string, unknown>): void {
    const bytes = textEncoder.encode(JSON.stringify(obj));
    const msgId = this.nextMsgId;
    this.nextMsgId = (this.nextMsgId + 1) & 0xffff;
    if (this.nextMsgId === 0) {
      this.nextMsgId = 1;
    }

    const chunks = chunkBlePayload(msgId, bytes, this.maxChunkBytes);
    const txChar = this.role === 'host' ? ZDB_BLE_RX_CHAR_UUID : ZDB_BLE_TX_CHAR_UUID;
    const gen = this.connectGeneration;

    this.writeQueue = this.writeQueue
      .then(async () => {
        for (const chunk of chunks) {
          if (this.connectGeneration !== gen || this.closingIntentionally) {
            return;
          }
          await this.bridge.writeCharacteristic(
            this.peerDeviceId,
            ZDB_BLE_SERVICE_UUID,
            txChar,
            chunk
          );
        }
      })
      .catch(() => {
        if (this.state === 'connected' && !this.closingIntentionally && this.connectGeneration === gen) {
          this.closingIntentionally = true;
          this.setState('error');
          void this.cleanupNativeResources();
          this.emitPeerLost({
            peerId: this.peerDeviceId,
            playerId: this.remotePlayerId,
            teamId: this.remoteTeamId,
            reason: 'ble-write-failed',
          });
        }
      });
  }

  private handleReassembledMessage(bytes: Uint8Array): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(textDecoder.decode(bytes));
    } catch {
      return;
    }
    if (!isRecord(parsed) || typeof parsed['kind'] !== 'string') {
      return;
    }
    if (!matchesConfiguredSlot(this.remotePlayerId, this.remoteTeamId, this.players)) {
      return;
    }

    switch (parsed['kind']) {
      case 'HELLO': {
        if (parsed['playerId'] !== this.remotePlayerId) {
          return;
        }
        if (typeof parsed['callsign'] === 'string') {
          this.remoteCallsign = sanitizeCallsign(parsed['callsign']);
          this.players = this.players.map((slot) =>
            slot.playerId === this.remotePlayerId
              ? { ...slot, callsign: this.remoteCallsign }
              : slot
          );
        }
        break;
      }

      case 'COMMANDS': {
        const tick = parsed['tick'];
        const playerId = parsed['playerId'];
        const teamId = parsed['teamId'];
        const commands = parsed['commands'];
        if (
          typeof tick !== 'number' ||
          !Number.isInteger(tick) ||
          tick < 0 ||
          playerId !== this.remotePlayerId ||
          teamId !== this.remoteTeamId ||
          !Array.isArray(commands)
        ) {
          return;
        }
        for (const cmd of commands) {
          if (
            !isRecord(cmd) ||
            typeof cmd['type'] !== 'string' ||
            cmd['playerId'] !== this.remotePlayerId
          ) {
            return;
          }
        }
        const typedCommands = commands as TCommand[];
        try {
          validateFrameCommandOwnership(this.remotePlayerId, typedCommands);
        } catch {
          return;
        }
        const frame: CommandFrame<TCommand> = {
          tick,
          playerId: this.remotePlayerId,
          teamId: this.remoteTeamId,
          commands: typedCommands,
        };
        for (const handler of [...this.commandHandlers]) {
          handler(structuredClone(frame));
        }
        break;
      }

      case 'HASH': {
        const tick = parsed['tick'];
        const playerId = parsed['playerId'];
        const teamId = parsed['teamId'];
        const hash = parsed['hash'];
        if (
          typeof tick !== 'number' ||
          !Number.isInteger(tick) ||
          tick < 0 ||
          playerId !== this.remotePlayerId ||
          teamId !== this.remoteTeamId ||
          typeof hash !== 'number' ||
          !Number.isInteger(hash)
        ) {
          return;
        }
        const frame: StateHashFrame = {
          tick,
          playerId: this.remotePlayerId,
          teamId: this.remoteTeamId,
          hash: hash >>> 0,
        };
        for (const handler of [...this.stateHashHandlers]) {
          handler({ ...frame });
        }
        break;
      }

      case 'PING': {
        const tick = parsed['tick'];
        const playerId = parsed['playerId'];
        const teamId = parsed['teamId'];
        const pingType = parsed['pingType'];
        const x = parsed['x'];
        const y = parsed['y'];
        if (
          typeof tick !== 'number' ||
          !Number.isInteger(tick) ||
          tick < 0 ||
          playerId !== this.remotePlayerId ||
          teamId !== this.remoteTeamId ||
          typeof pingType !== 'string' ||
          !VALID_PING_TYPES.has(pingType as P2pPingType) ||
          typeof x !== 'number' ||
          !Number.isFinite(x) ||
          typeof y !== 'number' ||
          !Number.isFinite(y)
        ) {
          return;
        }
        if (!this.allowRateLimited(this.pingTimestamps, this.remotePlayerId, P2P_MAX_PINGS_PER_WINDOW)) {
          return;
        }
        const ping: P2pPingMessage = {
          kind: 'PING',
          tick,
          playerId: this.remotePlayerId,
          teamId: this.remoteTeamId,
          pingType: pingType as P2pPingType,
          x,
          y,
        };
        for (const handler of [...this.pingHandlers]) {
          handler({ ...ping });
        }
        break;
      }

      case 'CHAT': {
        const rawText = parsed['text'];
        const playerId = parsed['playerId'];
        if (typeof rawText !== 'string' || playerId !== this.remotePlayerId) {
          return;
        }
        const text = sanitizeP2pChatText(rawText);
        if (text.length === 0) {
          return;
        }
        if (!this.allowRateLimited(this.chatTimestamps, this.remotePlayerId, P2P_MAX_CHATS_PER_WINDOW)) {
          return;
        }
        const ts = typeof parsed['ts'] === 'number' && Number.isFinite(parsed['ts']) ? parsed['ts'] : this.now();
        const chat: P2pChatMessage = {
          kind: 'CHAT',
          playerId: this.remotePlayerId,
          callsign: this.remoteCallsign,
          text,
          ts,
        };
        for (const handler of [...this.chatHandlers]) {
          handler({ ...chat });
        }
        break;
      }

      default:
        break;
    }
  }

  private allowRateLimited(
    buckets: Map<PlayerId, number[]>,
    playerId: PlayerId,
    maxPerWindow: number
  ): boolean {
    const current = this.now();
    const cutoff = current - P2P_RATE_LIMIT_WINDOW_MS;
    const list = buckets.get(playerId) ?? [];
    const pruned = list.filter((ts) => ts > cutoff);
    if (pruned.length >= maxPerWindow) {
      buckets.set(playerId, pruned);
      return false;
    }
    pruned.push(current);
    buckets.set(playerId, pruned);
    return true;
  }

  private emitPeerLost(event: PeerLostEvent): void {
    for (const handler of [...this.peerLostHandlers]) {
      handler(event);
    }
  }

  private setState(next: TransportConnectionState): void {
    if (this.state === next) {
      return;
    }
    this.state = next;
    for (const handler of [...this.stateChangeHandlers]) {
      handler(next);
    }
  }

  private ensureConnected(operation: string): void {
    if (this.state !== 'connected') {
      throw new Error(`Cannot call ${operation} while transport state is "${this.state}".`);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

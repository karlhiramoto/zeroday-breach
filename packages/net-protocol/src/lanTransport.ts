/**
 * Local LAN (Wi-Fi / Phone Hotspot mDNS + Length-Prefixed Socket) Transport for ZERO DAY BREACH.
 *
 * Architectural invariants:
 * - Zero cloud traffic (100% local Wi-Fi / Hotspot LAN).
 * - QR fallback (`zdb-lan://host:port?...`) when routers block mDNS multicast, strictly
 *   validating LAN/local hosts and ports `1024..65535`.
 * - Length-prefixed framing (`MAX_LAN_FRAME_BYTES = 32768`) with strict player/team slot
 *   and `validateFrameCommandOwnership` enforcement (dropping spoofed frames safely).
 */

import { sanitizeCallsign } from './identity.js';
import {
  matchesConfiguredSlot,
  MAX_LOCKSTEP_PLAYERS,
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

export const LAN_MDNS_SERVICE_TYPE = '_zdb._tcp' as const;
export const LAN_QR_SCHEME = 'zdb-lan://' as const;
export const LAN_DEFAULT_PORT = 41234;
export const LAN_MIN_PORT = 1024;
export const LAN_MAX_PORT = 65535;
export const MAX_LAN_FRAME_BYTES = 32_768;
export const LAN_DEFAULT_HELLO_TIMEOUT_MS = 10_000;

const VALID_PING_TYPES = new Set<P2pPingType>(['BREACH', 'DEFEND', 'HONEYPOT', 'VAULT']);
const LOCAL_HOSTNAME_REGEX = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.local$/i;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export interface LanPeerInfo {
  readonly id: string;
  readonly name: string;
  readonly host: string;
  readonly port: number;
  readonly playerCount: number;
  readonly maxPlayers: number;
}

export interface LanConnectionHandle {
  readonly connectionId: string;
  send(data: Uint8Array): void | Promise<void>;
  onData(handler: (chunk: Uint8Array) => void): Unsubscribe;
  onClose(handler: (reason?: string) => void): Unsubscribe;
  close(): void | Promise<void>;
}

export interface LanServerHandle {
  readonly port: number;
  stop(): Promise<void>;
}

/**
 * Injectable native bridge for Capacitor Zeroconf + TCP/WS socket plugins
 * and deterministic Node.js Vitest testing.
 */
export interface LanNativeBridge {
  advertiseService(info: LanPeerInfo): Promise<Unsubscribe>;
  discoverServices(
    serviceType: string,
    onFound: (peer: LanPeerInfo) => void,
    onLost?: (peerId: string) => void
  ): Promise<Unsubscribe>;
  startServer(
    port: number,
    onClientConnected: (conn: LanConnectionHandle) => void
  ): Promise<LanServerHandle>;
  connectClient(host: string, port: number): Promise<LanConnectionHandle>;
}

export interface LanTransportConfig {
  readonly role: 'host' | 'guest';
  readonly callsign: string;
  readonly bridge: LanNativeBridge;
  /** Host bind host/LAN IP for QR advertisement (default '127.0.0.1'). */
  readonly host?: string;
  /** Host listen port or Guest target port (default 41234, valid range 1024..65535). */
  readonly port?: number;
  /** Expected total players (2..4, default 2). */
  readonly expectedPlayers?: number;
  /** Optional room/service ID for mDNS advertisement. */
  readonly serviceId?: string;
  /** Idle socket timeout before receiving HELLO (default 10000ms). */
  readonly helloTimeoutMs?: number;
  readonly now?: () => number;
}

/**
 * Validates that `host` is a strict local/LAN IPv4, local IPv6, `localhost`, or `*.local` mDNS hostname.
 */
export function isValidLanHost(rawHost: string): boolean {
  const host = rawHost.trim();
  if (host.length === 0 || host.length > 253) {
    return false;
  }
  if (host.toLowerCase() === 'localhost') {
    return true;
  }
  if (LOCAL_HOSTNAME_REGEX.test(host)) {
    return true;
  }
  if (isPrivateOrLocalIpv4(host)) {
    return true;
  }
  if (isLocalIpv6(host)) {
    return true;
  }
  return false;
}

/**
 * Encodes a `LanPeerInfo` into a compact `zdb-lan://host:port?name=...` QR payload.
 * Throws if host, port, or player counts are invalid or non-LAN.
 */
export function encodeLanQrPayload(info: LanPeerInfo): string {
  const host = info.host.trim();
  if (!isValidLanHost(host)) {
    throw new Error(`Invalid or non-LAN host "${info.host}".`);
  }
  if (!Number.isInteger(info.port) || info.port < LAN_MIN_PORT || info.port > LAN_MAX_PORT) {
    throw new RangeError(
      `LAN port must be an integer in [${LAN_MIN_PORT}, ${LAN_MAX_PORT}] (received ${info.port}).`
    );
  }
  if (
    !Number.isInteger(info.maxPlayers) ||
    info.maxPlayers < 2 ||
    info.maxPlayers > MAX_LOCKSTEP_PLAYERS
  ) {
    throw new RangeError(
      `maxPlayers must be an integer in [2, ${MAX_LOCKSTEP_PLAYERS}] (received ${info.maxPlayers}).`
    );
  }
  if (
    !Number.isInteger(info.playerCount) ||
    info.playerCount < 1 ||
    info.playerCount > info.maxPlayers
  ) {
    throw new RangeError(
      `playerCount must be an integer in [1, ${info.maxPlayers}] (received ${info.playerCount}).`
    );
  }

  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const safeName = sanitizeCallsign(info.name);
  const safeId = sanitizeCallsign(info.id);
  const params = new URLSearchParams({
    id: safeId,
    name: safeName,
    players: String(info.playerCount),
    max: String(info.maxPlayers),
  });
  return `${LAN_QR_SCHEME}${formattedHost}:${info.port}?${params.toString()}`;
}

/**
 * Decodes and strictly validates a `zdb-lan://host:port?...` QR payload.
 * Returns `null` for any malformed, non-LAN, or out-of-range payload.
 */
export function decodeLanQrPayload(raw: string): LanPeerInfo | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed.startsWith(LAN_QR_SCHEME) || trimmed.length > 512) {
    return null;
  }

  const rest = trimmed.slice(LAN_QR_SCHEME.length);
  const queryIdx = rest.indexOf('?');
  const authority = queryIdx >= 0 ? rest.slice(0, queryIdx) : rest;
  const queryStr = queryIdx >= 0 ? rest.slice(queryIdx + 1) : '';

  // Reject path segments, credentials, or whitespace in authority
  if (/[\s/@\\]/.test(authority) || authority.length === 0) {
    return null;
  }

  let host: string;
  let portStr: string;
  if (authority.startsWith('[')) {
    const closeBracket = authority.indexOf(']');
    if (closeBracket < 2 || authority[closeBracket + 1] !== ':') {
      return null;
    }
    host = authority.slice(1, closeBracket);
    portStr = authority.slice(closeBracket + 2);
  } else {
    const colonIdx = authority.lastIndexOf(':');
    if (colonIdx <= 0) {
      return null;
    }
    host = authority.slice(0, colonIdx);
    portStr = authority.slice(colonIdx + 1);
  }

  if (!/^\d{4,5}$/.test(portStr)) {
    return null;
  }
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < LAN_MIN_PORT || port > LAN_MAX_PORT) {
    return null;
  }
  if (!isValidLanHost(host)) {
    return null;
  }

  const params = new URLSearchParams(queryStr);
  const rawName = params.get('name');
  const rawId = params.get('id');
  const rawPlayers = params.get('players');
  const rawMax = params.get('max');

  const maxPlayers = rawMax !== null ? Number(rawMax) : 2;
  const playerCount = rawPlayers !== null ? Number(rawPlayers) : 1;

  if (
    !Number.isInteger(maxPlayers) ||
    maxPlayers < 2 ||
    maxPlayers > MAX_LOCKSTEP_PLAYERS ||
    !Number.isInteger(playerCount) ||
    playerCount < 1 ||
    playerCount > maxPlayers
  ) {
    return null;
  }

  const name = rawName ? sanitizeCallsign(rawName) : 'LAN_HOST';
  const id = rawId ? sanitizeCallsign(rawId) : `lan_${port}`;

  return {
    id,
    name,
    host,
    port,
    playerCount,
    maxPlayers,
  };
}

/**
 * Encodes a byte payload with a 4-byte big-endian uint32 length prefix.
 */
export function encodeLanFrame(payload: Uint8Array): Uint8Array {
  if (payload.byteLength === 0 || payload.byteLength > MAX_LAN_FRAME_BYTES) {
    throw new RangeError(
      `LAN frame payload must be 1..${MAX_LAN_FRAME_BYTES} bytes (received ${payload.byteLength}).`
    );
  }
  const framed = new Uint8Array(4 + payload.byteLength);
  const view = new DataView(framed.buffer, framed.byteOffset, framed.byteLength);
  view.setUint32(0, payload.byteLength, false);
  framed.set(payload, 4);
  return framed;
}

/**
 * Incremental length-prefixed frame decoder with strict `MAX_LAN_FRAME_BYTES` cap.
 */
export class LanFrameDecoder {
  private buffer: Uint8Array = new Uint8Array(0);

  public push(chunk: Uint8Array): { frames: Uint8Array[]; overflow: boolean } {
    if (chunk.byteLength === 0) {
      return { frames: [], overflow: false };
    }
    if (this.buffer.byteLength + chunk.byteLength > (MAX_LAN_FRAME_BYTES + 4) * 2) {
      this.buffer = new Uint8Array(0);
      return { frames: [], overflow: true };
    }

    const merged = new Uint8Array(this.buffer.byteLength + chunk.byteLength);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.byteLength);
    this.buffer = merged;

    const frames: Uint8Array[] = [];
    let offset = 0;

    while (this.buffer.byteLength - offset >= 4) {
      const view = new DataView(this.buffer.buffer, this.buffer.byteOffset + offset, 4);
      const frameLen = view.getUint32(0, false);
      if (frameLen === 0 || frameLen > MAX_LAN_FRAME_BYTES) {
        this.buffer = new Uint8Array(0);
        return { frames, overflow: true };
      }
      if (this.buffer.byteLength - offset < 4 + frameLen) {
        break;
      }
      frames.push(this.buffer.slice(offset + 4, offset + 4 + frameLen));
      offset += 4 + frameLen;
    }

    if (offset > 0) {
      this.buffer = this.buffer.slice(offset);
    }

    return { frames, overflow: false };
  }

  public clear(): void {
    this.buffer = new Uint8Array(0);
  }
}

interface LanGuestEntry {
  readonly conn: LanConnectionHandle;
  readonly decoder: LanFrameDecoder;
  playerId: PlayerId;
  teamId: TeamId;
  callsign: string;
  welcomed: boolean;
  helloTimer: ReturnType<typeof setTimeout> | null;
  unsubData: Unsubscribe | null;
  unsubClose: Unsubscribe | null;
}

/**
 * Local LAN socket MatchTransport supporting 2..4 players (Host star topology + mDNS/QR discovery).
 */
export class LanSocketTransport<TCommand extends LockstepCommand = LockstepCommand>
  implements MatchTransport<TCommand>
{
  private readonly role: 'host' | 'guest';
  private readonly bridge: LanNativeBridge;
  private readonly hostAddr: string;
  private port: number;
  private readonly expectedPlayers: number;
  private readonly localCallsign: string;
  private readonly serviceId: string;
  private readonly helloTimeoutMs: number;
  private readonly now: () => number;

  private state: TransportConnectionState = 'idle';
  private localPlayerId: PlayerId = 0;
  private localTeamId: TeamId = 0;
  private players: TransportPlayerSlot[] = [];
  private configuredTeamByPlayerId = new Map<PlayerId, TeamId>();
  private closingIntentionally = false;
  private connectGeneration = 0;

  private serverHandle: LanServerHandle | null = null;
  private unsubAdvertise: Unsubscribe | null = null;
  private guestConn: LanConnectionHandle | null = null;
  private guestDecoder: LanFrameDecoder | null = null;
  private guestUnsubData: Unsubscribe | null = null;
  private guestUnsubClose: Unsubscribe | null = null;
  private readonly hostClients = new Map<string, LanGuestEntry>();

  private connectResolve: (() => void) | null = null;
  private connectReject: ((err: Error) => void) | null = null;

  private readonly commandHandlers = new Set<CommandHandler<TCommand>>();
  private readonly stateHashHandlers = new Set<StateHashHandler>();
  private readonly pingHandlers = new Set<P2pPingHandler>();
  private readonly chatHandlers = new Set<P2pChatHandler>();
  private readonly peerLostHandlers = new Set<PeerLostHandler>();
  private readonly stateChangeHandlers = new Set<StateChangeHandler>();

  private readonly pingTimestamps = new Map<PlayerId, number[]>();
  private readonly chatTimestamps = new Map<PlayerId, number[]>();

  public constructor(config: LanTransportConfig) {
    const port = config.port ?? LAN_DEFAULT_PORT;
    if (!Number.isInteger(port) || port < LAN_MIN_PORT || port > LAN_MAX_PORT) {
      throw new RangeError(
        `LAN port must be an integer in [${LAN_MIN_PORT}, ${LAN_MAX_PORT}] (received ${port}).`
      );
    }
    const hostAddr = (config.host ?? '127.0.0.1').trim();
    if (!isValidLanHost(hostAddr)) {
      throw new Error(`Invalid or non-LAN host "${hostAddr}".`);
    }
    const expectedPlayers = config.expectedPlayers ?? 2;
    if (!Number.isInteger(expectedPlayers) || expectedPlayers < 2 || expectedPlayers > MAX_LOCKSTEP_PLAYERS) {
      throw new RangeError(
        `expectedPlayers must be an integer between 2 and ${MAX_LOCKSTEP_PLAYERS} (received ${expectedPlayers}).`
      );
    }

    const helloTimeoutMs = config.helloTimeoutMs ?? LAN_DEFAULT_HELLO_TIMEOUT_MS;
    if (!Number.isFinite(helloTimeoutMs) || helloTimeoutMs <= 0) {
      throw new RangeError(
        `helloTimeoutMs must be a positive finite number (received ${helloTimeoutMs}).`
      );
    }

    this.role = config.role;
    this.bridge = config.bridge;
    this.hostAddr = hostAddr;
    this.port = port;
    this.expectedPlayers = expectedPlayers;
    this.localCallsign = sanitizeCallsign(config.callsign);
    this.serviceId = sanitizeCallsign(config.serviceId ?? `zdb_${port}`);
    this.helloTimeoutMs = helloTimeoutMs;
    this.now = config.now ?? (() => Date.now());
  }

  public async connect(session?: TransportSessionConfig): Promise<void> {
    if (this.state === 'connected') {
      return;
    }
    if (this.state === 'connecting') {
      throw new Error('LanSocketTransport.connect() is already in progress.');
    }

    const configuredTeams = new Map<PlayerId, TeamId>();
    if (session) {
      validatePlayerSlots(session.players);
      validateLocalSlot(session.localPlayerId, session.localTeamId, session.players);
      for (const slot of session.players) {
        configuredTeams.set(slot.playerId, slot.teamId);
      }
    }

    const gen = ++this.connectGeneration;
    this.closingIntentionally = false;
    this.setState('connecting');
    this.players = [];
    this.configuredTeamByPlayerId = configuredTeams;
    this.pingTimestamps.clear();
    this.chatTimestamps.clear();

    if (this.role === 'host') {
      return this.connectAsHost(gen);
    }
    return this.connectAsGuest(gen);
  }

  public sendCommands(tick: number, commands: readonly TCommand[]): void {
    this.ensureConnected('sendCommands');
    if (!Number.isInteger(tick) || tick < 0) {
      throw new RangeError(`tick must be a non-negative integer (received ${tick}).`);
    }
    validateFrameCommandOwnership(this.localPlayerId, commands);

    const payload = encodeJsonFrame({
      kind: 'COMMANDS',
      tick,
      playerId: this.localPlayerId,
      teamId: this.localTeamId,
      commands: structuredClone(commands),
    });
    this.sendRawBytes(payload);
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

    const payload = encodeJsonFrame({
      kind: 'HASH',
      tick,
      playerId: this.localPlayerId,
      teamId: this.localTeamId,
      hash: hash >>> 0,
    });
    this.sendRawBytes(payload);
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

    const payload = encodeJsonFrame({
      kind: 'PING',
      tick,
      playerId: this.localPlayerId,
      teamId: this.localTeamId,
      pingType,
      x,
      y,
    });
    this.sendRawBytes(payload);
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

    const payload = encodeJsonFrame({
      kind: 'CHAT',
      playerId: this.localPlayerId,
      callsign: this.localCallsign,
      text,
      ts: this.now(),
    });
    this.sendRawBytes(payload);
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

    this.unsubAdvertise?.();
    this.unsubAdvertise = null;

    if (this.serverHandle) {
      try {
        await this.serverHandle.stop();
      } catch {
        // ignore stop errors
      }
      this.serverHandle = null;
    }

    for (const entry of this.hostClients.values()) {
      this.teardownHostClient(entry);
    }
    this.hostClients.clear();

    if (this.guestConn) {
      this.guestUnsubData?.();
      this.guestUnsubClose?.();
      this.guestUnsubData = null;
      this.guestUnsubClose = null;
      this.guestDecoder?.clear();
      this.guestDecoder = null;
      try {
        await this.guestConn.close();
      } catch {
        // ignore
      }
      this.guestConn = null;
    }

    this.setState('disconnected');
    const reject = this.connectReject;
    this.connectResolve = null;
    this.connectReject = null;
    if (reject) {
      reject(new Error('LanSocketTransport disconnected before connection completed.'));
    }
  }

  public getKind(): TransportKind {
    return 'lan';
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

  public getQrPayload(): string {
    return encodeLanQrPayload({
      id: this.serviceId,
      name: this.localCallsign,
      host: this.hostAddr,
      port: this.port,
      playerCount: Math.max(1, this.players.length),
      maxPlayers: this.expectedPlayers,
    });
  }

  private async connectAsHost(gen: number): Promise<void> {
    this.localPlayerId = 0;
    this.localTeamId = this.configuredTeamByPlayerId.get(0) ?? 0;
    this.players = [{ playerId: 0, teamId: this.localTeamId, callsign: this.localCallsign }];

    return new Promise<void>((resolve, reject) => {
      this.connectResolve = resolve;
      this.connectReject = reject;

      void (async () => {
        let localServer: LanServerHandle | null = null;
        try {
          localServer = await this.bridge.startServer(this.port, (conn) => {
            if (this.connectGeneration !== gen || this.closingIntentionally) {
              safeClose(conn);
              return;
            }
            this.handleIncomingGuestConnection(conn, gen);
          });
          if (this.connectGeneration !== gen) {
            await localServer.stop().catch(() => {});
            localServer = null;
            return;
          }
          this.serverHandle = localServer;
          this.port = localServer.port;

          const unsubAdv = await this.bridge.advertiseService({
            id: this.serviceId,
            name: this.localCallsign,
            host: this.hostAddr,
            port: this.port,
            playerCount: 1,
            maxPlayers: this.expectedPlayers,
          });
          if (this.connectGeneration !== gen) {
            unsubAdv();
            if (this.serverHandle === localServer) {
              this.serverHandle = null;
            }
            await localServer.stop().catch(() => {});
            localServer = null;
            return;
          }
          this.unsubAdvertise = unsubAdv;
        } catch (err) {
          if (localServer) {
            if (this.serverHandle === localServer) {
              this.serverHandle = null;
            }
            await localServer.stop().catch(() => {});
            localServer = null;
          }
          if (this.connectGeneration === gen) {
            this.setState('error');
            const rej = this.connectReject;
            this.connectResolve = null;
            this.connectReject = null;
            rej?.(err instanceof Error ? err : new Error(String(err)));
          }
        }
      })();
    });
  }

  private handleIncomingGuestConnection(conn: LanConnectionHandle, gen: number): void {
    if (this.hostClients.size >= this.expectedPlayers - 1) {
      safeClose(conn);
      return;
    }

    const assignedPlayerId = this.allocateNextPlayerId();
    if (assignedPlayerId === null) {
      safeClose(conn);
      return;
    }
    const assignedTeamId =
      this.configuredTeamByPlayerId.get(assignedPlayerId) ?? (assignedPlayerId % 2);

    const entry: LanGuestEntry = {
      conn,
      decoder: new LanFrameDecoder(),
      playerId: assignedPlayerId,
      teamId: assignedTeamId,
      callsign: `LAN_P${assignedPlayerId}`,
      welcomed: false,
      helloTimer: null,
      unsubData: null,
      unsubClose: null,
    };
    this.hostClients.set(conn.connectionId, entry);

    entry.helloTimer = setTimeout(() => {
      entry.helloTimer = null;
      if (!entry.welcomed && this.hostClients.get(conn.connectionId) === entry) {
        this.teardownHostClient(entry);
        this.hostClients.delete(conn.connectionId);
      }
    }, this.helloTimeoutMs);

    entry.unsubData = conn.onData((chunk) => {
      if (this.connectGeneration !== gen || this.closingIntentionally) {
        return;
      }
      const { frames, overflow } = entry.decoder.push(chunk);
      if (overflow) {
        safeClose(conn);
        return;
      }
      for (const frameBytes of frames) {
        this.handleHostReceivedFrame(entry, frameBytes);
      }
    });

    entry.unsubClose = conn.onClose((reason) => {
      if (this.connectGeneration !== gen) {
        return;
      }
      this.clearHelloTimer(entry);
      entry.unsubData?.();
      entry.unsubClose?.();
      entry.decoder.clear();
      this.hostClients.delete(conn.connectionId);
      if (this.state === 'connected' && !this.closingIntentionally) {
        this.handleHostPeerLoss(entry, reason ?? 'lan-peer-closed');
      } else {
        this.players = this.players.filter((p) => p.playerId !== entry.playerId);
      }
    });
  }

  private handleHostReceivedFrame(entry: LanGuestEntry, frameBytes: Uint8Array): void {
    const parsed = decodeJsonFrame(frameBytes);
    if (!parsed || typeof parsed['kind'] !== 'string') {
      return;
    }

    if (parsed['kind'] === 'HELLO' && !entry.welcomed) {
      this.clearHelloTimer(entry);
      entry.callsign =
        typeof parsed['callsign'] === 'string'
          ? sanitizeCallsign(parsed['callsign'])
          : entry.callsign;
      entry.welcomed = true;
      this.upsertPlayerSlot({
        playerId: entry.playerId,
        teamId: entry.teamId,
        callsign: entry.callsign,
      });

      const welcomeBytes = encodeJsonFrame({
        kind: 'WELCOME',
        playerId: entry.playerId,
        teamId: entry.teamId,
        players: this.players,
      });
      this.safeSendToGuest(entry, welcomeBytes);

      // Broadcast updated roster to all already-welcomed peers and check readiness
      if (this.players.length >= this.expectedPlayers) {
        const readyBytes = encodeJsonFrame({
          kind: 'ROSTER_READY',
          players: this.players,
        });
        for (const client of this.hostClients.values()) {
          if (client.welcomed) {
            this.safeSendToGuest(client, readyBytes);
          }
        }
        this.unsubAdvertise?.();
        this.unsubAdvertise = null;
        this.setState('connected');
        const resolve = this.connectResolve;
        this.connectResolve = null;
        this.connectReject = null;
        resolve?.();
      }
      return;
    }

    if (!entry.welcomed) {
      return;
    }

    // Validate & dispatch locally on Host, then relay to other LAN guests in 3P/4P matches
    const valid = this.handleValidatedGameplayMessage(entry.playerId, entry.teamId, entry.callsign, parsed);
    if (valid && this.hostClients.size > 1) {
      const reEncoded = encodeLanFrame(frameBytes);
      for (const other of this.hostClients.values()) {
        if (other !== entry && other.welcomed) {
          this.safeSendToGuest(other, reEncoded);
        }
      }
    }
  }

  private async connectAsGuest(gen: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.connectResolve = resolve;
      this.connectReject = reject;

      void (async () => {
        let localConn: LanConnectionHandle | null = null;
        try {
          localConn = await this.bridge.connectClient(this.hostAddr, this.port);
          if (this.connectGeneration !== gen) {
            safeClose(localConn);
            localConn = null;
            return;
          }
          const conn = localConn;
          const decoder = new LanFrameDecoder();
          this.guestConn = conn;
          this.guestDecoder = decoder;

          this.guestUnsubData = conn.onData((chunk) => {
            if (this.connectGeneration !== gen || this.closingIntentionally) {
              return;
            }
            const { frames, overflow } = decoder.push(chunk);
            if (overflow) {
              safeClose(conn);
              return;
            }
            for (const frameBytes of frames) {
              this.handleGuestReceivedFrame(frameBytes);
            }
          });

          this.guestUnsubClose = conn.onClose((reason) => {
            if (this.connectGeneration !== gen) {
              return;
            }
            if (this.state === 'connecting') {
              this.teardownGuestConnection(conn);
              this.setState('error');
              const rej = this.connectReject;
              this.connectResolve = null;
              this.connectReject = null;
              rej?.(new Error(reason ?? 'LAN connection closed before handshake completed.'));
            } else if (this.state === 'connected' && !this.closingIntentionally) {
              this.closingIntentionally = true;
              this.teardownGuestConnection(conn);
              this.setState('disconnected');
              this.emitPeerLost({
                peerId: conn.connectionId,
                playerId: 0,
                teamId: 0,
                reason: reason ?? 'lan-host-closed',
              });
            }
          });

          const helloBytes = encodeJsonFrame({
            kind: 'HELLO',
            callsign: this.localCallsign,
          });
          await conn.send(helloBytes);
        } catch (err) {
          if (localConn) {
            this.teardownGuestConnection(localConn);
            localConn = null;
          }
          if (this.connectGeneration === gen) {
            this.setState('error');
            const rej = this.connectReject;
            this.connectResolve = null;
            this.connectReject = null;
            rej?.(err instanceof Error ? err : new Error(String(err)));
          }
        }
      })();
    });
  }

  private handleGuestReceivedFrame(frameBytes: Uint8Array): void {
    const parsed = decodeJsonFrame(frameBytes);
    if (!parsed || typeof parsed['kind'] !== 'string') {
      return;
    }

    if (parsed['kind'] === 'WELCOME') {
      const pid = parsed['playerId'];
      const tid = parsed['teamId'];
      if (
        typeof pid === 'number' &&
        Number.isInteger(pid) &&
        pid >= 0 &&
        pid < MAX_LOCKSTEP_PLAYERS &&
        typeof tid === 'number' &&
        Number.isInteger(tid) &&
        tid >= 0 &&
        tid < MAX_LOCKSTEP_PLAYERS
      ) {
        this.localPlayerId = pid;
        this.localTeamId = tid;
        this.applyRosterUpdate(parsed['players']);
      }
      return;
    }

    if (parsed['kind'] === 'ROSTER_READY') {
      this.applyRosterUpdate(parsed['players']);
      if (this.state === 'connecting') {
        this.setState('connected');
        const resolve = this.connectResolve;
        this.connectResolve = null;
        this.connectReject = null;
        resolve?.();
      }
      return;
    }

    const senderPlayerId = parsed['playerId'];
    if (typeof senderPlayerId !== 'number') {
      return;
    }
    const slot = this.players.find((p) => p.playerId === senderPlayerId);
    if (!slot || slot.playerId === this.localPlayerId) {
      return;
    }
    this.handleValidatedGameplayMessage(
      slot.playerId,
      slot.teamId,
      slot.callsign ?? `LAN_P${slot.playerId}`,
      parsed
    );
  }

  private handleValidatedGameplayMessage(
    expectedPlayerId: PlayerId,
    expectedTeamId: TeamId,
    authoritativeCallsign: string,
    parsed: Record<string, unknown>
  ): boolean {
    if (!matchesConfiguredSlot(expectedPlayerId, expectedTeamId, this.players)) {
      return false;
    }

    switch (parsed['kind']) {
      case 'COMMANDS': {
        const tick = parsed['tick'];
        const playerId = parsed['playerId'];
        const teamId = parsed['teamId'];
        const commands = parsed['commands'];
        if (
          typeof tick !== 'number' ||
          !Number.isInteger(tick) ||
          tick < 0 ||
          playerId !== expectedPlayerId ||
          teamId !== expectedTeamId ||
          !Array.isArray(commands)
        ) {
          return false;
        }
        for (const cmd of commands) {
          if (
            !isRecord(cmd) ||
            typeof cmd['type'] !== 'string' ||
            cmd['playerId'] !== expectedPlayerId
          ) {
            return false;
          }
        }
        const typedCommands = commands as TCommand[];
        try {
          validateFrameCommandOwnership(expectedPlayerId, typedCommands);
        } catch {
          return false;
        }
        const frame: CommandFrame<TCommand> = {
          tick,
          playerId: expectedPlayerId,
          teamId: expectedTeamId,
          commands: typedCommands,
        };
        for (const handler of [...this.commandHandlers]) {
          handler(structuredClone(frame));
        }
        return true;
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
          playerId !== expectedPlayerId ||
          teamId !== expectedTeamId ||
          typeof hash !== 'number' ||
          !Number.isInteger(hash)
        ) {
          return false;
        }
        const frame: StateHashFrame = {
          tick,
          playerId: expectedPlayerId,
          teamId: expectedTeamId,
          hash: hash >>> 0,
        };
        for (const handler of [...this.stateHashHandlers]) {
          handler({ ...frame });
        }
        return true;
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
          playerId !== expectedPlayerId ||
          teamId !== expectedTeamId ||
          typeof pingType !== 'string' ||
          !VALID_PING_TYPES.has(pingType as P2pPingType) ||
          typeof x !== 'number' ||
          !Number.isFinite(x) ||
          typeof y !== 'number' ||
          !Number.isFinite(y)
        ) {
          return false;
        }
        if (!this.allowRateLimited(this.pingTimestamps, expectedPlayerId, P2P_MAX_PINGS_PER_WINDOW)) {
          return false;
        }
        const ping: P2pPingMessage = {
          kind: 'PING',
          tick,
          playerId: expectedPlayerId,
          teamId: expectedTeamId,
          pingType: pingType as P2pPingType,
          x,
          y,
        };
        for (const handler of [...this.pingHandlers]) {
          handler({ ...ping });
        }
        return true;
      }

      case 'CHAT': {
        const rawText = parsed['text'];
        const playerId = parsed['playerId'];
        if (typeof rawText !== 'string' || playerId !== expectedPlayerId) {
          return false;
        }
        const text = sanitizeP2pChatText(rawText);
        if (text.length === 0) {
          return false;
        }
        if (!this.allowRateLimited(this.chatTimestamps, expectedPlayerId, P2P_MAX_CHATS_PER_WINDOW)) {
          return false;
        }
        const ts = typeof parsed['ts'] === 'number' && Number.isFinite(parsed['ts']) ? parsed['ts'] : this.now();
        const chat: P2pChatMessage = {
          kind: 'CHAT',
          playerId: expectedPlayerId,
          callsign: authoritativeCallsign,
          text,
          ts,
        };
        for (const handler of [...this.chatHandlers]) {
          handler({ ...chat });
        }
        return true;
      }

      default:
        return false;
    }
  }

  private sendRawBytes(framedBytes: Uint8Array): void {
    if (this.role === 'host') {
      for (const client of [...this.hostClients.values()]) {
        if (client.welcomed) {
          this.safeSendToGuest(client, framedBytes);
        }
      }
    } else if (this.guestConn) {
      const conn = this.guestConn;
      const onError = () => {
        if (this.state === 'connected' && !this.closingIntentionally && this.guestConn === conn) {
          this.closingIntentionally = true;
          this.setState('error');
          safeClose(conn);
          this.emitPeerLost({
            peerId: conn.connectionId,
            playerId: 0,
            teamId: 0,
            reason: 'lan-send-failed',
          });
        }
      };
      try {
        const res = conn.send(framedBytes);
        if (res && typeof res.catch === 'function') {
          res.catch(onError);
        }
      } catch {
        onError();
      }
    }
  }

  private safeSendToGuest(entry: LanGuestEntry, bytes: Uint8Array): void {
    const onError = () => {
      if (this.state === 'connected' && !this.closingIntentionally) {
        this.handleHostPeerLoss(entry, 'lan-send-failed');
      }
    };
    try {
      const res = entry.conn.send(bytes);
      if (res && typeof res.catch === 'function') {
        res.catch(onError);
      }
    } catch {
      onError();
    }
  }

  private handleHostPeerLoss(entry: LanGuestEntry, reason: string): void {
    if (this.state !== 'connected' || this.closingIntentionally) {
      return;
    }
    this.closingIntentionally = true;
    this.setState(reason === 'lan-send-failed' ? 'error' : 'disconnected');

    // Close all remaining guest connections and stop the LAN server so no peer hangs in lockstep
    for (const remaining of [...this.hostClients.values()]) {
      this.teardownHostClient(remaining);
    }
    this.hostClients.clear();

    if (this.serverHandle) {
      const srv = this.serverHandle;
      this.serverHandle = null;
      void srv.stop().catch(() => {});
    }

    this.emitPeerLost({
      peerId: entry.conn.connectionId,
      playerId: entry.playerId,
      teamId: entry.teamId,
      reason,
    });
  }

  private teardownHostClient(entry: LanGuestEntry): void {
    this.clearHelloTimer(entry);
    entry.unsubData?.();
    entry.unsubClose?.();
    entry.unsubData = null;
    entry.unsubClose = null;
    entry.decoder.clear();
    safeClose(entry.conn);
  }

  private teardownGuestConnection(conn: LanConnectionHandle): void {
    if (this.guestConn === conn) {
      this.guestUnsubData?.();
      this.guestUnsubClose?.();
      this.guestUnsubData = null;
      this.guestUnsubClose = null;
      this.guestDecoder?.clear();
      this.guestDecoder = null;
      this.guestConn = null;
    }
    safeClose(conn);
  }

  private clearHelloTimer(entry: LanGuestEntry): void {
    if (entry.helloTimer !== null) {
      clearTimeout(entry.helloTimer);
      entry.helloTimer = null;
    }
  }

  private allocateNextPlayerId(): PlayerId | null {
    for (let pid = 1; pid < this.expectedPlayers; pid++) {
      const inRoster = this.players.some((p) => p.playerId === pid);
      let inPendingClients = false;
      for (const client of this.hostClients.values()) {
        if (client.playerId === pid) {
          inPendingClients = true;
          break;
        }
      }
      if (!inRoster && !inPendingClients) {
        return pid;
      }
    }
    return null;
  }

  private applyRosterUpdate(rawPlayers: unknown): void {
    if (!Array.isArray(rawPlayers)) {
      return;
    }
    const next: TransportPlayerSlot[] = [];
    const seen = new Set<PlayerId>();
    for (const item of rawPlayers) {
      if (!isRecord(item)) {
        continue;
      }
      const pid = item['playerId'];
      const tid = item['teamId'];
      if (
        typeof pid !== 'number' ||
        !Number.isInteger(pid) ||
        pid < 0 ||
        pid >= MAX_LOCKSTEP_PLAYERS ||
        typeof tid !== 'number' ||
        !Number.isInteger(tid) ||
        tid < 0 ||
        tid >= MAX_LOCKSTEP_PLAYERS ||
        seen.has(pid)
      ) {
        continue;
      }
      seen.add(pid);
      next.push({
        playerId: pid,
        teamId: tid,
        callsign: typeof item['callsign'] === 'string' ? sanitizeCallsign(item['callsign']) : `LAN_P${pid}`,
      });
    }
    if (next.length > 0) {
      next.sort((a, b) => a.playerId - b.playerId);
      this.players = next;
    }
  }

  private upsertPlayerSlot(slot: TransportPlayerSlot): void {
    const idx = this.players.findIndex((p) => p.playerId === slot.playerId);
    if (idx >= 0) {
      this.players[idx] = slot;
    } else {
      this.players.push(slot);
      this.players.sort((a, b) => a.playerId - b.playerId);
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

function safeClose(conn: LanConnectionHandle): void {
  try {
    const res = conn.close();
    if (res && typeof res.catch === 'function') {
      res.catch(() => {
        // ignore close errors
      });
    }
  } catch {
    // ignore close errors
  }
}

function encodeJsonFrame(obj: Record<string, unknown>): Uint8Array {
  return encodeLanFrame(textEncoder.encode(JSON.stringify(obj)));
}

function decodeJsonFrame(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const text = textDecoder.decode(bytes);
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isPrivateOrLocalIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) {
    return false;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || (part.length > 1 && part.startsWith('0'))) {
      return false;
    }
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) {
      return false;
    }
    octets.push(n);
  }
  const [a, b] = octets;
  if (a === undefined || b === undefined) {
    return false;
  }
  // 10.0.0.0/8, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16
  return (
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function isLocalIpv6(host: string): boolean {
  const unbracketed =
    host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const lower = unbracketed.toLowerCase();
  if (!lower.includes(':') || !/^[0-9a-f:]+$/.test(lower)) {
    return false;
  }
  if (lower === '::1') {
    return true;
  }
  // Link-local fe80::/10 or Unique Local fc00::/7 (fc.. / fd..)
  return (
    lower.startsWith('fe80:') ||
    lower.startsWith('fc') ||
    lower.startsWith('fd')
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

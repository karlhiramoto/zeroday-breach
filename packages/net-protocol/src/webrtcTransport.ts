/**
 * Pure STUN-Only WebRTC DataChannel Transport (`WebRtcStunTransport`) for ZERO DAY BREACH.
 *
 * Architectural invariants:
 * - Strictly ZERO server gameplay relay (no TURN servers, no WebSocket/HTTP gameplay relay).
 * - Uses strictly `CLOUDFLARE_FREE_ICE_CONFIG` (`stun:stun.cloudflare.com:3478`), validated via `assertZeroRelayIceConfig`.
 * - Signaling WebSocket is used ONLY for SDP/ICE handshake and is CLOSED IMMEDIATELY the instant
 *   all required peer RTCDataChannels reach `'open'` (`signalingClosedAfterP2p === true`).
 * - 8-second strict-NAT ICE timeout (or `iceConnectionState === 'failed'`) closes signaling WS cleanly,
 *   sets state to `'error'`, and surfaces `STRICT_NAT_DIAGNOSTIC`.
 */

import { sanitizeCallsign } from './identity.js';
import {
  assertZeroRelayIceConfig,
  CLOUDFLARE_FREE_ICE_CONFIG,
  matchesConfiguredSlot,
  MAX_LOCKSTEP_PLAYERS,
  STRICT_NAT_DIAGNOSTIC,
  validateFrameCommandOwnership,
  WEBRTC_ICE_TIMEOUT_MS,
  type CommandFrame,
  type CommandHandler,
  type LockstepCommand,
  type MatchTransport,
  type PlayerId,
  type PureStunIceConfig,
  type StateHashFrame,
  type StateHashHandler,
  type StrictNatDiagnostic,
  type TeamId,
  type TransportConnectionState,
  type TransportKind,
  type TransportPlayerSlot,
  type TransportSessionConfig,
  type Unsubscribe,
} from './transport.js';

export const WEBRTC_DATA_CHANNEL_LABEL = 'zdb-lockstep' as const;
export const MAX_P2P_CHAT_LENGTH = 160;
export const MAX_DATACHANNEL_MESSAGE_BYTES = 65_536;
export const P2P_RATE_LIMIT_WINDOW_MS = 5_000;
export const P2P_MAX_PINGS_PER_WINDOW = 6;
export const P2P_MAX_CHATS_PER_WINDOW = 5;

const VALID_PING_TYPES = new Set<P2pPingType>(['BREACH', 'DEFEND', 'HONEYPOT', 'VAULT']);

export type P2pPingType = 'BREACH' | 'DEFEND' | 'HONEYPOT' | 'VAULT';

export interface P2pPingMessage {
  readonly kind: 'PING';
  readonly tick: number;
  readonly playerId: PlayerId;
  readonly teamId: TeamId;
  readonly pingType: P2pPingType;
  readonly x: number;
  readonly y: number;
}

export interface P2pChatMessage {
  readonly kind: 'CHAT';
  readonly playerId: PlayerId;
  readonly callsign: string;
  readonly text: string;
  readonly ts: number;
}

export type P2pPingHandler = (msg: P2pPingMessage) => void;
export type P2pChatHandler = (msg: P2pChatMessage) => void;
export type DiagnosticHandler = (diagnostic: StrictNatDiagnostic) => void;
export interface PeerLostEvent {
  readonly peerId: string;
  readonly playerId: PlayerId;
  readonly teamId: TeamId;
  readonly reason: string;
}
export type PeerLostHandler = (event: PeerLostEvent) => void;
export type StateChangeHandler = (state: TransportConnectionState) => void;

export type SignalingState =
  | 'idle'
  | 'connecting'
  | 'signaling'
  | 'closed-after-p2p'
  | 'closed'
  | 'error';

export interface RtcSessionDescriptionLike {
  readonly type: string;
  readonly sdp?: string;
}

export interface RtcIceCandidateLike {
  readonly candidate?: string;
  readonly sdpMid?: string | null;
  readonly sdpMLineIndex?: number | null;
}

export interface RtcDataChannelLike {
  readonly label: string;
  readonly readyState: string;
  onopen: ((ev?: unknown) => void) | null;
  onclose: ((ev?: unknown) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface RtcPeerConnectionLike {
  readonly iceConnectionState: string;
  readonly remoteDescription: RtcSessionDescriptionLike | null;
  onicecandidate: ((ev: { candidate: RtcIceCandidateLike | null }) => void) | null;
  oniceconnectionstatechange: ((ev?: unknown) => void) | null;
  ondatachannel: ((ev: { channel: RtcDataChannelLike }) => void) | null;
  createDataChannel(label: string, init?: { ordered?: boolean }): RtcDataChannelLike;
  createOffer(): Promise<RtcSessionDescriptionLike>;
  createAnswer(): Promise<RtcSessionDescriptionLike>;
  setLocalDescription(desc: RtcSessionDescriptionLike): Promise<void>;
  setRemoteDescription(desc: RtcSessionDescriptionLike): Promise<void>;
  addIceCandidate(candidate: RtcIceCandidateLike): Promise<void>;
  close(): void;
}

export interface SignalingWebSocketLike {
  readonly readyState: number;
  onopen: ((ev?: unknown) => void) | null;
  onclose: ((ev?: unknown) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type PeerConnectionFactory = (config: PureStunIceConfig) => RtcPeerConnectionLike;
export type WebSocketFactory = (url: string) => SignalingWebSocketLike;

export interface SignalingConfig {
  readonly signalingUrl: string;
  readonly roomCode?: string;
  readonly callsign: string;
  readonly iceTimeoutMs?: number;
  /** Total players expected in this P2P session (default 2, max 4). */
  readonly expectedPlayers?: number;
  /** Injectable factories for deterministic Node.js unit testing. */
  readonly createPeerConnection?: PeerConnectionFactory;
  readonly createWebSocket?: WebSocketFactory;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

export class StrictNatError extends Error {
  public readonly diagnostic: StrictNatDiagnostic;

  public constructor(diagnostic: StrictNatDiagnostic = STRICT_NAT_DIAGNOSTIC) {
    super(`${diagnostic.title}: ${diagnostic.summary}`);
    this.name = 'StrictNatError';
    this.diagnostic = diagnostic;
  }
}

interface RemotePeerEntry {
  readonly peerId: string;
  readonly playerId: PlayerId;
  readonly teamId: TeamId;
  readonly callsign: string;
  readonly isHost: boolean;
  pc: RtcPeerConnectionLike;
  dc: RtcDataChannelLike | null;
  dcOpen: boolean;
  remoteDescSet: boolean;
  pendingCandidates: RtcIceCandidateLike[];
  iceTimer: ReturnType<typeof setTimeout> | null;
}

interface WireCommandPacket<TCommand extends LockstepCommand> {
  readonly kind: 'COMMANDS';
  readonly tick: number;
  readonly playerId: PlayerId;
  readonly teamId: TeamId;
  readonly commands: readonly TCommand[];
}

interface WireHashPacket {
  readonly kind: 'HASH';
  readonly tick: number;
  readonly playerId: PlayerId;
  readonly teamId: TeamId;
  readonly hash: number;
}

/**
 * Sanitizes P2P chat text: strips ASCII control characters, trims, and clamps to <= 160 chars.
 */
export function sanitizeP2pChatText(raw: string): string {
  // Strip C0 controls (0x00..0x1F) and DEL (0x7F)
  let cleaned = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      cleaned += raw[i]!;
    }
  }
  return cleaned.trim().slice(0, MAX_P2P_CHAT_LENGTH);
}

/**
 * Pure STUN-Only WebRTC DataChannel MatchTransport.
 * Connects via Cloudflare Worker + SQLite Durable Object signaling ONLY for the SDP/ICE handshake,
 * then closes the signaling WebSocket immediately once direct P2P DataChannels open.
 */
export class WebRtcStunTransport<TCommand extends LockstepCommand = LockstepCommand>
  implements MatchTransport<TCommand>
{
  private readonly config: SignalingConfig;
  private readonly iceTimeoutMs: number;
  private readonly expectedPlayers: number;
  private readonly localCallsign: string;
  private readonly now: () => number;
  private readonly createPeerConnection: PeerConnectionFactory;
  private readonly createWebSocket: WebSocketFactory;
  private readonly fetchImpl: typeof fetch;

  private state: TransportConnectionState = 'idle';
  private signalingState: SignalingState = 'idle';
  private signalingClosedAfterP2p = false;
  private roomCode: string | null;
  private diagnostic: StrictNatDiagnostic | null = null;

  private localPeerId: string | null = null;
  private localPlayerId: PlayerId = 0;
  private localTeamId: TeamId = 0;
  private isHost = false;
  private players: TransportPlayerSlot[] = [];

  private signalingWs: SignalingWebSocketLike | null = null;
  private signalingQueue: Promise<void> = Promise.resolve();
  private connectGeneration = 0;
  private closingIntentionally = false;
  private readonly peers = new Map<string, RemotePeerEntry>();

  private connectResolve: (() => void) | null = null;
  private connectReject: ((err: Error) => void) | null = null;

  private readonly commandHandlers = new Set<CommandHandler<TCommand>>();
  private readonly stateHashHandlers = new Set<StateHashHandler>();
  private readonly pingHandlers = new Set<P2pPingHandler>();
  private readonly chatHandlers = new Set<P2pChatHandler>();
  private readonly diagnosticHandlers = new Set<DiagnosticHandler>();
  private readonly peerLostHandlers = new Set<PeerLostHandler>();
  private readonly stateChangeHandlers = new Set<StateChangeHandler>();

  private readonly pingTimestamps = new Map<PlayerId, number[]>();
  private readonly chatTimestamps = new Map<PlayerId, number[]>();

  public constructor(config: SignalingConfig) {
    assertZeroRelayIceConfig(CLOUDFLARE_FREE_ICE_CONFIG);

    const expectedPlayers = config.expectedPlayers ?? 2;
    if (!Number.isInteger(expectedPlayers) || expectedPlayers < 2 || expectedPlayers > MAX_LOCKSTEP_PLAYERS) {
      throw new RangeError(
        `expectedPlayers must be an integer between 2 and ${MAX_LOCKSTEP_PLAYERS} (received ${expectedPlayers}).`
      );
    }

    const iceTimeoutMs = config.iceTimeoutMs ?? WEBRTC_ICE_TIMEOUT_MS;
    if (!Number.isFinite(iceTimeoutMs) || iceTimeoutMs <= 0) {
      throw new RangeError(`iceTimeoutMs must be a positive finite number (received ${iceTimeoutMs}).`);
    }

    this.config = config;
    this.iceTimeoutMs = iceTimeoutMs;
    this.expectedPlayers = expectedPlayers;
    this.localCallsign = sanitizeCallsign(config.callsign);
    this.roomCode = config.roomCode ? normalizeRoomCode(config.roomCode) : null;
    this.now = config.now ?? (() => Date.now());
    this.createPeerConnection = config.createPeerConnection ?? defaultCreatePeerConnection;
    this.createWebSocket = config.createWebSocket ?? defaultCreateWebSocket;
    this.fetchImpl = config.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  }

  public async connect(_session?: TransportSessionConfig): Promise<void> {
    if (this.state === 'connected') {
      return;
    }
    if (this.state === 'connecting') {
      throw new Error('WebRtcStunTransport.connect() is already in progress.');
    }
    assertZeroRelayIceConfig(CLOUDFLARE_FREE_ICE_CONFIG);

    const gen = ++this.connectGeneration;
    this.closingIntentionally = false;
    this.setState('connecting');
    this.signalingState = 'connecting';
    this.signalingClosedAfterP2p = false;
    this.diagnostic = null;
    this.localPeerId = null;
    this.players = [];
    this.peers.clear();
    this.pingTimestamps.clear();
    this.chatTimestamps.clear();
    this.signalingQueue = Promise.resolve();

    if (!this.roomCode) {
      try {
        const createdCode = await this.createRoomOnSignalingServer();
        if (this.connectGeneration !== gen) {
          throw new Error('WebRtcStunTransport disconnected during room creation.');
        }
        this.roomCode = createdCode;
      } catch (err) {
        if (this.connectGeneration === gen) {
          this.setState('error');
          this.signalingState = 'error';
        }
        throw err instanceof Error ? err : new Error(String(err));
      }
    }

    if (this.connectGeneration !== gen) {
      throw new Error('WebRtcStunTransport disconnected before WebSocket open.');
    }

    const wsUrl = buildSignalingWsUrl(
      this.config.signalingUrl,
      this.roomCode,
      this.localCallsign
    );

    return new Promise<void>((resolve, reject) => {
      this.connectResolve = resolve;
      this.connectReject = reject;

      let ws: SignalingWebSocketLike;
      try {
        ws = this.createWebSocket(wsUrl);
      } catch (err) {
        this.failConnection(err instanceof Error ? err : new Error(String(err)), false);
        return;
      }

      this.signalingWs = ws;

      ws.onopen = () => {
        if (this.signalingWs !== ws || this.connectGeneration !== gen) {
          return;
        }
        if (this.signalingState === 'connecting') {
          this.signalingState = 'signaling';
        }
      };

      ws.onmessage = (ev) => {
        if (this.signalingWs !== ws || this.connectGeneration !== gen) {
          return;
        }
        this.signalingQueue = this.signalingQueue
          .then(async () => {
            if (this.signalingWs !== ws || this.connectGeneration !== gen) {
              return;
            }
            await this.handleSignalingMessage(ev.data);
          })
          .catch(() => {
            // Errors are routed via failConnection inside handleSignalingMessage.
          });
      };

      ws.onerror = () => {
        if (this.signalingWs !== ws || this.connectGeneration !== gen || this.signalingClosedAfterP2p) {
          return;
        }
        this.failConnection(new Error('Signaling WebSocket error before P2P connected.'), false);
      };

      ws.onclose = () => {
        if (this.signalingWs !== ws || this.connectGeneration !== gen || this.signalingClosedAfterP2p) {
          return;
        }
        this.signalingWs = null;
        if (this.state === 'connecting') {
          this.failConnection(new Error('Signaling WebSocket closed before P2P connected.'), false);
        }
      };
    });
  }

  public sendCommands(tick: number, commands: readonly TCommand[]): void {
    this.ensureConnected('sendCommands');
    if (!Number.isInteger(tick) || tick < 0) {
      throw new RangeError(`tick must be a non-negative integer (received ${tick}).`);
    }
    validateFrameCommandOwnership(this.localPlayerId, commands);

    const packet: WireCommandPacket<TCommand> = {
      kind: 'COMMANDS',
      tick,
      playerId: this.localPlayerId,
      teamId: this.localTeamId,
      commands: structuredClone(commands),
    };
    this.broadcastOverDataChannels(JSON.stringify(packet));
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

    const packet: WireHashPacket = {
      kind: 'HASH',
      tick,
      playerId: this.localPlayerId,
      teamId: this.localTeamId,
      hash: hash >>> 0,
    };
    this.broadcastOverDataChannels(JSON.stringify(packet));
  }

  public onStateHash(handler: StateHashHandler): Unsubscribe {
    this.stateHashHandlers.add(handler);
    return () => {
      this.stateHashHandlers.delete(handler);
    };
  }

  /**
   * Sends a tactical P2P map ping over the direct DataChannel (rate-limited).
   * Returns `true` if sent, `false` if rate-limited.
   */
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

    const msg: P2pPingMessage = {
      kind: 'PING',
      tick,
      playerId: this.localPlayerId,
      teamId: this.localTeamId,
      pingType,
      x,
      y,
    };
    this.broadcastOverDataChannels(JSON.stringify(msg));
    return true;
  }

  public onPing(handler: P2pPingHandler): Unsubscribe {
    this.pingHandlers.add(handler);
    return () => {
      this.pingHandlers.delete(handler);
    };
  }

  /**
   * Sends a sanitized P2P lobby/match chat message over the direct DataChannel (rate-limited).
   * Returns `true` if sent, `false` if empty after sanitization or rate-limited.
   */
  public sendChat(rawText: string): boolean {
    this.ensureConnected('sendChat');
    const text = sanitizeP2pChatText(rawText);
    if (text.length === 0) {
      return false;
    }
    if (!this.allowRateLimited(this.chatTimestamps, this.localPlayerId, P2P_MAX_CHATS_PER_WINDOW)) {
      return false;
    }

    const msg: P2pChatMessage = {
      kind: 'CHAT',
      playerId: this.localPlayerId,
      callsign: this.localCallsign,
      text,
      ts: this.now(),
    };
    this.broadcastOverDataChannels(JSON.stringify(msg));
    return true;
  }

  public onChat(handler: P2pChatHandler): Unsubscribe {
    this.chatHandlers.add(handler);
    return () => {
      this.chatHandlers.delete(handler);
    };
  }

  public onDiagnostic(handler: DiagnosticHandler): Unsubscribe {
    this.diagnosticHandlers.add(handler);
    return () => {
      this.diagnosticHandlers.delete(handler);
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
    this.closeSignalingSocket('client-disconnect', false);
    this.closeAllPeerConnections();
    this.setState('disconnected');
    if (this.signalingState !== 'closed-after-p2p' && this.signalingState !== 'error') {
      this.signalingState = 'closed';
    }
    const reject = this.connectReject;
    this.connectResolve = null;
    this.connectReject = null;
    if (reject) {
      reject(new Error('WebRtcStunTransport disconnected before P2P connection completed.'));
    }
  }

  public getKind(): TransportKind {
    return 'webrtc-cf-stun';
  }

  public getState(): TransportConnectionState {
    return this.state;
  }

  public getSignalingState(): SignalingState {
    return this.signalingState;
  }

  public isSignalingClosedAfterP2p(): boolean {
    return this.signalingClosedAfterP2p;
  }

  public getRoomCode(): string | null {
    return this.roomCode;
  }

  public getDiagnostic(): StrictNatDiagnostic | null {
    return this.diagnostic;
  }

  public getLocalPlayerId(): PlayerId {
    return this.localPlayerId;
  }

  public getLocalTeamId(): TeamId {
    return this.localTeamId;
  }

  public getIsHost(): boolean {
    return this.isHost;
  }

  public getPlayers(): readonly TransportPlayerSlot[] {
    return this.players;
  }

  private async createRoomOnSignalingServer(): Promise<string> {
    const httpBase = toHttpBase(this.config.signalingUrl);
    const response = await this.fetchImpl(`${httpBase}/api/rooms`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    if (!response.ok) {
      throw new Error(`Signaling room creation failed with HTTP ${response.status}.`);
    }
    const body: unknown = await response.json();
    if (!isRecord(body) || typeof body['roomCode'] !== 'string') {
      throw new Error('Signaling room creation response missing roomCode.');
    }
    return normalizeRoomCode(body['roomCode']);
  }

  private async handleSignalingMessage(rawData: unknown): Promise<void> {
    if (typeof rawData !== 'string') {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      return;
    }
    if (!isRecord(parsed) || typeof parsed['type'] !== 'string') {
      return;
    }

    const type = parsed['type'];
    try {
      switch (type) {
        case 'welcome':
          await this.handleWelcome(parsed);
          break;
        case 'peer-joined':
          await this.handlePeerJoined(parsed);
          break;
        case 'peer-left':
          this.handlePeerLeft(parsed);
          break;
        case 'offer':
          await this.handleRemoteOffer(parsed);
          break;
        case 'answer':
          await this.handleRemoteAnswer(parsed);
          break;
        case 'ice':
          await this.handleRemoteIce(parsed);
          break;
        case 'error': {
          const msg =
            typeof parsed['message'] === 'string'
              ? parsed['message']
              : 'Signaling server returned error.';
          if (this.state === 'connecting') {
            this.failConnection(new Error(msg), false);
          }
          break;
        }
        default:
          // Ignore unknown / non-handshake signaling messages.
          break;
      }
    } catch (err) {
      if (this.state === 'connecting') {
        this.failConnection(err instanceof Error ? err : new Error(String(err)), false);
      }
    }
  }

  private async handleWelcome(msg: Record<string, unknown>): Promise<void> {
    if (
      typeof msg['peerId'] !== 'string' ||
      typeof msg['playerId'] !== 'number' ||
      typeof msg['teamId'] !== 'number'
    ) {
      return;
    }

    if (!isValidSlotIndices(msg['playerId'], msg['teamId'])) {
      this.failConnection(
        new Error(
          `Signaling welcome assigned out-of-range slot (playerId=${msg['playerId']}, teamId=${msg['teamId']}).`
        ),
        false
      );
      return;
    }

    this.localPeerId = msg['peerId'];
    this.localPlayerId = msg['playerId'];
    this.localTeamId = msg['teamId'];
    this.isHost = msg['isHost'] === true;
    if (typeof msg['roomCode'] === 'string') {
      this.roomCode = normalizeRoomCode(msg['roomCode']);
    }

    this.upsertPlayerSlot({
      playerId: this.localPlayerId,
      teamId: this.localTeamId,
      callsign: this.localCallsign,
    });

    const peerList = Array.isArray(msg['peers']) ? msg['peers'] : [];
    for (const rawPeer of peerList) {
      const peerInfo = parsePeerDescriptor(rawPeer);
      if (!peerInfo || peerInfo.peerId === this.localPeerId) {
        continue;
      }
      await this.registerRemotePeer(peerInfo);
    }
  }

  private async handlePeerJoined(msg: Record<string, unknown>): Promise<void> {
    const source = isRecord(msg['peer']) ? msg['peer'] : msg;
    const peerInfo = parsePeerDescriptor(source);
    if (!peerInfo || peerInfo.peerId === this.localPeerId) {
      return;
    }
    await this.registerRemotePeer(peerInfo);
  }

  private handlePeerLeft(msg: Record<string, unknown>): void {
    const peerId = typeof msg['peerId'] === 'string' ? msg['peerId'] : null;
    if (!peerId) {
      return;
    }
    const entry = this.peers.get(peerId);
    if (entry) {
      this.teardownPeerEntry(entry);
      this.peers.delete(peerId);
      // Remove departed peer's slot from players so they can cleanly rejoin with the same playerId
      if (entry.playerId !== this.localPlayerId) {
        this.players = this.players.filter((slot) => slot.playerId !== entry.playerId);
      }
    }
  }

  private async registerRemotePeer(peer: PeerDescriptor): Promise<void> {
    if (this.peers.has(peer.peerId)) {
      return;
    }
    if (this.peers.size >= this.expectedPlayers - 1) {
      return;
    }
    if (!isValidSlotIndices(peer.playerId, peer.teamId)) {
      return;
    }
    // Reject duplicate playerId (never allow a remote peer to overwrite the local or another peer's slot)
    if (
      peer.playerId === this.localPlayerId ||
      this.players.some((slot) => slot.playerId === peer.playerId)
    ) {
      return;
    }

    this.upsertPlayerSlot({
      playerId: peer.playerId,
      teamId: peer.teamId,
      callsign: peer.callsign,
    });

    assertZeroRelayIceConfig(CLOUDFLARE_FREE_ICE_CONFIG);
    const pc = this.createPeerConnection(CLOUDFLARE_FREE_ICE_CONFIG);

    const entry: RemotePeerEntry = {
      peerId: peer.peerId,
      playerId: peer.playerId,
      teamId: peer.teamId,
      callsign: peer.callsign,
      isHost: peer.isHost,
      pc,
      dc: null,
      dcOpen: false,
      remoteDescSet: false,
      pendingCandidates: [],
      iceTimer: null,
    };
    this.peers.set(peer.peerId, entry);

    // Start a per-peer strict-NAT ICE timeout once this peer begins ICE negotiation
    // (cleared when this peer's DC opens, when this peer leaves, or on teardown).
    this.startPeerIceTimeout(entry);

    pc.onicecandidate = (ev) => {
      if (ev.candidate && !this.signalingClosedAfterP2p) {
        this.sendSignalingJson({
          type: 'ice',
          targetPeerId: entry.peerId,
          candidate: {
            candidate: ev.candidate.candidate ?? '',
            sdpMid: ev.candidate.sdpMid ?? null,
            sdpMLineIndex: ev.candidate.sdpMLineIndex ?? null,
          },
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      const iceState = pc.iceConnectionState;
      if (iceState === 'failed' && this.state === 'connecting') {
        this.triggerStrictNatFailure();
      } else if (
        (iceState === 'failed' || iceState === 'closed') &&
        this.state === 'connected' &&
        !this.closingIntentionally
      ) {
        this.handlePostConnectPeerLoss(entry, `ice-${iceState}`);
      }
    };

    pc.ondatachannel = (ev) => {
      this.attachDataChannel(entry, ev.channel);
    };

    // Deterministic glare-free offerer selection: lower playerId creates the DataChannel & offer.
    if (this.localPlayerId < peer.playerId) {
      const dc = pc.createDataChannel(WEBRTC_DATA_CHANNEL_LABEL, { ordered: true });
      this.attachDataChannel(entry, dc);

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.sendSignalingJson({
        type: 'offer',
        targetPeerId: entry.peerId,
        sdp: offer.sdp ?? '',
      });
    }
  }

  private async handleRemoteOffer(msg: Record<string, unknown>): Promise<void> {
    const fromPeerId = typeof msg['fromPeerId'] === 'string' ? msg['fromPeerId'] : null;
    const sdp = parseSessionDescription(msg['sdp'], 'offer');
    if (!fromPeerId || !sdp) {
      return;
    }
    const entry = this.peers.get(fromPeerId);
    if (!entry) {
      return;
    }

    await entry.pc.setRemoteDescription(sdp);
    entry.remoteDescSet = true;
    await this.flushPendingCandidates(entry);

    const answer = await entry.pc.createAnswer();
    await entry.pc.setLocalDescription(answer);
    this.sendSignalingJson({
      type: 'answer',
      targetPeerId: entry.peerId,
      sdp: answer.sdp ?? '',
    });
  }

  private async handleRemoteAnswer(msg: Record<string, unknown>): Promise<void> {
    const fromPeerId = typeof msg['fromPeerId'] === 'string' ? msg['fromPeerId'] : null;
    const sdp = parseSessionDescription(msg['sdp'], 'answer');
    if (!fromPeerId || !sdp) {
      return;
    }
    const entry = this.peers.get(fromPeerId);
    if (!entry) {
      return;
    }

    await entry.pc.setRemoteDescription(sdp);
    entry.remoteDescSet = true;
    await this.flushPendingCandidates(entry);
  }

  private async handleRemoteIce(msg: Record<string, unknown>): Promise<void> {
    const fromPeerId = typeof msg['fromPeerId'] === 'string' ? msg['fromPeerId'] : null;
    const candidate = parseIceCandidate(msg['candidate']);
    if (!fromPeerId || !candidate) {
      return;
    }
    const entry = this.peers.get(fromPeerId);
    if (!entry) {
      return;
    }

    if (entry.remoteDescSet || entry.pc.remoteDescription !== null) {
      await entry.pc.addIceCandidate(candidate);
    } else {
      entry.pendingCandidates.push(candidate);
    }
  }

  private async flushPendingCandidates(entry: RemotePeerEntry): Promise<void> {
    while (entry.pendingCandidates.length > 0) {
      const next = entry.pendingCandidates.shift();
      if (next) {
        await entry.pc.addIceCandidate(next);
      }
    }
  }

  private attachDataChannel(entry: RemotePeerEntry, dc: RtcDataChannelLike): void {
    entry.dc = dc;

    const handleOpen = () => {
      entry.dcOpen = true;
      this.clearPeerIceTimer(entry);
      this.checkAllDataChannelsOpen();
    };

    dc.onopen = handleOpen;
    dc.onmessage = (ev) => {
      this.handleDataChannelMessage(entry, ev.data);
    };
    dc.onclose = () => {
      entry.dcOpen = false;
      if (this.state === 'connected' && !this.closingIntentionally) {
        this.handlePostConnectPeerLoss(entry, 'datachannel-closed');
      }
    };

    if (dc.readyState === 'open') {
      handleOpen();
    }
  }

  private checkAllDataChannelsOpen(): void {
    const requiredRemotePeers = this.expectedPlayers - 1;
    if (this.peers.size < requiredRemotePeers) {
      return;
    }
    for (const entry of this.peers.values()) {
      if (!entry.dcOpen) {
        return;
      }
    }

    // CRITICAL INVARIANT: Direct P2P is now open -> IMMEDIATELY close signaling WebSocket!
    for (const entry of this.peers.values()) {
      this.clearPeerIceTimer(entry);
    }
    this.closeSignalingSocket('p2p-connected', true);
    this.setState('connected');

    const resolve = this.connectResolve;
    this.connectResolve = null;
    this.connectReject = null;
    if (resolve) {
      resolve();
    }
  }

  private handleDataChannelMessage(entry: RemotePeerEntry, rawData: unknown): void {
    if (typeof rawData !== 'string' || rawData.length > MAX_DATACHANNEL_MESSAGE_BYTES) {
      return;
    }
    if (!matchesConfiguredSlot(entry.playerId, entry.teamId, this.players)) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      return;
    }
    if (!isRecord(parsed) || typeof parsed['kind'] !== 'string') {
      return;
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
          playerId !== entry.playerId ||
          teamId !== entry.teamId ||
          !Array.isArray(commands)
        ) {
          return;
        }
        // Validate every command is a record with matching playerId (drop spoofed frames safely)
        for (const cmd of commands) {
          if (
            !isRecord(cmd) ||
            typeof cmd['type'] !== 'string' ||
            cmd['playerId'] !== entry.playerId
          ) {
            return;
          }
        }
        const typedCommands = commands as TCommand[];
        try {
          validateFrameCommandOwnership(entry.playerId, typedCommands);
        } catch {
          return;
        }
        const frame: CommandFrame<TCommand> = {
          tick,
          playerId: entry.playerId,
          teamId: entry.teamId,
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
          playerId !== entry.playerId ||
          teamId !== entry.teamId ||
          typeof hash !== 'number' ||
          !Number.isInteger(hash)
        ) {
          return;
        }
        const frame: StateHashFrame = {
          tick,
          playerId: entry.playerId,
          teamId: entry.teamId,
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
          playerId !== entry.playerId ||
          teamId !== entry.teamId ||
          typeof pingType !== 'string' ||
          !VALID_PING_TYPES.has(pingType as P2pPingType) ||
          typeof x !== 'number' ||
          !Number.isFinite(x) ||
          typeof y !== 'number' ||
          !Number.isFinite(y)
        ) {
          return;
        }
        if (!this.allowRateLimited(this.pingTimestamps, entry.playerId, P2P_MAX_PINGS_PER_WINDOW)) {
          return;
        }
        const ping: P2pPingMessage = {
          kind: 'PING',
          tick,
          playerId: entry.playerId,
          teamId: entry.teamId,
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
        if (typeof rawText !== 'string' || playerId !== entry.playerId) {
          return;
        }
        const text = sanitizeP2pChatText(rawText);
        if (text.length === 0) {
          return;
        }
        if (!this.allowRateLimited(this.chatTimestamps, entry.playerId, P2P_MAX_CHATS_PER_WINDOW)) {
          return;
        }
        const ts = typeof parsed['ts'] === 'number' && Number.isFinite(parsed['ts']) ? parsed['ts'] : this.now();
        const chat: P2pChatMessage = {
          kind: 'CHAT',
          playerId: entry.playerId,
          callsign: entry.callsign,
          text,
          ts,
        };
        for (const handler of [...this.chatHandlers]) {
          handler({ ...chat });
        }
        break;
      }

      default:
        // Drop unknown DataChannel message kinds silently.
        break;
    }
  }

  private broadcastOverDataChannels(serialized: string): void {
    for (const entry of this.peers.values()) {
      if (entry.dc && entry.dcOpen && entry.dc.readyState === 'open') {
        entry.dc.send(serialized);
      }
    }
  }

  private sendSignalingJson(payload: Record<string, unknown>): void {
    if (!this.signalingWs || this.signalingClosedAfterP2p) {
      return;
    }
    if (this.signalingWs.readyState === 1) {
      this.signalingWs.send(JSON.stringify(payload));
    }
  }

  private startPeerIceTimeout(entry: RemotePeerEntry): void {
    this.clearPeerIceTimer(entry);
    entry.iceTimer = setTimeout(() => {
      entry.iceTimer = null;
      if (this.state === 'connecting' && this.peers.get(entry.peerId) === entry && !entry.dcOpen) {
        this.triggerStrictNatFailure();
      }
    }, this.iceTimeoutMs);
  }

  private clearPeerIceTimer(entry: RemotePeerEntry): void {
    if (entry.iceTimer !== null) {
      clearTimeout(entry.iceTimer);
      entry.iceTimer = null;
    }
  }

  private triggerStrictNatFailure(): void {
    const diag = buildStrictNatDiagnostic(this.iceTimeoutMs);
    this.diagnostic = diag;
    for (const handler of [...this.diagnosticHandlers]) {
      handler(diag);
    }
    this.failConnection(new StrictNatError(diag), true);
  }

  private handlePostConnectPeerLoss(entry: RemotePeerEntry, reason: string): void {
    if (this.state !== 'connected' || this.closingIntentionally) {
      return;
    }
    this.closingIntentionally = true;
    this.setState(reason === 'ice-failed' ? 'error' : 'disconnected');
    this.closeAllPeerConnections();
    const event: PeerLostEvent = {
      peerId: entry.peerId,
      playerId: entry.playerId,
      teamId: entry.teamId,
      reason,
    };
    for (const handler of [...this.peerLostHandlers]) {
      handler(event);
    }
  }

  private failConnection(error: Error, isStrictNat: boolean): void {
    this.closingIntentionally = true;
    this.setState('error');
    this.signalingState = 'error';

    const reject = this.connectReject;
    this.connectResolve = null;
    this.connectReject = null;

    this.closeSignalingSocket(isStrictNat ? 'strict-nat-timeout' : 'signaling-error', false);
    this.closeAllPeerConnections();

    if (reject) {
      reject(error);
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

  private closeSignalingSocket(reason: string, afterP2p: boolean): void {
    const ws = this.signalingWs;
    this.signalingWs = null;
    if (afterP2p) {
      this.signalingClosedAfterP2p = true;
      this.signalingState = 'closed-after-p2p';
    }
    if (ws) {
      try {
        ws.close(1000, reason);
      } catch {
        // ignore close errors
      }
    }
  }

  private closeAllPeerConnections(): void {
    for (const entry of this.peers.values()) {
      this.teardownPeerEntry(entry);
    }
    this.peers.clear();
  }

  private teardownPeerEntry(entry: RemotePeerEntry): void {
    this.clearPeerIceTimer(entry);
    if (entry.dc) {
      entry.dc.onopen = null;
      entry.dc.onmessage = null;
      entry.dc.onclose = null;
      entry.dc.onerror = null;
      try {
        entry.dc.close();
      } catch {
        // ignore
      }
      entry.dc = null;
    }
    entry.pc.onicecandidate = null;
    entry.pc.oniceconnectionstatechange = null;
    entry.pc.ondatachannel = null;
    try {
      entry.pc.close();
    } catch {
      // ignore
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

  private ensureConnected(operation: string): void {
    if (this.state !== 'connected') {
      throw new Error(`Cannot call ${operation} while transport state is "${this.state}".`);
    }
  }
}

interface PeerDescriptor {
  readonly peerId: string;
  readonly playerId: PlayerId;
  readonly teamId: TeamId;
  readonly callsign: string;
  readonly isHost: boolean;
}

function parsePeerDescriptor(value: unknown): PeerDescriptor | null {
  if (!isRecord(value)) {
    return null;
  }
  const peerId = value['peerId'];
  const playerId = value['playerId'];
  const teamId = value['teamId'];
  const callsign = value['callsign'];
  if (
    typeof peerId !== 'string' ||
    typeof playerId !== 'number' ||
    !Number.isInteger(playerId) ||
    typeof teamId !== 'number' ||
    !Number.isInteger(teamId)
  ) {
    return null;
  }
  return {
    peerId,
    playerId,
    teamId,
    callsign: typeof callsign === 'string' ? sanitizeCallsign(callsign) : `PLAYER_${playerId}`,
    isHost: value['isHost'] === true,
  };
}

function parseSessionDescription(
  value: unknown,
  fallbackType: 'offer' | 'answer'
): RtcSessionDescriptionLike | null {
  if (typeof value === 'string') {
    return value.length > 0 ? { type: fallbackType, sdp: value } : null;
  }
  if (!isRecord(value) || typeof value['type'] !== 'string') {
    return null;
  }
  const sdp = value['sdp'];
  if (sdp !== undefined && typeof sdp !== 'string') {
    return null;
  }
  return { type: value['type'], sdp };
}

function parseIceCandidate(value: unknown): RtcIceCandidateLike | null {
  if (!isRecord(value)) {
    return null;
  }
  const candidate = value['candidate'];
  if (candidate !== undefined && typeof candidate !== 'string') {
    return null;
  }
  return {
    candidate,
    sdpMid: typeof value['sdpMid'] === 'string' || value['sdpMid'] === null ? value['sdpMid'] : undefined,
    sdpMLineIndex:
      typeof value['sdpMLineIndex'] === 'number' || value['sdpMLineIndex'] === null
        ? value['sdpMLineIndex']
        : undefined,
  };
}

function normalizeRoomCode(raw: string): string {
  const cleaned = raw.trim().toUpperCase();
  return cleaned.startsWith('ZDB-') ? cleaned.slice(4) : cleaned;
}

function toHttpBase(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');
  if (trimmed.startsWith('ws://')) {
    return `http://${trimmed.slice(5)}`;
  }
  if (trimmed.startsWith('wss://')) {
    return `https://${trimmed.slice(6)}`;
  }
  return trimmed;
}

function toWsBase(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');
  if (trimmed.startsWith('http://')) {
    return `ws://${trimmed.slice(7)}`;
  }
  if (trimmed.startsWith('https://')) {
    return `wss://${trimmed.slice(8)}`;
  }
  return trimmed;
}

function buildSignalingWsUrl(baseUrl: string, roomCode: string, callsign: string): string {
  const wsBase = toWsBase(baseUrl);
  return `${wsBase}/api/rooms/${encodeURIComponent(roomCode)}/ws?callsign=${encodeURIComponent(callsign)}`;
}

function defaultCreatePeerConnection(config: PureStunIceConfig): RtcPeerConnectionLike {
  if (typeof globalThis.RTCPeerConnection === 'undefined') {
    throw new Error('RTCPeerConnection is not available in this runtime.');
  }
  // Clone frozen readonly config into a mutable RTCConfiguration for browser RTCPeerConnection
  const rtcConfig: RTCConfiguration = {
    iceServers: config.iceServers.map((s) => ({ urls: [...s.urls] })),
    iceTransportPolicy: config.iceTransportPolicy,
  };
  return new globalThis.RTCPeerConnection(rtcConfig) as unknown as RtcPeerConnectionLike;
}

function defaultCreateWebSocket(url: string): SignalingWebSocketLike {
  if (typeof globalThis.WebSocket === 'undefined') {
    throw new Error('WebSocket is not available in this runtime.');
  }
  return new globalThis.WebSocket(url) as unknown as SignalingWebSocketLike;
}

function isValidSlotIndices(playerId: number, teamId: number): boolean {
  return (
    Number.isInteger(playerId) &&
    playerId >= 0 &&
    playerId < MAX_LOCKSTEP_PLAYERS &&
    Number.isInteger(teamId) &&
    teamId >= 0 &&
    teamId < MAX_LOCKSTEP_PLAYERS
  );
}

function buildStrictNatDiagnostic(timeoutMs: number): StrictNatDiagnostic {
  if (timeoutMs === WEBRTC_ICE_TIMEOUT_MS) {
    return STRICT_NAT_DIAGNOSTIC;
  }
  return Object.freeze({
    ...STRICT_NAT_DIAGNOSTIC,
    timeoutMs,
    summary: `Direct WebRTC peer connection via ${STRICT_NAT_DIAGNOSTIC.stunServer} timed out after ${timeoutMs}ms (likely strict cellular CGNAT). Gameplay is never relayed through cloud servers.`,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

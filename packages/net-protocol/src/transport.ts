/**
 * Network Transport Protocol & Local-First Cascade for ZERO DAY BREACH.
 *
 * Architectural invariants:
 * - Strictly ZERO server gameplay relay (no TURN, no WebSocket/HTTP gameplay relay).
 * - Pure STUN-Only WebRTC using Cloudflare's free public STUN (`stun:stun.cloudflare.com:3478`).
 * - Local-first cascade: Local LAN -> Bluetooth LE (2P max) -> Pure STUN WebRTC.
 * - Indexed playerId & teamId slots (1v1 & 2P Co-op primary, extensible to 4 players).
 */

export type PlayerId = number;
export type TeamId = number;

export type TransportKind = 'lan' | 'ble' | 'webrtc-cf-stun' | 'loopback';

export type TransportConnectionState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'failed'
  | 'error';

export const CLOUDFLARE_STUN_URL = 'stun:stun.cloudflare.com:3478' as const;
export const WEBRTC_ICE_TIMEOUT_MS = 8000 as const;
export const BLE_MAX_PLAYERS = 2 as const;
export const MAX_LOCKSTEP_PLAYERS = 4 as const;

export interface PureStunIceServer {
  readonly urls: readonly [typeof CLOUDFLARE_STUN_URL];
}

export interface PureStunIceConfig {
  readonly iceServers: readonly [PureStunIceServer];
  readonly iceTransportPolicy: 'all';
}

/**
 * Pure STUN-only ICE configuration using Cloudflare's free public STUN server.
 * Deeply frozen to prevent runtime mutation or TURN injection.
 */
export const CLOUDFLARE_FREE_ICE_CONFIG: PureStunIceConfig = Object.freeze({
  iceServers: Object.freeze([
    Object.freeze({
      urls: Object.freeze([CLOUDFLARE_STUN_URL] as const),
    }),
  ] as const),
  iceTransportPolicy: 'all' as const,
});

export interface IceServerLike {
  readonly urls: string | readonly string[];
}

export interface IceConfigLike {
  readonly iceServers?: readonly IceServerLike[];
  readonly iceTransportPolicy?: string;
}

/**
 * Runtime invariant check ensuring an ICE configuration is strictly Pure STUN-Only
 * (uses `stun:stun.cloudflare.com:3478` and contains zero TURN/relay URLs).
 */
export function assertZeroRelayIceConfig(config: IceConfigLike): void {
  if (config.iceTransportPolicy?.trim().toLowerCase() === 'relay') {
    throw new Error('ICE relay policy is forbidden: ZERO DAY BREACH enforces zero server gameplay relay.');
  }

  const servers = config.iceServers;
  if (!servers || servers.length === 0) {
    throw new Error(`ICE config must include ${CLOUDFLARE_STUN_URL}.`);
  }

  let hasCloudflareStun = false;
  for (const server of servers) {
    const urlList = typeof server.urls === 'string' ? [server.urls] : server.urls;
    if (urlList.length === 0) {
      throw new Error('ICE server entry has empty urls list.');
    }
    for (const rawUrl of urlList) {
      const normalized = rawUrl.trim().toLowerCase();
      if (normalized.startsWith('turn:') || normalized.startsWith('turns:')) {
        throw new Error(`TURN relay URL "${rawUrl}" is strictly forbidden (zero server gameplay relay).`);
      }
      if (!normalized.startsWith('stun:')) {
        throw new Error(`Unsupported non-STUN ICE URL "${rawUrl}".`);
      }
      if (normalized === CLOUDFLARE_STUN_URL) {
        hasCloudflareStun = true;
      }
    }
  }

  if (!hasCloudflareStun) {
    throw new Error(`ICE config must include Cloudflare free STUN server (${CLOUDFLARE_STUN_URL}).`);
  }
}

export interface StrictNatDiagnostic {
  readonly code: 'STRICT_NAT_ICE_TIMEOUT';
  readonly timeoutMs: number;
  readonly stunServer: typeof CLOUDFLARE_STUN_URL;
  readonly relayAttempted: false;
  readonly title: string;
  readonly summary: string;
  readonly recommendedActions: readonly string[];
}

/**
 * Actionable diagnostic shown when direct P2P WebRTC ICE fails to connect within 8000ms
 * (typically due to symmetric cellular CGNAT). Gameplay is never relayed through Cloudflare.
 */
export const STRICT_NAT_DIAGNOSTIC: StrictNatDiagnostic = Object.freeze({
  code: 'STRICT_NAT_ICE_TIMEOUT',
  timeoutMs: WEBRTC_ICE_TIMEOUT_MS,
  stunServer: CLOUDFLARE_STUN_URL,
  relayAttempted: false,
  title: 'Direct P2P Blocked by Strict NAT',
  summary:
    'Direct WebRTC peer connection via stun:stun.cloudflare.com:3478 timed out after 8000ms (likely strict cellular CGNAT). Gameplay is never relayed through cloud servers.',
  recommendedActions: Object.freeze([
    'Switch to Wi-Fi and retry WebRTC P2P',
    'Connect over Local LAN or a Phone Hotspot (0 Cloud)',
    'For 2-player nearby matches, switch to Bluetooth LE (0 Cloud)',
  ]),
});

/**
 * Evaluates whether an ICE connection attempt has exceeded the 8000ms direct P2P budget.
 */
export function isStrictNatTimeout(elapsedMs: number): boolean {
  return Number.isFinite(elapsedMs) && elapsedMs >= WEBRTC_ICE_TIMEOUT_MS;
}

export interface TransportCapability {
  readonly lanAvailable: boolean;
  readonly bleAvailable: boolean;
  readonly webrtcAvailable: boolean;
  readonly playerCount: number;
  readonly allowLoopbackFallback?: boolean;
}

export interface TransportSelectionResult {
  readonly selected: TransportKind;
  readonly candidates: readonly TransportKind[];
  readonly iceConfig: PureStunIceConfig | null;
  readonly iceTimeoutMs: number | null;
  readonly reason: string;
  readonly rejectedReasons: Readonly<Partial<Record<TransportKind, string>>>;
}

/**
 * Enforces the strict local-first transport priority cascade:
 *   1. Local LAN (Wi-Fi / Hotspot mDNS) when available
 *   2. Bluetooth LE GATT (Android <-> iOS) when available AND playerCount <= 2
 *   3. Internet WebRTC DataChannel via `stun:stun.cloudflare.com:3478` (Pure STUN-Only, 8000ms timeout)
 *   4. Local Loopback (only when explicitly allowed or single-player offline)
 */
export class SmartTransportSelector {
  public select(capability: TransportCapability): TransportSelectionResult {
    validatePlayerCount(capability.playerCount);

    const candidates: TransportKind[] = [];
    const rejectedReasons: Partial<Record<TransportKind, string>> = {};

    // 1. Local LAN (highest priority — 0 cloud, supports up to 4 players)
    if (capability.lanAvailable) {
      candidates.push('lan');
    } else {
      rejectedReasons.lan = 'Local LAN / Wi-Fi mDNS not available.';
    }

    // 2. Bluetooth LE GATT (0 cloud, strictly capped to 2-player proximity play)
    if (capability.bleAvailable && capability.playerCount <= BLE_MAX_PLAYERS) {
      candidates.push('ble');
    } else if (capability.bleAvailable && capability.playerCount > BLE_MAX_PLAYERS) {
      rejectedReasons.ble = `Bluetooth LE GATT supports at most ${BLE_MAX_PLAYERS} players (requested ${capability.playerCount}).`;
    } else {
      rejectedReasons.ble = 'Bluetooth LE GATT not available.';
    }

    // 3. Internet WebRTC DataChannel via Cloudflare Free Public STUN (Pure STUN-Only)
    if (capability.webrtcAvailable) {
      assertZeroRelayIceConfig(CLOUDFLARE_FREE_ICE_CONFIG);
      candidates.push('webrtc-cf-stun');
    } else {
      rejectedReasons['webrtc-cf-stun'] = 'WebRTC DataChannel not available.';
    }

    // 4. Optional local loopback fallback (offline / solo / local test)
    if (capability.allowLoopbackFallback || capability.playerCount === 1) {
      candidates.push('loopback');
    } else {
      rejectedReasons.loopback = 'Loopback fallback not enabled for multi-player session.';
    }

    const selected = candidates[0];
    if (!selected) {
      throw new Error(
        'No compatible transport available. Enable Local LAN, Bluetooth LE (<=2 players), or WebRTC P2P.'
      );
    }

    const usesWebRtc = selected === 'webrtc-cf-stun';
    return {
      selected,
      candidates,
      iceConfig: usesWebRtc ? CLOUDFLARE_FREE_ICE_CONFIG : null,
      iceTimeoutMs: usesWebRtc ? WEBRTC_ICE_TIMEOUT_MS : null,
      reason: describeSelectionReason(selected, capability.playerCount),
      rejectedReasons,
    };
  }

  public getCascadeOrder(capability: TransportCapability): readonly TransportKind[] {
    return this.select(capability).candidates;
  }

  public getStrictNatDiagnostic(): StrictNatDiagnostic {
    return STRICT_NAT_DIAGNOSTIC;
  }
}

function validatePlayerCount(playerCount: number): void {
  if (!Number.isInteger(playerCount) || playerCount < 1 || playerCount > MAX_LOCKSTEP_PLAYERS) {
    throw new RangeError(
      `playerCount must be an integer between 1 and ${MAX_LOCKSTEP_PLAYERS} (received ${playerCount}).`
    );
  }
}

function describeSelectionReason(kind: TransportKind, playerCount: number): string {
  switch (kind) {
    case 'lan':
      return `Selected Local LAN (mDNS/Hotspot) for ${playerCount}-player match (0 cloud).`;
    case 'ble':
      return `Selected Bluetooth LE GATT for ${playerCount}-player proximity match (0 cloud).`;
    case 'webrtc-cf-stun':
      return `Selected Pure STUN-Only WebRTC (${CLOUDFLARE_STUN_URL}, ${WEBRTC_ICE_TIMEOUT_MS}ms ICE timeout, zero relay) for ${playerCount}-player match.`;
    case 'loopback':
      return `Selected Local Loopback transport for ${playerCount}-player offline/local session.`;
  }
}

export interface TransportPlayerSlot {
  readonly playerId: PlayerId;
  readonly teamId: TeamId;
  readonly callsign?: string;
}

export interface TransportSessionConfig {
  readonly matchId: string;
  readonly localPlayerId: PlayerId;
  readonly localTeamId: TeamId;
  readonly players: readonly TransportPlayerSlot[];
}

/**
 * Structural lockstep command shape compatible with `@zdb/sim` GameCommand.
 */
export interface LockstepCommand {
  readonly type: string;
  readonly playerId: PlayerId;
  readonly tick?: number;
}

export interface CommandFrame<TCommand extends LockstepCommand = LockstepCommand> {
  readonly tick: number;
  readonly playerId: PlayerId;
  readonly teamId: TeamId;
  readonly commands: readonly TCommand[];
}

export interface StateHashFrame {
  readonly tick: number;
  readonly playerId: PlayerId;
  readonly teamId: TeamId;
  readonly hash: number;
}

export type Unsubscribe = () => void;
export type CommandHandler<TCommand extends LockstepCommand = LockstepCommand> = (
  frame: CommandFrame<TCommand>
) => void;
export type StateHashHandler = (frame: StateHashFrame) => void;

/**
 * Transport-agnostic deterministic lockstep match interface.
 * Uses indexed playerId & teamId slots (1v1 & 2P Co-op primary, extensible to 4 players).
 */
export interface MatchTransport<TCommand extends LockstepCommand = LockstepCommand> {
  connect(session?: TransportSessionConfig): Promise<void>;
  sendCommands(tick: number, commands: readonly TCommand[]): void;
  onCommands(handler: CommandHandler<TCommand>): Unsubscribe;
  sendStateHash(tick: number, hash: number): void;
  onStateHash(handler: StateHashHandler): Unsubscribe;
  disconnect(): Promise<void>;
  getKind(): TransportKind;
  getState(): TransportConnectionState;
}

export interface LocalLoopbackOptions<TCommand extends LockstepCommand = LockstepCommand> {
  readonly localPlayerId?: PlayerId;
  readonly localTeamId?: TeamId;
  readonly players?: readonly TransportPlayerSlot[];
  /** Optional shared in-memory bus for multi-peer lockstep testing (2..4 players). */
  readonly bus?: LoopbackBus<TCommand>;
  /** Whether sent frames also echo back to the sender's own listeners (default true). */
  readonly echoSelf?: boolean;
}

/**
 * In-memory synchronous bus connecting multiple `LocalLoopbackTransport` endpoints
 * for deterministic multi-peer (1v1, 2P Co-op, 4P) lockstep tests.
 */
export class LoopbackBus<TCommand extends LockstepCommand = LockstepCommand> {
  private readonly peers = new Set<LocalLoopbackTransport<TCommand>>();

  public attach(peer: LocalLoopbackTransport<TCommand>): void {
    this.peers.add(peer);
  }

  public detach(peer: LocalLoopbackTransport<TCommand>): void {
    this.peers.delete(peer);
  }

  public broadcastCommands(
    sender: LocalLoopbackTransport<TCommand>,
    frame: CommandFrame<TCommand>,
    echoSelf: boolean
  ): void {
    if (
      sender.getLocalPlayerId() !== frame.playerId ||
      sender.getLocalTeamId() !== frame.teamId
    ) {
      return;
    }
    for (const peer of this.peers) {
      if (!echoSelf && peer === sender) {
        continue;
      }
      peer.receiveCommandFrame(frame);
    }
  }

  public broadcastStateHash(
    sender: LocalLoopbackTransport<TCommand>,
    frame: StateHashFrame,
    echoSelf: boolean
  ): void {
    if (
      sender.getLocalPlayerId() !== frame.playerId ||
      sender.getLocalTeamId() !== frame.teamId
    ) {
      return;
    }
    for (const peer of this.peers) {
      if (!echoSelf && peer === sender) {
        continue;
      }
      peer.receiveStateHashFrame(frame);
    }
  }

  public getPeerCount(): number {
    return this.peers.size;
  }
}

/**
 * Phase 1 offline/local and deterministic lockstep test transport.
 * Performs synchronous, deterministic delivery with zero timers or external I/O.
 */
export class LocalLoopbackTransport<TCommand extends LockstepCommand = LockstepCommand>
  implements MatchTransport<TCommand>
{
  private state: TransportConnectionState = 'idle';
  private localPlayerId: PlayerId;
  private localTeamId: TeamId;
  private players: readonly TransportPlayerSlot[];
  private readonly bus: LoopbackBus<TCommand> | null;
  private readonly echoSelf: boolean;
  private readonly commandHandlers = new Set<CommandHandler<TCommand>>();
  private readonly stateHashHandlers = new Set<StateHashHandler>();

  public constructor(options: LocalLoopbackOptions<TCommand> = {}) {
    this.localPlayerId = options.localPlayerId ?? 0;
    this.localTeamId = options.localTeamId ?? 0;
    this.players = options.players ?? [
      { playerId: this.localPlayerId, teamId: this.localTeamId },
    ];
    validatePlayerSlots(this.players);
    validateLocalSlot(this.localPlayerId, this.localTeamId, this.players);
    this.bus = options.bus ?? null;
    this.echoSelf = options.echoSelf ?? true;
  }

  /**
   * Convenience helper to create a connected-ready mesh of 2..4 loopback peers
   * sharing a single deterministic `LoopbackBus`.
   */
  public static createPeerMesh<TCommand extends LockstepCommand = LockstepCommand>(
    players: readonly TransportPlayerSlot[],
    options: { echoSelf?: boolean } = {}
  ): LocalLoopbackTransport<TCommand>[] {
    validatePlayerSlots(players);
    const bus = new LoopbackBus<TCommand>();
    return players.map(
      (slot) =>
        new LocalLoopbackTransport<TCommand>({
          localPlayerId: slot.playerId,
          localTeamId: slot.teamId,
          players,
          bus,
          echoSelf: options.echoSelf ?? true,
        })
    );
  }

  public async connect(session?: TransportSessionConfig): Promise<void> {
    if (session) {
      validatePlayerSlots(session.players);
      validateLocalSlot(session.localPlayerId, session.localTeamId, session.players);
      this.localPlayerId = session.localPlayerId;
      this.localTeamId = session.localTeamId;
      this.players = [...session.players];
    } else {
      validatePlayerSlots(this.players);
      validateLocalSlot(this.localPlayerId, this.localTeamId, this.players);
    }

    this.state = 'connecting';
    if (this.bus) {
      this.bus.attach(this);
    }
    this.state = 'connected';
  }

  public sendCommands(tick: number, commands: readonly TCommand[]): void {
    this.ensureConnected('sendCommands');
    if (!Number.isInteger(tick) || tick < 0) {
      throw new RangeError(`tick must be a non-negative integer (received ${tick}).`);
    }
    validateFrameCommandOwnership(this.localPlayerId, commands);

    const frame: CommandFrame<TCommand> = {
      tick,
      playerId: this.localPlayerId,
      teamId: this.localTeamId,
      commands: structuredClone(commands),
    };

    if (this.bus) {
      this.bus.broadcastCommands(this, frame, this.echoSelf);
    } else if (this.echoSelf) {
      this.receiveCommandFrame(frame);
    }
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

    const frame: StateHashFrame = {
      tick,
      playerId: this.localPlayerId,
      teamId: this.localTeamId,
      hash: hash >>> 0,
    };

    if (this.bus) {
      this.bus.broadcastStateHash(this, frame, this.echoSelf);
    } else if (this.echoSelf) {
      this.receiveStateHashFrame(frame);
    }
  }

  public onStateHash(handler: StateHashHandler): Unsubscribe {
    this.stateHashHandlers.add(handler);
    return () => {
      this.stateHashHandlers.delete(handler);
    };
  }

  public async disconnect(): Promise<void> {
    if (this.bus) {
      this.bus.detach(this);
    }
    this.state = 'disconnected';
  }

  public getKind(): TransportKind {
    return 'loopback';
  }

  public getState(): TransportConnectionState {
    return this.state;
  }

  public getPlayers(): readonly TransportPlayerSlot[] {
    return this.players;
  }

  public getLocalPlayerId(): PlayerId {
    return this.localPlayerId;
  }

  public getLocalTeamId(): TeamId {
    return this.localTeamId;
  }

  /** Internal delivery hook used by LoopbackBus. Invalid incoming frames are safely dropped. */
  public receiveCommandFrame(frame: CommandFrame<TCommand>): void {
    if (this.state !== 'connected') {
      return;
    }
    if (!matchesConfiguredSlot(frame.playerId, frame.teamId, this.players)) {
      return;
    }
    for (const cmd of frame.commands) {
      if (cmd.playerId !== frame.playerId) {
        return;
      }
    }
    for (const handler of [...this.commandHandlers]) {
      handler(structuredClone(frame));
    }
  }

  /** Internal delivery hook used by LoopbackBus. Invalid incoming frames are safely dropped. */
  public receiveStateHashFrame(frame: StateHashFrame): void {
    if (this.state !== 'connected') {
      return;
    }
    if (!matchesConfiguredSlot(frame.playerId, frame.teamId, this.players)) {
      return;
    }
    for (const handler of [...this.stateHashHandlers]) {
      handler({ ...frame });
    }
  }

  private ensureConnected(operation: string): void {
    if (this.state !== 'connected') {
      throw new Error(`Cannot call ${operation} while transport state is "${this.state}".`);
    }
  }
}

export function validatePlayerSlots(players: readonly TransportPlayerSlot[]): void {
  validatePlayerCount(players.length);
  const seenIds = new Set<PlayerId>();
  for (const slot of players) {
    if (!Number.isInteger(slot.playerId) || slot.playerId < 0 || slot.playerId >= MAX_LOCKSTEP_PLAYERS) {
      throw new RangeError(
        `playerId must be an integer in [0, ${MAX_LOCKSTEP_PLAYERS - 1}] (received ${slot.playerId}).`
      );
    }
    if (!Number.isInteger(slot.teamId) || slot.teamId < 0 || slot.teamId >= MAX_LOCKSTEP_PLAYERS) {
      throw new RangeError(
        `teamId must be an integer in [0, ${MAX_LOCKSTEP_PLAYERS - 1}] (received ${slot.teamId}).`
      );
    }
    if (seenIds.has(slot.playerId)) {
      throw new Error(`Duplicate playerId ${slot.playerId} in player slots.`);
    }
    seenIds.add(slot.playerId);
  }
}

export function validateLocalSlot(
  localPlayerId: PlayerId,
  localTeamId: TeamId,
  players: readonly TransportPlayerSlot[]
): void {
  const match = players.find((slot) => slot.playerId === localPlayerId);
  if (!match) {
    throw new Error(
      `localPlayerId ${localPlayerId} is not present in the configured player slots.`
    );
  }
  if (match.teamId !== localTeamId) {
    throw new Error(
      `localTeamId ${localTeamId} does not match playerId ${localPlayerId}'s configured teamId ${match.teamId}.`
    );
  }
}

export function matchesConfiguredSlot(
  playerId: PlayerId,
  teamId: TeamId,
  players: readonly TransportPlayerSlot[]
): boolean {
  return players.some((slot) => slot.playerId === playerId && slot.teamId === teamId);
}

export function validateFrameCommandOwnership<TCommand extends LockstepCommand>(
  framePlayerId: PlayerId,
  commands: readonly TCommand[]
): void {
  for (const cmd of commands) {
    if (cmd.playerId !== framePlayerId) {
      throw new Error(
        `Command playerId mismatch: command targets playerId ${cmd.playerId} inside frame owned by playerId ${framePlayerId}.`
      );
    }
  }
}

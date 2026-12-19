/**
 * Deterministic Lockstep Coordinator (`LockstepSession`) for ZERO DAY BREACH.
 *
 * Guarantees bit-exact multi-peer simulation synchronization:
 * - Configurable `inputDelayTicks` (default 2 ticks = 100ms at 20 Hz)
 * - Configurable `hashIntervalTicks` (default 20 ticks = 1s at 20 Hz)
 * - Strict tick barrier: never advances `currentTick` until all active peers' frames have arrived
 * - Deterministic command merge sorted by `(playerId, index)`
 * - Periodic state-hash cross-check with immediate `onDesync` callback on mismatch
 */

import {
  MAX_LOCKSTEP_PLAYERS,
  type CommandFrame,
  type LockstepCommand,
  type MatchTransport,
  type PlayerId,
  type StateHashFrame,
  type Unsubscribe,
} from './transport.js';

export const DEFAULT_INPUT_DELAY_TICKS = 2;
export const DEFAULT_HASH_INTERVAL_TICKS = 20;
export const MAX_LOCKSTEP_FUTURE_TICKS = 60;

export type DesyncHandler = (
  tick: number,
  localHash: number,
  remoteHash: number,
  remotePlayerId: PlayerId
) => void;

export interface LockstepSessionConfig {
  readonly localPlayerId: PlayerId;
  /** Active player IDs participating in lockstep (1..4 unique integers). */
  readonly playerIds: readonly PlayerId[];
  /** Input delay in ticks (default 2 ticks = 100ms at 20 Hz). */
  readonly inputDelayTicks?: number;
  /** State hash cross-check interval in ticks (default 20 ticks = 1s at 20 Hz). */
  readonly hashIntervalTicks?: number;
  readonly onDesync?: DesyncHandler;
}

export interface TickBarrierResult<TCommand extends LockstepCommand = LockstepCommand> {
  readonly ready: boolean;
  readonly tick: number;
  readonly commands: readonly TCommand[];
  readonly missingPlayerIds: readonly PlayerId[];
}

export class LockstepSession<TCommand extends LockstepCommand = LockstepCommand> {
  private readonly transport: MatchTransport<TCommand>;
  private readonly localPlayerId: PlayerId;
  private readonly playerIds: readonly PlayerId[];
  private readonly playerIdSet: ReadonlySet<PlayerId>;
  private readonly inputDelayTicks: number;
  private readonly hashIntervalTicks: number;
  private readonly onDesync: DesyncHandler | null;

  private currentTick = 0;
  private pendingLocalCommands: TCommand[] = [];
  private readonly sentLocalTicks = new Set<number>();
  private readonly framesByTick = new Map<number, Map<PlayerId, readonly TCommand[]>>();
  private readonly localHashes = new Map<number, number>();
  private readonly remoteHashes = new Map<number, Map<PlayerId, number>>();
  private readonly reportedDesyncKeys = new Set<string>();

  private unsubCommands: Unsubscribe | null = null;
  private unsubStateHash: Unsubscribe | null = null;
  private disposed = false;

  public constructor(
    transport: MatchTransport<TCommand>,
    config: LockstepSessionConfig
  ) {
    const inputDelayTicks = config.inputDelayTicks ?? DEFAULT_INPUT_DELAY_TICKS;
    const hashIntervalTicks = config.hashIntervalTicks ?? DEFAULT_HASH_INTERVAL_TICKS;

    if (!Number.isInteger(inputDelayTicks) || inputDelayTicks < 0) {
      throw new RangeError(
        `inputDelayTicks must be a non-negative integer (received ${inputDelayTicks}).`
      );
    }
    if (!Number.isInteger(hashIntervalTicks) || hashIntervalTicks < 1) {
      throw new RangeError(
        `hashIntervalTicks must be a positive integer (received ${hashIntervalTicks}).`
      );
    }
    if (config.playerIds.length === 0 || config.playerIds.length > MAX_LOCKSTEP_PLAYERS) {
      throw new RangeError(
        `LockstepSession playerIds length must be between 1 and ${MAX_LOCKSTEP_PLAYERS} (received ${config.playerIds.length}).`
      );
    }
    for (const pid of config.playerIds) {
      if (!Number.isInteger(pid) || pid < 0 || pid >= MAX_LOCKSTEP_PLAYERS) {
        throw new RangeError(
          `playerId must be an integer in [0, ${MAX_LOCKSTEP_PLAYERS - 1}] (received ${pid}).`
        );
      }
    }

    const sortedUnique = [...new Set(config.playerIds)].sort((a, b) => a - b);
    if (sortedUnique.length !== config.playerIds.length) {
      throw new Error('LockstepSession playerIds must be unique.');
    }
    if (!sortedUnique.includes(config.localPlayerId)) {
      throw new Error(
        `localPlayerId ${config.localPlayerId} must be included in playerIds.`
      );
    }

    this.transport = transport;
    this.localPlayerId = config.localPlayerId;
    this.playerIds = sortedUnique;
    this.playerIdSet = new Set(sortedUnique);
    this.inputDelayTicks = inputDelayTicks;
    this.hashIntervalTicks = hashIntervalTicks;
    this.onDesync = config.onDesync ?? null;

    // Pre-populate empty bootstrap frames for ticks [0 .. inputDelayTicks - 1]
    // so all peers can advance smoothly while initial delayed turns are in flight.
    for (let t = 0; t < this.inputDelayTicks; t++) {
      const tickMap = new Map<PlayerId, readonly TCommand[]>();
      for (const pid of this.playerIds) {
        tickMap.set(pid, []);
      }
      this.framesByTick.set(t, tickMap);
      this.sentLocalTicks.add(t);
    }

    this.unsubCommands = this.transport.onCommands((frame) => {
      this.handleIncomingCommandFrame(frame);
    });
    this.unsubStateHash = this.transport.onStateHash((frame) => {
      this.handleIncomingStateHash(frame);
    });
  }

  public getCurrentTick(): number {
    return this.currentTick;
  }

  public getInputDelayTicks(): number {
    return this.inputDelayTicks;
  }

  public getHashIntervalTicks(): number {
    return this.hashIntervalTicks;
  }

  /**
   * Queues a local player command to be broadcast for `currentTick + inputDelayTicks`.
   */
  public queueLocalCommand(command: TCommand): void {
    this.ensureNotDisposed();
    if (command.playerId !== this.localPlayerId) {
      throw new Error(
        `Cannot queue command for playerId ${command.playerId} on localPlayerId ${this.localPlayerId} session.`
      );
    }
    this.pendingLocalCommands.push(structuredClone(command));
  }

  /**
   * Explicitly flushes queued local commands for `currentTick + inputDelayTicks`
   * and broadcasts them via `MatchTransport.sendCommands`.
   */
  public flushLocalTurn(): number {
    this.ensureNotDisposed();
    const targetTick = this.currentTick + this.inputDelayTicks;
    if (!this.sentLocalTicks.has(targetTick)) {
      const stamped = this.pendingLocalCommands.map((cmd) => ({
        ...cmd,
        tick: targetTick,
      })) as TCommand[];

      // Broadcast BEFORE mutating local state so a transient transport error
      // never silently drops the turn or leaves pending commands lost.
      this.transport.sendCommands(targetTick, stamped);

      this.pendingLocalCommands = [];
      this.sentLocalTicks.add(targetTick);
      this.storeFrame(targetTick, this.localPlayerId, stamped);
    }
    return targetTick;
  }

  /**
   * Checks the tick barrier for `currentTick`:
   * - Flushes the local player's turn for `currentTick + inputDelayTicks` if not yet sent.
   * - If any active peer's frame for `currentTick` has not yet arrived, returns `{ ready: false }`
   *   WITHOUT advancing `currentTick`.
   * - If all peers' frames have arrived, merges commands deterministically sorted by
   *   `(playerId, index)`, advances `currentTick`, and returns `{ ready: true, tick, commands }`.
   */
  public tryAdvanceTick(): TickBarrierResult<TCommand> {
    this.ensureNotDisposed();
    this.flushLocalTurn();

    const tick = this.currentTick;
    const tickMap = this.framesByTick.get(tick);
    const missingPlayerIds: PlayerId[] = [];

    for (const pid of this.playerIds) {
      if (!tickMap || !tickMap.has(pid)) {
        missingPlayerIds.push(pid);
      }
    }

    if (missingPlayerIds.length > 0) {
      return {
        ready: false,
        tick,
        commands: [],
        missingPlayerIds,
      };
    }

    // Deterministic merge: playerIds is sorted ascending, and each player's array preserves index order.
    const merged: TCommand[] = [];
    for (const pid of this.playerIds) {
      const playerCmds = tickMap!.get(pid);
      if (playerCmds) {
        for (const cmd of playerCmds) {
          merged.push(structuredClone(cmd));
        }
      }
    }

    this.framesByTick.delete(tick);
    this.sentLocalTicks.delete(tick);
    this.currentTick = tick + 1;

    return {
      ready: true,
      tick,
      commands: merged,
      missingPlayerIds: [],
    };
  }

  /**
   * Records and broadcasts the local simulation state hash every `hashIntervalTicks`,
   * immediately cross-checking against any received remote hashes for `tick`.
   */
  public reportLocalStateHash(tick: number, hash: number): boolean {
    this.ensureNotDisposed();
    if (!Number.isInteger(tick) || tick < 0) {
      throw new RangeError(`tick must be a non-negative integer (received ${tick}).`);
    }
    if (!Number.isInteger(hash)) {
      throw new RangeError(`hash must be an integer (received ${hash}).`);
    }
    if (tick === 0 || tick % this.hashIntervalTicks !== 0) {
      return false;
    }

    const uint32 = hash >>> 0;
    this.localHashes.set(tick, uint32);
    this.transport.sendStateHash(tick, uint32);
    this.checkHashesForTick(tick);
    this.pruneOldHashes(tick);
    return true;
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.unsubCommands?.();
    this.unsubStateHash?.();
    this.unsubCommands = null;
    this.unsubStateHash = null;
    this.framesByTick.clear();
    this.localHashes.clear();
    this.remoteHashes.clear();
    this.reportedDesyncKeys.clear();
    this.sentLocalTicks.clear();
    this.pendingLocalCommands = [];
  }

  private handleIncomingCommandFrame(frame: CommandFrame<TCommand>): void {
    if (this.disposed) {
      return;
    }
    if (!this.playerIdSet.has(frame.playerId)) {
      return;
    }
    if (
      !Number.isInteger(frame.tick) ||
      frame.tick < this.currentTick ||
      frame.tick > this.currentTick + this.inputDelayTicks + MAX_LOCKSTEP_FUTURE_TICKS
    ) {
      return;
    }
    // Ignore local echo if we already recorded our local frame for this tick.
    if (frame.playerId === this.localPlayerId && this.sentLocalTicks.has(frame.tick)) {
      return;
    }
    this.storeFrame(frame.tick, frame.playerId, frame.commands);
  }

  private handleIncomingStateHash(frame: StateHashFrame): void {
    if (this.disposed) {
      return;
    }
    if (frame.playerId === this.localPlayerId || !this.playerIdSet.has(frame.playerId)) {
      return;
    }
    if (
      !Number.isInteger(frame.tick) ||
      frame.tick < 0 ||
      frame.tick > this.currentTick + this.inputDelayTicks + MAX_LOCKSTEP_FUTURE_TICKS
    ) {
      return;
    }

    let perTick = this.remoteHashes.get(frame.tick);
    if (!perTick) {
      perTick = new Map<PlayerId, number>();
      this.remoteHashes.set(frame.tick, perTick);
    }
    perTick.set(frame.playerId, frame.hash >>> 0);
    this.checkHashesForTick(frame.tick);
  }

  private checkHashesForTick(tick: number): void {
    const localHash = this.localHashes.get(tick);
    const remotes = this.remoteHashes.get(tick);
    if (localHash === undefined || !remotes) {
      return;
    }

    for (const [remotePlayerId, remoteHash] of remotes.entries()) {
      if (remoteHash !== localHash) {
        const key = `${tick}:${remotePlayerId}`;
        if (!this.reportedDesyncKeys.has(key)) {
          this.reportedDesyncKeys.add(key);
          this.onDesync?.(tick, localHash, remoteHash, remotePlayerId);
        }
      }
    }
  }

  private storeFrame(tick: number, playerId: PlayerId, commands: readonly TCommand[]): void {
    let tickMap = this.framesByTick.get(tick);
    if (!tickMap) {
      tickMap = new Map<PlayerId, readonly TCommand[]>();
      this.framesByTick.set(tick, tickMap);
    }
    if (!tickMap.has(playerId)) {
      tickMap.set(playerId, structuredClone(commands));
    }
  }

  private pruneOldHashes(currentHashTick: number): void {
    const minTickToKeep = currentHashTick - this.hashIntervalTicks * 10;
    if (minTickToKeep <= 0) {
      return;
    }
    for (const tick of this.localHashes.keys()) {
      if (tick < minTickToKeep) {
        this.localHashes.delete(tick);
      }
    }
    for (const tick of this.remoteHashes.keys()) {
      if (tick < minTickToKeep) {
        this.remoteHashes.delete(tick);
      }
    }
    for (const key of this.reportedDesyncKeys) {
      const sep = key.indexOf(':');
      const tickNum = sep > 0 ? Number(key.slice(0, sep)) : NaN;
      if (Number.isFinite(tickNum) && tickNum < minTickToKeep) {
        this.reportedDesyncKeys.delete(key);
      }
    }
  }

  private ensureNotDisposed(): void {
    if (this.disposed) {
      throw new Error('LockstepSession has been disposed.');
    }
  }
}

/**
 * GameSession Orchestrator for ZERO DAY BREACH.
 *
 * Connects:
 * - Deterministic 20 Hz simulation (@zdb/sim)
 * - Dual-layer TacticalAI (SCRIPT_KIDDIE, SYNDICATE, APT_GHOST, CORP_ICE)
 * - LocalLoopbackTransport + Zero-Signup Ed25519 Identity (@zdb/net-protocol)
 * - Three.js 3D SceneManager + Procedural AudioSynth
 *
 * Modes:
 * - TITLE_ATTRACT: Live 3D AI-vs-AI battle behind Title Screen (auto Net Lens demo)
 * - SOLO_VS_AI: Player 0 vs AI (with 1-tap Auto-Pilot <-> Manual Takeover)
 * - SIM_LAB: Public AI-vs-AI Spectator (1x/2x/4x/8x, Pause, Step, Personalities, Manual Takeover)
 * - REPLAY: Peak Breach Highlight 3D Replay + "Take Over From Here vs. AI"
 */

import {
  AbilityType,
  AiPersonality,
  DaemonType,
  GameCommand,
  MapId,
  MatchConfig,
  PeakBreachWindow,
  RecordedCommand,
  ReplayData,
  SimEvent,
  SimState,
  TacticalAI,
  computeStateHash,
  createInitialState,
  decodeReplay,
  detectPeakBreachMoment,
  encodeReplay,
  stepSimulation,
} from '@zdb/sim';
import {
  DEFAULT_IDENTITY_STORAGE_KEY,
  LocalLoopbackTransport,
  PlayerIdentity,
  getDefaultIdentityStorage,
  loadOrCreateIdentity,
  sanitizeCallsign,
} from '@zdb/net-protocol';
import type { AudioSynth } from '../render/AudioSynth.js';
import type {
  PerfTelemetry,
  QualityMode,
  SceneManager,
} from '../render/SceneManager.js';

export type SessionMode = 'TITLE_ATTRACT' | 'SOLO_VS_AI' | 'SIM_LAB' | 'REPLAY';
export type SimSpeed = 1 | 2 | 4 | 8;

export interface MatchSummary {
  mapId: MapId;
  winnerTeamId: number | null;
  victoryReason: SimState['victoryReason'];
  totalTicks: number;
  finalHash: number;
  replayBytes: number;
  peakWindow: PeakBreachWindow;
  turretsHijacked: number;
  enemiesEliminated: number;
}

const TICK_MS = 50; // 20 Hz fixed simulation timestep

function cloneForInterp(state: SimState): SimState {
  return {
    ...state,
    operatives: state.operatives.map((o) => ({ ...o })),
    daemons: state.daemons.map((d) => ({ ...d })),
  };
}

export class GameSession {
  public readonly scene: SceneManager;
  public readonly audio: AudioSynth;

  private mode: SessionMode = 'TITLE_ATTRACT';
  private mapId: MapId = 'NEO_SHIBUYA_ROOFTOP';
  private cyanAiPersonality: AiPersonality = 'SYNDICATE';
  private magentaAiPersonality: AiPersonality = 'APT_GHOST';

  private matchConfig: MatchConfig;
  private currState: SimState;
  private prevState: SimState | null = null;

  private cyanAi: TacticalAI;
  private magentaAi: TacticalAI;
  private autoPilot = true;
  private paused = false;
  private simSpeed: SimSpeed = 1;

  // Player selection / HUD state
  private selectedOperativeIds: number[] = [];
  private selectedNodeId: number | null = null;
  private selectedDaemon: DaemonType = 'DDOS';
  private armedAbility: AbilityType | null = null;

  // Transport & command queue
  private transport: LocalLoopbackTransport<GameCommand> | null = null;
  private queuedCommands: GameCommand[] = [];

  // Replay recording & playback
  private recordedCommands: RecordedCommand[] = [];
  private allEvents: SimEvent[] = [];
  private lastSummary: MatchSummary | null = null;
  private lastEncodedReplay: string | null = null;
  private replayData: ReplayData | null = null;
  private replayCmdCursor = 0;
  private activePeakWindow: PeakBreachWindow | null = null;

  // Identity
  private identity: PlayerIdentity | null = null;

  // Loop & attract timers
  private rafId = 0;
  private lastFrameMs = 0;
  private accumulatorMs = 0;
  private attractLensTimer = 0;
  private latestStateHash = 0;
  private activeRecorder: MediaRecorder | null = null;
  private clipStopTimer: number | null = null;
  private disposed = false;

  private onHudTick: ((nowMs: number) => void) | null = null;

  constructor(scene: SceneManager, audio: AudioSynth) {
    this.scene = scene;
    this.audio = audio;

    this.matchConfig = {
      mapId: this.mapId,
      seed: 2077,
    };
    this.currState = createInitialState(this.matchConfig);
    this.prevState = cloneForInterp(this.currState);
    this.latestStateHash = computeStateHash(this.currState);

    this.cyanAi = new TacticalAI(0, 0, this.cyanAiPersonality);
    this.magentaAi = new TacticalAI(1, 1, this.magentaAiPersonality);

    this.scene.loadArena(this.currState);
    void this.initTransport();
    void this.initIdentity();
  }

  private async initIdentity(): Promise<void> {
    try {
      this.identity = await loadOrCreateIdentity();
    } catch {
      this.identity = null;
    }
  }

  private async initTransport(): Promise<void> {
    if (this.transport) {
      await this.transport.disconnect();
    }
    const transport = new LocalLoopbackTransport<GameCommand>({
      localPlayerId: 0,
      localTeamId: 0,
      players: [
        { playerId: 0, teamId: 0 },
        { playerId: 1, teamId: 1 },
      ],
      echoSelf: true,
    });
    transport.onCommands((frame) => {
      for (let i = 0; i < frame.commands.length; i++) {
        this.queuedCommands.push(frame.commands[i]);
      }
    });
    await transport.connect();
    if (this.disposed) {
      void transport.disconnect();
      return;
    }
    this.transport = transport;
  }

  public setHudCallback(cb: (nowMs: number) => void): void {
    this.onHudTick = cb;
  }

  public startLoop(): void {
    if (this.rafId !== 0) return;
    this.lastFrameMs = performance.now();
    const tick = (nowMs: number): void => {
      if (this.disposed) return;
      const dtMs = Math.min(Math.max(nowMs - this.lastFrameMs, 1), 100);
      this.lastFrameMs = nowMs;

      this.updateSimulation(dtMs);
      const alpha = this.paused ? 1 : Math.min(1, this.accumulatorMs / TICK_MS);
      this.scene.renderFrame(this.prevState, this.currState, alpha, dtMs / 1000);

      if (this.onHudTick) {
        this.onHudTick(nowMs);
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private updateSimulation(dtMs: number): void {
    if (this.mode === 'TITLE_ATTRACT') {
      this.attractLensTimer += dtMs;
      if (this.attractLensTimer >= 12000) {
        this.attractLensTimer = 0;
        this.scene.setCyberLens(!this.scene.isCyberLensActive());
      }
    }

    if (this.paused) return;

    this.accumulatorMs += dtMs * this.simSpeed;
    // Cap catch-up steps per animation frame so 8x stays responsive on mobile
    let steps = 0;
    const maxSteps = this.simSpeed * 2;
    while (this.accumulatorMs >= TICK_MS && steps < maxSteps) {
      this.stepOneTick();
      this.accumulatorMs -= TICK_MS;
      steps++;
    }
    if (this.accumulatorMs > TICK_MS * 4) {
      this.accumulatorMs = 0;
    }
  }

  public stepOneTick(): void {
    if (this.currState.winnerTeamId !== null) {
      if (this.mode === 'TITLE_ATTRACT') {
        this.startTitleAttract(this.mapId);
      }
      return;
    }

    this.prevState = cloneForInterp(this.currState);

    if (this.mode === 'REPLAY' && this.replayData) {
      const nextTick = this.currState.tick + 1;
      const cmds: GameCommand[] = [];
      while (
        this.replayCmdCursor < this.replayData.commands.length &&
        this.replayData.commands[this.replayCmdCursor].tick <= nextTick
      ) {
        cmds.push(this.replayData.commands[this.replayCmdCursor].cmd);
        this.replayCmdCursor++;
      }
      const events = stepSimulation(this.currState, cmds);
      this.handlePostStep(events, false);
      return;
    }

    // Gather AI commands for AI-controlled teams
    const frameCmds: GameCommand[] = [];
    if (this.queuedCommands.length > 0) {
      for (let i = 0; i < this.queuedCommands.length; i++) {
        frameCmds.push(this.queuedCommands[i]);
      }
      this.queuedCommands.length = 0;
    }

    const cyanIsAi =
      this.mode === 'TITLE_ATTRACT' ||
      (this.mode === 'SIM_LAB' && this.autoPilot) ||
      (this.mode === 'SOLO_VS_AI' && this.autoPilot);

    if (cyanIsAi) {
      const aiCmds = this.cyanAi.decide(this.currState);
      for (let i = 0; i < aiCmds.length; i++) frameCmds.push(aiCmds[i]);
    }

    const enemyCmds = this.magentaAi.decide(this.currState);
    for (let i = 0; i < enemyCmds.length; i++) frameCmds.push(enemyCmds[i]);

    const execTick = this.currState.tick + 1;
    for (let i = 0; i < frameCmds.length; i++) {
      this.recordedCommands.push({ tick: execTick, cmd: frameCmds[i] });
    }

    const events = stepSimulation(this.currState, frameCmds);
    this.handlePostStep(events, true);
  }

  private handlePostStep(events: SimEvent[], recordEvents: boolean): void {
    if (recordEvents && events.length > 0) {
      for (let i = 0; i < events.length; i++) {
        this.allEvents.push(events[i]);
      }
    }

    if (events.length > 0) {
      this.scene.ingestEvents(events);
      if (this.mode !== 'TITLE_ATTRACT') {
        this.audio.handleEvents(events, 0);
      }
    }

    this.latestStateHash = computeStateHash(this.currState);

    if (
      this.currState.winnerTeamId !== null &&
      this.mode !== 'TITLE_ATTRACT' &&
      this.mode !== 'REPLAY' &&
      !this.lastSummary
    ) {
      this.finalizeMatchSummary();
    }
  }

  private finalizeMatchSummary(): void {
    const replay: ReplayData = {
      version: 1,
      config: this.matchConfig,
      totalTicks: this.currState.tick,
      finalHash: this.latestStateHash,
      winnerTeamId: this.currState.winnerTeamId,
      victoryReason: this.currState.victoryReason,
      commands: this.recordedCommands,
    };
    const encoded = encodeReplay(replay);
    this.lastEncodedReplay = encoded;
    const peakWindow = detectPeakBreachMoment(
      this.allEvents,
      this.currState.tick,
      200
    );
    const stats0 = this.currState.stats[0];
    const stats1 = this.currState.stats[1];

    this.lastSummary = {
      mapId: this.currState.mapId,
      winnerTeamId: this.currState.winnerTeamId,
      victoryReason: this.currState.victoryReason,
      totalTicks: this.currState.tick,
      finalHash: this.latestStateHash,
      replayBytes: new TextEncoder().encode(encoded).byteLength,
      peakWindow,
      turretsHijacked:
        (stats0?.turretsHijacked ?? 0) + (stats1?.turretsHijacked ?? 0),
      enemiesEliminated:
        (stats0?.enemiesEliminated ?? 0) + (stats1?.enemiesEliminated ?? 0),
    };
  }

  // --- Mode Transitions ---

  public startTitleAttract(mapId: MapId = this.mapId): void {
    this.mode = 'TITLE_ATTRACT';
    this.autoPilot = true;
    this.simSpeed = 1;
    this.paused = false;
    this.attractLensTimer = 0;
    this.scene.setCyberLens(false);
    this.resetMatch(mapId, (Date.now() & 0xffff) || 2077);
  }

  public startSoloMatch(
    mapId: MapId = this.mapId,
    opponentAi: AiPersonality = this.magentaAiPersonality
  ): void {
    this.mode = 'SOLO_VS_AI';
    this.magentaAiPersonality = opponentAi;
    this.magentaAi.personality = opponentAi;
    this.autoPilot = false;
    this.simSpeed = 1;
    this.paused = false;
    this.scene.setCyberLens(false);
    this.resetMatch(mapId, (Date.now() & 0xffffff) || 1337);
  }

  public startSimLab(
    mapId: MapId = this.mapId,
    cyanAi: AiPersonality = this.cyanAiPersonality,
    magentaAi: AiPersonality = this.magentaAiPersonality
  ): void {
    this.mode = 'SIM_LAB';
    this.cyanAiPersonality = cyanAi;
    this.magentaAiPersonality = magentaAi;
    this.cyanAi.personality = cyanAi;
    this.magentaAi.personality = magentaAi;
    this.autoPilot = true;
    this.simSpeed = 2;
    this.paused = false;
    this.scene.setCyberLens(false);
    this.resetMatch(mapId, (Date.now() & 0xffffff) || 4242);
  }

  public playPeakBreachReplay(): boolean {
    if (!this.lastEncodedReplay || !this.lastSummary) return false;
    const decoded = decodeReplay(this.lastEncodedReplay);
    this.replayData = decoded;
    this.activePeakWindow = this.lastSummary.peakWindow;
    this.mode = 'REPLAY';
    this.paused = false;
    this.simSpeed = 1;
    this.armedAbility = null;

    // Fast-forward deterministically to Peak Breach startTick
    const state = createInitialState(decoded.config);
    let cursor = 0;
    const targetStart = Math.max(0, this.activePeakWindow.startTick);
    while (state.tick < targetStart && state.winnerTeamId === null) {
      const nextTick = state.tick + 1;
      const cmds: GameCommand[] = [];
      while (
        cursor < decoded.commands.length &&
        decoded.commands[cursor].tick <= nextTick
      ) {
        cmds.push(decoded.commands[cursor].cmd);
        cursor++;
      }
      stepSimulation(state, cmds);
    }

    this.currState = state;
    this.prevState = cloneForInterp(state);
    this.replayCmdCursor = cursor;
    this.latestStateHash = computeStateHash(state);
    this.scene.loadArena(state);
    this.accumulatorMs = 0;
    return true;
  }

  /** Interactive Replay Takeover: jump directly into SOLO_VS_AI from the current replay tick! */
  public takeOverFromReplay(): void {
    if (this.mode !== 'REPLAY') return;
    if (this.replayData) {
      this.recordedCommands = this.replayData.commands.slice(
        0,
        this.replayCmdCursor
      );
      this.matchConfig = this.replayData.config;
    } else {
      this.recordedCommands = [];
    }
    this.allEvents = [];
    this.queuedCommands.length = 0;
    this.mode = 'SOLO_VS_AI';
    this.autoPilot = false;
    this.paused = false;
    this.simSpeed = 1;
    this.replayData = null;
    this.lastSummary = null;
    this.activePeakWindow = null;
  }

  private resetMatch(mapId: MapId, seed: number): void {
    this.mapId = mapId;
    this.matchConfig = { mapId, seed };
    this.currState = createInitialState(this.matchConfig);
    this.prevState = cloneForInterp(this.currState);
    this.latestStateHash = computeStateHash(this.currState);
    this.queuedCommands.length = 0;
    this.recordedCommands = [];
    this.allEvents = [];
    this.lastSummary = null;
    this.replayData = null;
    this.activePeakWindow = null;
    this.selectedOperativeIds = [];
    this.selectedNodeId = null;
    this.armedAbility = null;
    this.accumulatorMs = 0;
    this.scene.loadArena(this.currState);
  }

  // --- Commands & Controls ---

  public issuePlayerCommand(cmd: GameCommand): void {
    if (this.mode === 'TITLE_ATTRACT' || this.mode === 'REPLAY') return;
    // Automatically hand control to user if they issue a direct command during Auto-Pilot
    if (this.autoPilot && cmd.playerId === 0) {
      this.autoPilot = false;
    }
    if (this.transport && this.transport.getState() === 'connected') {
      this.transport.sendCommands(this.currState.tick + 1, [cmd]);
    } else {
      this.queuedCommands.push(cmd);
    }
  }

  public rallyAllOperatives(): void {
    const vault = this.currState.nodes.find((n) => n.type === 'AIRGAP_VAULT');
    if (!vault) return;
    const ids = this.currState.operatives
      .filter((o) => o.teamId === 0 && o.hp > 0)
      .map((o) => o.id);
    if (ids.length === 0) return;
    this.selectedOperativeIds = ids;
    this.issuePlayerCommand({
      type: 'MOVE_OPERATIVES',
      playerId: 0,
      operativeIds: ids,
      targetX: vault.x,
      targetY: vault.y,
    });
  }

  public toggleCyberLens(): void {
    const next = !this.scene.isCyberLensActive();
    this.scene.setCyberLens(next);
    this.audio.playNetLensToggle(next);
  }

  public setAutoPilot(enabled: boolean): void {
    this.autoPilot = enabled;
  }

  public isAutoPilot(): boolean {
    return this.autoPilot;
  }

  public setSimSpeed(speed: SimSpeed): void {
    this.simSpeed = speed;
  }

  public getSimSpeed(): SimSpeed {
    return this.simSpeed;
  }

  public setPaused(paused: boolean): void {
    this.paused = paused;
  }

  public isPaused(): boolean {
    return this.paused;
  }

  public setCyanAiPersonality(p: AiPersonality): void {
    this.cyanAiPersonality = p;
    this.cyanAi.personality = p;
  }

  public setMagentaAiPersonality(p: AiPersonality): void {
    this.magentaAiPersonality = p;
    this.magentaAi.personality = p;
  }

  public getCyanAiPersonality(): AiPersonality {
    return this.cyanAiPersonality;
  }

  public getMagentaAiPersonality(): AiPersonality {
    return this.magentaAiPersonality;
  }

  public setQualityMode(mode: QualityMode): void {
    this.scene.setQualityMode(mode);
  }

  public setSelectedOperatives(ids: number[]): void {
    this.selectedOperativeIds = ids;
  }

  public getSelectedOperatives(): number[] {
    return this.selectedOperativeIds;
  }

  public setSelectedNode(nodeId: number | null): void {
    this.selectedNodeId = nodeId;
  }

  public getSelectedNode(): number | null {
    return this.selectedNodeId;
  }

  public setSelectedDaemon(daemon: DaemonType): void {
    this.selectedDaemon = daemon;
  }

  public getSelectedDaemon(): DaemonType {
    return this.selectedDaemon;
  }

  public setArmedAbility(ability: AbilityType | null): void {
    this.armedAbility = ability;
  }

  public getArmedAbility(): AbilityType | null {
    return this.armedAbility;
  }

  public getMode(): SessionMode {
    return this.mode;
  }

  public getMapId(): MapId {
    return this.mapId;
  }

  public getState(): SimState {
    return this.currState;
  }

  public getStateHash(): number {
    return this.latestStateHash;
  }

  public getSummary(): MatchSummary | null {
    return this.lastSummary;
  }

  public getActivePeakWindow(): PeakBreachWindow | null {
    return this.activePeakWindow;
  }

  public getPerfTelemetry(): PerfTelemetry {
    return this.scene.getPerfTelemetry();
  }

  public getCallsign(): string {
    return this.identity?.callsign ?? 'RUNNER_01';
  }

  public async updateCallsign(raw: string): Promise<string> {
    const clean = sanitizeCallsign(raw);
    if (this.identity) {
      const updated: PlayerIdentity = {
        ...this.identity,
        callsign: clean,
      };
      this.identity = updated;
      try {
        const storage = getDefaultIdentityStorage();
        await storage.setItem(
          DEFAULT_IDENTITY_STORAGE_KEY,
          JSON.stringify(updated)
        );
      } catch {
        // Ignore storage write failure in restricted contexts
      }
    }
    return clean;
  }

  /** Generate shareable emoji Breach Card text for viral sharing. */
  public buildBreachCardText(): string {
    const s = this.lastSummary;
    if (!s) return 'ZERO DAY BREACH // LIVE MATCH';
    const sec = Math.floor(s.totalTicks / 20);
    const mm = String(Math.floor(sec / 60)).padStart(2, '0');
    const ss = String(sec % 60).padStart(2, '0');
    const winLabel =
      s.winnerTeamId === 0
        ? '🟦 CYAN VICTORY'
        : s.winnerTeamId === 1
          ? '🟥 MAGENTA VICTORY'
          : '⚡ DRAW';
    return [
      `⚡ ZERO DAY BREACH // ${s.mapId.replace(/_/g, ' ')}`,
      `${winLabel} (${s.victoryReason.replace(/_/g, ' ')}) in ${mm}:${ss}`,
      `👤 ${this.getCallsign()} | 🎯 ${s.enemiesEliminated} KOs | 🔓 ${s.turretsHijacked} Turret Hijacks`,
      `🔥 Peak Breach: ${s.peakWindow.summary}`,
      `🔐 Hash: 0x${(s.finalHash >>> 0).toString(16).padStart(8, '0')} (${s.replayBytes}B replay)`,
    ].join('\n');
  }

  /** Optional 8s WebM highlight clip capture via <canvas>.captureStream(). */
  public recordHighlightClip(durationMs = 8000): Promise<string> {
    const canvas = this.scene.getCanvas();
    if (
      typeof canvas.captureStream !== 'function' ||
      typeof MediaRecorder === 'undefined'
    ) {
      return Promise.resolve('Clip capture unsupported in this browser.');
    }

    if (this.clipStopTimer !== null) {
      window.clearTimeout(this.clipStopTimer);
      this.clipStopTimer = null;
    }
    if (this.activeRecorder && this.activeRecorder.state === 'recording') {
      return Promise.resolve('Already recording clip...');
    }

    return new Promise((resolve) => {
      try {
        const stream = canvas.captureStream(30);
        const preferredMime = MediaRecorder.isTypeSupported(
          'video/webm;codecs=vp9'
        )
          ? 'video/webm;codecs=vp9'
          : MediaRecorder.isTypeSupported('video/webm')
            ? 'video/webm'
            : undefined;
        const recorder = preferredMime
          ? new MediaRecorder(stream, { mimeType: preferredMime })
          : new MediaRecorder(stream);
        this.activeRecorder = recorder;
        const chunks: BlobPart[] = [];

        const clearStopTimer = (): void => {
          if (this.clipStopTimer !== null) {
            window.clearTimeout(this.clipStopTimer);
            this.clipStopTimer = null;
          }
        };

        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunks.push(ev.data);
        };
        recorder.onstop = () => {
          clearStopTimer();
          this.activeRecorder = null;
          stream.getTracks().forEach((t) => t.stop());
          if (chunks.length === 0) {
            resolve('No video frames captured.');
            return;
          }
          const mimeType = recorder.mimeType || preferredMime || 'video/webm';
          const blob = new Blob(chunks, { type: mimeType });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `zdb-peak-breach-${Date.now()}.webm`;
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 5000);
          resolve(`Saved ${(blob.size / 1024).toFixed(0)} KB clip!`);
        };
        recorder.onerror = () => {
          clearStopTimer();
          this.activeRecorder = null;
          stream.getTracks().forEach((t) => t.stop());
          resolve('Clip capture failed.');
        };

        recorder.start();
        this.clipStopTimer = window.setTimeout(() => {
          this.clipStopTimer = null;
          if (recorder.state === 'recording') {
            recorder.stop();
          }
        }, durationMs);
      } catch {
        this.activeRecorder = null;
        resolve('Clip capture unavailable.');
      }
    });
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.rafId !== 0) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    if (this.clipStopTimer !== null) {
      window.clearTimeout(this.clipStopTimer);
      this.clipStopTimer = null;
    }
    if (this.activeRecorder && this.activeRecorder.state === 'recording') {
      try {
        this.activeRecorder.stop();
      } catch {
        // Ignore stop errors during teardown
      }
    }
    if (this.transport) {
      void this.transport.disconnect();
      this.transport = null;
    }
    this.scene.dispose();
    this.audio.dispose();
  }
}

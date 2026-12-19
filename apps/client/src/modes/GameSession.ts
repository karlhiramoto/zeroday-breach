/**
 * GameSession Orchestrator for ZERO DAY BREACH (Phase 1 + Phase 2 P2P WebRTC).
 *
 * Connects:
 * - Deterministic 20 Hz simulation (@zdb/sim)
 * - Dual-layer TacticalAI (SCRIPT_KIDDIE, SYNDICATE, APT_GHOST, CORP_ICE)
 * - LocalLoopbackTransport + Pure STUN WebRtcStunTransport + LockstepSession + Ed25519 Identity (@zdb/net-protocol)
 * - Three.js 3D SceneManager + Procedural AudioSynth
 *
 * Modes:
 * - TITLE_ATTRACT: Live 3D AI-vs-AI battle behind Title Screen (auto Net Lens demo)
 * - SOLO_VS_AI: Player 0 vs AI (with 1-tap Auto-Pilot <-> Manual Takeover)
 * - SIM_LAB: Public AI-vs-AI Spectator (1x/2x/4x/8x, Pause, Step, Personalities, Manual Takeover)
 * - MULTIPLAYER_P2P: Pure STUN-only WebRTC DataChannel lockstep (0 cloud gameplay relay) + P2P Pings & Chat
 * - REPLAY: Peak Breach Highlight 3D Replay + "Take Over From Here vs. AI"
 */

import {
  ALL_MAP_IDS,
  AbilityType,
  AiPersonality,
  DaemonType,
  DailyOpConfig,
  FortressBlueprint,
  GameCommand,
  GameMode,
  MapId,
  MatchConfig,
  OpRank,
  PeakBreachWindow,
  RecordedCommand,
  ReplayData,
  SCALE,
  SimEvent,
  SimState,
  TacticalAI,
  applyFortressBlueprint,
  computeOpRank,
  computeStateHash,
  createInitialState,
  decodeReplay,
  detectPeakBreachMoment,
  encodeReplay,
  formatDailyBreachCard,
  stepSimulation,
} from '@zdb/sim';
import {
  DEFAULT_IDENTITY_STORAGE_KEY,
  LocalLoopbackTransport,
  LockstepSession,
  P2pChatMessage,
  P2pPingMessage,
  P2pPingType,
  PlayerIdentity,
  StrictNatDiagnostic,
  StrictNatError,
  TransportPlayerSlot,
  WebRtcStunTransport,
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
import {
  reportFortressResult,
  submitDailyScore,
} from '../net/socialClient.js';
import {
  TutorialGuide,
  type TutorialAction,
  type TutorialSnapshot,
} from '../ui/TutorialGuide.js';

export type SessionMode =
  | 'TITLE_ATTRACT'
  | 'SOLO_VS_AI'
  | 'SIM_LAB'
  | 'REPLAY'
  | 'MULTIPLAYER_P2P';
export type SimSpeed = 1 | 2 | 4 | 8;

export type P2pLobbyStatus =
  | 'idle'
  | 'connecting'
  | 'connected-lobby'
  | 'in-match'
  | 'error';

export interface MatchSummary {
  mapId: MapId;
  gameMode: GameMode;
  winnerTeamId: number | null;
  victoryReason: SimState['victoryReason'];
  totalTicks: number;
  finalHash: number;
  replayBytes: number;
  peakWindow: PeakBreachWindow;
  turretsHijacked: number;
  enemiesEliminated: number;
  opRank?: OpRank;
  dailyBreachCard?: string;
}

export interface P2pDesyncInfo {
  tick: number;
  localHash: number;
  remoteHash: number;
  remotePlayerId: number;
}

export interface P2pLobbySnapshot {
  open: boolean;
  status: P2pLobbyStatus;
  roomCode: string | null;
  signalingUrl: string;
  isHost: boolean;
  localPlayerId: number;
  localTeamId: number;
  signalingClosedAfterP2p: boolean;
  transportState: string;
  players: readonly TransportPlayerSlot[];
  readyByPlayer: ReadonlyMap<number, boolean>;
  chatLog: readonly P2pChatMessage[];
  diagnostic: StrictNatDiagnostic | null;
  errorText: string | null;
  peerDisconnectedInMatch: boolean;
  desync: P2pDesyncInfo | null;
  desyncCount: number;
  checkpointHashes: Readonly<Record<number, string>>;
  verifiedHashCount: number;
  lastPing: { msg: P2pPingMessage; receivedAtMs: number } | null;
}

const TICK_MS = 50; // 20 Hz fixed simulation timestep
const P2P_CTL_PREFIX = '__ZDB_CTL__:';

function cloneForInterp(state: SimState): SimState {
  return {
    ...state,
    operatives: state.operatives.map((o) => ({ ...o })),
    daemons: state.daemons.map((d) => ({ ...d })),
  };
}

function resolveDefaultSignalingUrl(): string {
  if (typeof window !== 'undefined') {
    const params = new URLSearchParams(window.location.search);
    const qp = params.get('signaling');
    if (qp && qp.trim().length > 0) {
      return qp.trim();
    }
  }
  const envUrl = (import.meta.env as Record<string, string | undefined>)[
    'VITE_SIGNALING_URL'
  ];
  if (envUrl && envUrl.trim().length > 0) {
    return envUrl.trim();
  }
  return 'http://127.0.0.1:8787';
}

/** Extract 6-char room code from `^/join/XXXXXX`, `?join=XXXXXX`, or `#join=XXXXXX`. */
export function parseJoinCodeFromLocation(): string | null {
  if (typeof window === 'undefined') return null;
  const pathMatch = window.location.pathname.match(/^\/join\/([A-Za-z0-9-]+)\/?$/i);
  const raw =
    pathMatch?.[1] ??
    new URLSearchParams(window.location.search).get('join') ??
    window.location.hash.match(/join=([A-Za-z0-9-]+)/i)?.[1] ??
    null;
  if (!raw) return null;
  const cleaned = raw.trim().toUpperCase().replace(/^ZDB-/, '');
  return /^[A-Z0-9]{6}$/.test(cleaned) ? cleaned : null;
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
  private coopPartnerAi: TacticalAI | null = null;
  private activeGameMode: GameMode = 'SKIRMISH';
  private activeDailyOp: DailyOpConfig | null = null;
  private activeFortress: { blueprint: FortressBlueprint; code?: string } | null = null;
  private autoPilot = true;
  private paused = false;
  private simSpeed: SimSpeed = 1;

  // Player selection / HUD state
  private selectedOperativeIds: number[] = [];
  private selectedNodeId: number | null = null;
  private selectedDaemon: DaemonType = 'DDOS';
  private armedAbility: AbilityType | null = null;

  // Local loopback transport & command queue
  private transport: LocalLoopbackTransport<GameCommand> | null = null;
  private queuedCommands: GameCommand[] = [];

  // Phase 2 P2P WebRTC + Lockstep state
  private p2pTransport: WebRtcStunTransport<GameCommand> | null = null;
  private lockstep: LockstepSession<GameCommand> | null = null;
  private p2pLobbyOpen = false;
  private p2pStatus: P2pLobbyStatus = 'idle';
  private p2pSignalingUrl = resolveDefaultSignalingUrl();
  private p2pDiagnostic: StrictNatDiagnostic | null = null;
  private p2pError: string | null = null;
  private p2pReadyByPlayer = new Map<number, boolean>();
  private p2pChatLog: P2pChatMessage[] = [];
  private p2pLastPing: { msg: P2pPingMessage; receivedAtMs: number } | null =
    null;
  private p2pDesync: P2pDesyncInfo | null = null;
  private p2pDesyncCount = 0;
  private p2pPeerDisconnectedInMatch = false;
  private p2pCheckpointHashes: Record<number, string> = {};
  private p2pRemoteHashes = new Map<number, number>();
  private p2pVerifiedTicks = new Set<number>();
  private lastP2pAiTick = -1;
  private p2pBarrierStallMs = 0;
  private p2pLocalAi: TacticalAI | null = null;
  private p2pUnsubs: Array<() => void> = [];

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
  private readonly tutorial = new TutorialGuide();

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

      try {
        this.updateSimulation(dtMs);
      } catch (err) {
        console.error('[ZDB] Simulation error:', err);
        if (this.mode === 'MULTIPLAYER_P2P') {
          this.handleP2pMatchDisconnect(
            err instanceof Error ? err.message : 'P2P transport error.'
          );
        }
      }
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

    const effectiveSpeed = this.mode === 'MULTIPLAYER_P2P' ? 1 : this.simSpeed;
    this.accumulatorMs += dtMs * effectiveSpeed;
    let steps = 0;
    const maxSteps = effectiveSpeed * 2;
    const prevTick = this.currState.tick;
    while (this.accumulatorMs >= TICK_MS && steps < maxSteps) {
      this.stepOneTick();
      this.accumulatorMs -= TICK_MS;
      steps++;
    }
    if (this.accumulatorMs > TICK_MS * 4) {
      this.accumulatorMs = 0;
    }

    // Detect sustained P2P lockstep barrier stalls (10s timeout -> disconnect cleanly)
    if (
      this.mode === 'MULTIPLAYER_P2P' &&
      this.p2pStatus === 'in-match' &&
      !this.p2pPeerDisconnectedInMatch &&
      this.p2pDesync === null &&
      this.currState.winnerTeamId === null
    ) {
      if (this.currState.tick > prevTick) {
        this.p2pBarrierStallMs = 0;
      } else {
        this.p2pBarrierStallMs += dtMs;
        if (this.p2pBarrierStallMs >= 10_000) {
          this.handleP2pMatchDisconnect(
            'Peer timed out at lockstep barrier (10s without response).'
          );
        }
      }
    }
  }

  public stepOneTick(): void {
    if (this.currState.winnerTeamId !== null) {
      if (this.mode === 'TITLE_ATTRACT') {
        this.startTitleAttract(this.mapId);
      }
      return;
    }

    // --- Phase 2: Pure STUN WebRTC P2P Lockstep Tick Barrier ---
    if (this.mode === 'MULTIPLAYER_P2P') {
      if (
        !this.lockstep ||
        this.p2pStatus !== 'in-match' ||
        this.p2pPeerDisconnectedInMatch ||
        this.p2pDesync !== null
      ) {
        return;
      }

      // If AI Auto-Pilot (P2P Test) is enabled, run decide() at most once per simulation tick
      if (
        this.autoPilot &&
        this.p2pLocalAi &&
        this.currState.tick !== this.lastP2pAiTick
      ) {
        this.lastP2pAiTick = this.currState.tick;
        const aiCmds = this.p2pLocalAi.decide(this.currState);
        for (let i = 0; i < aiCmds.length; i++) {
          this.lockstep.queueLocalCommand(aiCmds[i]);
        }
      }

      const barrier = this.lockstep.tryAdvanceTick();
      if (!barrier.ready) {
        return; // Strictly hold at tick barrier until remote peer frame arrives
      }

      this.prevState = cloneForInterp(this.currState);
      const execTick = this.currState.tick + 1;
      for (let i = 0; i < barrier.commands.length; i++) {
        this.recordedCommands.push({ tick: execTick, cmd: barrier.commands[i] });
      }
      const events = stepSimulation(this.currState, [...barrier.commands]);
      this.handlePostStep(events, true);

      const reported = this.lockstep.reportLocalStateHash(
        this.currState.tick,
        this.latestStateHash
      );
      if (reported) {
        const tick = this.currState.tick;
        const localUint = this.latestStateHash >>> 0;
        this.p2pCheckpointHashes[tick] = `0x${localUint.toString(16).padStart(8, '0')}`;
        const remoteHash = this.p2pRemoteHashes.get(tick);
        if (remoteHash !== undefined && remoteHash === localUint) {
          this.p2pVerifiedTicks.add(tick);
        }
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

    // In 2P Co-op vs Megacorp, allied Player 1 (Team 0) runs TacticalAI alongside Player 0
    if (this.activeGameMode === 'COOP_VS_AI' && this.coopPartnerAi) {
      const allyCmds = this.coopPartnerAi.decide(this.currState);
      for (let i = 0; i < allyCmds.length; i++) frameCmds.push(allyCmds[i]);
    }

    // Hold enemy AI while the 5-step interactive tutorial is active so new players aren't rushed
    if (!this.tutorial.isActive()) {
      const enemyCmds = this.magentaAi.decide(this.currState);
      for (let i = 0; i < enemyCmds.length; i++) frameCmds.push(enemyCmds[i]);
    }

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
        this.audio.handleEvents(events, this.getLocalTeamId());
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
    const won = this.currState.winnerTeamId === 0;
    const unitsLost = stats0?.operativesLost ?? 0;
    const hijacks0 = stats0?.turretsHijacked ?? 0;

    let opRank: OpRank | undefined;
    let dailyBreachCard: string | undefined;
    if (this.activeDailyOp) {
      opRank = computeOpRank(won, this.currState.tick, unitsLost, hijacks0);
      dailyBreachCard = formatDailyBreachCard(this.activeDailyOp, {
        won,
        ticks: this.currState.tick,
        unitsLost,
        turretsHijacked: hijacks0,
        victoryReason: this.currState.victoryReason,
        rank: opRank,
      });
      if (this.identity) {
        void submitDailyScore(
          this.p2pSignalingUrl,
          this.activeDailyOp.dateIsoUtc,
          this.identity,
          {
            replay: encoded,
            won,
            ticks: this.currState.tick,
            unitsLost,
            turretsHijacked: hijacks0,
            rank: opRank,
          }
        );
      }
    }

    if (this.activeFortress?.code) {
      void reportFortressResult(
        this.p2pSignalingUrl,
        this.activeFortress.code,
        won
      );
    }

    this.lastSummary = {
      mapId: this.currState.mapId,
      gameMode: this.activeGameMode,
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
      opRank,
      dailyBreachCard,
    };
  }

  // --- Phase 2: Pure STUN WebRTC Multiplayer Lobby & Match ---

  public openMultiplayerLobby(): void {
    this.p2pLobbyOpen = true;
    this.p2pError = null;
    this.p2pDiagnostic = null;
  }

  public closeMultiplayerLobby(): void {
    this.p2pLobbyOpen = false;
    void this.leaveP2pRoom();
  }

  public setSignalingUrl(url: string): void {
    this.p2pSignalingUrl = url.trim() || 'http://127.0.0.1:8787';
  }

  public async createP2pRoom(mapId: MapId = this.mapId): Promise<void> {
    this.mapId = mapId;
    await this.connectP2pRoom(undefined);
  }

  public async joinP2pRoom(roomCode: string): Promise<void> {
    const cleaned = roomCode.trim().toUpperCase().replace(/^ZDB-/, '');
    if (!/^[A-Z0-9]{6}$/.test(cleaned)) {
      this.p2pStatus = 'error';
      this.p2pError = 'Enter a valid 6-character room code (e.g. ZDB-7X9K2M).';
      return;
    }
    await this.connectP2pRoom(cleaned);
  }

  private async connectP2pRoom(roomCode: string | undefined): Promise<void> {
    await this.teardownP2p();
    this.p2pLobbyOpen = true;
    this.p2pStatus = 'connecting';
    this.p2pError = null;
    this.p2pDiagnostic = null;
    this.p2pDesync = null;
    this.p2pDesyncCount = 0;
    this.p2pPeerDisconnectedInMatch = false;
    this.p2pCheckpointHashes = {};
    this.p2pRemoteHashes.clear();
    this.p2pVerifiedTicks.clear();
    this.lastP2pAiTick = -1;
    this.p2pReadyByPlayer.clear();
    this.p2pChatLog = [];
    this.p2pLastPing = null;
    this.autoPilot = false;

    const transport = new WebRtcStunTransport<GameCommand>({
      signalingUrl: this.p2pSignalingUrl,
      roomCode,
      callsign: this.getCallsign(),
      expectedPlayers: 2,
    });
    this.p2pTransport = transport;

    const unsubDiag = transport.onDiagnostic((diag) => {
      if (this.p2pTransport !== transport) return;
      this.p2pDiagnostic = diag;
      this.p2pStatus = 'error';
      this.p2pError = diag.summary;
    });

    const unsubChat = transport.onChat((msg) => {
      if (this.p2pTransport !== transport) return;
      if (msg.text.startsWith(P2P_CTL_PREFIX)) {
        this.handleP2pControlMessage(msg.playerId, msg.text.slice(P2P_CTL_PREFIX.length));
        return;
      }
      this.appendP2pChat(msg);
    });

    const unsubPing = transport.onPing((msg) => {
      if (this.p2pTransport !== transport) return;
      this.handleIncomingP2pPing(msg);
    });

    const unsubPeerLost = transport.onPeerLost((ev) => {
      if (this.p2pTransport !== transport) return;
      this.handleP2pMatchDisconnect(
        `Peer P${ev.playerId} disconnected (${ev.reason}).`
      );
    });

    const unsubHash = transport.onStateHash((frame) => {
      if (this.p2pTransport !== transport) return;
      if (frame.playerId === transport.getLocalPlayerId()) return;
      const curTick = this.currState.tick;
      if (frame.tick < curTick - 200 || frame.tick > curTick + 62) {
        return;
      }
      const remoteUint = frame.hash >>> 0;
      this.p2pRemoteHashes.set(frame.tick, remoteUint);
      const minKeep = curTick - 200;
      for (const oldTick of this.p2pRemoteHashes.keys()) {
        if (oldTick < minKeep) {
          this.p2pRemoteHashes.delete(oldTick);
        }
      }
      const localHex = this.p2pCheckpointHashes[frame.tick];
      if (
        localHex !== undefined &&
        localHex === `0x${remoteUint.toString(16).padStart(8, '0')}`
      ) {
        this.p2pVerifiedTicks.add(frame.tick);
      }
    });

    this.p2pUnsubs.push(unsubDiag, unsubChat, unsubPing, unsubPeerLost, unsubHash);

    try {
      await transport.connect();
      if (this.p2pTransport !== transport || this.disposed) return;

      // Direct P2P DataChannel is now OPEN and signaling WebSocket is CLOSED!
      this.p2pStatus = 'connected-lobby';
      this.p2pReadyByPlayer.set(transport.getLocalPlayerId(), false);
      this.audio.playNodeCaptured(true);
    } catch (err) {
      if (this.p2pTransport !== transport || this.disposed) return;
      this.p2pStatus = 'error';
      if (err instanceof StrictNatError) {
        this.p2pDiagnostic = err.diagnostic;
        this.p2pError = err.diagnostic.summary;
      } else {
        this.p2pError =
          err instanceof Error ? err.message : 'Failed to connect P2P room.';
      }
    }
  }

  private handleP2pMatchDisconnect(reason: string): void {
    this.lockstep?.dispose();
    this.lockstep = null;
    this.p2pStatus = 'error';
    this.p2pError = reason;
    this.p2pBarrierStallMs = 0;
    const t = this.p2pTransport;
    if (t && t.getState() === 'connected') {
      void t.disconnect();
    }
    if (this.mode === 'MULTIPLAYER_P2P') {
      this.p2pPeerDisconnectedInMatch = true;
      this.paused = true;
    } else {
      this.p2pLobbyOpen = true;
    }
  }

  private handleP2pControlMessage(fromPlayerId: number, payload: string): void {
    const parts = payload.split(':');
    const cmd = parts[0];
    if (cmd === 'READY') {
      const isReady = parts[1] === '1';
      this.p2pReadyByPlayer.set(fromPlayerId, isReady);
    } else if (cmd === 'START') {
      // Only Host (playerId 0) may start the match, and only while in connected-lobby with >= 2 peers
      if (fromPlayerId !== 0) return;
      if (this.p2pStatus !== 'connected-lobby') return;
      const t = this.p2pTransport;
      if (!t || t.getPlayers().length < 2) return;
      const candidateMap = parts[1] as MapId;
      if (!ALL_MAP_IDS.includes(candidateMap)) return;
      const seed = Number.parseInt(parts[2] ?? '1337', 10) || 1337;
      this.launchP2pLockstepMatch(candidateMap, seed);
    }
  }

  public toggleP2pReady(): boolean {
    const t = this.p2pTransport;
    if (!t || t.getState() !== 'connected') return false;
    const pid = t.getLocalPlayerId();
    const next = !(this.p2pReadyByPlayer.get(pid) ?? false);
    const sent = t.sendChat(`${P2P_CTL_PREFIX}READY:${next ? '1' : '0'}`);
    if (!sent) return false;
    this.p2pReadyByPlayer.set(pid, next);
    return true;
  }

  public startP2pMatchAsHost(mapId: MapId = this.mapId): boolean {
    const t = this.p2pTransport;
    if (
      !t ||
      t.getState() !== 'connected' ||
      !t.getIsHost() ||
      this.p2pStatus !== 'connected-lobby' ||
      t.getPlayers().length < 2 ||
      !ALL_MAP_IDS.includes(mapId)
    ) {
      return false;
    }
    const seed = (Date.now() & 0xffffff) || 7331;
    const sent = t.sendChat(`${P2P_CTL_PREFIX}START:${mapId}:${seed}`);
    if (!sent) return false;
    this.launchP2pLockstepMatch(mapId, seed);
    return true;
  }

  private launchP2pLockstepMatch(mapId: MapId, seed: number): void {
    const t = this.p2pTransport;
    if (!t || t.getState() !== 'connected') return;

    this.lockstep?.dispose();
    const players = t.getPlayers();
    const playerIds = players.map((p) => p.playerId);
    const localPlayerId = t.getLocalPlayerId();
    const localTeamId = t.getLocalTeamId();

    this.p2pDesync = null;
    this.p2pDesyncCount = 0;
    this.p2pPeerDisconnectedInMatch = false;
    this.p2pCheckpointHashes = {};
    this.p2pRemoteHashes.clear();
    this.p2pVerifiedTicks.clear();
    this.lastP2pAiTick = -1;
    this.p2pBarrierStallMs = 0;
    this.p2pStatus = 'in-match';
    this.p2pLobbyOpen = false;
    this.mode = 'MULTIPLAYER_P2P';
    this.simSpeed = 1;
    this.paused = false;
    this.scene.setCyberLens(false);

    this.p2pLocalAi = new TacticalAI(
      localTeamId,
      localPlayerId,
      localTeamId === 0 ? this.cyanAiPersonality : this.magentaAiPersonality
    );

    this.resetMatch(mapId, seed);

    this.lockstep = new LockstepSession<GameCommand>(t, {
      localPlayerId,
      playerIds: playerIds.length >= 2 ? playerIds : [0, 1],
      inputDelayTicks: 2,
      hashIntervalTicks: 20,
      onDesync: (tick, localHash, remoteHash, remotePlayerId) => {
        this.p2pDesyncCount++;
        this.p2pDesync = { tick, localHash, remoteHash, remotePlayerId };
        this.paused = true;
        this.audio.playMeltdownKlaxon();
      },
    });
  }

  public sendP2pChat(rawText: string): boolean {
    const t = this.p2pTransport;
    if (!t || t.getState() !== 'connected') return false;
    const trimmed = rawText.trim();
    if (!trimmed || trimmed.startsWith(P2P_CTL_PREFIX)) return false;
    const sent = t.sendChat(trimmed);
    if (sent) {
      this.appendP2pChat({
        kind: 'CHAT',
        playerId: t.getLocalPlayerId(),
        callsign: this.getCallsign(),
        text: trimmed.slice(0, 160),
        ts: Date.now(),
      });
    }
    return sent;
  }

  private appendP2pChat(msg: P2pChatMessage): void {
    this.p2pChatLog.push(msg);
    if (this.p2pChatLog.length > 30) {
      this.p2pChatLog.shift();
    }
  }

  public sendTacticalPing(pingType: P2pPingType): boolean {
    const t = this.p2pTransport;
    if (!t || t.getState() !== 'connected') return false;
    const localTeam = t.getLocalTeamId();

    // Pick meaningful tactical arena coordinate for the ping
    let px = 32 * SCALE;
    let py = 20 * SCALE;
    if (pingType === 'BREACH') {
      const enemyCore = this.currState.nodes.find(
        (n) => n.type === 'ROOT_CORE' && n.teamId !== localTeam
      );
      if (enemyCore) {
        px = enemyCore.x;
        py = enemyCore.y;
      }
    } else if (pingType === 'DEFEND') {
      const myCore = this.currState.nodes.find(
        (n) => n.type === 'ROOT_CORE' && n.teamId === localTeam
      );
      if (myCore) {
        px = myCore.x;
        py = myCore.y;
      }
    } else if (pingType === 'VAULT') {
      const vault = this.currState.nodes.find((n) => n.type === 'AIRGAP_VAULT');
      if (vault) {
        px = vault.x;
        py = vault.y;
      }
    }

    const sent = t.sendPing(this.currState.tick, pingType, px, py);
    if (sent) {
      this.handleIncomingP2pPing({
        kind: 'PING',
        tick: this.currState.tick,
        playerId: t.getLocalPlayerId(),
        teamId: localTeam,
        pingType,
        x: px,
        y: py,
      });
    }
    return sent;
  }

  private handleIncomingP2pPing(msg: P2pPingMessage): void {
    this.p2pLastPing = { msg, receivedAtMs: performance.now() };
    this.audio.playDaemonImpact(false);
    // Render a crisp 3D tactical shockwave ring at the ping location
    this.scene.ingestEvents([
      {
        type: 'ABILITY_CAST',
        tick: this.currState.tick,
        ability:
          msg.pingType === 'BREACH'
            ? 'ZERO_DAY_HIJACK'
            : msg.pingType === 'DEFEND'
              ? 'AIR_GAP_ISOLATE'
              : msg.pingType === 'VAULT'
                ? 'EMP_OVERLOAD'
                : 'PACKET_SNIFFER',
        teamId: msg.teamId,
        x: msg.x,
        y: msg.y,
        radius: 5 * SCALE,
      },
    ]);
  }

  public async leaveP2pRoom(): Promise<void> {
    await this.teardownP2p();
    if (this.mode === 'MULTIPLAYER_P2P') {
      this.startTitleAttract(this.mapId);
    }
  }

  private async teardownP2p(): Promise<void> {
    this.lockstep?.dispose();
    this.lockstep = null;
    for (const unsub of this.p2pUnsubs) {
      unsub();
    }
    this.p2pUnsubs.length = 0;
    const t = this.p2pTransport;
    this.p2pTransport = null;
    if (t) {
      await t.disconnect();
    }
    this.p2pStatus = 'idle';
    this.p2pLocalAi = null;
    this.p2pReadyByPlayer.clear();
  }

  public getP2pLobbySnapshot(): P2pLobbySnapshot {
    const t = this.p2pTransport;
    return {
      open: this.p2pLobbyOpen,
      status: this.p2pStatus,
      roomCode: t?.getRoomCode() ?? null,
      signalingUrl: this.p2pSignalingUrl,
      isHost: t?.getIsHost() ?? false,
      localPlayerId: t?.getLocalPlayerId() ?? 0,
      localTeamId: t?.getLocalTeamId() ?? 0,
      signalingClosedAfterP2p: t?.isSignalingClosedAfterP2p() ?? false,
      transportState: t?.getState() ?? 'idle',
      players: t?.getPlayers() ?? [],
      readyByPlayer: this.p2pReadyByPlayer,
      chatLog: this.p2pChatLog,
      diagnostic: this.p2pDiagnostic,
      errorText: this.p2pError,
      peerDisconnectedInMatch: this.p2pPeerDisconnectedInMatch,
      desync: this.p2pDesync,
      desyncCount: this.p2pDesyncCount,
      checkpointHashes: this.p2pCheckpointHashes,
      verifiedHashCount: this.p2pVerifiedTicks.size,
      lastPing: this.p2pLastPing,
    };
  }

  public getInviteUrl(): string {
    const code = this.p2pTransport?.getRoomCode();
    if (!code || typeof window === 'undefined') return '';
    const base = window.location.origin;
    const qs =
      this.p2pSignalingUrl !== 'http://127.0.0.1:8787'
        ? `?signaling=${encodeURIComponent(this.p2pSignalingUrl)}`
        : '';
    return `${base}/join/${code}${qs}`;
  }

  // --- Mode Transitions ---

  public startTitleAttract(mapId: MapId = this.mapId): void {
    void this.teardownP2p();
    this.p2pLobbyOpen = false;
    this.mode = 'TITLE_ATTRACT';
    this.activeGameMode = 'SKIRMISH';
    this.activeDailyOp = null;
    this.activeFortress = null;
    this.coopPartnerAi = null;
    this.magentaAi = new TacticalAI(1, 1, this.magentaAiPersonality);
    this.autoPilot = true;
    this.simSpeed = 1;
    this.paused = false;
    this.attractLensTimer = 0;
    this.tutorial.stop();
    this.scene.setCyberLens(false);
    this.resetMatch(mapId, (Date.now() & 0xffff) || 2077, 'SKIRMISH');
  }

  public startSoloMatch(
    mapId: MapId = this.mapId,
    opponentAi: AiPersonality = this.magentaAiPersonality,
    gameMode: GameMode = 'SKIRMISH'
  ): void {
    void this.teardownP2p();
    this.p2pLobbyOpen = false;
    this.mode = 'SOLO_VS_AI';
    this.activeGameMode = gameMode;
    this.activeDailyOp = null;
    this.activeFortress = null;
    this.magentaAiPersonality = opponentAi;
    this.coopPartnerAi =
      gameMode === 'COOP_VS_AI' ? new TacticalAI(0, 1, 'SYNDICATE') : null;
    this.magentaAi = new TacticalAI(
      1,
      gameMode === 'COOP_VS_AI' ? 2 : 1,
      opponentAi
    );
    this.autoPilot = false;
    this.simSpeed = 1;
    this.paused = false;
    this.scene.setCyberLens(false);
    this.resetMatch(mapId, (Date.now() & 0xffffff) || 1337, gameMode);
    this.tutorial.startIfFirstTime();
  }

  public startDailyOp(dailyOp: DailyOpConfig): void {
    void this.teardownP2p();
    this.p2pLobbyOpen = false;
    this.mode = 'SOLO_VS_AI';
    this.activeGameMode = dailyOp.mode;
    this.activeDailyOp = dailyOp;
    this.activeFortress = null;
    this.coopPartnerAi = null;
    this.magentaAiPersonality = dailyOp.aiPersonality;
    this.magentaAi = new TacticalAI(1, 1, dailyOp.aiPersonality);
    this.autoPilot = false;
    this.simSpeed = 1;
    this.paused = false;
    this.scene.setCyberLens(false);
    this.resetMatch(dailyOp.mapId, dailyOp.seed, dailyOp.mode);
    this.tutorial.startIfFirstTime();
  }

  public startFortressAttack(
    blueprint: FortressBlueprint,
    fortressCode?: string
  ): void {
    void this.teardownP2p();
    this.p2pLobbyOpen = false;
    this.mode = 'SOLO_VS_AI';
    this.activeGameMode = 'RED_VS_BLUE';
    this.activeDailyOp = null;
    this.activeFortress = { blueprint, code: fortressCode };
    this.coopPartnerAi = null;
    this.magentaAiPersonality = blueprint.aiDoctrine;
    this.magentaAi = new TacticalAI(1, 1, blueprint.aiDoctrine);
    this.autoPilot = false;
    this.simSpeed = 1;
    this.paused = false;
    this.scene.setCyberLens(false);
    this.resetMatch(
      blueprint.mapId,
      (Date.now() & 0xffffff) || 9001,
      'RED_VS_BLUE'
    );
    applyFortressBlueprint(this.currState, blueprint);
    this.prevState = cloneForInterp(this.currState);
    this.latestStateHash = computeStateHash(this.currState);
    this.scene.loadArena(this.currState);
    this.tutorial.startIfFirstTime();
  }

  public startSimLab(
    mapId: MapId = this.mapId,
    cyanAi: AiPersonality = this.cyanAiPersonality,
    magentaAi: AiPersonality = this.magentaAiPersonality
  ): void {
    void this.teardownP2p();
    this.p2pLobbyOpen = false;
    this.mode = 'SIM_LAB';
    this.activeGameMode = 'SKIRMISH';
    this.activeDailyOp = null;
    this.activeFortress = null;
    this.coopPartnerAi = null;
    this.cyanAiPersonality = cyanAi;
    this.magentaAiPersonality = magentaAi;
    this.cyanAi.personality = cyanAi;
    this.magentaAi = new TacticalAI(1, 1, magentaAi);
    this.autoPilot = true;
    this.simSpeed = 2;
    this.paused = false;
    this.tutorial.stop();
    this.scene.setCyberLens(false);
    this.resetMatch(mapId, (Date.now() & 0xffffff) || 4242, 'SKIRMISH');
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

  private resetMatch(
    mapId: MapId,
    seed: number,
    gameMode: GameMode = 'SKIRMISH'
  ): void {
    this.mapId = mapId;
    this.matchConfig = { mapId, seed, mode: gameMode };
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

  public getLocalPlayerId(): number {
    if (this.mode === 'MULTIPLAYER_P2P' && this.p2pTransport) {
      return this.p2pTransport.getLocalPlayerId();
    }
    return 0;
  }

  public getLocalTeamId(): number {
    if (this.mode === 'MULTIPLAYER_P2P' && this.p2pTransport) {
      return this.p2pTransport.getLocalTeamId();
    }
    return 0;
  }

  public issuePlayerCommand(cmd: GameCommand): void {
    if (this.mode === 'TITLE_ATTRACT' || this.mode === 'REPLAY') return;

    // 3D command marker feedback & interactive tutorial advancement
    if (cmd.type === 'MOVE_OPERATIVES') {
      this.scene.spawnCommandMarker(cmd.targetX, cmd.targetY, 'MOVE');
      this.notifyTutorialAction('MOVE');
    } else if (cmd.type === 'ATTACK_TARGET') {
      const targetPos =
        cmd.targetKind === 'OPERATIVE'
          ? this.currState.operatives.find((o) => o.id === cmd.targetId)
          : this.currState.nodes.find((n) => n.id === cmd.targetId);
      if (targetPos) {
        this.scene.spawnCommandMarker(targetPos.x, targetPos.y, 'ATTACK');
      }
      this.notifyTutorialAction('MOVE');
    } else if (cmd.type === 'TRAIN_OPERATIVE') {
      this.notifyTutorialAction('TRAIN');
    } else if (cmd.type === 'LAUNCH_DAEMON') {
      this.notifyTutorialAction('DAEMON');
    } else if (cmd.type === 'USE_ABILITY') {
      this.scene.spawnCommandMarker(cmd.targetX, cmd.targetY, 'ABILITY');
      this.notifyTutorialAction('ABILITY');
    }

    if (this.mode === 'MULTIPLAYER_P2P') {
      if (!this.lockstep || this.p2pStatus !== 'in-match') return;
      const localPid = this.getLocalPlayerId();
      const stampedCmd: GameCommand = { ...cmd, playerId: localPid };
      if (this.autoPilot) {
        this.autoPilot = false;
      }
      this.lockstep.queueLocalCommand(stampedCmd);
      return;
    }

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
    const teamId = this.getLocalTeamId();
    const playerId = this.getLocalPlayerId();
    const ids = this.currState.operatives
      .filter((o) => o.teamId === teamId && o.hp > 0)
      .map((o) => o.id);
    if (ids.length === 0) return;
    this.selectedOperativeIds = ids;
    this.issuePlayerCommand({
      type: 'MOVE_OPERATIVES',
      playerId,
      operativeIds: ids,
      targetX: vault.x,
      targetY: vault.y,
    });
  }

  public toggleCyberLens(): void {
    const next = !this.scene.isCyberLensActive();
    this.scene.setCyberLens(next);
    this.audio.playNetLensToggle(next);
    if (next) {
      this.notifyTutorialAction('NET_LENS');
    }
  }

  public notifyTutorialAction(action: TutorialAction): void {
    if (this.tutorial.notifyAction(action)) {
      this.audio.playNodeCaptured(true);
    }
  }

  public getTutorialSnapshot(): TutorialSnapshot {
    return this.tutorial.getSnapshot();
  }

  public skipTutorial(): void {
    this.tutorial.skip();
  }

  public replayTutorial(): void {
    if (this.mode === 'TITLE_ATTRACT') {
      this.startSoloMatch(this.mapId, this.magentaAiPersonality, 'SKIRMISH');
    }
    this.tutorial.replay();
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
    this.scene.setSelectedOperativeIds(ids);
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

  public getSocialApiBaseUrl(): string {
    return this.p2pSignalingUrl;
  }

  public getActiveGameMode(): GameMode {
    return this.activeGameMode;
  }

  public getActiveDailyOp(): DailyOpConfig | null {
    return this.activeDailyOp;
  }

  public getActiveFortress(): { blueprint: FortressBlueprint; code?: string } | null {
    return this.activeFortress;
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

  /** Generate shareable emoji Breach Card text (uses Wordle-style Daily Card when in Daily Op). */
  public buildBreachCardText(): string {
    const s = this.lastSummary;
    if (!s) return 'ZERO DAY BREACH // LIVE MATCH';
    if (s.dailyBreachCard) return s.dailyBreachCard;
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
    void this.teardownP2p();
    if (this.transport) {
      void this.transport.disconnect();
      this.transport = null;
    }
    this.scene.dispose();
    this.audio.dispose();
  }
}

/**
 * Minimal, GPU-Safe, State-Diffed HUD Controller (~10 Hz) for ZERO DAY BREACH.
 *
 * Renders:
 * - Glassmorphic Title Screen over live 3D AI-vs-AI Attract Battle
 * - In-Match Top Bar (CPU / BW / 0-DAY, Dual-Team Vault Exfil bar, Clock, Meltdown alert)
 * - Prominent [ NET LENS ] toggle + 4-Slot Cyber-Deck + Meatspace/Cyberspace action bar
 * - Public SIM-LAB Control Bar (1x/2x/4x/8x, Pause, Step, AI Personalities, Auto-Pilot <-> Takeover, Quality Tier)
 * - Toggleable Perf & Checksum Telemetry Overlay (FPS, frameMs, drawCalls, triangles, tier, tick, hash)
 * - Replay Banner ("Take Over From Here vs. AI")
 * - Post-Match Viral Summary Overlay (Peak Breach Replay, Copy Breach Card, Record Clip, Rematch)
 */

import {
  ABILITY_STATS,
  ALL_AI_PERSONALITIES,
  ALL_MAP_IDS,
  AbilityType,
  AiPersonality,
  DAEMON_STATS,
  DaemonType,
  MapId,
  NodeUpgrade,
  OPERATIVE_STATS,
  OperativeType,
  UPGRADE_COSTS,
  VAULT_EXFIL_MAX,
} from '@zdb/sim';
import type { GameSession, SessionMode, SimSpeed } from '../modes/GameSession.js';
import type { QualityMode } from '../render/SceneManager.js';

const HUD_INTERVAL_MS = 100; // Strict ~10 Hz HUD throttle

const MAP_LABELS: Record<MapId, string> = {
  NEO_SHIBUYA_ROOFTOP: 'NEO-SHIBUYA ROOFTOP',
  BLACKWALL_DATACENTER: 'BLACKWALL DATACENTER',
  AIR_GAP_CITADEL: 'AIR-GAP CITADEL',
};

const ABILITY_META: Array<{ id: AbilityType; label: string; short: string }> = [
  { id: 'EMP_OVERLOAD', label: 'EMP OVERLOAD', short: 'EMP' },
  { id: 'ZERO_DAY_HIJACK', label: 'ZERO-DAY HIJACK', short: 'HIJACK' },
  { id: 'PACKET_SNIFFER', label: 'PACKET SNIFFER', short: 'SNIFF' },
  { id: 'AIR_GAP_ISOLATE', label: 'AIR-GAP ISOLATE', short: 'ISOLATE' },
];

const OPERATIVE_LIST: OperativeType[] = ['NETRUNNER', 'ENFORCER', 'RIGGER', 'GHOST'];
const DAEMON_LIST: DaemonType[] = ['DDOS', 'TROJAN', 'RANSOMWARE', 'PATCHER'];
const UPGRADE_LIST: Array<Exclude<NodeUpgrade, 'NONE'>> = [
  'FIREWALL',
  'IDS',
  'HONEYPOT',
  'FAB',
];
const SPEED_LIST: SimSpeed[] = [1, 2, 4, 8];
const QUALITY_LIST: QualityMode[] = ['AUTO', 'ULTRA', 'HIGH', 'MEDIUM', 'LOW'];

export class HudController {
  private readonly root: HTMLElement;
  private readonly session: GameSession;

  // Sections
  private readonly titleOverlay: HTMLDivElement;
  private readonly matchTopBar: HTMLDivElement;
  private readonly meltdownBanner: HTMLDivElement;
  private readonly simLabBar: HTMLDivElement;
  private readonly replayBar: HTMLDivElement;
  private readonly telemetryBox: HTMLDivElement;
  private readonly bottomDock: HTMLDivElement;
  private readonly summaryOverlay: HTMLDivElement;
  private readonly toastEl: HTMLDivElement;

  // Dynamic text nodes (state-diffed)
  private readonly callsignInput: HTMLInputElement;
  private readonly cpuEl: HTMLSpanElement;
  private readonly bwEl: HTMLSpanElement;
  private readonly zdayEl: HTMLSpanElement;
  private readonly clockEl: HTMLSpanElement;
  private readonly vaultFillCyan: HTMLDivElement;
  private readonly vaultFillMag: HTMLDivElement;
  private readonly vaultLabel: HTMLSpanElement;
  private readonly lensBtn: HTMLButtonElement;
  private readonly muteBtn: HTMLButtonElement;
  private readonly telemetryBtn: HTMLButtonElement;
  private readonly autoPilotBtn: HTMLButtonElement;
  private readonly pauseBtn: HTMLButtonElement;
  private readonly cyanAiSel: HTMLSelectElement;
  private readonly magAiSel: HTMLSelectElement;
  private readonly meatActionRow: HTMLDivElement;
  private readonly cyberActionRow: HTMLDivElement;
  private readonly upgradeRow: HTMLDivElement;
  private readonly reticleHint: HTMLDivElement;
  private readonly replaySummaryEl: HTMLSpanElement;
  private readonly summaryTitleEl: HTMLHeadingElement;
  private readonly summaryStatsEl: HTMLDivElement;
  private readonly summaryPeakEl: HTMLDivElement;
  private readonly clipBtn: HTMLButtonElement;

  private readonly abilityBtns = new Map<AbilityType, HTMLButtonElement>();
  private readonly daemonBtns = new Map<DaemonType, HTMLButtonElement>();
  private readonly speedBtns = new Map<SimSpeed, HTMLButtonElement>();

  // State-diff cache
  private lastHudMs = 0;
  private telemetryVisible = false;
  private toastTimer: number | null = null;
  private readonly cache = new Map<string, string>();
  private selectedTitleMap: MapId = 'NEO_SHIBUYA_ROOFTOP';
  private selectedTitleAi: AiPersonality = 'SYNDICATE';
  private lastCallsignSynced = '';

  constructor(root: HTMLElement, session: GameSession) {
    this.root = root;
    this.session = session;
    this.root.innerHTML = '';

    // 1. Toast feedback pill (sole aria-live region so 10 Hz HUD never spams screen readers)
    this.toastEl = document.createElement('div');
    this.toastEl.className = 'zdb-toast';
    this.toastEl.setAttribute('role', 'status');
    this.toastEl.setAttribute('aria-live', 'polite');
    this.toastEl.hidden = true;

    // 2. Title Screen Overlay (floats over live 3D AI-vs-AI battle)
    this.titleOverlay = document.createElement('div');
    this.titleOverlay.className = 'zdb-title-overlay';
    this.titleOverlay.dataset.testid = 'title-overlay';

    const titleCard = document.createElement('div');
    titleCard.className = 'zdb-glass-card zdb-title-card';

    const h1 = document.createElement('h1');
    h1.className = 'zdb-logo';
    h1.textContent = 'ZERO DAY BREACH';

    const tagline = document.createElement('p');
    tagline.className = 'zdb-tagline';
    tagline.textContent = 'MEATSPACE STREET-SQUAD RTT × CYBERSPACE NODE-NETWORK RTS';

    // Callsign row
    const callsignRow = document.createElement('label');
    callsignRow.className = 'zdb-field';
    const csLabel = document.createElement('span');
    csLabel.textContent = 'ED25519 CALLSIGN';
    this.callsignInput = document.createElement('input');
    this.callsignInput.type = 'text';
    this.callsignInput.maxLength = 18;
    this.callsignInput.className = 'zdb-input';
    this.callsignInput.value = this.session.getCallsign();
    this.callsignInput.addEventListener('change', () => {
      void this.session.updateCallsign(this.callsignInput.value).then((clean) => {
        this.callsignInput.value = clean;
        this.showToast(`Callsign set: ${clean}`);
      });
    });
    callsignRow.append(csLabel, this.callsignInput);

    // Arena & AI selectors
    const configGrid = document.createElement('div');
    configGrid.className = 'zdb-config-grid';

    const mapField = document.createElement('label');
    mapField.className = 'zdb-field';
    const mapSpan = document.createElement('span');
    mapSpan.textContent = 'ARENA';
    const mapSelect = document.createElement('select');
    mapSelect.className = 'zdb-select';
    for (const id of ALL_MAP_IDS) {
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = MAP_LABELS[id];
      mapSelect.append(opt);
    }
    mapSelect.addEventListener('change', () => {
      this.selectedTitleMap = mapSelect.value as MapId;
      this.session.startTitleAttract(this.selectedTitleMap);
    });
    mapField.append(mapSpan, mapSelect);

    const aiField = document.createElement('label');
    aiField.className = 'zdb-field';
    const aiSpan = document.createElement('span');
    aiSpan.textContent = 'OPPONENT AI';
    const aiSelect = document.createElement('select');
    aiSelect.className = 'zdb-select';
    for (const p of ALL_AI_PERSONALITIES) {
      const opt = document.createElement('option');
      opt.value = p;
      opt.textContent = p.replace(/_/g, ' ');
      if (p === this.selectedTitleAi) opt.selected = true;
      aiSelect.append(opt);
    }
    aiSelect.addEventListener('change', () => {
      this.selectedTitleAi = aiSelect.value as AiPersonality;
    });
    aiField.append(aiSpan, aiSelect);
    configGrid.append(mapField, aiField);

    // Primary Title CTA buttons
    const titleActions = document.createElement('div');
    titleActions.className = 'zdb-title-actions';

    const playBtn = this.makeBtn('PLAY VS AI', 'zdb-btn zdb-btn-primary', () => {
      this.session.audio.unlock();
      this.session.startSoloMatch(this.selectedTitleMap, this.selectedTitleAi);
      this.forceSync();
    });
    playBtn.dataset.testid = 'btn-play-solo';

    const simLabBtn = this.makeBtn('SIM-LAB (AI vs AI)', 'zdb-btn zdb-btn-accent', () => {
      this.session.audio.unlock();
      this.session.startSimLab(
        this.selectedTitleMap,
        'SYNDICATE',
        this.selectedTitleAi
      );
      this.forceSync();
    });
    simLabBtn.dataset.testid = 'btn-sim-lab';

    titleActions.append(playBtn, simLabBtn);
    titleCard.append(h1, tagline, callsignRow, configGrid, titleActions);
    this.titleOverlay.append(titleCard);

    // 3. In-Match Top Bar
    this.matchTopBar = document.createElement('div');
    this.matchTopBar.className = 'zdb-top-bar';
    this.matchTopBar.dataset.testid = 'match-hud';

    const resGroup = document.createElement('div');
    resGroup.className = 'zdb-res-group';
    this.cpuEl = this.makeStatPill('CPU 180', 'zdb-pill-cyan');
    this.bwEl = this.makeStatPill('BW 0/12', 'zdb-pill');
    this.zdayEl = this.makeStatPill('0-DAY 1', 'zdb-pill-amber');
    resGroup.append(this.cpuEl, this.bwEl, this.zdayEl);

    const vaultGroup = document.createElement('div');
    vaultGroup.className = 'zdb-vault-group';
    const vaultTrack = document.createElement('div');
    vaultTrack.className = 'zdb-vault-track';
    this.vaultFillCyan = document.createElement('div');
    this.vaultFillCyan.className = 'zdb-vault-fill-cyan';
    this.vaultFillMag = document.createElement('div');
    this.vaultFillMag.className = 'zdb-vault-fill-mag';
    vaultTrack.append(this.vaultFillCyan, this.vaultFillMag);

    const vaultMeta = document.createElement('div');
    vaultMeta.className = 'zdb-vault-meta';
    this.vaultLabel = document.createElement('span');
    this.vaultLabel.textContent = 'VAULT 0% / 0%';
    this.clockEl = document.createElement('span');
    this.clockEl.textContent = '00:00';
    vaultMeta.append(this.vaultLabel, this.clockEl);
    vaultGroup.append(vaultMeta, vaultTrack);

    const sysGroup = document.createElement('div');
    sysGroup.className = 'zdb-sys-group';
    this.telemetryBtn = this.makeBtn('PERF', 'zdb-btn zdb-btn-sm', () => {
      this.telemetryVisible = !this.telemetryVisible;
      this.telemetryBox.hidden = !this.telemetryVisible;
      this.telemetryBtn.classList.toggle('active', this.telemetryVisible);
    });
    this.telemetryBtn.dataset.testid = 'btn-telemetry';
    this.telemetryBtn.setAttribute('aria-label', 'Toggle performance telemetry');

    this.muteBtn = this.makeBtn('SFX', 'zdb-btn zdb-btn-sm', () => {
      this.session.audio.unlock();
      const next = !this.session.audio.isMuted();
      this.session.audio.setMuted(next);
      this.muteBtn.textContent = next ? 'MUTE' : 'SFX';
      this.muteBtn.classList.toggle('active', next);
    });
    this.muteBtn.dataset.testid = 'btn-mute';

    const menuBtn = this.makeBtn('MENU', 'zdb-btn zdb-btn-sm', () => {
      this.session.startTitleAttract(this.session.getMapId());
      this.forceSync();
    });
    sysGroup.append(this.telemetryBtn, this.muteBtn, menuBtn);
    this.matchTopBar.append(resGroup, vaultGroup, sysGroup);

    // 4. Blackwall Meltdown Alert Banner
    this.meltdownBanner = document.createElement('div');
    this.meltdownBanner.className = 'zdb-meltdown-banner';
    this.meltdownBanner.textContent =
      '⚠ BLACKWALL MELTDOWN ACTIVE — 2× CPU INCOME // -50% FIREWALL ARMOR';
    this.meltdownBanner.hidden = true;

    // 5. Public SIM-LAB Control Bar
    this.simLabBar = document.createElement('div');
    this.simLabBar.className = 'zdb-simlab-bar';
    this.simLabBar.dataset.testid = 'simlab-bar';

    for (const sp of SPEED_LIST) {
      const b = this.makeBtn(`${sp}x`, 'zdb-btn zdb-btn-xs', () => {
        this.session.setSimSpeed(sp);
        this.forceSync();
      });
      b.dataset.testid = `btn-speed-${sp}x`;
      this.speedBtns.set(sp, b);
      this.simLabBar.append(b);
    }

    this.pauseBtn = this.makeBtn('PAUSE', 'zdb-btn zdb-btn-xs', () => {
      this.session.setPaused(!this.session.isPaused());
      this.forceSync();
    });
    const stepBtn = this.makeBtn('STEP', 'zdb-btn zdb-btn-xs', () => {
      this.session.setPaused(true);
      this.session.stepOneTick();
      this.forceSync();
    });

    this.autoPilotBtn = this.makeBtn('AUTO-PILOT', 'zdb-btn zdb-btn-xs', () => {
      this.session.setAutoPilot(!this.session.isAutoPilot());
      this.forceSync();
    });
    this.autoPilotBtn.dataset.testid = 'btn-auto-pilot';

    this.cyanAiSel = this.makeAiSelect(
      'Cyan AI',
      this.session.getCyanAiPersonality(),
      (p) => this.session.setCyanAiPersonality(p)
    );
    this.magAiSel = this.makeAiSelect(
      'Magenta AI',
      this.session.getMagentaAiPersonality(),
      (p) => this.session.setMagentaAiPersonality(p)
    );

    const qualSel = document.createElement('select');
    qualSel.className = 'zdb-select zdb-select-xs';
    qualSel.setAttribute('aria-label', 'Graphics quality tier');
    for (const q of QUALITY_LIST) {
      const opt = document.createElement('option');
      opt.value = q;
      opt.textContent = `GFX: ${q}`;
      qualSel.append(opt);
    }
    qualSel.addEventListener('change', () => {
      this.session.setQualityMode(qualSel.value as QualityMode);
    });

    this.simLabBar.append(
      this.pauseBtn,
      stepBtn,
      this.autoPilotBtn,
      this.cyanAiSel,
      this.magAiSel,
      qualSel
    );

    // 6. Replay Banner ("Take Over From Here vs. AI")
    this.replayBar = document.createElement('div');
    this.replayBar.className = 'zdb-replay-bar';
    this.replaySummaryEl = document.createElement('span');
    this.replaySummaryEl.textContent = 'PEAK BREACH REPLAY';
    const takeOverBtn = this.makeBtn(
      'TAKE OVER FROM HERE VS AI',
      'zdb-btn zdb-btn-primary zdb-btn-sm',
      () => {
        this.session.takeOverFromReplay();
        this.showToast('Manual control engaged!');
        this.forceSync();
      }
    );
    const exitReplayBtn = this.makeBtn('EXIT REPLAY', 'zdb-btn zdb-btn-sm', () => {
      this.session.startTitleAttract(this.session.getMapId());
      this.forceSync();
    });
    this.replayBar.append(this.replaySummaryEl, takeOverBtn, exitReplayBtn);
    this.replayBar.hidden = true;

    // 7. Perf & Checksum Telemetry Overlay
    this.telemetryBox = document.createElement('div');
    this.telemetryBox.className = 'zdb-telemetry';
    this.telemetryBox.dataset.testid = 'telemetry-overlay';
    this.telemetryBox.hidden = true;

    // 8. Targeting Reticle Hint
    this.reticleHint = document.createElement('div');
    this.reticleHint.className = 'zdb-reticle-hint';
    this.reticleHint.hidden = true;

    // 9. Bottom Thumb Dock ([ NET LENS ] + 4-Slot Cyber-Deck + Action Bar)
    this.bottomDock = document.createElement('div');
    this.bottomDock.className = 'zdb-bottom-dock';

    // Action row (Meatspace operatives vs Cyberspace daemons + upgrades)
    this.meatActionRow = document.createElement('div');
    this.meatActionRow.className = 'zdb-action-row';
    for (const opType of OPERATIVE_LIST) {
      const cost = OPERATIVE_STATS[opType].cpuCost;
      const b = this.makeBtn(`${opType.slice(0, 4)} ${cost}`, 'zdb-btn zdb-btn-xs', () => {
        this.session.audio.unlock();
        this.session.issuePlayerCommand({
          type: 'TRAIN_OPERATIVE',
          playerId: 0,
          operativeType: opType,
        });
      });
      this.meatActionRow.append(b);
    }
    const rallyBtn = this.makeBtn('RALLY VAULT', 'zdb-btn zdb-btn-xs zdb-btn-accent', () => {
      this.session.audio.unlock();
      this.session.rallyAllOperatives();
    });
    this.meatActionRow.append(rallyBtn);

    this.cyberActionRow = document.createElement('div');
    this.cyberActionRow.className = 'zdb-action-row';
    for (const dType of DAEMON_LIST) {
      const cost = DAEMON_STATS[dType].cpuCost;
      const b = this.makeBtn(`${dType.slice(0, 5)} ${cost}`, 'zdb-btn zdb-btn-xs', () => {
        this.session.setSelectedDaemon(dType);
        this.forceSync();
      });
      this.daemonBtns.set(dType, b);
      this.cyberActionRow.append(b);
    }

    this.upgradeRow = document.createElement('div');
    this.upgradeRow.className = 'zdb-action-row';
    for (const up of UPGRADE_LIST) {
      const cost = UPGRADE_COSTS[up];
      const b = this.makeBtn(`+ ${up} ${cost}`, 'zdb-btn zdb-btn-xs zdb-btn-accent', () => {
        const nodeId = this.session.getSelectedNode();
        if (nodeId === null) {
          this.showToast('Tap a friendly SERVER node first');
          return;
        }
        this.session.audio.unlock();
        this.session.issuePlayerCommand({
          type: 'UPGRADE_NODE',
          playerId: 0,
          nodeId,
          upgrade: up,
        });
      });
      this.upgradeRow.append(b);
    }

    const deckRow = document.createElement('div');
    deckRow.className = 'zdb-deck-row';

    this.lensBtn = this.makeBtn('[ NET LENS ]', 'zdb-btn zdb-btn-lens', () => {
      this.session.audio.unlock();
      this.session.toggleCyberLens();
      this.forceSync();
    });
    this.lensBtn.dataset.testid = 'btn-net-lens';
    deckRow.append(this.lensBtn);

    for (const ab of ABILITY_META) {
      const stats = ABILITY_STATS[ab.id];
      const costTag =
        stats.zeroDayCost > 0
          ? `${stats.cpuCost}C/${stats.zeroDayCost}Z`
          : `${stats.cpuCost}C`;
      const b = this.makeBtn(`${ab.short} ${costTag}`, 'zdb-btn zdb-btn-deck', () => {
        this.session.audio.unlock();
        const cur = this.session.getArmedAbility();
        this.session.setArmedAbility(cur === ab.id ? null : ab.id);
        this.forceSync();
      });
      b.dataset.testid = `btn-ability-${ab.short.toLowerCase()}`;
      this.abilityBtns.set(ab.id, b);
      deckRow.append(b);
    }

    this.bottomDock.append(
      this.reticleHint,
      this.meatActionRow,
      this.cyberActionRow,
      this.upgradeRow,
      deckRow
    );

    // 10. Post-Match Viral Summary Overlay
    this.summaryOverlay = document.createElement('div');
    this.summaryOverlay.className = 'zdb-summary-overlay';
    this.summaryOverlay.dataset.testid = 'summary-overlay';
    this.summaryOverlay.hidden = true;

    const sumCard = document.createElement('div');
    sumCard.className = 'zdb-glass-card zdb-summary-card';
    this.summaryTitleEl = document.createElement('h2');
    this.summaryTitleEl.className = 'zdb-summary-title';
    this.summaryStatsEl = document.createElement('div');
    this.summaryStatsEl.className = 'zdb-summary-stats';
    this.summaryPeakEl = document.createElement('div');
    this.summaryPeakEl.className = 'zdb-summary-peak';

    const sumActions = document.createElement('div');
    sumActions.className = 'zdb-summary-actions';

    const replayBtn = this.makeBtn(
      'PLAY PEAK BREACH REPLAY',
      'zdb-btn zdb-btn-primary',
      () => {
        if (!this.session.playPeakBreachReplay()) {
          this.showToast('No replay available');
        }
        this.forceSync();
      }
    );
    const copyBtn = this.makeBtn('COPY BREACH CARD', 'zdb-btn zdb-btn-accent', () => {
      const card = this.session.buildBreachCardText();
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard
          .writeText(card)
          .then(() => this.showToast('Breach Card copied!'))
          .catch(() => this.showToast('Clipboard blocked'));
      } else {
        this.showToast('Breach Card ready');
      }
    });
    this.clipBtn = this.makeBtn('RECORD 8S CLIP', 'zdb-btn', () => {
      this.clipBtn.disabled = true;
      this.showToast('Recording 8s highlight clip...');
      void this.session.recordHighlightClip(8000).then((msg) => {
        this.clipBtn.disabled = false;
        this.showToast(msg);
      });
    });
    const rematchBtn = this.makeBtn('REMATCH', 'zdb-btn', () => {
      if (this.session.getMode() === 'SIM_LAB') {
        this.session.startSimLab(
          this.session.getMapId(),
          this.session.getCyanAiPersonality(),
          this.session.getMagentaAiPersonality()
        );
      } else {
        this.session.startSoloMatch(
          this.session.getMapId(),
          this.session.getMagentaAiPersonality()
        );
      }
      this.forceSync();
    });
    const backTitleBtn = this.makeBtn('TITLE', 'zdb-btn', () => {
      this.session.startTitleAttract(this.session.getMapId());
      this.forceSync();
    });

    sumActions.append(replayBtn, copyBtn, this.clipBtn, rematchBtn, backTitleBtn);
    sumCard.append(
      this.summaryTitleEl,
      this.summaryStatsEl,
      this.summaryPeakEl,
      sumActions
    );
    this.summaryOverlay.append(sumCard);

    // Mount top container & bottom container
    const topCluster = document.createElement('div');
    topCluster.className = 'zdb-top-cluster';
    topCluster.append(
      this.matchTopBar,
      this.meltdownBanner,
      this.simLabBar,
      this.replayBar,
      this.telemetryBox
    );

    this.root.append(
      topCluster,
      this.titleOverlay,
      this.summaryOverlay,
      this.bottomDock,
      this.toastEl
    );

    this.forceSync();
  }

  /** Called every RAF from GameSession; strictly throttled to ~10 Hz with state-diffing. */
  public update(nowMs: number): void {
    if (nowMs - this.lastHudMs < HUD_INTERVAL_MS) return;
    this.lastHudMs = nowMs;
    this.syncDom();
  }

  public forceSync(): void {
    this.lastHudMs = performance.now();
    this.syncDom();
  }

  private syncDom(): void {
    const mode: SessionMode = this.session.getMode();
    const state = this.session.getState();
    const summary = this.session.getSummary();
    const isTitle = mode === 'TITLE_ATTRACT';
    const isReplay = mode === 'REPLAY';
    const isSimLab = mode === 'SIM_LAB';
    const showMatchUi = !isTitle;

    // Sync callsign once identity resolves asynchronously
    const callsign = this.session.getCallsign();
    if (
      callsign !== this.lastCallsignSynced &&
      document.activeElement !== this.callsignInput
    ) {
      this.lastCallsignSynced = callsign;
      this.callsignInput.value = callsign;
    }

    this.titleOverlay.hidden = !isTitle;
    this.matchTopBar.hidden = !showMatchUi;
    this.bottomDock.hidden = !showMatchUi || isReplay || summary !== null;
    this.simLabBar.hidden = (!isSimLab && mode !== 'SOLO_VS_AI') || summary !== null;
    this.replayBar.hidden = !isReplay;
    this.summaryOverlay.hidden = summary === null || isTitle || isReplay;

    if (!showMatchUi) return;

    // Top bar economy & clock (state-diffed)
    const p0 = state.players[0];
    if (p0) {
      this.setDiffText('cpu', this.cpuEl, `CPU ${p0.cpu}`);
      this.setDiffText('bw', this.bwEl, `BW ${p0.usedBandwidth}/${p0.bandwidth}`);
      this.setDiffText('zday', this.zdayEl, `0-DAY ${p0.zeroDay}`);
    }

    const totalSec = Math.floor(state.tick / 20);
    const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
    const ss = String(totalSec % 60).padStart(2, '0');
    this.setDiffText('clock', this.clockEl, `${mm}:${ss}`);

    // Dual-team Vault exfiltration gauge
    const ex0 = Math.min(
      100,
      Math.round(((state.vaultExfil[0] ?? 0) / VAULT_EXFIL_MAX) * 100)
    );
    const ex1 = Math.min(
      100,
      Math.round(((state.vaultExfil[1] ?? 0) / VAULT_EXFIL_MAX) * 100)
    );
    this.setDiffText('vaultLbl', this.vaultLabel, `VAULT ${ex0}% / ${ex1}%`);
    const vKey = `${ex0}:${ex1}`;
    if (this.cache.get('vaultBar') !== vKey) {
      this.cache.set('vaultBar', vKey);
      this.vaultFillCyan.style.width = `${ex0 * 0.5}%`;
      this.vaultFillMag.style.width = `${ex1 * 0.5}%`;
    }

    // Blackwall Meltdown banner
    this.meltdownBanner.hidden = !state.meltdownActive;

    // Net Lens & Meatspace/Cyberspace contextual rows
    const cyber = this.session.scene.isCyberLensActive();
    this.lensBtn.classList.toggle('active', cyber);
    this.lensBtn.setAttribute('aria-pressed', String(cyber));
    this.meatActionRow.hidden = cyber;
    this.cyberActionRow.hidden = !cyber;
    this.upgradeRow.hidden = !cyber;

    // Selected daemon highlight
    const selDaemon = this.session.getSelectedDaemon();
    for (const [dType, btn] of this.daemonBtns) {
      btn.classList.toggle('active', dType === selDaemon);
    }

    // Cyber-Deck armed state & cooldowns
    const armed = this.session.getArmedAbility();
    this.reticleHint.hidden = armed === null;
    if (armed) {
      this.setDiffText(
        'reticle',
        this.reticleHint,
        `TARGETING ${armed.replace(/_/g, ' ')} — TAP ARENA (ESC CANCEL)`
      );
    }

    for (const ab of ABILITY_META) {
      const btn = this.abilityBtns.get(ab.id);
      if (!btn || !p0) continue;
      const cdTicks = p0.abilityCooldowns[ab.id] ?? 0;
      const cdSec = Math.ceil(cdTicks / 20);
      const stats = ABILITY_STATS[ab.id];
      const label =
        cdSec > 0
          ? `${ab.short} ${cdSec}s`
          : `${ab.short} ${stats.cpuCost}C${stats.zeroDayCost > 0 ? `/${stats.zeroDayCost}Z` : ''}`;
      this.setDiffText(`ab_${ab.id}`, btn, label);
      btn.classList.toggle('active', armed === ab.id);
      btn.disabled =
        cdTicks > 0 || p0.cpu < stats.cpuCost || p0.zeroDay < stats.zeroDayCost;
    }

    // SIM-LAB controls
    const curSpeed = this.session.getSimSpeed();
    for (const [sp, btn] of this.speedBtns) {
      btn.classList.toggle('active', sp === curSpeed);
    }
    this.setDiffText(
      'pause',
      this.pauseBtn,
      this.session.isPaused() ? 'PLAY' : 'PAUSE'
    );
    const ap = this.session.isAutoPilot();
    this.setDiffText(
      'ap',
      this.autoPilotBtn,
      ap ? 'AUTO-PILOT: ON' : 'MANUAL CONTROL'
    );
    this.autoPilotBtn.classList.toggle('active', ap);

    const cyanAiVal = this.session.getCyanAiPersonality();
    if (document.activeElement !== this.cyanAiSel && this.cyanAiSel.value !== cyanAiVal) {
      this.cyanAiSel.value = cyanAiVal;
    }
    const magAiVal = this.session.getMagentaAiPersonality();
    if (document.activeElement !== this.magAiSel && this.magAiSel.value !== magAiVal) {
      this.magAiSel.value = magAiVal;
    }

    // Replay banner text
    if (isReplay) {
      const peak = this.session.getActivePeakWindow();
      this.setDiffText(
        'replay',
        this.replaySummaryEl,
        `PEAK BREACH REPLAY // ${peak?.summary ?? 'HIGHLIGHT'} (TICK ${state.tick})`
      );
    }

    // Perf & Checksum Telemetry Overlay
    if (this.telemetryVisible) {
      const perf = this.session.getPerfTelemetry();
      const hashHex = (this.session.getStateHash() >>> 0)
        .toString(16)
        .padStart(8, '0');
      const text = [
        `FPS ${perf.fps} (${perf.frameMs} ms)`,
        `DC ${perf.drawCalls} | TRI ${perf.triangles}`,
        `TIER ${perf.qualityTier} (${perf.qualityMode})`,
        `TICK ${state.tick} | HASH 0x${hashHex}`,
      ].join('  //  ');
      this.setDiffText('telemetry', this.telemetryBox, text);
    }

    // Post-Match Viral Summary
    if (summary && !isReplay) {
      const winText =
        summary.winnerTeamId === 0
          ? 'CYAN BREACH VICTORY'
          : summary.winnerTeamId === 1
            ? 'MAGENTA BREACH VICTORY'
            : 'STANDOFF DRAW';
      this.setDiffText('sumTitle', this.summaryTitleEl, winText);
      const durSec = Math.floor(summary.totalTicks / 20);
      const statsStr = `${summary.victoryReason.replace(/_/g, ' ')} • ${durSec}s • ${summary.enemiesEliminated} KOs • ${summary.turretsHijacked} Hijacks • ${(summary.replayBytes / 1024).toFixed(1)} KB Replay`;
      this.setDiffText('sumStats', this.summaryStatsEl, statsStr);
      this.setDiffText(
        'sumPeak',
        this.summaryPeakEl,
        `PEAK BREACH: ${summary.peakWindow.summary} (Score ${summary.peakWindow.dramaScore})`
      );
    }
  }

  private setDiffText(key: string, el: HTMLElement, value: string): void {
    if (this.cache.get(key) !== value) {
      this.cache.set(key, value);
      el.textContent = value;
    }
  }

  private makeBtn(
    label: string,
    className: string,
    onClick: () => void
  ): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.textContent = label;
    btn.addEventListener('click', onClick);
    return btn;
  }

  private makeStatPill(initial: string, className: string): HTMLSpanElement {
    const el = document.createElement('span');
    el.className = className;
    el.textContent = initial;
    return el;
  }

  private makeAiSelect(
    ariaLabel: string,
    initial: AiPersonality,
    onChange: (p: AiPersonality) => void
  ): HTMLSelectElement {
    const sel = document.createElement('select');
    sel.className = 'zdb-select zdb-select-xs';
    sel.setAttribute('aria-label', ariaLabel);
    for (const p of ALL_AI_PERSONALITIES) {
      const opt = document.createElement('option');
      opt.value = p;
      opt.textContent = `${ariaLabel === 'Cyan AI' ? 'C:' : 'M:'} ${p.slice(0, 6)}`;
      if (p === initial) opt.selected = true;
      sel.append(opt);
    }
    sel.addEventListener('change', () => onChange(sel.value as AiPersonality));
    return sel;
  }

  private showToast(msg: string): void {
    this.toastEl.textContent = msg;
    this.toastEl.hidden = false;
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
    }
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.hidden = true;
      this.toastTimer = null;
    }, 2600);
  }

  public dispose(): void {
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    this.root.innerHTML = '';
    this.cache.clear();
  }
}

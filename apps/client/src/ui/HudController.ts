/**
 * Minimal, GPU-Safe, State-Diffed HUD Controller (~10 Hz) for ZERO DAY BREACH.
 *
 * Phase 1 + Phase 2 Renders:
 * - Glassmorphic Title Screen over live 3D AI-vs-AI Attract Battle (Solo / SIM-LAB / Multiplayer P2P)
 * - Phase 2 Multiplayer P2P Lobby (Create/Join Room, ZDB-XXXXXX code, SVG QR, Copy Invite,
 *   Transport Status Badge, Peers List, AI Auto-Pilot P2P Test toggle, Ready, Start Match,
 *   Lobby P2P Chat, Strict-NAT Diagnostic Modal)
 * - In-Match Top Bar (CPU / BW / 0-DAY, Dual-Team Vault Exfil bar, Clock, Meltdown & Desync alerts)
 * - In-Match P2P Tactical Ping Strip (BREACH / DEFEND / HONEYPOT / VAULT) + Ping Banner
 * - Prominent [ NET LENS ] toggle + 4-Slot Cyber-Deck + Meatspace/Cyberspace action bar
 * - Public SIM-LAB Control Bar (1x/2x/4x/8x, Pause, Step, AI Personalities, Auto-Pilot <-> Takeover, Quality Tier)
 * - Toggleable Perf & Checksum Telemetry Overlay (FPS, frameMs, drawCalls, triangles, tier, tick, hash, P2P WS status)
 * - Replay Banner ("Take Over From Here vs. AI") & Post-Match Viral Summary Overlay
 */

import {
  ABILITY_STATS,
  ALL_AI_PERSONALITIES,
  ALL_MAP_IDS,
  AbilityType,
  AiPersonality,
  DAEMON_STATS,
  DaemonType,
  DailyOpConfig,
  FORTRESS_UPGRADE_BUDGET,
  FortressBlueprint,
  MapId,
  NodeUpgrade,
  OPERATIVE_STATS,
  OperativeType,
  UPGRADE_COSTS,
  VAULT_EXFIL_MAX,
  createMapPreset,
  decodeFortressBlueprint,
  encodeFortressBlueprint,
  getDailyOpConfig,
} from '@zdb/sim';
import {
  LAN_DEFAULT_PORT,
  decodeLanQrPayload,
  encodeLanQrPayload,
  type P2pPingType,
} from '@zdb/net-protocol';
import {
  detectPlatformCapabilities,
  triggerHaptic,
  type PlatformCapabilities,
} from '../net/capacitorBridges.js';
import {
  fetchDailyLeaderboard,
  fetchFortressByCode,
  getTodayUtcIsoDate,
  publishFortress,
} from '../net/socialClient.js';
import type { GameSession, SessionMode, SimSpeed } from '../modes/GameSession.js';
import type { QualityMode } from '../render/SceneManager.js';
import { createInviteQrSvg } from './QrSvg.js';

const HUD_INTERVAL_MS = 100; // Strict ~10 Hz HUD throttle

const MAP_LABELS: Record<MapId, string> = {
  NEO_SHIBUYA_ROOFTOP: 'NEO-SHIBUYA ROOFTOP',
  BLACKWALL_DATACENTER: 'BLACKWALL DATACENTER',
  AIR_GAP_CITADEL: 'AIR-GAP CITADEL',
};

const ABILITY_META: Array<{ id: AbilityType; label: string; short: string; role: string }> = [
  { id: 'EMP_OVERLOAD', label: 'EMP OVERLOAD', short: 'EMP', role: 'STUN' },
  { id: 'ZERO_DAY_HIJACK', label: 'ZERO-DAY HIJACK', short: 'HIJACK', role: 'FLIP TURRET' },
  { id: 'PACKET_SNIFFER', label: 'PACKET SNIFFER', short: 'SNIFF', role: 'REVEAL' },
  { id: 'AIR_GAP_ISOLATE', label: 'AIR-GAP ISOLATE', short: 'ISOLATE', role: 'IMMUNE' },
];

const OPERATIVE_ROLES: Record<OperativeType, { short: string; role: string }> = {
  NETRUNNER: { short: 'NETRUNNER', role: 'VAULT 2x' },
  ENFORCER: { short: 'ENFORCER', role: 'TANK' },
  RIGGER: { short: 'RIGGER', role: 'REPAIR' },
  GHOST: { short: 'GHOST', role: 'STEALTH' },
};

const DAEMON_ROLES: Record<DaemonType, { short: string; role: string }> = {
  DDOS: { short: 'DDOS', role: 'SHIELD DMG' },
  TROJAN: { short: 'TROJAN', role: 'STEALTH' },
  RANSOMWARE: { short: 'RANSOM', role: 'FREEZE' },
  PATCHER: { short: 'PATCH', role: 'HEAL' },
};

const UPGRADE_ROLES: Record<Exclude<NodeUpgrade, 'NONE'>, string> = {
  FIREWALL: 'ARMOR',
  IDS: 'SCANNER',
  HONEYPOT: 'TRAP',
  FAB: 'SPAWN',
};

const WORLD_LABEL_POOL_SIZE = 16;

const OPERATIVE_LIST: OperativeType[] = ['NETRUNNER', 'ENFORCER', 'RIGGER', 'GHOST'];
const DAEMON_LIST: DaemonType[] = ['DDOS', 'TROJAN', 'RANSOMWARE', 'PATCHER'];
const UPGRADE_LIST: Array<Exclude<NodeUpgrade, 'NONE'>> = [
  'FIREWALL',
  'IDS',
  'HONEYPOT',
  'FAB',
];
const PING_LIST: P2pPingType[] = ['BREACH', 'DEFEND', 'HONEYPOT', 'VAULT'];
const SPEED_LIST: SimSpeed[] = [1, 2, 4, 8];
const QUALITY_LIST: QualityMode[] = ['AUTO', 'ULTRA', 'HIGH', 'MEDIUM', 'LOW'];

export class HudController {
  private readonly root: HTMLElement;
  private readonly session: GameSession;

  // Sections
  private readonly titleOverlay: HTMLDivElement;
  private readonly p2pLobbyOverlay: HTMLDivElement;
  private readonly strictNatModal: HTMLDivElement;
  private readonly peerDisconnectModal: HTMLDivElement;
  private readonly peerDisconnectMsgEl: HTMLParagraphElement;
  private readonly dailyOpModal: HTMLDivElement;
  private readonly dailyTitleEl: HTMLHeadingElement;
  private readonly dailyMetaEl: HTMLDivElement;
  private readonly dailyLeaderboardEl: HTMLDivElement;
  private readonly fortressModal: HTMLDivElement;
  private readonly fortressMapSelect: HTMLSelectElement;
  private readonly fortressNameInput: HTMLInputElement;
  private readonly fortressDoctrineSelect: HTMLSelectElement;
  private readonly fortressBudgetEl: HTMLDivElement;
  private readonly fortressSlotsEl: HTMLDivElement;
  private readonly fortressPublishedEl: HTMLDivElement;
  private readonly fortressLoadInput: HTMLInputElement;
  private readonly helpModal: HTMLDivElement;
  private readonly tutorialBanner: HTMLDivElement;
  private readonly tutorialTextEl: HTMLSpanElement;
  private readonly tutorialSkipBtn: HTMLButtonElement;
  private readonly worldLabelsLayer: HTMLDivElement;
  private readonly worldLabelPool: HTMLDivElement[] = [];
  private activeModal: 'none' | 'daily' | 'fortress' | 'help' = 'none';
  private pausedByHelp = false;
  private activeDailyBriefing: DailyOpConfig | null = null;
  private fortressUpgrades: Record<string, NodeUpgrade> = {};
  private readonly matchTopBar: HTMLDivElement;
  private readonly meltdownBanner: HTMLDivElement;
  private readonly desyncBanner: HTMLDivElement;
  private readonly pingBanner: HTMLDivElement;
  private readonly simLabBar: HTMLDivElement;
  private readonly p2pPingBar: HTMLDivElement;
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

  // Phase 2 & 3 P2P Lobby DOM refs
  private readonly platformCaps: PlatformCapabilities;
  private lobbyTab: 'online' | 'nearby' = 'online';
  private readonly p2pOnlineTabBtn: HTMLButtonElement;
  private readonly p2pNearbyTabBtn: HTMLButtonElement;
  private readonly p2pOnlinePane: HTMLDivElement;
  private readonly p2pNearbyPane: HTMLDivElement;
  private readonly p2pJoinInput: HTMLInputElement;
  private readonly p2pSetupSection: HTMLDivElement;
  private readonly p2pRoomSection: HTMLDivElement;
  private readonly p2pRoomCodeEl: HTMLDivElement;
  private readonly p2pQrHost: HTMLDivElement;
  private readonly p2pStatusBadge: HTMLDivElement;
  private readonly p2pPeerListEl: HTMLDivElement;
  private readonly p2pMapSelect: HTMLSelectElement;
  private readonly p2pAutoPilotBtn: HTMLButtonElement;
  private readonly p2pReadyBtn: HTMLButtonElement;
  private readonly p2pStartBtn: HTMLButtonElement;
  private readonly p2pChatLogEl: HTMLDivElement;
  private readonly p2pChatInput: HTMLInputElement;
  private readonly p2pChatSendBtn: HTMLButtonElement;
  private readonly p2pErrorEl: HTMLDivElement;
  private readonly natTitleEl: HTMLHeadingElement;
  private readonly natSummaryEl: HTMLParagraphElement;
  private readonly natActionsList: HTMLUListElement;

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
  private lastQrCodeRendered = '';
  private lastJoinCodeAttempted: string | null = null;

  constructor(root: HTMLElement, session: GameSession) {
    this.root = root;
    this.session = session;
    this.platformCaps = detectPlatformCapabilities(2);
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

    const playBtn = this.makeBtn('SKIRMISH VS AI', 'zdb-btn zdb-btn-primary', () => {
      this.session.audio.unlock();
      this.activeModal = 'none';
      this.session.startSoloMatch(
        this.selectedTitleMap,
        this.selectedTitleAi,
        'SKIRMISH'
      );
      this.forceSync();
    });
    playBtn.dataset.testid = 'btn-play-solo';

    const rvbBtn = this.makeBtn('RED VS BLUE HEIST', 'zdb-btn zdb-btn-accent', () => {
      this.session.audio.unlock();
      this.activeModal = 'none';
      this.session.startSoloMatch(
        this.selectedTitleMap,
        this.selectedTitleAi,
        'RED_VS_BLUE'
      );
      this.forceSync();
    });
    rvbBtn.dataset.testid = 'btn-play-rvb';

    const coopBtn = this.makeBtn('2P CO-OP VS MEGACORP', 'zdb-btn zdb-btn-emerald', () => {
      this.session.audio.unlock();
      this.activeModal = 'none';
      this.session.startSoloMatch(
        this.selectedTitleMap,
        this.selectedTitleAi,
        'COOP_VS_AI'
      );
      this.forceSync();
    });
    coopBtn.dataset.testid = 'btn-play-coop';

    const dailyBtn = this.makeBtn('DAILY CYBER-OP', 'zdb-btn zdb-btn-amber', () => {
      this.session.audio.unlock();
      this.openDailyOpModal();
    });
    dailyBtn.dataset.testid = 'btn-daily-op';

    const fortressBtn = this.makeBtn('FORTRESS BUILDER', 'zdb-btn', () => {
      this.session.audio.unlock();
      this.openFortressModal();
    });
    fortressBtn.dataset.testid = 'btn-fortress-builder';

    const p2pBtn = this.makeBtn('MULTIPLAYER P2P', 'zdb-btn zdb-btn-emerald', () => {
      this.session.audio.unlock();
      this.activeModal = 'none';
      this.session.openMultiplayerLobby();
      this.forceSync();
    });
    p2pBtn.dataset.testid = 'btn-multiplayer-p2p';

    const simLabBtn = this.makeBtn('SIM-LAB (AI vs AI)', 'zdb-btn zdb-btn-accent', () => {
      this.session.audio.unlock();
      this.activeModal = 'none';
      this.session.startSimLab(
        this.selectedTitleMap,
        'SYNDICATE',
        this.selectedTitleAi
      );
      this.forceSync();
    });
    simLabBtn.dataset.testid = 'btn-sim-lab';

    const titleHelpBtn = this.makeBtn('? HOW TO PLAY', 'zdb-btn', () => {
      this.session.audio.unlock();
      this.openHelpModal();
    });
    titleHelpBtn.dataset.testid = 'btn-help-title';

    titleActions.append(
      playBtn,
      rvbBtn,
      coopBtn,
      dailyBtn,
      fortressBtn,
      p2pBtn,
      simLabBtn,
      titleHelpBtn
    );
    titleCard.append(h1, tagline, callsignRow, configGrid, titleActions);
    this.titleOverlay.append(titleCard);

    // 2e. Phase 4 Daily Cyber-Op Briefing Modal
    this.dailyOpModal = document.createElement('div');
    this.dailyOpModal.className = 'zdb-title-overlay';
    this.dailyOpModal.dataset.testid = 'daily-op-modal';
    this.dailyOpModal.hidden = true;

    const dailyCard = document.createElement('div');
    dailyCard.className = 'zdb-glass-card zdb-lobby-card';
    const dailyHead = document.createElement('div');
    dailyHead.className = 'zdb-lobby-header';
    this.dailyTitleEl = document.createElement('h2');
    this.dailyTitleEl.className = 'zdb-summary-title';
    this.dailyTitleEl.textContent = 'DAILY CYBER-OP';
    const closeDailyBtn = this.makeBtn('BACK', 'zdb-btn zdb-btn-xs', () => {
      this.activeModal = 'none';
      this.forceSync();
    });
    dailyHead.append(this.dailyTitleEl, closeDailyBtn);

    this.dailyMetaEl = document.createElement('div');
    this.dailyMetaEl.className = 'zdb-p2p-badge';
    this.dailyMetaEl.dataset.testid = 'daily-op-meta';

    this.dailyLeaderboardEl = document.createElement('div');
    this.dailyLeaderboardEl.className = 'zdb-peer-list';
    this.dailyLeaderboardEl.dataset.testid = 'daily-leaderboard';
    this.dailyLeaderboardEl.textContent = 'Loading daily leaderboard...';

    const launchDailyBtn = this.makeBtn(
      'LAUNCH DAILY OP',
      'zdb-btn zdb-btn-primary',
      () => {
        if (!this.activeDailyBriefing) return;
        this.activeModal = 'none';
        this.session.startDailyOp(this.activeDailyBriefing);
        this.forceSync();
      }
    );
    launchDailyBtn.dataset.testid = 'btn-launch-daily-op';

    dailyCard.append(
      dailyHead,
      this.dailyMetaEl,
      this.dailyLeaderboardEl,
      launchDailyBtn
    );
    this.dailyOpModal.append(dailyCard);

    // 2f. Phase 4 Fortress Builder & Async Challenge Modal
    this.fortressModal = document.createElement('div');
    this.fortressModal.className = 'zdb-title-overlay';
    this.fortressModal.dataset.testid = 'fortress-modal';
    this.fortressModal.hidden = true;

    const fortCard = document.createElement('div');
    fortCard.className = 'zdb-glass-card zdb-lobby-card';
    const fortHead = document.createElement('div');
    fortHead.className = 'zdb-lobby-header';
    const fortTitle = document.createElement('h2');
    fortTitle.className = 'zdb-summary-title';
    fortTitle.textContent = 'FORTRESS BUILDER';
    const closeFortBtn = this.makeBtn('BACK', 'zdb-btn zdb-btn-xs', () => {
      this.activeModal = 'none';
      this.forceSync();
    });
    fortHead.append(fortTitle, closeFortBtn);

    const fortGrid = document.createElement('div');
    fortGrid.className = 'zdb-config-grid';

    const fortMapField = document.createElement('label');
    fortMapField.className = 'zdb-field';
    const fortMapLbl = document.createElement('span');
    fortMapLbl.textContent = 'ARENA';
    this.fortressMapSelect = document.createElement('select');
    this.fortressMapSelect.className = 'zdb-select zdb-select-xs';
    this.fortressMapSelect.dataset.testid = 'fortress-map-select';
    for (const id of ALL_MAP_IDS) {
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = MAP_LABELS[id];
      this.fortressMapSelect.append(opt);
    }
    this.fortressMapSelect.addEventListener('change', () => {
      this.fortressUpgrades = {};
      this.rebuildFortressSlotPickers();
    });
    fortMapField.append(fortMapLbl, this.fortressMapSelect);

    const fortDocField = document.createElement('label');
    fortDocField.className = 'zdb-field';
    const fortDocLbl = document.createElement('span');
    fortDocLbl.textContent = 'AI DOCTRINE';
    this.fortressDoctrineSelect = document.createElement('select');
    this.fortressDoctrineSelect.className = 'zdb-select zdb-select-xs';
    this.fortressDoctrineSelect.dataset.testid = 'fortress-doctrine-select';
    for (const doc of ['CORP_ICE', 'APT_GHOST', 'SYNDICATE'] as AiPersonality[]) {
      const opt = document.createElement('option');
      opt.value = doc;
      opt.textContent = doc.replace(/_/g, ' ');
      this.fortressDoctrineSelect.append(opt);
    }
    fortDocField.append(fortDocLbl, this.fortressDoctrineSelect);
    fortGrid.append(fortMapField, fortDocField);

    const fortNameField = document.createElement('label');
    fortNameField.className = 'zdb-field';
    const fortNameLbl = document.createElement('span');
    fortNameLbl.textContent = 'FORTRESS NAME';
    this.fortressNameInput = document.createElement('input');
    this.fortressNameInput.type = 'text';
    this.fortressNameInput.maxLength = 32;
    this.fortressNameInput.value = 'BLACKWALL CITADEL';
    this.fortressNameInput.className = 'zdb-input zdb-input-sm';
    this.fortressNameInput.dataset.testid = 'fortress-name-input';
    fortNameField.append(fortNameLbl, this.fortressNameInput);

    this.fortressBudgetEl = document.createElement('div');
    this.fortressBudgetEl.className = 'zdb-p2p-badge';
    this.fortressBudgetEl.dataset.testid = 'fortress-budget';

    this.fortressSlotsEl = document.createElement('div');
    this.fortressSlotsEl.className = 'zdb-fortress-slots';
    this.fortressSlotsEl.dataset.testid = 'fortress-slots';

    this.fortressPublishedEl = document.createElement('div');
    this.fortressPublishedEl.className = 'zdb-p2p-badge connected';
    this.fortressPublishedEl.dataset.testid = 'fortress-published-code';
    this.fortressPublishedEl.hidden = true;

    const publishFortBtn = this.makeBtn(
      'PUBLISH FORTRESS',
      'zdb-btn zdb-btn-primary zdb-btn-sm',
      () => {
        void this.handlePublishFortress();
      }
    );
    publishFortBtn.dataset.testid = 'btn-publish-fortress';

    const fortLoadRow = document.createElement('div');
    fortLoadRow.className = 'zdb-join-row';
    this.fortressLoadInput = document.createElement('input');
    this.fortressLoadInput.type = 'text';
    this.fortressLoadInput.placeholder = 'FRT-XXXXXX or blueprint string...';
    this.fortressLoadInput.className = 'zdb-input zdb-input-sm';
    this.fortressLoadInput.dataset.testid = 'input-fortress-code';
    const attackFortBtn = this.makeBtn(
      'ATTACK FORTRESS',
      'zdb-btn zdb-btn-accent zdb-btn-sm',
      () => {
        void this.handleLoadAndAttackFortress();
      }
    );
    attackFortBtn.dataset.testid = 'btn-attack-fortress';
    fortLoadRow.append(this.fortressLoadInput, attackFortBtn);

    fortCard.append(
      fortHead,
      fortGrid,
      fortNameField,
      this.fortressBudgetEl,
      this.fortressSlotsEl,
      publishFortBtn,
      this.fortressPublishedEl,
      fortLoadRow
    );
    this.fortressModal.append(fortCard);
    this.rebuildFortressSlotPickers();

    // 2g. 1-Tap ? HOW TO PLAY Quick-Reference Modal
    this.helpModal = document.createElement('div');
    this.helpModal.className = 'zdb-title-overlay';
    this.helpModal.dataset.testid = 'help-modal';
    this.helpModal.hidden = true;

    const helpCard = document.createElement('div');
    helpCard.className = 'zdb-glass-card zdb-lobby-card';
    const helpHead = document.createElement('div');
    helpHead.className = 'zdb-lobby-header';
    const helpTitle = document.createElement('h2');
    helpTitle.className = 'zdb-summary-title';
    helpTitle.textContent = 'HOW TO PLAY // ZERO DAY BREACH';
    const closeHelpX = this.makeBtn('CLOSE', 'zdb-btn zdb-btn-xs', () => {
      this.closeHelpModal();
    });
    helpHead.append(helpTitle, closeHelpX);

    const helpBody = document.createElement('div');
    helpBody.className = 'zdb-help-grid';
    const sections: Array<[string, string]> = [
      [
        '2 WAYS TO WIN',
        'Hold the gold AIR-GAPPED VAULT with Operatives until Exfiltration hits 100% — OR destroy the ENEMY CORE. At 06:00, Blackwall Meltdown doubles CPU & halves Firewalls.',
      ],
      [
        'MEATSPACE (STREET SQUADS)',
        'Tap ground to move selected Cyan Operatives (double-tap to rally all). Tap an enemy unit/node to attack. Recruit Netrunners (2x Vault), Enforcers (Tank), Riggers (Repair), Ghosts (Stealth).',
      ],
      [
        'CYBERSPACE ([ NET LENS ] / Space / L)',
        'Toggle Net Lens to reveal Fiber Conduits. Swipe or tap from a Cyan Server to a connected node to launch DDoS, Trojan, Ransomware, or Patcher Daemons. Tap a Cyan Server to install upgrades.',
      ],
      [
        'CYBER-DECK & CAMERA',
        'Tap EMP, HIJACK, SNIFF, or ISOLATE then tap the arena to fire. Drag empty space (or WASD) to pan; pinch or scroll wheel to zoom.',
      ],
    ];
    for (const [heading, desc] of sections) {
      const box = document.createElement('div');
      box.className = 'zdb-help-box';
      const h = document.createElement('div');
      h.className = 'zdb-help-heading';
      h.textContent = heading;
      const p = document.createElement('p');
      p.className = 'zdb-help-text';
      p.textContent = desc;
      box.append(h, p);
      helpBody.append(box);
    }

    const helpActions = document.createElement('div');
    helpActions.className = 'zdb-summary-actions';
    const replayTutBtn = this.makeBtn(
      'REPLAY 5-STEP TUTORIAL',
      'zdb-btn zdb-btn-accent',
      () => {
        this.closeHelpModal();
        this.session.replayTutorial();
        this.forceSync();
      }
    );
    replayTutBtn.dataset.testid = 'btn-replay-tutorial';

    const gotItBtn = this.makeBtn('GOT IT / RESUME', 'zdb-btn zdb-btn-primary', () => {
      this.closeHelpModal();
    });
    gotItBtn.dataset.testid = 'btn-help-close';
    helpActions.append(replayTutBtn, gotItBtn);

    helpCard.append(helpHead, helpBody, helpActions);
    this.helpModal.append(helpCard);

    // 2h. Pooled Floating 3D Battlefield Labels Layer (0 per-frame DOM allocations)
    this.worldLabelsLayer = document.createElement('div');
    this.worldLabelsLayer.className = 'zdb-world-labels';
    this.worldLabelsLayer.dataset.testid = 'world-labels-layer';
    for (let i = 0; i < WORLD_LABEL_POOL_SIZE; i++) {
      const lbl = document.createElement('div');
      lbl.className = 'zdb-world-label';
      lbl.hidden = true;
      this.worldLabelsLayer.append(lbl);
      this.worldLabelPool.push(lbl);
    }

    // 2i. Interactive 5-Step Tutorial Banner
    this.tutorialBanner = document.createElement('div');
    this.tutorialBanner.className = 'zdb-tutorial-banner';
    this.tutorialBanner.dataset.testid = 'tutorial-banner';
    this.tutorialBanner.hidden = true;
    this.tutorialTextEl = document.createElement('span');
    this.tutorialTextEl.className = 'zdb-tutorial-text';
    this.tutorialSkipBtn = this.makeBtn('SKIP', 'zdb-btn zdb-btn-xs', () => {
      this.session.skipTutorial();
      this.forceSync();
    });
    this.tutorialSkipBtn.dataset.testid = 'tutorial-skip';
    this.tutorialBanner.append(this.tutorialTextEl, this.tutorialSkipBtn);

    // 2b. Phase 2 Multiplayer P2P Lobby Overlay
    this.p2pLobbyOverlay = document.createElement('div');
    this.p2pLobbyOverlay.className = 'zdb-title-overlay';
    this.p2pLobbyOverlay.dataset.testid = 'p2p-lobby-overlay';
    this.p2pLobbyOverlay.hidden = true;

    const lobbyCard = document.createElement('div');
    lobbyCard.className = 'zdb-glass-card zdb-lobby-card';

    const lobbyHeader = document.createElement('div');
    lobbyHeader.className = 'zdb-lobby-header';
    const lobbyTitle = document.createElement('h2');
    lobbyTitle.className = 'zdb-summary-title';
    lobbyTitle.textContent = 'P2P ROOM // PURE STUN';
    const closeLobbyBtn = this.makeBtn('BACK', 'zdb-btn zdb-btn-xs', () => {
      this.session.closeMultiplayerLobby();
      this.forceSync();
    });
    lobbyHeader.append(lobbyTitle, closeLobbyBtn);

    this.p2pStatusBadge = document.createElement('div');
    this.p2pStatusBadge.className = 'zdb-p2p-badge';
    this.p2pStatusBadge.dataset.testid = 'p2p-transport-badge';
    this.p2pStatusBadge.textContent = 'READY • PURE STUN (stun:stun.cloudflare.com:3478)';

    // Phase 3 Transport Cascade Bar (1. LOCAL LAN -> 2. BLE GATT -> 3. CF FREE STUN)
    const cascadeBar = document.createElement('div');
    cascadeBar.className = 'zdb-cascade-bar';
    cascadeBar.dataset.testid = 'transport-cascade-bar';
    const sel = this.platformCaps.selection.selected;
    const cands = this.platformCaps.selection.candidates;

    const makeCascadeStep = (
      kind: 'lan' | 'ble' | 'webrtc-cf-stun',
      prefix: string,
      available: boolean,
      nativeOnly: boolean
    ): HTMLSpanElement => {
      const span = document.createElement('span');
      const isSelected = sel === kind;
      const isCandidate = cands.includes(kind);
      span.className = `zdb-cascade-step ${isSelected ? 'selected' : isCandidate ? 'ready' : 'unavailable'}`;
      const status = isSelected
        ? 'ACTIVE'
        : isCandidate
          ? 'READY'
          : nativeOnly && !available
            ? 'NATIVE APP ONLY'
            : 'UNAVAILABLE';
      span.textContent = `${prefix} (${status})`;
      return span;
    };

    cascadeBar.append(
      makeCascadeStep('lan', '1. LOCAL LAN', this.platformCaps.lanAvailable, true),
      makeCascadeStep('ble', '2. BLE GATT', this.platformCaps.bleAvailable, true),
      makeCascadeStep(
        'webrtc-cf-stun',
        '3. CF FREE STUN',
        this.platformCaps.webrtcAvailable,
        false
      )
    );

    // Lobby Tabs: ONLINE (CF STUN) vs NEARBY (LAN / BLE)
    const tabRow = document.createElement('div');
    tabRow.className = 'zdb-lobby-tabs';
    this.p2pOnlineTabBtn = this.makeBtn(
      'ONLINE (CF STUN)',
      'zdb-btn zdb-btn-xs active',
      () => {
        this.lobbyTab = 'online';
        this.syncLobbyTabs();
      }
    );
    this.p2pOnlineTabBtn.dataset.testid = 'tab-p2p-online';
    this.p2pNearbyTabBtn = this.makeBtn(
      'NEARBY (LAN / BLE)',
      'zdb-btn zdb-btn-xs',
      () => {
        this.lobbyTab = 'nearby';
        this.syncLobbyTabs();
      }
    );
    this.p2pNearbyTabBtn.dataset.testid = 'tab-p2p-nearby';
    tabRow.append(this.p2pOnlineTabBtn, this.p2pNearbyTabBtn);

    this.p2pOnlinePane = document.createElement('div');
    this.p2pOnlinePane.className = 'zdb-lobby-section';

    this.p2pNearbyPane = document.createElement('div');
    this.p2pNearbyPane.className = 'zdb-lobby-section';
    this.p2pNearbyPane.dataset.testid = 'p2p-nearby-panel';
    this.p2pNearbyPane.hidden = true;

    const nearbyNote = document.createElement('div');
    nearbyNote.className = 'zdb-peer-list';
    nearbyNote.textContent = this.platformCaps.isNative
      ? `Capacitor ${this.platformCaps.platform.toUpperCase()} detected — Offline Local LAN (_zdb._tcp) & BLE 5.0 GATT unlocked (0 cloud traffic).`
      : 'Running in Web PWA — Offline Local LAN mDNS & BLE GATT require the Capacitor Android/iOS app. Use the QR IP fallback or switch to CF Free STUN P2P below.';

    // Dynamic zdb-lan:// QR Fallback (rendered ONLY after validating a real local LAN address)
    const lanQrBanner = document.createElement('div');
    lanQrBanner.className = 'zdb-code-banner';
    lanQrBanner.dataset.testid = 'lan-qr-preview';
    lanQrBanner.hidden = true;
    const lanQrCol = document.createElement('div');
    lanQrCol.className = 'zdb-code-col';
    const lanQrTitle = document.createElement('div');
    lanQrTitle.className = 'zdb-tagline';
    lanQrTitle.textContent = 'LAN QR FALLBACK (MDNS BLOCKED)';
    const lanQrCodeText = document.createElement('div');
    lanQrCodeText.className = 'zdb-peer-list';
    lanQrCol.append(lanQrTitle, lanQrCodeText);
    const lanQrBox = document.createElement('div');
    lanQrBox.className = 'zdb-qr-host';
    lanQrBanner.append(lanQrCol, lanQrBox);

    const lanJoinRow = document.createElement('div');
    lanJoinRow.className = 'zdb-join-row';
    const lanQrInput = document.createElement('input');
    lanQrInput.type = 'text';
    lanQrInput.className = 'zdb-input zdb-input-sm';
    lanQrInput.placeholder = `zdb-lan://<local-ip>:${LAN_DEFAULT_PORT}`;
    lanQrInput.dataset.testid = 'input-lan-qr';
    lanQrInput.setAttribute('aria-label', 'LAN QR payload or address');
    const lanValidateBtn = this.makeBtn(
      'CONNECT LAN',
      'zdb-btn zdb-btn-xs',
      () => {
        const decoded = decodeLanQrPayload(lanQrInput.value);
        if (!decoded) {
          lanQrBanner.hidden = true;
          this.showToast('Invalid zdb-lan://host:port payload.');
          return;
        }
        const canonical = encodeLanQrPayload({
          ...decoded,
          name: decoded.name || this.session.getCallsign(),
        });
        lanQrCodeText.textContent = canonical;
        lanQrBox.innerHTML = '';
        lanQrBox.append(createInviteQrSvg(canonical));
        lanQrBanner.hidden = false;
        if (!this.platformCaps.lanAvailable) {
          this.showToast(
            `Valid LAN peer ${decoded.host}:${decoded.port} — open in Capacitor native app to connect.`
          );
        } else {
          this.showToast(`Connecting LAN ${decoded.host}:${decoded.port}...`);
        }
      }
    );
    lanValidateBtn.dataset.testid = 'btn-connect-lan';
    lanJoinRow.append(lanQrInput, lanValidateBtn);

    const nearbyActions = document.createElement('div');
    nearbyActions.className = 'zdb-lobby-controls';
    const scanLanBtn = this.makeBtn('SCAN LAN (_zdb._tcp)', 'zdb-btn zdb-btn-xs', () => {
      this.showToast(
        this.platformCaps.lanAvailable
          ? 'Scanning local Wi-Fi mDNS...'
          : 'Local LAN mDNS requires Capacitor Android/iOS app.'
      );
    });
    scanLanBtn.disabled = !this.platformCaps.lanAvailable;

    const scanBleBtn = this.makeBtn('SCAN BLE 1v1', 'zdb-btn zdb-btn-xs', () => {
      this.showToast(
        this.platformCaps.bleAvailable
          ? 'Scanning BLE 5.0 GATT peripherals...'
          : 'BLE GATT proximity play requires Capacitor Android/iOS app.'
      );
    });
    scanBleBtn.disabled = !this.platformCaps.bleAvailable;

    const fallbackStunBtn = this.makeBtn(
      'AUTO-FALLBACK TO CF STUN',
      'zdb-btn zdb-btn-primary zdb-btn-xs',
      () => {
        this.lobbyTab = 'online';
        this.syncLobbyTabs();
        this.showToast('Switched to Cloudflare Free STUN P2P.');
      }
    );
    fallbackStunBtn.dataset.testid = 'btn-nearby-fallback-stun';
    nearbyActions.append(scanLanBtn, scanBleBtn, fallbackStunBtn);

    this.p2pNearbyPane.append(nearbyNote, lanQrBanner, lanJoinRow, nearbyActions);

    this.p2pErrorEl = document.createElement('div');
    this.p2pErrorEl.className = 'zdb-p2p-error';
    this.p2pErrorEl.hidden = true;

    // Setup section (Create or Join)
    this.p2pSetupSection = document.createElement('div');
    this.p2pSetupSection.className = 'zdb-lobby-section';

    const createRoomBtn = this.makeBtn(
      'CREATE ROOM (HOST)',
      'zdb-btn zdb-btn-primary',
      () => {
        this.lastJoinCodeAttempted = null;
        void this.session.createP2pRoom(this.selectedTitleMap);
        this.forceSync();
      }
    );
    createRoomBtn.dataset.testid = 'btn-create-room';

    const joinRow = document.createElement('div');
    joinRow.className = 'zdb-join-row';
    this.p2pJoinInput = document.createElement('input');
    this.p2pJoinInput.type = 'text';
    this.p2pJoinInput.maxLength = 10;
    this.p2pJoinInput.placeholder = 'ZDB-XXXXXX';
    this.p2pJoinInput.className = 'zdb-input';
    this.p2pJoinInput.dataset.testid = 'input-room-code';
    this.p2pJoinInput.setAttribute('aria-label', 'Room code');

    const joinRoomBtn = this.makeBtn('JOIN ROOM', 'zdb-btn zdb-btn-accent', () => {
      const code = this.p2pJoinInput.value.trim();
      this.lastJoinCodeAttempted = code;
      void this.session.joinP2pRoom(code);
      this.forceSync();
    });
    joinRoomBtn.dataset.testid = 'btn-join-room';
    joinRow.append(this.p2pJoinInput, joinRoomBtn);
    this.p2pSetupSection.append(createRoomBtn, joinRow);

    // Active Room section (Code, QR, Peers, Chat, Controls)
    this.p2pRoomSection = document.createElement('div');
    this.p2pRoomSection.className = 'zdb-lobby-section';
    this.p2pRoomSection.hidden = true;

    const codeBanner = document.createElement('div');
    codeBanner.className = 'zdb-code-banner';
    const codeCol = document.createElement('div');
    codeCol.className = 'zdb-code-col';
    this.p2pRoomCodeEl = document.createElement('div');
    this.p2pRoomCodeEl.className = 'zdb-room-code';
    this.p2pRoomCodeEl.dataset.testid = 'room-code-display';
    this.p2pRoomCodeEl.textContent = 'ZDB-......';

    const copyInviteBtn = this.makeBtn(
      'COPY INVITE LINK',
      'zdb-btn zdb-btn-xs',
      () => {
        const url = this.session.getInviteUrl();
        if (url && navigator.clipboard?.writeText) {
          void navigator.clipboard
            .writeText(url)
            .then(() => this.showToast('Invite link copied!'))
            .catch(() => this.showToast(url));
        } else {
          this.showToast(url || 'Room link ready');
        }
      }
    );
    copyInviteBtn.dataset.testid = 'btn-copy-invite';
    codeCol.append(this.p2pRoomCodeEl, copyInviteBtn);

    this.p2pQrHost = document.createElement('div');
    this.p2pQrHost.className = 'zdb-qr-host';
    codeBanner.append(codeCol, this.p2pQrHost);

    this.p2pPeerListEl = document.createElement('div');
    this.p2pPeerListEl.className = 'zdb-peer-list';
    this.p2pPeerListEl.dataset.testid = 'p2p-peer-list';

    this.p2pMapSelect = document.createElement('select');
    this.p2pMapSelect.className = 'zdb-select zdb-select-xs';
    this.p2pMapSelect.setAttribute('aria-label', 'Multiplayer Arena');
    for (const id of ALL_MAP_IDS) {
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = `ARENA: ${MAP_LABELS[id]}`;
      this.p2pMapSelect.append(opt);
    }

    const roomControls = document.createElement('div');
    roomControls.className = 'zdb-lobby-controls';

    this.p2pAutoPilotBtn = this.makeBtn(
      'AI AUTO-PILOT: OFF',
      'zdb-btn zdb-btn-xs',
      () => {
        this.session.setAutoPilot(!this.session.isAutoPilot());
        this.forceSync();
      }
    );
    this.p2pAutoPilotBtn.dataset.testid = 'btn-p2p-autopilot';

    this.p2pReadyBtn = this.makeBtn('READY', 'zdb-btn zdb-btn-xs', () => {
      if (!this.session.toggleP2pReady()) {
        this.showToast('Ready toggle rate-limited — try again.');
      }
      this.forceSync();
    });
    this.p2pReadyBtn.dataset.testid = 'btn-p2p-ready';

    this.p2pStartBtn = this.makeBtn(
      'START MATCH',
      'zdb-btn zdb-btn-primary zdb-btn-xs',
      () => {
        if (!this.session.startP2pMatchAsHost(this.p2pMapSelect.value as MapId)) {
          this.showToast('Unable to start yet (peer missing or rate-limited).');
        }
        this.forceSync();
      }
    );
    this.p2pStartBtn.dataset.testid = 'btn-p2p-start';

    const leaveRoomBtn = this.makeBtn('LEAVE', 'zdb-btn zdb-btn-xs', () => {
      void this.session.leaveP2pRoom();
      this.forceSync();
    });

    roomControls.append(
      this.p2pAutoPilotBtn,
      this.p2pReadyBtn,
      this.p2pStartBtn,
      leaveRoomBtn
    );

    // Lobby P2P Chat (active once DataChannel is open)
    const chatBox = document.createElement('div');
    chatBox.className = 'zdb-chat-box';
    this.p2pChatLogEl = document.createElement('div');
    this.p2pChatLogEl.className = 'zdb-chat-log';
    this.p2pChatLogEl.dataset.testid = 'p2p-chat-log';

    const chatForm = document.createElement('div');
    chatForm.className = 'zdb-join-row';
    this.p2pChatInput = document.createElement('input');
    this.p2pChatInput.type = 'text';
    this.p2pChatInput.maxLength = 160;
    this.p2pChatInput.placeholder = 'P2P Lobby Chat (Direct DataChannel)...';
    this.p2pChatInput.className = 'zdb-input zdb-input-sm';
    this.p2pChatInput.dataset.testid = 'p2p-chat-input';

    const sendChatAction = (): void => {
      const txt = this.p2pChatInput.value;
      if (this.session.sendP2pChat(txt)) {
        this.p2pChatInput.value = '';
        this.forceSync();
      }
    };
    this.p2pChatInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        sendChatAction();
      }
    });
    this.p2pChatSendBtn = this.makeBtn('SEND', 'zdb-btn zdb-btn-xs', sendChatAction);
    this.p2pChatSendBtn.dataset.testid = 'btn-p2p-chat-send';
    chatForm.append(this.p2pChatInput, this.p2pChatSendBtn);
    chatBox.append(this.p2pChatLogEl, chatForm);

    this.p2pRoomSection.append(
      codeBanner,
      this.p2pPeerListEl,
      this.p2pMapSelect,
      roomControls,
      chatBox
    );

    this.p2pOnlinePane.append(
      this.p2pErrorEl,
      this.p2pSetupSection,
      this.p2pRoomSection
    );

    lobbyCard.append(
      lobbyHeader,
      this.p2pStatusBadge,
      cascadeBar,
      tabRow,
      this.p2pOnlinePane,
      this.p2pNearbyPane
    );
    this.p2pLobbyOverlay.append(lobbyCard);

    // 2c. Strict-NAT Diagnostic Modal (shown on 8s ICE timeout or ICE failure)
    this.strictNatModal = document.createElement('div');
    this.strictNatModal.className = 'zdb-title-overlay';
    this.strictNatModal.dataset.testid = 'strict-nat-modal';
    this.strictNatModal.hidden = true;

    const natCard = document.createElement('div');
    natCard.className = 'zdb-glass-card zdb-nat-card';
    this.natTitleEl = document.createElement('h2');
    this.natTitleEl.className = 'zdb-nat-title';
    this.natSummaryEl = document.createElement('p');
    this.natSummaryEl.className = 'zdb-tagline';
    this.natActionsList = document.createElement('ul');
    this.natActionsList.className = 'zdb-nat-list';

    const natBtns = document.createElement('div');
    natBtns.className = 'zdb-summary-actions';
    const natRetryBtn = this.makeBtn('RETRY P2P', 'zdb-btn zdb-btn-primary', () => {
      if (this.lastJoinCodeAttempted) {
        void this.session.joinP2pRoom(this.lastJoinCodeAttempted);
      } else {
        void this.session.createP2pRoom(this.selectedTitleMap);
      }
      this.forceSync();
    });
    const natBackBtn = this.makeBtn('CLOSE', 'zdb-btn', () => {
      this.session.closeMultiplayerLobby();
      this.forceSync();
    });
    natBtns.append(natRetryBtn, natBackBtn);
    natCard.append(this.natTitleEl, this.natSummaryEl, this.natActionsList, natBtns);
    this.strictNatModal.append(natCard);

    // 2d. In-Match Peer Disconnect Modal
    this.peerDisconnectModal = document.createElement('div');
    this.peerDisconnectModal.className = 'zdb-title-overlay';
    this.peerDisconnectModal.dataset.testid = 'p2p-disconnect-modal';
    this.peerDisconnectModal.hidden = true;

    const discCard = document.createElement('div');
    discCard.className = 'zdb-glass-card zdb-nat-card';
    const discTitle = document.createElement('h2');
    discTitle.className = 'zdb-nat-title';
    discTitle.textContent = 'PEER DISCONNECTED';
    this.peerDisconnectMsgEl = document.createElement('p');
    this.peerDisconnectMsgEl.className = 'zdb-tagline';
    this.peerDisconnectMsgEl.textContent = 'Remote peer left the P2P session.';
    const discActions = document.createElement('div');
    discActions.className = 'zdb-summary-actions';
    const discLeaveBtn = this.makeBtn('RETURN TO TITLE', 'zdb-btn zdb-btn-primary', () => {
      void this.session.leaveP2pRoom();
      this.forceSync();
    });
    discLeaveBtn.dataset.testid = 'btn-disconnect-return';
    discActions.append(discLeaveBtn);
    discCard.append(discTitle, this.peerDisconnectMsgEl, discActions);
    this.peerDisconnectModal.append(discCard);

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

    const matchHelpBtn = this.makeBtn('?', 'zdb-btn zdb-btn-sm', () => {
      this.session.audio.unlock();
      this.openHelpModal();
    });
    matchHelpBtn.dataset.testid = 'btn-help-match';
    matchHelpBtn.setAttribute('aria-label', 'How to play');

    const menuBtn = this.makeBtn('MENU', 'zdb-btn zdb-btn-sm', () => {
      this.activeModal = 'none';
      this.pausedByHelp = false;
      this.session.startTitleAttract(this.session.getMapId());
      this.forceSync();
    });
    sysGroup.append(matchHelpBtn, this.telemetryBtn, this.muteBtn, menuBtn);
    this.matchTopBar.append(resGroup, vaultGroup, sysGroup);

    // 4. Alert Banners (Blackwall Meltdown, Desync Warning, P2P Tactical Ping)
    this.meltdownBanner = document.createElement('div');
    this.meltdownBanner.className = 'zdb-meltdown-banner';
    this.meltdownBanner.textContent =
      '⚠ BLACKWALL MELTDOWN ACTIVE — 2× CPU INCOME // -50% FIREWALL ARMOR';
    this.meltdownBanner.hidden = true;

    this.desyncBanner = document.createElement('div');
    this.desyncBanner.className = 'zdb-meltdown-banner';
    this.desyncBanner.dataset.testid = 'p2p-desync-banner';
    this.desyncBanner.hidden = true;

    this.pingBanner = document.createElement('div');
    this.pingBanner.className = 'zdb-ping-banner';
    this.pingBanner.dataset.testid = 'p2p-ping-banner';
    this.pingBanner.hidden = true;

    // 4b. In-Match P2P Tactical Ping Bar
    this.p2pPingBar = document.createElement('div');
    this.p2pPingBar.className = 'zdb-simlab-bar';
    this.p2pPingBar.dataset.testid = 'p2p-ping-bar';
    this.p2pPingBar.hidden = true;
    const pingTag = document.createElement('span');
    pingTag.className = 'zdb-ping-tag';
    pingTag.textContent = 'P2P PING:';
    this.p2pPingBar.append(pingTag);
    for (const pt of PING_LIST) {
      const b = this.makeBtn(pt, 'zdb-btn zdb-btn-xs', () => {
        this.session.audio.unlock();
        if (!this.session.sendTacticalPing(pt)) {
          this.showToast('Ping rate-limited');
        }
        this.forceSync();
      });
      b.dataset.testid = `btn-ping-${pt.toLowerCase()}`;
      this.p2pPingBar.append(b);
    }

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

    this.meatActionRow = document.createElement('div');
    this.meatActionRow.className = 'zdb-action-row';
    for (const opType of OPERATIVE_LIST) {
      const cost = OPERATIVE_STATS[opType].cpuCost;
      const meta = OPERATIVE_ROLES[opType];
      const b = this.makeRoleBtn(
        `${meta.short} ${cost}`,
        meta.role,
        'zdb-btn zdb-btn-xs zdb-btn-role',
        () => {
          this.session.audio.unlock();
          this.session.issuePlayerCommand({
            type: 'TRAIN_OPERATIVE',
            playerId: this.session.getLocalPlayerId(),
            operativeType: opType,
          });
        }
      );
      b.dataset.testid = `btn-train-${opType.toLowerCase()}`;
      this.meatActionRow.append(b);
    }
    const rallyBtn = this.makeRoleBtn(
      'RALLY VAULT',
      'ALL SQUADS',
      'zdb-btn zdb-btn-xs zdb-btn-accent zdb-btn-role',
      () => {
        this.session.audio.unlock();
        this.session.rallyAllOperatives();
      }
    );
    this.meatActionRow.append(rallyBtn);

    this.cyberActionRow = document.createElement('div');
    this.cyberActionRow.className = 'zdb-action-row';
    for (const dType of DAEMON_LIST) {
      const cost = DAEMON_STATS[dType].cpuCost;
      const meta = DAEMON_ROLES[dType];
      const b = this.makeRoleBtn(
        `${meta.short} ${cost}`,
        meta.role,
        'zdb-btn zdb-btn-xs zdb-btn-role',
        () => {
          this.session.setSelectedDaemon(dType);
          this.forceSync();
        }
      );
      this.daemonBtns.set(dType, b);
      this.cyberActionRow.append(b);
    }

    this.upgradeRow = document.createElement('div');
    this.upgradeRow.className = 'zdb-action-row';
    for (const up of UPGRADE_LIST) {
      const cost = UPGRADE_COSTS[up];
      const b = this.makeRoleBtn(
        `+ ${up} ${cost}`,
        UPGRADE_ROLES[up],
        'zdb-btn zdb-btn-xs zdb-btn-accent zdb-btn-role',
        () => {
          const nodeId = this.session.getSelectedNode();
          if (nodeId === null) {
            this.showToast('Tap a friendly SERVER node first');
            return;
          }
          this.session.audio.unlock();
          this.session.issuePlayerCommand({
            type: 'UPGRADE_NODE',
            playerId: this.session.getLocalPlayerId(),
            nodeId,
            upgrade: up,
          });
        }
      );
      this.upgradeRow.append(b);
    }

    const deckRow = document.createElement('div');
    deckRow.className = 'zdb-deck-row';

    this.lensBtn = this.makeBtn('[ NET LENS ]', 'zdb-btn zdb-btn-lens', () => {
      this.session.audio.unlock();
      triggerHaptic('light');
      this.session.toggleCyberLens();
      this.forceSync();
    });
    this.lensBtn.title = 'Switch Meatspace <-> Cyberspace (Space / L)';
    this.lensBtn.dataset.testid = 'btn-net-lens';
    deckRow.append(this.lensBtn);

    for (const ab of ABILITY_META) {
      const stats = ABILITY_STATS[ab.id];
      const costTag =
        stats.zeroDayCost > 0
          ? `${stats.cpuCost}C/${stats.zeroDayCost}Z`
          : `${stats.cpuCost}C`;
      const b = this.makeRoleBtn(
        `${ab.short} ${costTag}`,
        ab.role,
        'zdb-btn zdb-btn-deck zdb-btn-role',
        () => {
          this.session.audio.unlock();
          const cur = this.session.getArmedAbility();
          this.session.setArmedAbility(cur === ab.id ? null : ab.id);
          this.forceSync();
        }
      );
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
      this.tutorialBanner,
      this.meltdownBanner,
      this.desyncBanner,
      this.pingBanner,
      this.p2pPingBar,
      this.simLabBar,
      this.replayBar,
      this.telemetryBox
    );

    this.root.append(
      this.worldLabelsLayer,
      topCluster,
      this.titleOverlay,
      this.dailyOpModal,
      this.fortressModal,
      this.helpModal,
      this.p2pLobbyOverlay,
      this.strictNatModal,
      this.peerDisconnectModal,
      this.summaryOverlay,
      this.bottomDock,
      this.toastEl
    );

    this.forceSync();
  }

  private syncLobbyTabs(): void {
    const isOnline = this.lobbyTab === 'online';
    this.p2pOnlinePane.hidden = !isOnline;
    this.p2pNearbyPane.hidden = isOnline;
    this.p2pOnlineTabBtn.classList.toggle('active', isOnline);
    this.p2pNearbyTabBtn.classList.toggle('active', !isOnline);
  }

  /** Pre-fill the Join Room input from a `/join/XXXXXX` deep link, clean URL, and auto-join. */
  public openDeepLinkJoin(code: string): void {
    this.lobbyTab = 'online';
    this.syncLobbyTabs();
    this.p2pJoinInput.value = code;
    this.lastJoinCodeAttempted = code;
    if (typeof window !== 'undefined' && window.history?.replaceState) {
      const params = new URLSearchParams(window.location.search);
      params.delete('join');
      const qs = params.toString();
      window.history.replaceState(null, '', qs ? `/?${qs}` : '/');
    }
    this.session.openMultiplayerLobby();
    void this.session.joinP2pRoom(code);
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
    const p2p = this.session.getP2pLobbySnapshot();

    const isTitle = mode === 'TITLE_ATTRACT';
    const isReplay = mode === 'REPLAY';
    const isSimLab = mode === 'SIM_LAB';
    const isP2pMatch = mode === 'MULTIPLAYER_P2P';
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

    const showStrictNat = p2p.open && p2p.diagnostic !== null;
    const showLobby = p2p.open && !showStrictNat && !isP2pMatch;
    const showPeerDisc = isP2pMatch && p2p.peerDisconnectedInMatch;
    const showDaily = isTitle && !p2p.open && this.activeModal === 'daily';
    const showFortress = isTitle && !p2p.open && this.activeModal === 'fortress';
    const showHelp = this.activeModal === 'help';

    this.titleOverlay.hidden =
      !isTitle || p2p.open || showDaily || showFortress || showHelp;
    this.dailyOpModal.hidden = !showDaily;
    this.fortressModal.hidden = !showFortress;
    this.helpModal.hidden = !showHelp;
    this.p2pLobbyOverlay.hidden = !showLobby;
    this.strictNatModal.hidden = !showStrictNat;
    this.peerDisconnectModal.hidden = !showPeerDisc;
    this.worldLabelsLayer.hidden = !showMatchUi || showHelp || summary !== null;
    if (showPeerDisc && p2p.errorText) {
      this.setDiffText('discMsg', this.peerDisconnectMsgEl, p2p.errorText);
    }
    this.matchTopBar.hidden = !showMatchUi;
    this.bottomDock.hidden = !showMatchUi || isReplay || summary !== null;
    this.simLabBar.hidden = !isSimLab || summary !== null;
    this.telemetryBox.hidden = !this.telemetryVisible || isTitle;
    this.p2pPingBar.hidden = !isP2pMatch || summary !== null;
    this.replayBar.hidden = !isReplay;
    this.summaryOverlay.hidden = summary === null || isTitle || isReplay;

    // --- Sync Strict-NAT Diagnostic Modal ---
    if (showStrictNat && p2p.diagnostic) {
      this.setDiffText('natTitle', this.natTitleEl, p2p.diagnostic.title);
      this.setDiffText('natSummary', this.natSummaryEl, p2p.diagnostic.summary);
      const actKey = p2p.diagnostic.recommendedActions.join('|');
      if (this.cache.get('natActs') !== actKey) {
        this.cache.set('natActs', actKey);
        this.natActionsList.innerHTML = '';
        for (const action of p2p.diagnostic.recommendedActions) {
          const li = document.createElement('li');
          li.textContent = action;
          this.natActionsList.append(li);
        }
      }
    }

    // --- Sync Multiplayer P2P Lobby ---
    if (showLobby) {
      const inRoom = p2p.status === 'connecting' || p2p.status === 'connected-lobby';
      const connected = p2p.status === 'connected-lobby';
      this.p2pSetupSection.hidden = inRoom;
      this.p2pRoomSection.hidden = !inRoom;

      const badgeText = p2p.signalingClosedAfterP2p
        ? 'CF FREE STUN P2P • SIGNALING WS CLOSED (0 CLOUD TRAFFIC)'
        : p2p.status === 'connecting'
          ? 'HANDSHAKING VIA CF STUN (stun:stun.cloudflare.com:3478)...'
          : 'READY • PURE STUN (stun:stun.cloudflare.com:3478)';
      this.setDiffText('p2pBadge', this.p2pStatusBadge, badgeText);
      this.p2pStatusBadge.classList.toggle('connected', p2p.signalingClosedAfterP2p);

      this.p2pErrorEl.hidden = !p2p.errorText;
      if (p2p.errorText) {
        this.setDiffText('p2pErr', this.p2pErrorEl, p2p.errorText);
      }

      if (inRoom) {
        const displayCode = p2p.roomCode ? `ZDB-${p2p.roomCode}` : 'CREATING...';
        this.setDiffText('roomCode', this.p2pRoomCodeEl, displayCode);

        if (p2p.roomCode && this.lastQrCodeRendered !== p2p.roomCode) {
          this.lastQrCodeRendered = p2p.roomCode;
          this.p2pQrHost.innerHTML = '';
          this.p2pQrHost.append(createInviteQrSvg(this.session.getInviteUrl()));
        }

        // Peer list
        const peerLines = p2p.players
          .map((pl) => {
            const ready = p2p.readyByPlayer.get(pl.playerId) ? 'READY' : 'WAIT';
            const teamTag = pl.teamId === 0 ? 'CYAN' : 'MAGENTA';
            return `${pl.callsign ?? `P${pl.playerId}`} [${teamTag}] — ${ready}`;
          })
          .join('\n');
        const peerDisplay =
          peerLines || 'Waiting for peer to join via room code...';
        this.setDiffText('peerList', this.p2pPeerListEl, peerDisplay);

        this.p2pMapSelect.hidden = !p2p.isHost;
        this.p2pStartBtn.hidden = !p2p.isHost;
        this.p2pStartBtn.disabled = !connected || p2p.players.length < 2;
        this.p2pReadyBtn.disabled = !connected;
        this.p2pChatInput.disabled = !connected;
        this.p2pChatSendBtn.disabled = !connected;

        const ap = this.session.isAutoPilot();
        this.setDiffText(
          'p2pAp',
          this.p2pAutoPilotBtn,
          ap ? 'AI AUTO-PILOT: ON' : 'AI AUTO-PILOT: OFF'
        );
        this.p2pAutoPilotBtn.classList.toggle('active', ap);

        const localReady = p2p.readyByPlayer.get(p2p.localPlayerId) ?? false;
        this.setDiffText(
          'p2pReady',
          this.p2pReadyBtn,
          localReady ? 'READY ✓' : 'READY'
        );
        this.p2pReadyBtn.classList.toggle('active', localReady);

        // Lobby P2P Chat log
        const chatKey = p2p.chatLog
          .map((c) => `${c.ts}:${c.playerId}:${c.text}`)
          .join('\n');
        if (this.cache.get('p2pChat') !== chatKey) {
          this.cache.set('p2pChat', chatKey);
          this.p2pChatLogEl.innerHTML = '';
          if (p2p.chatLog.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'zdb-chat-empty';
            empty.textContent = connected
              ? 'Direct P2P DataChannel open — say hi!'
              : 'Chat unlocks when P2P DataChannel opens.';
            this.p2pChatLogEl.append(empty);
          } else {
            for (const c of p2p.chatLog) {
              const row = document.createElement('div');
              row.className = 'zdb-chat-line';
              row.textContent = `${c.callsign}: ${c.text}`;
              this.p2pChatLogEl.append(row);
            }
            this.p2pChatLogEl.scrollTop = this.p2pChatLogEl.scrollHeight;
          }
        }
      }
    }

    if (!showMatchUi) {
      this.tutorialBanner.hidden = true;
      return;
    }

    // Sync Interactive 5-Step Tutorial Banner
    const tut = this.session.getTutorialSnapshot();
    const showTut = tut.visible && summary === null && !showHelp;
    this.tutorialBanner.hidden = !showTut;
    if (showTut) {
      this.setDiffText('tutText', this.tutorialTextEl, tut.text);
      this.tutorialBanner.classList.toggle('complete', tut.completedBanner);
      this.tutorialSkipBtn.hidden = tut.completedBanner;
    }

    // Sync Pooled 3D-Projected Floating Battlefield Callouts (~10 Hz, 0 DOM allocations)
    if (!this.worldLabelsLayer.hidden) {
      this.syncWorldLabels(
        state,
        mode,
        this.session.getLocalTeamId(),
        this.session.scene.isCyberLensActive()
      );
    }

    // Top bar economy & clock (state-diffed) for local player
    const localPid = this.session.getLocalPlayerId();
    const localPlayer =
      state.players.find((p) => p.playerId === localPid) ?? state.players[0];
    if (localPlayer) {
      this.setDiffText('cpu', this.cpuEl, `CPU ${localPlayer.cpu}`);
      this.setDiffText(
        'bw',
        this.bwEl,
        `BW ${localPlayer.usedBandwidth}/${localPlayer.bandwidth}`
      );
      this.setDiffText('zday', this.zdayEl, `0-DAY ${localPlayer.zeroDay}`);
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

    // Blackwall Meltdown & Desync & P2P Ping banners
    this.meltdownBanner.hidden = !state.meltdownActive;

    this.desyncBanner.hidden = p2p.desync === null;
    if (p2p.desync) {
      this.setDiffText(
        'desync',
        this.desyncBanner,
        `⚠ LOCKSTEP DESYNC AT TICK ${p2p.desync.tick} (LOCAL 0x${(p2p.desync.localHash >>> 0).toString(16)} vs P${p2p.desync.remotePlayerId} 0x${(p2p.desync.remoteHash >>> 0).toString(16)})`
      );
    }

    const pingFresh =
      p2p.lastPing !== null &&
      performance.now() - p2p.lastPing.receivedAtMs < 4000;
    this.pingBanner.hidden = !pingFresh;
    if (pingFresh && p2p.lastPing) {
      const m = p2p.lastPing.msg;
      const teamLabel = m.teamId === 0 ? 'CYAN' : 'MAGENTA';
      this.setDiffText(
        'pingBanner',
        this.pingBanner,
        `📡 P2P PING [${teamLabel} P${m.playerId}]: ${m.pingType} (T${m.tick})`
      );
    }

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
      if (!btn || !localPlayer) continue;
      const cdTicks = localPlayer.abilityCooldowns[ab.id] ?? 0;
      const cdSec = Math.ceil(cdTicks / 20);
      const stats = ABILITY_STATS[ab.id];
      const mainLabel =
        cdSec > 0
          ? `${ab.short} ${cdSec}s`
          : `${ab.short} ${stats.cpuCost}C${stats.zeroDayCost > 0 ? `/${stats.zeroDayCost}Z` : ''}`;
      const mainSpan = btn.firstElementChild as HTMLElement | null;
      if (mainSpan) {
        this.setDiffText(`ab_${ab.id}`, mainSpan, mainLabel);
      } else {
        this.setDiffText(`ab_${ab.id}`, btn, mainLabel);
      }
      btn.classList.toggle('active', armed === ab.id);
      btn.disabled =
        cdTicks > 0 ||
        localPlayer.cpu < stats.cpuCost ||
        localPlayer.zeroDay < stats.zeroDayCost;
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
      const parts = [
        `FPS ${perf.fps} (${perf.frameMs} ms)`,
        `DC ${perf.drawCalls} | TRI ${perf.triangles}`,
        `TIER ${perf.qualityTier} (${perf.qualityMode})`,
        `TICK ${state.tick} | HASH 0x${hashHex}`,
      ];
      if (isP2pMatch) {
        parts.push(
          `P2P_WS ${p2p.signalingClosedAfterP2p ? 'CLOSED' : 'OPEN'} | VERIFIED ${p2p.verifiedHashCount} | DESYNCS ${p2p.desyncCount}`
        );
        this.telemetryBox.dataset.checkpoints = JSON.stringify(
          p2p.checkpointHashes
        );
        this.telemetryBox.dataset.verifiedHashes = String(p2p.verifiedHashCount);
        this.telemetryBox.dataset.desyncCount = String(p2p.desyncCount);
      }
      this.setDiffText('telemetry', this.telemetryBox, parts.join('  //  '));
    }

    // Post-Match Viral Summary
    if (summary && !isReplay) {
      const rankTag = summary.opRank ? ` [RANK ${summary.opRank}]` : '';
      const winText =
        (summary.winnerTeamId === 0
          ? 'CYAN BREACH VICTORY'
          : summary.winnerTeamId === 1
            ? 'MAGENTA BREACH VICTORY'
            : 'STANDOFF DRAW') + rankTag;
      this.setDiffText('sumTitle', this.summaryTitleEl, winText);
      this.summaryTitleEl.classList.toggle(
        'winner-magenta',
        summary.winnerTeamId === 1
      );
      this.summaryTitleEl.classList.toggle(
        'winner-draw',
        summary.winnerTeamId === null
      );
      const durSec = Math.floor(summary.totalTicks / 20);
      const koLabel = `${summary.enemiesEliminated} ${summary.enemiesEliminated === 1 ? 'KO' : 'KOs'}`;
      const hijackLabel = `${summary.turretsHijacked} ${summary.turretsHijacked === 1 ? 'Hijack' : 'Hijacks'}`;
      const statsItems = [
        summary.victoryReason.replace(/_/g, ' '),
        `${durSec}s`,
        koLabel,
        hijackLabel,
        `${(summary.replayBytes / 1024).toFixed(1)} KB Replay`,
      ];
      const statsKey = statsItems.join('|');
      if (this.cache.get('sumStats') !== statsKey) {
        this.cache.set('sumStats', statsKey);
        this.summaryStatsEl.innerHTML = '';
        for (const item of statsItems) {
          const chip = document.createElement('span');
          chip.className = 'zdb-stat-chip';
          chip.textContent = item;
          this.summaryStatsEl.append(chip);
        }
      }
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

  private makeRoleBtn(
    label: string,
    role: string,
    className: string,
    onClick: () => void
  ): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.title = `${label} — ${role}`;
    const main = document.createElement('span');
    main.className = 'zdb-btn-main';
    main.textContent = label;
    const sub = document.createElement('span');
    sub.className = 'zdb-btn-sub';
    sub.textContent = role;
    btn.append(main, sub);
    btn.addEventListener('click', onClick);
    return btn;
  }

  private openHelpModal(): void {
    this.activeModal = 'help';
    if (this.session.getMode() === 'SOLO_VS_AI' && !this.session.isPaused()) {
      this.session.setPaused(true);
      this.pausedByHelp = true;
    }
    this.forceSync();
  }

  private closeHelpModal(): void {
    if (this.activeModal === 'help') {
      this.activeModal = 'none';
    }
    if (this.pausedByHelp) {
      this.pausedByHelp = false;
      if (this.session.getMode() === 'SOLO_VS_AI') {
        this.session.setPaused(false);
      }
    }
    this.forceSync();
  }

  private syncWorldLabels(
    state: ReturnType<GameSession['getState']>,
    mode: SessionMode,
    localTeamId: number,
    cyberLensActive: boolean
  ): void {
    let slot = 0;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 720;
    const padX = Math.min(74, Math.floor(vw * 0.16));
    const minY = 52;
    const maxY = Math.max(minY + 40, vh - 150);

    const ex0 = Math.min(
      100,
      Math.round(((state.vaultExfil[0] ?? 0) / VAULT_EXFIL_MAX) * 100)
    );
    const ex1 = Math.min(
      100,
      Math.round(((state.vaultExfil[1] ?? 0) / VAULT_EXFIL_MAX) * 100)
    );

    const place = (
      simX: number,
      simY: number,
      heightY: number,
      text: string,
      tone: 'cyan' | 'magenta' | 'gold' | 'amber'
    ): void => {
      if (slot >= this.worldLabelPool.length) return;
      const proj = this.session.scene.projectWorldToScreen(simX, simY, heightY);
      if (!proj.visible) return;
      const cx = Math.max(padX, Math.min(vw - padX, Math.round(proj.x)));
      const cy = Math.max(minY, Math.min(maxY, Math.round(proj.y)));
      const el = this.worldLabelPool[slot]!;
      const cacheKey = `wl_${slot}`;
      const nextVal = `${text}|${tone}|${cx}|${cy}`;
      if (this.cache.get(cacheKey) !== nextVal) {
        this.cache.set(cacheKey, nextVal);
        el.textContent = text;
        el.className = `zdb-world-label zdb-wl-${tone}`;
        el.style.transform = `translate3d(${cx}px, ${cy}px, 0) translate(-50%, -100%)`;
      }
      el.hidden = false;
      slot++;
    };

    for (let i = 0; i < state.nodes.length; i++) {
      const node = state.nodes[i];
      if (node.hp <= 0) continue;
      if (node.type === 'ROOT_CORE') {
        const isFriendly = mode !== 'SIM_LAB' && node.teamId === localTeamId;
        const label =
          mode === 'SIM_LAB'
            ? node.teamId === 0
              ? 'CYAN CORE'
              : 'MAGENTA CORE'
            : isFriendly
              ? 'YOUR CORE'
              : 'ENEMY CORE';
        place(
          node.x,
          node.y,
          5.3,
          label,
          node.teamId === 0 ? 'cyan' : 'magenta'
        );
      } else if (node.type === 'AIRGAP_VAULT') {
        const pctTag =
          ex0 > 0 || ex1 > 0 ? ` • ${Math.max(ex0, ex1)}%` : '';
        place(node.x, node.y, 4.1, `AIR-GAPPED VAULT${pctTag}`, 'gold');
      } else if (node.type === 'TURRET') {
        const txt = node.hijackTicks > 0 ? 'HIJACKED!' : 'TURRET';
        const tone =
          node.hijackTicks > 0
            ? 'amber'
            : node.teamId === 0
              ? 'cyan'
              : 'magenta';
        place(node.x, node.y, 2.7, txt, tone);
      } else if (node.ransomwareTicks > 0) {
        place(node.x, node.y, 3.8, 'LOCKED!', 'amber');
      } else if (
        cyberLensActive &&
        node.type === 'SERVER' &&
        node.teamId === localTeamId
      ) {
        place(node.x, node.y, 3.6, 'SERVER', localTeamId === 0 ? 'cyan' : 'magenta');
      }
    }

    for (let i = slot; i < this.worldLabelPool.length; i++) {
      const el = this.worldLabelPool[i]!;
      if (!el.hidden) el.hidden = true;
    }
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

  private openDailyOpModal(): void {
    const today = getTodayUtcIsoDate();
    const op = getDailyOpConfig(today);
    this.activeDailyBriefing = op;
    this.activeModal = 'daily';
    this.dailyTitleEl.textContent = `DAILY OP #${op.opNumber} // ${op.title}`;
    this.dailyMetaEl.textContent = `${op.dateIsoUtc} UTC • ${MAP_LABELS[op.mapId]} • AI: ${op.aiPersonality.replace(/_/g, ' ')} • RED VS BLUE (6:00)`;
    this.dailyLeaderboardEl.textContent = 'Fetching today’s leaderboard...';
    this.forceSync();

    void fetchDailyLeaderboard(this.session.getSocialApiBaseUrl(), today).then(
      (res) => {
        if (this.activeModal !== 'daily') return;
        if (!res.ok) {
          this.dailyLeaderboardEl.textContent =
            'Offline mode — play locally to earn your Rank & Wordle Breach Card!';
          return;
        }
        if (res.topScores.length === 0) {
          this.dailyLeaderboardEl.textContent =
            'No verified runs submitted yet today — claim #1!';
          return;
        }
        this.dailyLeaderboardEl.textContent = res.topScores
          .slice(0, 8)
          .map(
            (s, idx) =>
              `#${idx + 1} ${s.callsign} [${s.rank}] — ${s.won ? 'BREACHED' : 'CONTAINED'} (${Math.floor(s.ticks / 20)}s)`
          )
          .join('\n');
      }
    );
  }

  private openFortressModal(): void {
    this.activeModal = 'fortress';
    this.fortressPublishedEl.hidden = true;
    this.rebuildFortressSlotPickers();
    this.forceSync();
  }

  private countFortressUpgrades(): number {
    let used = 0;
    for (const val of Object.values(this.fortressUpgrades)) {
      if (val !== 'NONE') used++;
    }
    return used;
  }

  private rebuildFortressSlotPickers(): void {
    const mapId = (this.fortressMapSelect.value as MapId) || 'NEO_SHIBUYA_ROOFTOP';
    const preset = createMapPreset(mapId);
    const defenderServers = preset.nodes.filter(
      (n) => n.type === 'SERVER' && n.teamId !== 0
    );

    this.fortressSlotsEl.innerHTML = '';
    const updateBudgetBadge = (): void => {
      const used = this.countFortressUpgrades();
      this.fortressBudgetEl.textContent = `DEFENDER SERVER UPGRADES: ${used} / ${FORTRESS_UPGRADE_BUDGET}`;
    };

    for (const node of defenderServers) {
      const row = document.createElement('label');
      row.className = 'zdb-fortress-slot-row';
      const lbl = document.createElement('span');
      lbl.textContent = node.name;

      const sel = document.createElement('select');
      sel.className = 'zdb-select zdb-select-xs';
      sel.dataset.testid = `fortress-slot-${node.id}`;
      const options: NodeUpgrade[] = ['NONE', 'FIREWALL', 'IDS', 'HONEYPOT', 'FAB'];
      const cur = this.fortressUpgrades[String(node.id)] ?? 'NONE';
      for (const optVal of options) {
        const opt = document.createElement('option');
        opt.value = optVal;
        opt.textContent = optVal;
        if (optVal === cur) opt.selected = true;
        sel.append(opt);
      }

      sel.addEventListener('change', () => {
        const nextVal = sel.value as NodeUpgrade;
        const prevVal = this.fortressUpgrades[String(node.id)] ?? 'NONE';
        if (
          nextVal !== 'NONE' &&
          prevVal === 'NONE' &&
          this.countFortressUpgrades() >= FORTRESS_UPGRADE_BUDGET
        ) {
          sel.value = prevVal;
          this.showToast(`Max ${FORTRESS_UPGRADE_BUDGET} upgrades allowed!`);
          return;
        }
        this.fortressUpgrades[String(node.id)] = nextVal;
        updateBudgetBadge();
      });

      row.append(lbl, sel);
      this.fortressSlotsEl.append(row);
    }
    updateBudgetBadge();
  }

  private async handlePublishFortress(): Promise<void> {
    const mapId = (this.fortressMapSelect.value as MapId) || 'NEO_SHIBUYA_ROOFTOP';
    const aiDoctrine =
      (this.fortressDoctrineSelect.value as AiPersonality) || 'CORP_ICE';
    const rawName = this.fortressNameInput.value.trim() || 'CUSTOM FORTRESS';
    const bp: FortressBlueprint = {
      version: 1,
      mapId,
      name: rawName,
      authorCallsign: this.session.getCallsign(),
      aiDoctrine,
      nodeUpgrades: { ...this.fortressUpgrades },
    };

    let encoded: string;
    try {
      encoded = encodeFortressBlueprint(bp);
    } catch (err) {
      this.showToast(
        err instanceof Error ? err.message : 'Invalid fortress configuration.'
      );
      return;
    }

    const res = await publishFortress(
      this.session.getSocialApiBaseUrl(),
      bp,
      encoded
    );
    if (res.ok) {
      this.fortressPublishedEl.textContent = `PUBLISHED: ${res.displayCode}`;
      this.fortressPublishedEl.hidden = false;
      this.fortressLoadInput.value = res.displayCode;
      this.showToast(`Fortress published: ${res.displayCode}`);
    } else {
      this.fortressPublishedEl.textContent = `OFFLINE BLUEPRINT READY (${encoded.length}B)`;
      this.fortressPublishedEl.hidden = false;
      this.fortressLoadInput.value = encoded;
      this.showToast('Offline — blueprint string copied to input!');
    }
  }

  private async handleLoadAndAttackFortress(): Promise<void> {
    const raw = this.fortressLoadInput.value.trim();
    if (!raw) {
      this.showToast('Enter a FRT-XXXXXX code or blueprint string.');
      return;
    }

    const codeMatch = /^(?:FRT-)?([A-Za-z0-9]{6})$/i.exec(raw);
    if (codeMatch) {
      const res = await fetchFortressByCode(
        this.session.getSocialApiBaseUrl(),
        raw
      );
      if (!res.ok) {
        this.showToast(res.error);
        return;
      }
      try {
        const bp = decodeFortressBlueprint(res.fortress.blueprintB64);
        this.activeModal = 'none';
        this.session.startFortressAttack(bp, res.fortress.code);
        this.showToast(
          `Attacking ${res.fortress.name} (${res.fortress.breaches}/${res.fortress.attempts} breached)`
        );
        this.forceSync();
      } catch (err) {
        this.showToast(
          err instanceof Error ? err.message : 'Invalid remote blueprint.'
        );
      }
      return;
    }

    try {
      const bp = decodeFortressBlueprint(raw);
      this.activeModal = 'none';
      this.session.startFortressAttack(bp);
      this.showToast(`Attacking ${bp.name}!`);
      this.forceSync();
    } catch (err) {
      this.showToast(
        err instanceof Error ? err.message : 'Invalid fortress code or blueprint.'
      );
    }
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

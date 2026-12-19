/**
 * Compact Deterministic Replay Serializer (< 15 KB) & Peak Breach Moment Detector.
 */

import {
  DEFAULT_MAX_TICKS,
  MAX_OPERATIVES_PER_TEAM,
  computeStateHash,
  createInitialState,
  stepSimulation,
} from './engine.js';

export const MAX_REPLAY_TICKS = DEFAULT_MAX_TICKS * 2; // 28,800 ticks (24 min DoS cap)
import {
  AbilityType,
  DaemonType,
  GameCommand,
  GameMode,
  MapId,
  MatchConfig,
  NodeUpgrade,
  OperativeType,
  SimEvent,
  SimState,
  TeamId,
  VictoryReason,
} from './types.js';

export interface RecordedCommand {
  tick: number;
  cmd: GameCommand;
}

export interface ReplayData {
  version: 1;
  config: MatchConfig;
  totalTicks: number;
  finalHash: number;
  winnerTeamId: TeamId | null;
  victoryReason: VictoryReason;
  commands: RecordedCommand[];
}

export interface PeakBreachWindow {
  startTick: number;
  endTick: number;
  peakTick: number;
  dramaScore: number;
  summary: string;
}

const CMD_TYPE_CODES: Record<GameCommand['type'], number> = {
  MOVE_OPERATIVES: 0,
  ATTACK_TARGET: 1,
  TRAIN_OPERATIVE: 2,
  LAUNCH_DAEMON: 3,
  UPGRADE_NODE: 4,
  USE_ABILITY: 5,
};

const OP_CODES: readonly OperativeType[] = ['NETRUNNER', 'ENFORCER', 'RIGGER', 'GHOST'];
const DAEMON_CODES: readonly DaemonType[] = ['DDOS', 'TROJAN', 'RANSOMWARE', 'PATCHER'];
const UPGRADE_CODES: readonly NodeUpgrade[] = ['NONE', 'FIREWALL', 'IDS', 'HONEYPOT', 'FAB'];
const ABILITY_CODES: readonly AbilityType[] = [
  'EMP_OVERLOAD',
  'ZERO_DAY_HIJACK',
  'PACKET_SNIFFER',
  'AIR_GAP_ISOLATE',
];
const MAP_CODES: readonly MapId[] = [
  'NEO_SHIBUYA_ROOFTOP',
  'BLACKWALL_DATACENTER',
  'AIR_GAP_CITADEL',
];
const VICTORY_CODES: readonly VictoryReason[] = [
  'NONE',
  'ROOT_CORE_BREACH',
  'VAULT_EXFILTRATION',
  'TIME_LIMIT_SCORE',
  'SOC_CONTAINMENT',
];
const MODE_CODES: readonly GameMode[] = ['SKIRMISH', 'RED_VS_BLUE', 'COOP_VS_AI'];

type CompactCmdTuple = (number | number[])[];

interface CompactReplayPayload {
  v: 1;
  m: number; // mapId index
  md?: number; // optional GameMode index (defaults to 0 = SKIRMISH)
  s: number; // seed
  p?: [number, number][]; // [playerId, teamId]
  mt?: number;
  mx?: number;
  t: number; // totalTicks
  h: number; // finalHash
  w: number; // winnerTeamId (-1 for null)
  r: number; // victoryReason index
  c: CompactCmdTuple[]; // delta-tick encoded commands
}

/**
 * Encode a ReplayData object into a compact JSON string (typically 1-8 KB, well under 15 KB).
 */
export function encodeReplay(replay: ReplayData): string {
  const cmds: CompactCmdTuple[] = [];
  let prevTick = 0;

  for (let i = 0; i < replay.commands.length; i++) {
    const entry = replay.commands[i];
    const dt = entry.tick - prevTick;
    prevTick = entry.tick;
    const c = entry.cmd;

    switch (c.type) {
      case 'MOVE_OPERATIVES':
        cmds.push([dt, c.playerId, CMD_TYPE_CODES.MOVE_OPERATIVES, c.operativeIds, c.targetX, c.targetY]);
        break;
      case 'ATTACK_TARGET':
        cmds.push([
          dt,
          c.playerId,
          CMD_TYPE_CODES.ATTACK_TARGET,
          c.operativeIds,
          c.targetId,
          c.targetKind === 'OPERATIVE' ? 0 : 1,
        ]);
        break;
      case 'TRAIN_OPERATIVE':
        cmds.push([
          dt,
          c.playerId,
          CMD_TYPE_CODES.TRAIN_OPERATIVE,
          OP_CODES.indexOf(c.operativeType),
          c.spawnNodeId ?? -1,
        ]);
        break;
      case 'LAUNCH_DAEMON':
        cmds.push([
          dt,
          c.playerId,
          CMD_TYPE_CODES.LAUNCH_DAEMON,
          DAEMON_CODES.indexOf(c.daemonType),
          c.sourceNodeId,
          c.targetNodeId,
        ]);
        break;
      case 'UPGRADE_NODE':
        cmds.push([
          dt,
          c.playerId,
          CMD_TYPE_CODES.UPGRADE_NODE,
          c.nodeId,
          UPGRADE_CODES.indexOf(c.upgrade),
        ]);
        break;
      case 'USE_ABILITY':
        cmds.push([
          dt,
          c.playerId,
          CMD_TYPE_CODES.USE_ABILITY,
          ABILITY_CODES.indexOf(c.ability),
          c.targetX,
          c.targetY,
          c.targetNodeId ?? -1,
        ]);
        break;
    }
  }

  const payload: CompactReplayPayload = {
    v: 1,
    m: Math.max(0, MAP_CODES.indexOf(replay.config.mapId)),
    s: replay.config.seed >>> 0,
    t: replay.totalTicks,
    h: replay.finalHash >>> 0,
    w: replay.winnerTeamId === null ? -1 : replay.winnerTeamId,
    r: Math.max(0, VICTORY_CODES.indexOf(replay.victoryReason)),
    c: cmds,
  };

  if (replay.config.mode && replay.config.mode !== 'SKIRMISH') {
    const modeIdx = MODE_CODES.indexOf(replay.config.mode);
    if (modeIdx >= 0) payload.md = modeIdx;
  }
  if (replay.config.players && replay.config.players.length > 0) {
    payload.p = replay.config.players.map((sl) => [sl.playerId, sl.teamId]);
  }
  if (replay.config.meltdownTick !== undefined) {
    payload.mt = replay.config.meltdownTick;
  }
  if (replay.config.maxTicks !== undefined) {
    payload.mx = replay.config.maxTicks;
  }

  return JSON.stringify(payload);
}

function assertFiniteInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || !Number.isFinite(value)) {
    throw new Error(`Invalid replay field ${label}: expected finite integer`);
  }
  return value;
}

function assertNonNegInt(value: unknown, label: string): number {
  const n = assertFiniteInt(value, label);
  if (n < 0) {
    throw new Error(`Invalid replay field ${label}: must be >= 0`);
  }
  return n;
}

function assertIntArray(value: unknown, label: string): number[] {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid replay field ${label}: expected array`);
  }
  const out: number[] = [];
  for (let i = 0; i < value.length; i++) {
    out.push(assertFiniteInt(value[i], `${label}[${i}]`));
  }
  return out;
}

/**
 * Decode a compact replay string back into ReplayData with strict structural validation.
 */
export function decodeReplay(encoded: string): ReplayData {
  const payload = JSON.parse(encoded) as Partial<CompactReplayPayload>;
  if (!payload || typeof payload !== 'object' || payload.v !== 1) {
    throw new Error('Unsupported replay version');
  }

  const mapIdx = assertNonNegInt(payload.m, 'm');
  if (mapIdx >= MAP_CODES.length) {
    throw new Error(`Invalid map index in replay: ${mapIdx}`);
  }
  let mode: GameMode | undefined;
  if (payload.md !== undefined) {
    const modeIdx = assertNonNegInt(payload.md, 'md');
    if (modeIdx >= MODE_CODES.length) {
      throw new Error(`Invalid mode index in replay: ${modeIdx}`);
    }
    mode = MODE_CODES[modeIdx];
  }
  const seed = assertNonNegInt(payload.s, 's') >>> 0;
  const totalTicks = assertNonNegInt(payload.t, 't');
  if (totalTicks > MAX_REPLAY_TICKS) {
    throw new Error(`Replay totalTicks ${totalTicks} exceeds maximum allowed (${MAX_REPLAY_TICKS})`);
  }
  const finalHash = assertNonNegInt(payload.h, 'h') >>> 0;
  const winnerRaw = assertFiniteInt(payload.w, 'w');
  const victoryIdx = assertNonNegInt(payload.r, 'r');
  if (victoryIdx >= VICTORY_CODES.length) {
    throw new Error(`Invalid victoryReason index in replay: ${victoryIdx}`);
  }

  let players: { playerId: number; teamId: number }[] | undefined;
  if (payload.p !== undefined) {
    if (!Array.isArray(payload.p)) {
      throw new Error('Invalid replay field p: expected array');
    }
    players = payload.p.map((slot, idx) => {
      if (!Array.isArray(slot) || slot.length !== 2) {
        throw new Error(`Invalid replay player slot at p[${idx}]`);
      }
      return {
        playerId: assertNonNegInt(slot[0], `p[${idx}][0]`),
        teamId: assertNonNegInt(slot[1], `p[${idx}][1]`),
      };
    });
  }

  const meltdownTick =
    payload.mt !== undefined ? assertNonNegInt(payload.mt, 'mt') : undefined;
  const maxTicks =
    payload.mx !== undefined ? assertNonNegInt(payload.mx, 'mx') : undefined;
  if (maxTicks !== undefined && maxTicks > MAX_REPLAY_TICKS) {
    throw new Error(`Replay maxTicks ${maxTicks} exceeds maximum allowed (${MAX_REPLAY_TICKS})`);
  }

  if (!Array.isArray(payload.c)) {
    throw new Error('Invalid replay field c: expected command array');
  }

  const config: MatchConfig = {
    mapId: MAP_CODES[mapIdx],
    seed,
    mode,
    players,
    meltdownTick,
    maxTicks,
  };

  const commands: RecordedCommand[] = [];
  let curTick = 0;

  for (let i = 0; i < payload.c.length; i++) {
    const row = payload.c[i];
    if (!Array.isArray(row) || row.length < 3) {
      throw new Error(`Invalid command tuple at c[${i}]`);
    }
    const dt = assertNonNegInt(row[0], `c[${i}][0]`);
    curTick += dt;
    const playerId = assertNonNegInt(row[1], `c[${i}][1]`);
    const code = assertNonNegInt(row[2], `c[${i}][2]`);

    let cmd: GameCommand;
    switch (code) {
      case 0: {
        if (row.length !== 6) throw new Error(`Invalid MOVE_OPERATIVES tuple at c[${i}]`);
        const operativeIds = assertIntArray(row[3], `c[${i}][3]`);
        if (operativeIds.length > MAX_OPERATIVES_PER_TEAM) {
          throw new Error(`MOVE_OPERATIVES operativeIds exceeds cap (${MAX_OPERATIVES_PER_TEAM}) at c[${i}]`);
        }
        cmd = {
          type: 'MOVE_OPERATIVES',
          playerId,
          operativeIds,
          targetX: assertFiniteInt(row[4], `c[${i}][4]`),
          targetY: assertFiniteInt(row[5], `c[${i}][5]`),
        };
        break;
      }
      case 1: {
        if (row.length !== 6) throw new Error(`Invalid ATTACK_TARGET tuple at c[${i}]`);
        const operativeIds = assertIntArray(row[3], `c[${i}][3]`);
        if (operativeIds.length > MAX_OPERATIVES_PER_TEAM) {
          throw new Error(`ATTACK_TARGET operativeIds exceeds cap (${MAX_OPERATIVES_PER_TEAM}) at c[${i}]`);
        }
        const kindCode = assertNonNegInt(row[5], `c[${i}][5]`);
        if (kindCode !== 0 && kindCode !== 1) {
          throw new Error(`Invalid ATTACK_TARGET targetKind code at c[${i}]: ${kindCode}`);
        }
        cmd = {
          type: 'ATTACK_TARGET',
          playerId,
          operativeIds,
          targetId: assertFiniteInt(row[4], `c[${i}][4]`),
          targetKind: kindCode === 0 ? 'OPERATIVE' : 'NODE',
        };
        break;
      }
      case 2: {
        if (row.length !== 5) throw new Error(`Invalid TRAIN_OPERATIVE tuple at c[${i}]`);
        const opIdx = assertNonNegInt(row[3], `c[${i}][3]`);
        if (opIdx >= OP_CODES.length) {
          throw new Error(`Invalid operativeType index at c[${i}]: ${opIdx}`);
        }
        const spawnNodeId = assertFiniteInt(row[4], `c[${i}][4]`);
        cmd = {
          type: 'TRAIN_OPERATIVE',
          playerId,
          operativeType: OP_CODES[opIdx],
          spawnNodeId: spawnNodeId >= 0 ? spawnNodeId : undefined,
        };
        break;
      }
      case 3: {
        if (row.length !== 6) throw new Error(`Invalid LAUNCH_DAEMON tuple at c[${i}]`);
        const dIdx = assertNonNegInt(row[3], `c[${i}][3]`);
        if (dIdx >= DAEMON_CODES.length) {
          throw new Error(`Invalid daemonType index at c[${i}]: ${dIdx}`);
        }
        cmd = {
          type: 'LAUNCH_DAEMON',
          playerId,
          daemonType: DAEMON_CODES[dIdx],
          sourceNodeId: assertFiniteInt(row[4], `c[${i}][4]`),
          targetNodeId: assertFiniteInt(row[5], `c[${i}][5]`),
        };
        break;
      }
      case 4: {
        if (row.length !== 5) throw new Error(`Invalid UPGRADE_NODE tuple at c[${i}]`);
        const uIdx = assertNonNegInt(row[4], `c[${i}][4]`);
        if (uIdx >= UPGRADE_CODES.length) {
          throw new Error(`Invalid upgrade index at c[${i}]: ${uIdx}`);
        }
        cmd = {
          type: 'UPGRADE_NODE',
          playerId,
          nodeId: assertFiniteInt(row[3], `c[${i}][3]`),
          upgrade: UPGRADE_CODES[uIdx],
        };
        break;
      }
      case 5: {
        if (row.length !== 7) throw new Error(`Invalid USE_ABILITY tuple at c[${i}]`);
        const aIdx = assertNonNegInt(row[3], `c[${i}][3]`);
        if (aIdx >= ABILITY_CODES.length) {
          throw new Error(`Invalid ability index at c[${i}]: ${aIdx}`);
        }
        const targetNodeId = assertFiniteInt(row[6], `c[${i}][6]`);
        cmd = {
          type: 'USE_ABILITY',
          playerId,
          ability: ABILITY_CODES[aIdx],
          targetX: assertFiniteInt(row[4], `c[${i}][4]`),
          targetY: assertFiniteInt(row[5], `c[${i}][5]`),
          targetNodeId: targetNodeId >= 0 ? targetNodeId : undefined,
        };
        break;
      }
      default:
        throw new Error(`Unknown command code in replay: ${code}`);
    }

    commands.push({ tick: curTick, cmd });
  }

  return {
    version: 1,
    config,
    totalTicks,
    finalHash,
    winnerTeamId: winnerRaw < 0 ? null : winnerRaw,
    victoryReason: VICTORY_CODES[victoryIdx],
    commands,
  };
}

/**
 * Deterministically re-simulate a ReplayData from tick 0 and verify its final state hash.
 */
export function verifyReplay(replay: ReplayData): {
  valid: boolean;
  computedHash: number;
  state: SimState;
  allEvents: SimEvent[];
} {
  const state = createInitialState(replay.config);
  const allEvents: SimEvent[] = [];

  // Enforce MAX_REPLAY_TICKS DoS bounds directly in verifyReplay as well as decodeReplay
  if (
    !Number.isInteger(replay.totalTicks) ||
    replay.totalTicks < 0 ||
    replay.totalTicks > MAX_REPLAY_TICKS ||
    (replay.config.maxTicks !== undefined &&
      (!Number.isInteger(replay.config.maxTicks) ||
        replay.config.maxTicks < 0 ||
        replay.config.maxTicks > MAX_REPLAY_TICKS))
  ) {
    return {
      valid: false,
      computedHash: computeStateHash(state),
      state,
      allEvents,
    };
  }

  // Validate command tick ordering before replaying (rejects tick <= 0 or non-monotonic ticks)
  let prevTick = 0;
  for (let i = 0; i < replay.commands.length; i++) {
    const t = replay.commands[i].tick;
    if (!Number.isInteger(t) || t < 1 || t < prevTick) {
      return {
        valid: false,
        computedHash: computeStateHash(state),
        state,
        allEvents,
      };
    }
    prevTick = t;
  }

  let cmdIdx = 0;

  for (let tick = 1; tick <= replay.totalTicks; tick++) {
    const tickCmds: GameCommand[] = [];
    while (cmdIdx < replay.commands.length && replay.commands[cmdIdx].tick === tick) {
      tickCmds.push(replay.commands[cmdIdx].cmd);
      cmdIdx++;
    }
    const evs = stepSimulation(state, tickCmds);
    for (let i = 0; i < evs.length; i++) {
      allEvents.push(evs[i]);
    }
    if (state.winnerTeamId !== null) break;
  }

  const computedHash = computeStateHash(state);
  const valid =
    computedHash === (replay.finalHash >>> 0) &&
    state.tick === replay.totalTicks &&
    state.winnerTeamId === replay.winnerTeamId &&
    state.victoryReason === replay.victoryReason;
  return {
    valid,
    computedHash,
    state,
    allEvents,
  };
}

function scoreEventDrama(ev: SimEvent): number {
  switch (ev.type) {
    case 'MATCH_END':
      return 120;
    case 'TURRET_HIJACKED':
      return 75;
    case 'MELTDOWN_START':
      return 70;
    case 'ABILITY_CAST':
      return 45;
    case 'NODE_CAPTURED':
      return 50;
    case 'OPERATIVE_KILLED':
      return 40;
    case 'VAULT_PROGRESS':
      return ev.progressPermille >= 800 ? 60 : 25;
    case 'DAEMON_IMPACT':
      return ev.trapped ? 30 : 12;
    case 'NODE_UPGRADED':
      return 10;
    case 'OPERATIVE_SPAWNED':
      return 5;
    case 'LASER_SHOT':
      return 1;
  }
}

/**
 * Peak Breach Moment Detector: slides a 10-second (200-tick) window over the match's
 * SimEvent stream to find the highest-drama highlight clip window.
 */
export function detectPeakBreachMoment(
  events: readonly SimEvent[],
  totalTicks: number,
  windowTicks: number = 200
): PeakBreachWindow {
  if (events.length === 0 || totalTicks <= 0) {
    return {
      startTick: 0,
      endTick: Math.min(totalTicks, windowTicks),
      peakTick: 0,
      dramaScore: 0,
      summary: 'Quiet Engagement',
    };
  }

  const clampedWindow = Math.max(20, Math.min(windowTicks, totalTicks));
  let bestScore = -1;
  let bestStart = 0;
  let bestEnd = clampedWindow;
  let bestPeakTick = 0;

  let left = 0;
  let runningScore = 0;

  for (let right = 0; right < events.length; right++) {
    const rightEv = events[right];
    runningScore += scoreEventDrama(rightEv);

    while (left <= right && rightEv.tick - events[left].tick > clampedWindow) {
      runningScore -= scoreEventDrama(events[left]);
      left++;
    }

    if (runningScore > bestScore) {
      bestScore = runningScore;
      bestEnd = Math.min(totalTicks, Math.max(clampedWindow, rightEv.tick));
      bestStart = Math.max(0, bestEnd - clampedWindow);
      bestPeakTick = rightEv.tick;
    }
  }

  // Classify dominant highlight flavor within the winning window
  let hijacks = 0;
  let kills = 0;
  let empCount = 0;
  let vaultEnd = false;
  let coreEnd = false;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.tick < bestStart || ev.tick > bestEnd) continue;
    if (ev.type === 'TURRET_HIJACKED') hijacks++;
    else if (ev.type === 'OPERATIVE_KILLED') kills++;
    else if (ev.type === 'ABILITY_CAST' && ev.ability === 'EMP_OVERLOAD') empCount++;
    else if (ev.type === 'MATCH_END') {
      if (ev.reason === 'VAULT_EXFILTRATION') vaultEnd = true;
      if (ev.reason === 'ROOT_CORE_BREACH') coreEnd = true;
    }
  }

  let summary = 'High-Intensity Skirmish';
  if (vaultEnd) summary = 'Final Vault Exfiltration';
  else if (coreEnd) summary = 'Root Core Breach';
  else if (hijacks > 0) summary = `Zero-Day Turret Hijack (${kills} KOs)`;
  else if (empCount > 0 && kills >= 2) summary = `EMP Overload Multi-Breach (${kills} KOs)`;
  else if (kills >= 2) summary = `Street-Squad Elimination Streak (${kills} KOs)`;

  return {
    startTick: bestStart,
    endTick: bestEnd,
    peakTick: bestPeakTick,
    dramaScore: bestScore,
    summary,
  };
}

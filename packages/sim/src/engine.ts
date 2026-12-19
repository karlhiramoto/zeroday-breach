/**
 * Pure 20 Hz Deterministic Simulation Engine for ZERO DAY BREACH.
 *
 * Invariants:
 * - 100% integer / fixed-point arithmetic (zero Math.random(), zero floats).
 * - Bit-exact determinism across all platforms and replays.
 * - Zero DOM, WebGL, or Node-only runtime dependencies.
 */

import {
  FNV_OFFSET_BASIS,
  SCALE,
  clampInt,
  distFixed,
  distSqFixed,
  fixedToTile,
  hashBool,
  hashInt,
  hashString,
  idiv,
  isqrt,
  tileToFixed,
} from './math/fixed.js';
import { createMapPreset } from './maps/presets.js';
import {
  computeSeparationVector,
  findNearestWalkableTile,
  findPath,
  isFixedPosWalkable,
} from './pathfinding/astar.js';
import {
  AbilityType,
  DaemonPacket,
  DaemonType,
  GameCommand,
  GameMode,
  MapNode,
  MatchConfig,
  NodeUpgrade,
  Operative,
  OperativeType,
  PlayerId,
  PlayerState,
  SimEvent,
  SimState,
  TeamId,
  TeamStats,
} from './types.js';

export const DEFAULT_MELTDOWN_TICK = 7200; // 06:00 at 20 Hz
export const DEFAULT_MAX_TICKS = 14400; // 12:00 hard cap at 20 Hz
export const VAULT_EXFIL_MAX = 100000; // 100.000%
export const VAULT_CAPTURE_RADIUS = 4 * SCALE;
export const NODE_CAPTURE_RADIUS = 3500;
export const MAX_OPERATIVES_PER_TEAM = 12;

export interface OperativeBlueprint {
  cpuCost: number;
  maxHp: number;
  armor: number;
  damage: number;
  range: number;
  speed: number;
  attackInterval: number;
  vaultExfilRate: number;
}

export const OPERATIVE_STATS: Record<OperativeType, OperativeBlueprint> = {
  NETRUNNER: {
    cpuCost: 60,
    maxHp: 110,
    armor: 1,
    damage: 14,
    range: 4500,
    speed: 145,
    attackInterval: 14,
    vaultExfilRate: 240, // 2x exfiltration speed
  },
  ENFORCER: {
    cpuCost: 85,
    maxHp: 250,
    armor: 5,
    damage: 20,
    range: 5200,
    speed: 105,
    attackInterval: 15,
    vaultExfilRate: 120,
  },
  RIGGER: {
    cpuCost: 75,
    maxHp: 155,
    armor: 3,
    damage: 13,
    range: 4800,
    speed: 120,
    attackInterval: 16,
    vaultExfilRate: 120,
  },
  GHOST: {
    cpuCost: 90,
    maxHp: 130,
    armor: 1,
    damage: 28,
    range: 5000,
    speed: 155,
    attackInterval: 13,
    vaultExfilRate: 120,
  },
};

export interface DaemonBlueprint {
  cpuCost: number;
  bwCost: number;
  speed: number; // progress units (0..1000) per tick
  power: number;
  stealthed: boolean;
}

export const DAEMON_STATS: Record<DaemonType, DaemonBlueprint> = {
  DDOS: { cpuCost: 35, bwCost: 2, speed: 55, power: 130, stealthed: false },
  TROJAN: { cpuCost: 45, bwCost: 3, speed: 65, power: 95, stealthed: true },
  RANSOMWARE: { cpuCost: 55, bwCost: 3, speed: 45, power: 55, stealthed: false },
  PATCHER: { cpuCost: 30, bwCost: 2, speed: 60, power: 120, stealthed: false },
};

export const UPGRADE_COSTS: Record<Exclude<NodeUpgrade, 'NONE'>, number> = {
  FIREWALL: 70,
  IDS: 65,
  HONEYPOT: 60,
  FAB: 80,
};

export interface AbilityBlueprint {
  cpuCost: number;
  zeroDayCost: number;
  cooldownTicks: number;
  radius: number;
}

export const ABILITY_STATS: Record<AbilityType, AbilityBlueprint> = {
  EMP_OVERLOAD: { cpuCost: 70, zeroDayCost: 0, cooldownTicks: 240, radius: 6 * SCALE },
  ZERO_DAY_HIJACK: { cpuCost: 60, zeroDayCost: 1, cooldownTicks: 300, radius: 5 * SCALE },
  PACKET_SNIFFER: { cpuCost: 40, zeroDayCost: 0, cooldownTicks: 180, radius: 14 * SCALE },
  AIR_GAP_ISOLATE: { cpuCost: 45, zeroDayCost: 0, cooldownTicks: 200, radius: 5 * SCALE },
};

function createEmptyStats(): TeamStats {
  return {
    operativesTrained: 0,
    operativesLost: 0,
    enemiesEliminated: 0,
    daemonsLaunched: 0,
    nodesCaptured: 0,
    turretsHijacked: 0,
    abilitiesUsed: 0,
    damageDealt: 0,
  };
}

function getTeamStats(state: SimState, teamId: TeamId): TeamStats {
  if (!state.stats[teamId]) {
    state.stats[teamId] = createEmptyStats();
  }
  return state.stats[teamId];
}

function getPlayer(state: SimState, playerId: PlayerId): PlayerState | undefined {
  for (let i = 0; i < state.players.length; i++) {
    if (state.players[i].playerId === playerId) return state.players[i];
  }
  return undefined;
}

function getNodeById(state: SimState, nodeId: number): MapNode | undefined {
  for (let i = 0; i < state.nodes.length; i++) {
    if (state.nodes[i].id === nodeId) return state.nodes[i];
  }
  return undefined;
}

function getOperativeById(state: SimState, opId: number): Operative | undefined {
  for (let i = 0; i < state.operatives.length; i++) {
    if (state.operatives[i].id === opId) return state.operatives[i];
  }
  return undefined;
}

function spawnOperativeAt(
  state: SimState,
  ownerId: PlayerId,
  teamId: TeamId,
  type: OperativeType,
  spawnTileX: number,
  spawnTileY: number
): Operative {
  const bp = OPERATIVE_STATS[type];
  const walkable = findNearestWalkableTile(
    state.grid,
    state.gridWidth,
    state.gridHeight,
    spawnTileX,
    spawnTileY
  );
  const id = state.nextEntityId++;
  const op: Operative = {
    id,
    type,
    ownerId,
    teamId,
    x: tileToFixed(walkable.tx),
    y: tileToFixed(walkable.ty),
    vx: 0,
    vy: 0,
    facingX: teamId === 0 ? SCALE : -SCALE,
    facingY: 0,
    hp: bp.maxHp,
    maxHp: bp.maxHp,
    armor: bp.armor,
    damage: bp.damage,
    range: bp.range,
    speed: bp.speed,
    attackCooldown: 0,
    attackInterval: bp.attackInterval,
    cloaked: type === 'GHOST',
    cloakRevealTicks: 0,
    stunTicks: 0,
    targetX: null,
    targetY: null,
    targetEntityId: null,
    targetKind: 'NONE',
    path: [],
    pathIndex: 0,
    repathCooldown: 0,
  };
  state.operatives.push(op);
  getTeamStats(state, teamId).operativesTrained++;
  state.events.push({
    type: 'OPERATIVE_SPAWNED',
    tick: state.tick,
    operativeId: id,
    operativeType: type,
    teamId,
    x: op.x,
    y: op.y,
  });
  return op;
}

/**
 * Create a fresh, deterministic initial SimState from MatchConfig.
 */
export function createInitialState(config: MatchConfig): SimState {
  const preset = createMapPreset(config.mapId);
  const mode: GameMode = config.mode ?? 'SKIRMISH';

  const defaultPlayers =
    mode === 'COOP_VS_AI'
      ? [
          { playerId: 0, teamId: 0 },
          { playerId: 1, teamId: 0 },
          { playerId: 2, teamId: 1 },
        ]
      : [
          { playerId: 0, teamId: 0 },
          { playerId: 1, teamId: 1 },
        ];

  const playerSlots =
    config.players && config.players.length > 0 ? config.players : defaultPlayers;

  const players: PlayerState[] = playerSlots.map((slot) => {
    let startingCpu = 180;
    if (mode === 'RED_VS_BLUE' && slot.teamId === 0) {
      startingCpu = 300; // +120 CPU Red Attacker breach budget
    } else if (mode === 'COOP_VS_AI' && slot.teamId === 1) {
      startingCpu = 260; // Escalated Megacorp ICE boss budget
    }
    return {
      playerId: slot.playerId,
      teamId: slot.teamId,
      cpu: startingCpu,
      cpuMilli: 0,
      bandwidth: 12,
      usedBandwidth: 0,
      zeroDay: 1,
      abilityCooldowns: {
        EMP_OVERLOAD: 0,
        ZERO_DAY_HIJACK: 0,
        PACKET_SNIFFER: 0,
        AIR_GAP_ISOLATE: 0,
      },
      snifferTicks: 0,
      snifferX: 0,
      snifferY: 0,
      snifferRadius: 0,
    };
  });

  const vaultExfil: Record<number, number> = {};
  const stats: Record<number, TeamStats> = {};
  for (const p of players) {
    vaultExfil[p.teamId] = 0;
    stats[p.teamId] = createEmptyStats();
  }

  // Assign initial node ownerIds to the first player on that team
  for (const node of preset.nodes) {
    if (node.teamId >= 0) {
      const teamPlayer = players.find((p) => p.teamId === node.teamId);
      if (teamPlayer) {
        node.ownerId = teamPlayer.playerId;
        node.originalOwnerId = teamPlayer.playerId;
      }
    }
  }

  const defaultMaxTicks = mode === 'RED_VS_BLUE' ? DEFAULT_MELTDOWN_TICK : DEFAULT_MAX_TICKS;

  const state: SimState = {
    tick: 0,
    seed: config.seed >>> 0,
    rngState: (config.seed >>> 0) || 1,
    mapId: config.mapId,
    mode,
    gridWidth: preset.gridWidth,
    gridHeight: preset.gridHeight,
    grid: new Uint8Array(preset.grid),
    buildings: preset.buildings.map((b) => ({ ...b })),
    players,
    nodes: preset.nodes.map((n) => ({ ...n, conduits: [...n.conduits] })),
    operatives: [],
    daemons: [],
    vaultExfil,
    meltdownTick: config.meltdownTick ?? DEFAULT_MELTDOWN_TICK,
    maxTicks: config.maxTicks ?? defaultMaxTicks,
    meltdownActive: false,
    winnerTeamId: null,
    victoryReason: 'NONE',
    nextEntityId: 100,
    events: [],
    stats,
  };

  // Pre-fortify Team 1 perimeter servers in RED_VS_BLUE (Blue SOC) and COOP_VS_AI (Megacorp ICE)
  if (mode === 'RED_VS_BLUE' || mode === 'COOP_VS_AI') {
    const defenderServers = state.nodes
      .filter((n) => n.teamId === 1 && n.type === 'SERVER')
      .sort((a, b) => a.id - b.id);
    if (defenderServers[0]) {
      applyServerUpgradeStats(defenderServers[0], 'FIREWALL', false);
    }
    if (defenderServers[1]) {
      applyServerUpgradeStats(defenderServers[1], 'IDS', false);
    }
  }

  // Spawn starter Meatspace squad(s) near each team's Root Core
  const teamSpawnIndex = new Map<number, number>();
  for (const p of players) {
    const idxOnTeam = teamSpawnIndex.get(p.teamId) ?? 0;
    teamSpawnIndex.set(p.teamId, idxOnTeam + 1);

    // In SKIRMISH/RED_VS_BLUE, spawn once per team; in COOP_VS_AI, each co-op teammate gets a squad
    if (mode !== 'COOP_VS_AI' && idxOnTeam > 0) continue;

    const rootCore = state.nodes.find(
      (n) => n.type === 'ROOT_CORE' && n.teamId === p.teamId
    );
    if (!rootCore) continue;

    const offsetDir = p.teamId === 0 ? 2 : -2;
    if (mode === 'RED_VS_BLUE' && p.teamId === 0) {
      // Red Attacker covert breach squad: NETRUNNER + GHOST
      spawnOperativeAt(
        state,
        p.playerId,
        p.teamId,
        'NETRUNNER',
        rootCore.tileX + offsetDir,
        rootCore.tileY - 1
      );
      spawnOperativeAt(
        state,
        p.playerId,
        p.teamId,
        'GHOST',
        rootCore.tileX + offsetDir,
        rootCore.tileY + 1
      );
    } else if (mode === 'COOP_VS_AI' && p.teamId === 0 && idxOnTeam > 0) {
      // Second co-op player spawns complementary RIGGER + GHOST squad
      spawnOperativeAt(
        state,
        p.playerId,
        p.teamId,
        'RIGGER',
        rootCore.tileX + offsetDir + 1,
        rootCore.tileY - 2
      );
      spawnOperativeAt(
        state,
        p.playerId,
        p.teamId,
        'GHOST',
        rootCore.tileX + offsetDir + 1,
        rootCore.tileY + 2
      );
    } else {
      spawnOperativeAt(
        state,
        p.playerId,
        p.teamId,
        'ENFORCER',
        rootCore.tileX + offsetDir,
        rootCore.tileY - 1
      );
      spawnOperativeAt(
        state,
        p.playerId,
        p.teamId,
        'NETRUNNER',
        rootCore.tileX + offsetDir,
        rootCore.tileY + 1
      );
    }
  }

  // Clear startup events so tick 0 begins cleanly
  state.events = [];
  return state;
}

/**
 * Determine if an enemy operative (specifically a GHOST) is visible to `observerTeamId`.
 */
export function isOperativeVisibleToTeam(
  state: SimState,
  op: Operative,
  observerTeamId: TeamId
): boolean {
  if (op.teamId === observerTeamId) return true;
  if (!op.cloaked) return true;
  if (op.cloakRevealTicks > 0) return true;

  // Check enemy IDS nodes
  for (let i = 0; i < state.nodes.length; i++) {
    const node = state.nodes[i];
    if (node.teamId !== observerTeamId || node.hp <= 0) continue;
    if (node.upgrade !== 'IDS') continue;
    if (node.stunTicks > 0) continue;
    if (distSqFixed(node.x, node.y, op.x, op.y) <= node.visionRange * node.visionRange) {
      return true;
    }
  }

  // Check active Packet Sniffer zones
  for (let i = 0; i < state.players.length; i++) {
    const p = state.players[i];
    if (p.teamId !== observerTeamId || p.snifferTicks <= 0) continue;
    if (
      distSqFixed(p.snifferX, p.snifferY, op.x, op.y) <=
      p.snifferRadius * p.snifferRadius
    ) {
      return true;
    }
  }

  return false;
}

function isPointInIdsOrSniffer(
  state: SimState,
  x: number,
  y: number,
  defenderTeamId: TeamId
): boolean {
  for (let i = 0; i < state.nodes.length; i++) {
    const node = state.nodes[i];
    if (node.teamId !== defenderTeamId || node.hp <= 0 || node.stunTicks > 0) continue;
    if (node.upgrade !== 'IDS') continue;
    if (distSqFixed(node.x, node.y, x, y) <= node.visionRange * node.visionRange) {
      return true;
    }
  }
  for (let i = 0; i < state.players.length; i++) {
    const p = state.players[i];
    if (p.teamId !== defenderTeamId || p.snifferTicks <= 0) continue;
    if (distSqFixed(p.snifferX, p.snifferY, x, y) <= p.snifferRadius * p.snifferRadius) {
      return true;
    }
  }
  return false;
}

const hasOwn = Object.prototype.hasOwnProperty;

function isValidCommand(cmd: GameCommand): boolean {
  if (!cmd || typeof cmd !== 'object') return false;
  if (typeof cmd.playerId !== 'number' || !Number.isInteger(cmd.playerId)) return false;

  switch (cmd.type) {
    case 'MOVE_OPERATIVES':
      return (
        Array.isArray(cmd.operativeIds) &&
        cmd.operativeIds.length <= MAX_OPERATIVES_PER_TEAM &&
        cmd.operativeIds.every((id) => typeof id === 'number' && Number.isInteger(id))
      );
    case 'ATTACK_TARGET':
      return (
        Array.isArray(cmd.operativeIds) &&
        cmd.operativeIds.length <= MAX_OPERATIVES_PER_TEAM &&
        cmd.operativeIds.every((id) => typeof id === 'number' && Number.isInteger(id)) &&
        typeof cmd.targetId === 'number' &&
        Number.isInteger(cmd.targetId) &&
        (cmd.targetKind === 'OPERATIVE' || cmd.targetKind === 'NODE')
      );
    case 'TRAIN_OPERATIVE':
      return (
        typeof cmd.operativeType === 'string' &&
        hasOwn.call(OPERATIVE_STATS, cmd.operativeType) &&
        (cmd.spawnNodeId === undefined ||
          (typeof cmd.spawnNodeId === 'number' && Number.isInteger(cmd.spawnNodeId)))
      );
    case 'LAUNCH_DAEMON':
      return (
        typeof cmd.daemonType === 'string' &&
        hasOwn.call(DAEMON_STATS, cmd.daemonType) &&
        typeof cmd.sourceNodeId === 'number' &&
        Number.isInteger(cmd.sourceNodeId) &&
        typeof cmd.targetNodeId === 'number' &&
        Number.isInteger(cmd.targetNodeId)
      );
    case 'UPGRADE_NODE':
      return (
        typeof cmd.nodeId === 'number' &&
        Number.isInteger(cmd.nodeId) &&
        typeof cmd.upgrade === 'string' &&
        hasOwn.call(UPGRADE_COSTS, cmd.upgrade)
      );
    case 'USE_ABILITY':
      return (
        typeof cmd.ability === 'string' &&
        hasOwn.call(ABILITY_STATS, cmd.ability) &&
        (cmd.targetNodeId === undefined ||
          (typeof cmd.targetNodeId === 'number' && Number.isInteger(cmd.targetNodeId)))
      );
    default:
      return false;
  }
}

function applyCommand(state: SimState, cmd: GameCommand): void {
  if (!isValidCommand(cmd)) return;
  const player = getPlayer(state, cmd.playerId);
  if (!player) return;

  switch (cmd.type) {
    case 'MOVE_OPERATIVES': {
      const clampedX = clampInt(cmd.targetX, 0, state.gridWidth * SCALE - 1);
      const clampedY = clampInt(cmd.targetY, 0, state.gridHeight * SCALE - 1);
      const goalTx = fixedToTile(clampedX);
      const goalTy = fixedToTile(clampedY);

      const seenIds = new Set<number>();
      for (let i = 0; i < cmd.operativeIds.length; i++) {
        const opId = cmd.operativeIds[i];
        if (seenIds.has(opId)) continue;
        seenIds.add(opId);
        const op = getOperativeById(state, opId);
        if (!op || op.teamId !== player.teamId || op.hp <= 0) continue;
        op.targetX = clampedX;
        op.targetY = clampedY;
        op.targetEntityId = null;
        op.targetKind = 'NONE';
        op.path = findPath(
          state.grid,
          state.gridWidth,
          state.gridHeight,
          fixedToTile(op.x),
          fixedToTile(op.y),
          goalTx,
          goalTy
        );
        op.pathIndex = 0;
        op.repathCooldown = 15;
      }
      break;
    }

    case 'ATTACK_TARGET': {
      let targetX = 0;
      let targetY = 0;
      let valid = false;

      if (cmd.targetKind === 'OPERATIVE') {
        const targetOp = getOperativeById(state, cmd.targetId);
        if (
          targetOp &&
          targetOp.hp > 0 &&
          targetOp.teamId !== player.teamId &&
          isOperativeVisibleToTeam(state, targetOp, player.teamId)
        ) {
          targetX = targetOp.x;
          targetY = targetOp.y;
          valid = true;
        }
      } else {
        const targetNode = getNodeById(state, cmd.targetId);
        if (targetNode && targetNode.hp > 0 && targetNode.teamId !== player.teamId) {
          targetX = targetNode.x;
          targetY = targetNode.y;
          valid = true;
        }
      }
      if (!valid) break;

      const goalTx = fixedToTile(targetX);
      const goalTy = fixedToTile(targetY);
      const seenIds = new Set<number>();
      for (let i = 0; i < cmd.operativeIds.length; i++) {
        const opId = cmd.operativeIds[i];
        if (seenIds.has(opId)) continue;
        seenIds.add(opId);
        const op = getOperativeById(state, opId);
        if (!op || op.teamId !== player.teamId || op.hp <= 0) continue;
        op.targetEntityId = cmd.targetId;
        op.targetKind = cmd.targetKind;
        op.targetX = targetX;
        op.targetY = targetY;
        op.path = findPath(
          state.grid,
          state.gridWidth,
          state.gridHeight,
          fixedToTile(op.x),
          fixedToTile(op.y),
          goalTx,
          goalTy
        );
        op.pathIndex = 0;
        op.repathCooldown = 15;
      }
      break;
    }

    case 'TRAIN_OPERATIVE': {
      const bp = OPERATIVE_STATS[cmd.operativeType];
      if (!bp) break;
      if (player.cpu < bp.cpuCost) break;

      // Enforce per-team operative cap
      let teamCount = 0;
      for (let i = 0; i < state.operatives.length; i++) {
        if (state.operatives[i].teamId === player.teamId && state.operatives[i].hp > 0) {
          teamCount++;
        }
      }
      if (teamCount >= MAX_OPERATIVES_PER_TEAM) break;

      // Choose spawn node: requested FAB/ROOT_CORE or fallback to team's ROOT_CORE
      let spawnNode: MapNode | undefined;
      if (cmd.spawnNodeId !== undefined) {
        const candidate = getNodeById(state, cmd.spawnNodeId);
        if (
          candidate &&
          candidate.teamId === player.teamId &&
          candidate.hp > 0 &&
          candidate.ransomwareTicks === 0 &&
          (candidate.type === 'ROOT_CORE' || candidate.upgrade === 'FAB')
        ) {
          spawnNode = candidate;
        }
      }
      if (!spawnNode) {
        spawnNode = state.nodes.find(
          (n) =>
            n.teamId === player.teamId &&
            n.hp > 0 &&
            n.ransomwareTicks === 0 &&
            (n.type === 'ROOT_CORE' || n.upgrade === 'FAB')
        );
      }
      if (!spawnNode) break;

      player.cpu -= bp.cpuCost;
      const offsetX = player.teamId === 0 ? 1 : -1;
      spawnOperativeAt(
        state,
        player.playerId,
        player.teamId,
        cmd.operativeType,
        spawnNode.tileX + offsetX,
        spawnNode.tileY
      );
      break;
    }

    case 'LAUNCH_DAEMON': {
      const bp = DAEMON_STATS[cmd.daemonType];
      if (!bp) break;
      if (player.cpu < bp.cpuCost) break;
      if (player.usedBandwidth + bp.bwCost > player.bandwidth) break;

      const source = getNodeById(state, cmd.sourceNodeId);
      const target = getNodeById(state, cmd.targetNodeId);
      if (!source || !target) break;
      if (source.teamId !== player.teamId || source.hp <= 0) break;
      if (source.ransomwareTicks > 0 || source.stunTicks > 0) break;
      // Enforce fiber conduit connectivity (AIRGAP_VAULT has no conduits!)
      if (!source.conduits.includes(target.id)) break;
      if (target.type === 'AIRGAP_VAULT') break;

      // PATCHER targets friendly nodes; offensive daemons target non-friendly nodes
      if (cmd.daemonType === 'PATCHER' && target.teamId !== player.teamId) break;
      if (cmd.daemonType !== 'PATCHER' && target.teamId === player.teamId) break;

      player.cpu -= bp.cpuCost;
      player.usedBandwidth += bp.bwCost;
      const bwBonus = Math.min(40, player.bandwidth * 2);
      const daemon: DaemonPacket = {
        id: state.nextEntityId++,
        type: cmd.daemonType,
        ownerId: player.playerId,
        teamId: player.teamId,
        sourceNodeId: source.id,
        targetNodeId: target.id,
        progress: 0,
        speed: bp.speed + bwBonus,
        power: bp.power,
        bwCost: bp.bwCost,
        stealthed: bp.stealthed,
        trappedTicks: 0,
        x: source.x,
        y: source.y,
      };
      state.daemons.push(daemon);
      getTeamStats(state, player.teamId).daemonsLaunched++;
      break;
    }

    case 'UPGRADE_NODE': {
      if (cmd.upgrade === 'NONE') break;
      const cost = UPGRADE_COSTS[cmd.upgrade];
      if (player.cpu < cost) break;

      const node = getNodeById(state, cmd.nodeId);
      if (!node || node.teamId !== player.teamId || node.hp <= 0) break;
      if (node.type !== 'SERVER') break;
      if (node.upgrade === cmd.upgrade) break;

      player.cpu -= cost;
      const prevUpgrade = node.upgrade;
      node.upgrade = cmd.upgrade;

      // Recompute upgrade-derived stats cleanly from base values so switching never stacks or leaks
      const baseFw = getBaseNodeMaxFirewall(node.type, state.meltdownActive);
      const fwBonus = state.meltdownActive ? 100 : 200;
      if (cmd.upgrade === 'FIREWALL') {
        node.maxFirewall = baseFw + fwBonus;
        node.firewall = Math.min(node.maxFirewall, node.firewall + fwBonus);
      } else {
        node.maxFirewall = baseFw;
        if (prevUpgrade === 'FIREWALL') {
          node.firewall = Math.min(node.maxFirewall, node.firewall);
        }
      }
      node.visionRange = cmd.upgrade === 'IDS' ? 14 * SCALE : getBaseNodeVisionRange(node.type);

      state.events.push({
        type: 'NODE_UPGRADED',
        tick: state.tick,
        nodeId: node.id,
        upgrade: cmd.upgrade,
        teamId: player.teamId,
        x: node.x,
        y: node.y,
      });
      break;
    }

    case 'USE_ABILITY': {
      const bp = ABILITY_STATS[cmd.ability];
      if (!bp) break;
      if (player.abilityCooldowns[cmd.ability] > 0) break;
      if (player.cpu < bp.cpuCost || player.zeroDay < bp.zeroDayCost) break;

      const tx = clampInt(cmd.targetX, 0, state.gridWidth * SCALE - 1);
      const ty = clampInt(cmd.targetY, 0, state.gridHeight * SCALE - 1);

      if (cmd.ability === 'EMP_OVERLOAD') {
        player.cpu -= bp.cpuCost;
        player.abilityCooldowns.EMP_OVERLOAD = bp.cooldownTicks;
        const rSq = bp.radius * bp.radius;

        for (let i = 0; i < state.nodes.length; i++) {
          const n = state.nodes[i];
          if (n.teamId === player.teamId || n.teamId === -1 || n.hp <= 0) continue;
          if (distSqFixed(tx, ty, n.x, n.y) > rSq) continue;
          if (n.isolatedTicks > 0) continue;
          n.stunTicks = Math.max(n.stunTicks, 80);
          n.firewall = Math.max(0, n.firewall - 150);
        }
        for (let i = 0; i < state.operatives.length; i++) {
          const op = state.operatives[i];
          if (op.teamId === player.teamId || op.hp <= 0) continue;
          if (distSqFixed(tx, ty, op.x, op.y) > rSq) continue;
          op.stunTicks = Math.max(op.stunTicks, 60);
        }

        getTeamStats(state, player.teamId).abilitiesUsed++;
        state.events.push({
          type: 'ABILITY_CAST',
          tick: state.tick,
          ability: cmd.ability,
          teamId: player.teamId,
          x: tx,
          y: ty,
          radius: bp.radius,
        });
      } else if (cmd.ability === 'ZERO_DAY_HIJACK') {
        let targetNode: MapNode | undefined;
        if (cmd.targetNodeId !== undefined) {
          const cand = getNodeById(state, cmd.targetNodeId);
          if (
            cand &&
            (cand.type === 'TURRET' || cand.type === 'GATE') &&
            cand.teamId !== player.teamId &&
            cand.teamId !== -1 &&
            cand.hp > 0 &&
            cand.isolatedTicks === 0
          ) {
            targetNode = cand;
          }
        }
        if (!targetNode) {
          let bestDistSq = bp.radius * bp.radius;
          for (let i = 0; i < state.nodes.length; i++) {
            const n = state.nodes[i];
            if (
              (n.type !== 'TURRET' && n.type !== 'GATE') ||
              n.teamId === player.teamId ||
              n.teamId === -1 ||
              n.hp <= 0 ||
              n.isolatedTicks > 0
            ) {
              continue;
            }
            const dSq = distSqFixed(tx, ty, n.x, n.y);
            if (
              dSq < bestDistSq ||
              (dSq === bestDistSq && (!targetNode || n.id < targetNode.id))
            ) {
              bestDistSq = dSq;
              targetNode = n;
            }
          }
        }
        if (!targetNode) break;

        player.cpu -= bp.cpuCost;
        player.zeroDay -= bp.zeroDayCost;
        player.abilityCooldowns.ZERO_DAY_HIJACK = bp.cooldownTicks;

        if (targetNode.hijackTicks === 0) {
          targetNode.originalTeamId = targetNode.teamId;
          targetNode.originalOwnerId = targetNode.ownerId;
        }
        targetNode.teamId = player.teamId;
        targetNode.ownerId = player.playerId;
        targetNode.hijackTicks = 200; // 10 seconds at 20 Hz

        getTeamStats(state, player.teamId).abilitiesUsed++;
        getTeamStats(state, player.teamId).turretsHijacked++;
        state.events.push({
          type: 'TURRET_HIJACKED',
          tick: state.tick,
          nodeId: targetNode.id,
          newTeamId: player.teamId,
          x: targetNode.x,
          y: targetNode.y,
        });
        state.events.push({
          type: 'ABILITY_CAST',
          tick: state.tick,
          ability: cmd.ability,
          teamId: player.teamId,
          x: targetNode.x,
          y: targetNode.y,
          radius: bp.radius,
          targetNodeId: targetNode.id,
        });
      } else if (cmd.ability === 'PACKET_SNIFFER') {
        player.cpu -= bp.cpuCost;
        player.abilityCooldowns.PACKET_SNIFFER = bp.cooldownTicks;
        player.snifferTicks = 160; // 8 seconds
        player.snifferX = tx;
        player.snifferY = ty;
        player.snifferRadius = bp.radius;

        getTeamStats(state, player.teamId).abilitiesUsed++;
        state.events.push({
          type: 'ABILITY_CAST',
          tick: state.tick,
          ability: cmd.ability,
          teamId: player.teamId,
          x: tx,
          y: ty,
          radius: bp.radius,
        });
      } else if (cmd.ability === 'AIR_GAP_ISOLATE') {
        let targetNode: MapNode | undefined;
        if (cmd.targetNodeId !== undefined) {
          const cand = getNodeById(state, cmd.targetNodeId);
          if (cand && cand.teamId === player.teamId && cand.hp > 0) {
            targetNode = cand;
          }
        }
        if (!targetNode) {
          let bestDistSq = bp.radius * bp.radius;
          for (let i = 0; i < state.nodes.length; i++) {
            const n = state.nodes[i];
            if (n.teamId !== player.teamId || n.hp <= 0) continue;
            const dSq = distSqFixed(tx, ty, n.x, n.y);
            if (
              dSq < bestDistSq ||
              (dSq === bestDistSq && (!targetNode || n.id < targetNode.id))
            ) {
              bestDistSq = dSq;
              targetNode = n;
            }
          }
        }
        if (!targetNode) break;

        player.cpu -= bp.cpuCost;
        player.abilityCooldowns.AIR_GAP_ISOLATE = bp.cooldownTicks;
        targetNode.isolatedTicks = 120; // 6 seconds

        getTeamStats(state, player.teamId).abilitiesUsed++;
        state.events.push({
          type: 'ABILITY_CAST',
          tick: state.tick,
          ability: cmd.ability,
          teamId: player.teamId,
          x: targetNode.x,
          y: targetNode.y,
          radius: bp.radius,
          targetNodeId: targetNode.id,
        });
      }
      break;
    }
  }
}

function updateEconomyAndCooldowns(state: SimState): void {
  const meltdownMult = state.meltdownActive ? 2 : 1;

  for (let i = 0; i < state.players.length; i++) {
    const p = state.players[i];

    // Decrement ability cooldowns & sniffer duration
    if (p.abilityCooldowns.EMP_OVERLOAD > 0) p.abilityCooldowns.EMP_OVERLOAD--;
    if (p.abilityCooldowns.ZERO_DAY_HIJACK > 0) p.abilityCooldowns.ZERO_DAY_HIJACK--;
    if (p.abilityCooldowns.PACKET_SNIFFER > 0) p.abilityCooldowns.PACKET_SNIFFER--;
    if (p.abilityCooldowns.AIR_GAP_ISOLATE > 0) p.abilityCooldowns.AIR_GAP_ISOLATE--;
    if (p.snifferTicks > 0) p.snifferTicks--;

    // Compute CPU milli-income & max bandwidth from controlled nodes
    let incomeMilli = 0;
    let bw = 6;
    for (let j = 0; j < state.nodes.length; j++) {
      const n = state.nodes[j];
      if (n.teamId !== p.teamId || n.hp <= 0) continue;
      if (n.ransomwareTicks > 0) continue; // Frozen by Ransomware!

      if (n.type === 'ROOT_CORE') {
        incomeMilli += 200;
      } else if (n.type === 'SERVER') {
        incomeMilli += 150;
        bw += 3;
        if (n.upgrade === 'FAB') bw += 2;
      } else if (n.type === 'TURRET' || n.type === 'GATE') {
        incomeMilli += 50;
      }
    }

    p.bandwidth = bw;
    let effectiveIncome = incomeMilli * meltdownMult;
    if (state.mode === 'COOP_VS_AI') {
      if (p.teamId === 1) {
        // Escalated Megacorp ICE boss economy (+50%)
        effectiveIncome = idiv(effectiveIncome * 3, 2);
      } else {
        // Split co-op team economy fairly across teammates
        let teammates = 0;
        for (let k = 0; k < state.players.length; k++) {
          if (state.players[k].teamId === p.teamId) teammates++;
        }
        if (teammates > 1) {
          effectiveIncome = idiv(effectiveIncome * 2, 3);
        }
      }
    }
    p.cpuMilli += effectiveIncome;
    if (p.cpuMilli >= SCALE) {
      const gained = Math.trunc(p.cpuMilli / SCALE);
      p.cpu += gained;
      p.cpuMilli -= gained * SCALE;
    }
  }
}

/**
 * Deterministically apply a Server node upgrade and recompute its derived stats
 * cleanly from base values (shared by UPGRADE_NODE, mode presets, and Fortress Blueprints).
 */
export function applyServerUpgradeStats(
  node: MapNode,
  upgrade: NodeUpgrade,
  meltdownActive: boolean
): void {
  const prevUpgrade = node.upgrade;
  node.upgrade = upgrade;
  const baseFw = getBaseNodeMaxFirewall(node.type, meltdownActive);
  const fwBonus = meltdownActive ? 100 : 200;
  if (upgrade === 'FIREWALL') {
    node.maxFirewall = baseFw + fwBonus;
    node.firewall = Math.min(node.maxFirewall, node.firewall + fwBonus);
  } else {
    node.maxFirewall = baseFw;
    if (prevUpgrade === 'FIREWALL') {
      node.firewall = Math.min(node.maxFirewall, node.firewall);
    }
  }
  node.visionRange = upgrade === 'IDS' ? 14 * SCALE : getBaseNodeVisionRange(node.type);
}

function getBaseNodeMaxFirewall(type: MapNode['type'], meltdownActive: boolean): number {
  let base = 200;
  switch (type) {
    case 'ROOT_CORE':
      base = 600;
      break;
    case 'SERVER':
      base = 250;
      break;
    case 'TURRET':
      base = 220;
      break;
    case 'GATE':
      base = 300;
      break;
    case 'AIRGAP_VAULT':
      base = 0;
      break;
  }
  return meltdownActive ? Math.trunc(base / 2) : base;
}

function getBaseNodeVisionRange(type: MapNode['type']): number {
  switch (type) {
    case 'ROOT_CORE':
      return 11 * SCALE;
    case 'TURRET':
      return 9 * SCALE;
    case 'GATE':
      return 7 * SCALE;
    case 'AIRGAP_VAULT':
      return 6 * SCALE;
    default:
      return 8 * SCALE;
  }
}

function flipNodeOwnership(
  state: SimState,
  node: MapNode,
  newTeamId: TeamId,
  newOwnerId: PlayerId
): void {
  const oldTeamId = node.teamId;
  node.teamId = newTeamId;
  node.ownerId = newOwnerId;
  node.originalTeamId = newTeamId;
  node.originalOwnerId = newOwnerId;
  node.hijackTicks = 0;
  node.ransomwareTicks = 0;
  node.isolatedTicks = 0;
  node.upgrade = 'NONE';
  node.visionRange = getBaseNodeVisionRange(node.type);
  node.maxFirewall = getBaseNodeMaxFirewall(node.type, state.meltdownActive);
  node.hp = Math.max(1, Math.trunc(node.maxHp / 2));
  node.firewall = Math.trunc(node.maxFirewall / 2);
  node.captureProgress = 1000;
  node.capturingTeamId = newTeamId;

  if (newTeamId >= 0) {
    getTeamStats(state, newTeamId).nodesCaptured++;
  }
  state.events.push({
    type: 'NODE_CAPTURED',
    tick: state.tick,
    nodeId: node.id,
    oldTeamId,
    newTeamId,
    x: node.x,
    y: node.y,
  });
}

function applyDamageToNode(
  state: SimState,
  node: MapNode,
  damage: number,
  attackerTeamId: TeamId,
  attackerOwnerId: PlayerId,
  bypassFirewallPct: number = 0
): void {
  if (node.type === 'AIRGAP_VAULT' || node.hp <= 0) return;

  const directDmg = Math.trunc((damage * bypassFirewallPct) / 100);
  let remaining = damage - directDmg;

  if (node.firewall > 0 && remaining > 0) {
    const absorbed = Math.min(node.firewall, remaining);
    node.firewall -= absorbed;
    remaining -= absorbed;
  }

  const hpDmg = directDmg + remaining;
  if (hpDmg > 0) {
    node.hp = Math.max(0, node.hp - hpDmg);
    if (attackerTeamId >= 0) {
      getTeamStats(state, attackerTeamId).damageDealt += hpDmg;
    }
  }

  if (node.hp <= 0) {
    if (node.type === 'ROOT_CORE') {
      // Root Core breach -> attacker wins!
      if (state.winnerTeamId === null && attackerTeamId >= 0) {
        state.winnerTeamId = attackerTeamId;
        state.victoryReason = 'ROOT_CORE_BREACH';
        state.events.push({
          type: 'MATCH_END',
          tick: state.tick,
          winnerTeamId: attackerTeamId,
          reason: 'ROOT_CORE_BREACH',
        });
      }
    } else {
      // Non-Root-Core node flips to attacker
      flipNodeOwnership(state, node, attackerTeamId, attackerOwnerId);
    }
  }
}

function updateDaemons(state: SimState): void {
  const remaining: DaemonPacket[] = [];

  for (let i = 0; i < state.daemons.length; i++) {
    const d = state.daemons[i];
    const source = getNodeById(state, d.sourceNodeId);
    const target = getNodeById(state, d.targetNodeId);
    if (!source || !target) continue;

    // Trapped in a Honeypot sandbox loop
    if (d.trappedTicks > 0) {
      d.trappedTicks--;
      if (d.trappedTicks > 0) {
        remaining.push(d);
      }
      continue;
    }

    d.progress += d.speed;
    if (d.progress < SCALE) {
      d.x = source.x + idiv((target.x - source.x) * d.progress, SCALE);
      d.y = source.y + idiv((target.y - source.y) * d.progress, SCALE);
      remaining.push(d);
      continue;
    }

    // Arrived at target node
    d.x = target.x;
    d.y = target.y;

    if (d.type === 'PATCHER') {
      if (target.teamId === d.teamId && target.hp > 0) {
        target.firewall = Math.min(target.maxFirewall, target.firewall + d.power);
        target.hp = Math.min(target.maxHp, target.hp + Math.trunc(d.power / 2));
        target.ransomwareTicks = 0; // Cleanses Ransomware lock!
      }
      state.events.push({
        type: 'DAEMON_IMPACT',
        tick: state.tick,
        teamId: d.teamId,
        daemonType: d.type,
        nodeId: target.id,
        x: target.x,
        y: target.y,
        trapped: false,
      });
      continue;
    }

    // Offensive daemon arriving at friendly node (e.g. captured in transit) -> dissipate
    if (target.teamId === d.teamId) continue;

    // Air-Gap Isolation blocks all hostile cyber daemons
    if (target.isolatedTicks > 0) {
      state.events.push({
        type: 'DAEMON_IMPACT',
        tick: state.tick,
        teamId: d.teamId,
        daemonType: d.type,
        nodeId: target.id,
        x: target.x,
        y: target.y,
        trapped: false,
      });
      continue;
    }

    // Honeypot trap snares invading Daemons in a sandbox loop!
    if (target.upgrade === 'HONEYPOT' && target.teamId !== -1 && target.stunTicks === 0) {
      d.trappedTicks = 120; // 6-second sandbox snare consuming attacker bandwidth
      target.honeypotTrappedCount++;
      state.events.push({
        type: 'DAEMON_IMPACT',
        tick: state.tick,
        teamId: d.teamId,
        daemonType: d.type,
        nodeId: target.id,
        x: target.x,
        y: target.y,
        trapped: true,
      });
      remaining.push(d);
      continue;
    }

    // Apply offensive Daemon effect
    if (d.type === 'DDOS') {
      // 2x effectiveness against Firewall + suppresses Turrets/Gates
      if (target.firewall > 0) {
        const fwDmg = Math.min(target.firewall, d.power * 2);
        target.firewall -= fwDmg;
        const leftover = Math.max(0, d.power - Math.trunc(fwDmg / 2));
        if (leftover > 0) {
          applyDamageToNode(state, target, leftover, d.teamId, d.ownerId, 100);
        }
      } else {
        applyDamageToNode(state, target, d.power, d.teamId, d.ownerId, 0);
      }
      if (target.type === 'TURRET' || target.type === 'GATE') {
        target.stunTicks = Math.max(target.stunTicks, 40);
      }
    } else if (d.type === 'TROJAN') {
      const detected =
        target.teamId >= 0 && isPointInIdsOrSniffer(state, target.x, target.y, target.teamId);
      const effectivePower = detected ? Math.trunc(d.power / 2) : d.power;
      const bypassPct = detected ? 0 : 50;
      applyDamageToNode(state, target, effectivePower, d.teamId, d.ownerId, bypassPct);
    } else if (d.type === 'RANSOMWARE') {
      target.ransomwareTicks = Math.max(target.ransomwareTicks, 200); // 10s freeze
      applyDamageToNode(state, target, d.power, d.teamId, d.ownerId, 0);
    }

    state.events.push({
      type: 'DAEMON_IMPACT',
      tick: state.tick,
      teamId: d.teamId,
      daemonType: d.type,
      nodeId: target.id,
      x: target.x,
      y: target.y,
      trapped: false,
    });
  }

  state.daemons = remaining;

  // Recompute usedBandwidth deterministically
  for (let i = 0; i < state.players.length; i++) {
    state.players[i].usedBandwidth = 0;
  }
  for (let i = 0; i < state.daemons.length; i++) {
    const p = getPlayer(state, state.daemons[i].ownerId);
    if (p) p.usedBandwidth += state.daemons[i].bwCost;
  }
}

function updateNodes(state: SimState): void {
  for (let i = 0; i < state.nodes.length; i++) {
    const node = state.nodes[i];
    if (node.hp <= 0) continue;

    if (node.ransomwareTicks > 0) node.ransomwareTicks--;
    if (node.isolatedTicks > 0) node.isolatedTicks--;
    if (node.stunTicks > 0) node.stunTicks--;

    // Handle Zero-Day Hijack expiration
    if (node.hijackTicks > 0) {
      node.hijackTicks--;
      if (node.hijackTicks === 0) {
        node.teamId = node.originalTeamId;
        node.ownerId = node.originalOwnerId;
      }
    }

    // Passive Firewall regen for healthy un-ransomwared nodes (paused during Meltdown)
    if (
      !state.meltdownActive &&
      node.teamId >= 0 &&
      node.ransomwareTicks === 0 &&
      node.firewall < node.maxFirewall &&
      state.tick % 20 === 0
    ) {
      node.firewall = Math.min(node.maxFirewall, node.firewall + 5);
    }

    // Turret & Gate automated defense fire
    if (
      node.attackRange > 0 &&
      node.teamId >= 0 &&
      node.stunTicks === 0 &&
      node.ransomwareTicks === 0
    ) {
      if (node.attackCooldown > 0) {
        node.attackCooldown--;
      } else {
        let bestTarget: Operative | null = null;
        let bestDistSq = node.attackRange * node.attackRange;
        for (let j = 0; j < state.operatives.length; j++) {
          const op = state.operatives[j];
          if (op.teamId === node.teamId || op.hp <= 0) continue;
          if (!isOperativeVisibleToTeam(state, op, node.teamId)) continue;
          const dSq = distSqFixed(node.x, node.y, op.x, op.y);
          if (dSq <= bestDistSq) {
            if (dSq < bestDistSq || !bestTarget || op.id < bestTarget.id) {
              bestDistSq = dSq;
              bestTarget = op;
            }
          }
        }

        if (bestTarget) {
          // Check if linked to a friendly FIREWALL Bastion (+25% damage)
          let bonusPct = 0;
          for (let c = 0; c < node.conduits.length; c++) {
            const linked = getNodeById(state, node.conduits[c]);
            if (
              linked &&
              linked.teamId === node.teamId &&
              linked.upgrade === 'FIREWALL' &&
              linked.hp > 0
            ) {
              bonusPct = 25;
              break;
            }
          }
          const rawDmg = node.attackDamage + Math.trunc((node.attackDamage * bonusPct) / 100);
          const finalDmg = Math.max(1, rawDmg - bestTarget.armor);
          bestTarget.hp = Math.max(0, bestTarget.hp - finalDmg);
          getTeamStats(state, node.teamId).damageDealt += finalDmg;
          node.attackCooldown = node.attackInterval;

          state.events.push({
            type: 'LASER_SHOT',
            tick: state.tick,
            teamId: node.teamId,
            fromX: node.x,
            fromY: node.y,
            toX: bestTarget.x,
            toY: bestTarget.y,
            heavy: node.type === 'TURRET',
          });

          if (bestTarget.hp <= 0) {
            getTeamStats(state, bestTarget.teamId).operativesLost++;
            getTeamStats(state, node.teamId).enemiesEliminated++;
            state.events.push({
              type: 'OPERATIVE_KILLED',
              tick: state.tick,
              operativeId: bestTarget.id,
              operativeType: bestTarget.type,
              teamId: bestTarget.teamId,
              killerTeamId: node.teamId,
              x: bestTarget.x,
              y: bestTarget.y,
            });
          }
        }
      }
    }

    // Neutral node physical capture by nearby operatives
    if (node.teamId === -1 && node.type !== 'AIRGAP_VAULT') {
      const rSq = NODE_CAPTURE_RADIUS * NODE_CAPTURE_RADIUS;
      let capturingTeam: TeamId = -1;
      let capturingOwner: PlayerId = -1;
      let contested = false;
      let capRate = 0;

      for (let j = 0; j < state.operatives.length; j++) {
        const op = state.operatives[j];
        if (op.hp <= 0) continue;
        if (distSqFixed(node.x, node.y, op.x, op.y) > rSq) continue;
        if (capturingTeam === -1) {
          capturingTeam = op.teamId;
          capturingOwner = op.ownerId;
          capRate += op.type === 'NETRUNNER' ? 24 : 14;
        } else if (capturingTeam === op.teamId) {
          capRate += op.type === 'NETRUNNER' ? 24 : 14;
        } else {
          contested = true;
          break;
        }
      }

      if (!contested && capturingTeam >= 0) {
        if (node.capturingTeamId !== capturingTeam) {
          node.capturingTeamId = capturingTeam;
          node.captureProgress = 0;
        }
        node.captureProgress = Math.min(1000, node.captureProgress + capRate);
        if (node.captureProgress >= 1000) {
          flipNodeOwnership(state, node, capturingTeam, capturingOwner);
        }
      }
    }
  }
}

function updateOperatives(state: SimState): void {
  const riggerRadiusSq = 3500 * 3500;

  for (let i = 0; i < state.operatives.length; i++) {
    const op = state.operatives[i];
    if (op.hp <= 0) continue;

    if (op.attackCooldown > 0) op.attackCooldown--;
    if (op.cloakRevealTicks > 0) op.cloakRevealTicks--;
    if (op.repathCooldown > 0) op.repathCooldown--;

    // Update Ghost optical cloak state
    if (op.type === 'GHOST') {
      op.cloaked = op.cloakRevealTicks === 0;
    }

    if (op.stunTicks > 0) {
      op.stunTicks--;
      op.vx = 0;
      op.vy = 0;
      continue;
    }

    // Drone Rigger passive repair & Ransomware cleanse on nearby friendly nodes
    if (op.type === 'RIGGER' && state.tick % 10 === 0) {
      for (let n = 0; n < state.nodes.length; n++) {
        const node = state.nodes[n];
        if (node.teamId !== op.teamId || node.hp <= 0) continue;
        if (distSqFixed(op.x, op.y, node.x, node.y) > riggerRadiusSq) continue;
        if (node.hp < node.maxHp) {
          node.hp = Math.min(node.maxHp, node.hp + 10);
        }
        if (node.firewall < node.maxFirewall) {
          node.firewall = Math.min(node.maxFirewall, node.firewall + 12);
        }
        if (node.ransomwareTicks > 0) {
          node.ransomwareTicks = Math.max(0, node.ransomwareTicks - 40);
        }
      }
    }

    // Track explicit attack target position if moving toward a dynamic operative
    let explicitTargetOp: Operative | null = null;
    let explicitTargetNode: MapNode | null = null;

    if (op.targetKind === 'OPERATIVE' && op.targetEntityId !== null) {
      const t = getOperativeById(state, op.targetEntityId);
      if (t && t.hp > 0 && t.teamId !== op.teamId && isOperativeVisibleToTeam(state, t, op.teamId)) {
        explicitTargetOp = t;
        op.targetX = t.x;
        op.targetY = t.y;
        if (op.repathCooldown === 0 && distFixed(op.x, op.y, t.x, t.y) > op.range) {
          op.path = findPath(
            state.grid,
            state.gridWidth,
            state.gridHeight,
            fixedToTile(op.x),
            fixedToTile(op.y),
            fixedToTile(t.x),
            fixedToTile(t.y)
          );
          op.pathIndex = 0;
          op.repathCooldown = 15;
        }
      } else {
        op.targetEntityId = null;
        op.targetKind = 'NONE';
      }
    } else if (op.targetKind === 'NODE' && op.targetEntityId !== null) {
      const tn = getNodeById(state, op.targetEntityId);
      if (tn && tn.hp > 0 && tn.teamId !== op.teamId && tn.type !== 'AIRGAP_VAULT') {
        explicitTargetNode = tn;
        op.targetX = tn.x;
        op.targetY = tn.y;
      } else {
        op.targetEntityId = null;
        op.targetKind = 'NONE';
      }
    }

    // Determine if we should stop moving because explicit target is already in weapon range
    let inExplicitRange = false;
    if (explicitTargetOp && distSqFixed(op.x, op.y, explicitTargetOp.x, explicitTargetOp.y) <= op.range * op.range) {
      inExplicitRange = true;
    } else if (explicitTargetNode && distSqFixed(op.x, op.y, explicitTargetNode.x, explicitTargetNode.y) <= op.range * op.range) {
      inExplicitRange = true;
    }

    // Movement along A* path + local separation steering
    let desiredVx = 0;
    let desiredVy = 0;

    if (!inExplicitRange && op.targetX !== null && op.targetY !== null) {
      let waypointX = op.targetX;
      let waypointY = op.targetY;

      if (op.pathIndex < op.path.length) {
        const tileIdx = op.path[op.pathIndex];
        const wtx = tileIdx % state.gridWidth;
        const wty = Math.trunc(tileIdx / state.gridWidth);
        waypointX = tileToFixed(wtx);
        waypointY = tileToFixed(wty);

        if (distSqFixed(op.x, op.y, waypointX, waypointY) <= 300 * 300) {
          op.pathIndex++;
          if (op.pathIndex < op.path.length) {
            const nextIdx = op.path[op.pathIndex];
            waypointX = tileToFixed(nextIdx % state.gridWidth);
            waypointY = tileToFixed(Math.trunc(nextIdx / state.gridWidth));
          }
        }
      }

      const dx = waypointX - op.x;
      const dy = waypointY - op.y;
      const dist = isqrt(dx * dx + dy * dy);
      if (dist <= op.speed) {
        if (op.pathIndex >= op.path.length) {
          desiredVx = dx;
          desiredVy = dy;
          if (op.targetKind === 'NONE') {
            op.targetX = null;
            op.targetY = null;
            op.path = [];
            op.pathIndex = 0;
          }
        }
      } else if (dist > 0) {
        desiredVx = idiv(dx * op.speed, dist);
        desiredVy = idiv(dy * op.speed, dist);
        op.facingX = idiv(dx * SCALE, dist);
        op.facingY = idiv(dy * SCALE, dist);
      }
    }

    const sep = computeSeparationVector(op, state.operatives);
    const stepX = desiredVx + sep.dx;
    const stepY = desiredVy + sep.dy;

    const nextX = clampInt(op.x + stepX, 0, state.gridWidth * SCALE - 1);
    const nextY = clampInt(op.y + stepY, 0, state.gridHeight * SCALE - 1);

    if (isFixedPosWalkable(state.grid, state.gridWidth, state.gridHeight, nextX, nextY)) {
      op.vx = nextX - op.x;
      op.vy = nextY - op.y;
      op.x = nextX;
      op.y = nextY;
    } else if (isFixedPosWalkable(state.grid, state.gridWidth, state.gridHeight, nextX, op.y)) {
      op.vx = nextX - op.x;
      op.vy = 0;
      op.x = nextX;
    } else if (isFixedPosWalkable(state.grid, state.gridWidth, state.gridHeight, op.x, nextY)) {
      op.vx = 0;
      op.vy = nextY - op.y;
      op.y = nextY;
    } else {
      op.vx = 0;
      op.vy = 0;
    }

    // Smart Auto-Combat: fire at explicit target or nearest visible enemy in range
    if (op.attackCooldown > 0) continue;

    const rangeSq = op.range * op.range;
    let combatOp: Operative | null =
      explicitTargetOp && distSqFixed(op.x, op.y, explicitTargetOp.x, explicitTargetOp.y) <= rangeSq
        ? explicitTargetOp
        : null;
    let combatNode: MapNode | null =
      !combatOp &&
      explicitTargetNode &&
      distSqFixed(op.x, op.y, explicitTargetNode.x, explicitTargetNode.y) <= rangeSq
        ? explicitTargetNode
        : null;

    if (!combatOp && !combatNode) {
      let bestDistSq = rangeSq;
      for (let j = 0; j < state.operatives.length; j++) {
        const cand = state.operatives[j];
        if (cand.teamId === op.teamId || cand.hp <= 0) continue;
        if (!isOperativeVisibleToTeam(state, cand, op.teamId)) continue;
        const dSq = distSqFixed(op.x, op.y, cand.x, cand.y);
        if (dSq <= bestDistSq) {
          if (dSq < bestDistSq || !combatOp || cand.id < combatOp.id) {
            bestDistSq = dSq;
            combatOp = cand;
          }
        }
      }
    }

    if (!combatOp && !combatNode) {
      let bestDistSq = rangeSq;
      for (let j = 0; j < state.nodes.length; j++) {
        const n = state.nodes[j];
        if (
          n.teamId === op.teamId ||
          n.teamId === -1 ||
          n.hp <= 0 ||
          n.type === 'AIRGAP_VAULT'
        ) {
          continue;
        }
        const dSq = distSqFixed(op.x, op.y, n.x, n.y);
        if (dSq <= bestDistSq) {
          if (dSq < bestDistSq || !combatNode || n.id < combatNode.id) {
            bestDistSq = dSq;
            combatNode = n;
          }
        }
      }
    }

    if (combatOp) {
      const dmg = Math.max(1, op.damage - combatOp.armor);
      combatOp.hp = Math.max(0, combatOp.hp - dmg);
      op.attackCooldown = op.attackInterval;
      if (op.type === 'GHOST') {
        op.cloakRevealTicks = 30; // Briefly reveals on ambush shot
        op.cloaked = false;
      }
      getTeamStats(state, op.teamId).damageDealt += dmg;

      state.events.push({
        type: 'LASER_SHOT',
        tick: state.tick,
        teamId: op.teamId,
        fromX: op.x,
        fromY: op.y,
        toX: combatOp.x,
        toY: combatOp.y,
        heavy: op.type === 'ENFORCER' || op.type === 'GHOST',
      });

      if (combatOp.hp <= 0) {
        getTeamStats(state, combatOp.teamId).operativesLost++;
        getTeamStats(state, op.teamId).enemiesEliminated++;
        state.events.push({
          type: 'OPERATIVE_KILLED',
          tick: state.tick,
          operativeId: combatOp.id,
          operativeType: combatOp.type,
          teamId: combatOp.teamId,
          killerTeamId: op.teamId,
          x: combatOp.x,
          y: combatOp.y,
        });
      }
    } else if (combatNode) {
      applyDamageToNode(state, combatNode, op.damage, op.teamId, op.ownerId, 0);
      op.attackCooldown = op.attackInterval;
      if (op.type === 'GHOST') {
        op.cloakRevealTicks = 30;
        op.cloaked = false;
      }
      state.events.push({
        type: 'LASER_SHOT',
        tick: state.tick,
        teamId: op.teamId,
        fromX: op.x,
        fromY: op.y,
        toX: combatNode.x,
        toY: combatNode.y,
        heavy: op.type === 'ENFORCER',
      });
    }
  }

  // Prune dead operatives deterministically
  state.operatives = state.operatives.filter((o) => o.hp > 0);
}

function updateVaultExfiltration(state: SimState): void {
  if (state.winnerTeamId !== null) return;

  const vault = state.nodes.find((n) => n.type === 'AIRGAP_VAULT');
  if (!vault) return;

  const rSq = VAULT_CAPTURE_RADIUS * VAULT_CAPTURE_RADIUS;
  let activeTeam: TeamId = -1;
  let contested = false;
  let exfilRate = 0;

  for (let i = 0; i < state.operatives.length; i++) {
    const op = state.operatives[i];
    if (op.hp <= 0 || op.stunTicks > 0) continue;
    if (distSqFixed(vault.x, vault.y, op.x, op.y) > rSq) continue;

    const rate = OPERATIVE_STATS[op.type].vaultExfilRate;
    if (activeTeam === -1) {
      activeTeam = op.teamId;
      exfilRate += rate;
    } else if (activeTeam === op.teamId) {
      exfilRate += rate;
    } else {
      contested = true;
      break;
    }
  }

  if (contested || activeTeam < 0) return;

  const prev = state.vaultExfil[activeTeam] ?? 0;
  const next = Math.min(VAULT_EXFIL_MAX, prev + exfilRate);
  state.vaultExfil[activeTeam] = next;

  // Award +1 0-DAY shard at each 10% milestone (10000, 20000, ...)
  const prevMilestone = Math.trunc(prev / 10000);
  const nextMilestone = Math.trunc(next / 10000);
  if (nextMilestone > prevMilestone) {
    const shardsGained = nextMilestone - prevMilestone;
    for (let i = 0; i < state.players.length; i++) {
      if (state.players[i].teamId === activeTeam) {
        state.players[i].zeroDay += shardsGained;
      }
    }
    state.events.push({
      type: 'VAULT_PROGRESS',
      tick: state.tick,
      teamId: activeTeam,
      progressPermille: Math.trunc(next / 100),
      x: vault.x,
      y: vault.y,
    });
  }

  if (next >= VAULT_EXFIL_MAX) {
    state.winnerTeamId = activeTeam;
    state.victoryReason = 'VAULT_EXFILTRATION';
    state.events.push({
      type: 'MATCH_END',
      tick: state.tick,
      winnerTeamId: activeTeam,
      reason: 'VAULT_EXFILTRATION',
    });
  }
}

function checkMeltdownAndTimeLimit(state: SimState): void {
  if (!state.meltdownActive && state.tick >= state.meltdownTick) {
    state.meltdownActive = true;
    for (let i = 0; i < state.nodes.length; i++) {
      const n = state.nodes[i];
      n.maxFirewall = Math.trunc(n.maxFirewall / 2);
      n.firewall = Math.min(n.firewall, Math.trunc(n.firewall / 2));
    }
    state.events.push({
      type: 'MELTDOWN_START',
      tick: state.tick,
    });
  }

  if (state.winnerTeamId === null && state.tick >= state.maxTicks) {
    // In RED_VS_BLUE, Blue SOC Defender (team 1) wins by SOC_CONTAINMENT if Red fails to breach in time
    if (state.mode === 'RED_VS_BLUE') {
      state.winnerTeamId = 1;
      state.victoryReason = 'SOC_CONTAINMENT';
      state.events.push({
        type: 'MATCH_END',
        tick: state.tick,
        winnerTeamId: 1,
        reason: 'SOC_CONTAINMENT',
      });
      return;
    }

    // Deterministic score tie-breaker across active teams
    const teams = Array.from(new Set(state.players.map((p) => p.teamId))).sort(
      (a, b) => a - b
    );
    let bestTeam = teams[0] ?? 0;
    let bestScore = -1;

    for (const t of teams) {
      const core = state.nodes.find((n) => n.type === 'ROOT_CORE' && n.teamId === t);
      const coreHp = core ? core.hp : 0;
      const exfil = state.vaultExfil[t] ?? 0;
      let nodeCount = 0;
      for (let i = 0; i < state.nodes.length; i++) {
        if (state.nodes[i].teamId === t) nodeCount++;
      }
      const score = Math.trunc(exfil / 10) + coreHp * 4 + nodeCount * 500;
      if (score > bestScore) {
        bestScore = score;
        bestTeam = t;
      }
    }

    state.winnerTeamId = bestTeam;
    state.victoryReason = 'TIME_LIMIT_SCORE';
    state.events.push({
      type: 'MATCH_END',
      tick: state.tick,
      winnerTeamId: bestTeam,
      reason: 'TIME_LIMIT_SCORE',
    });
  }
}

/**
 * Advance the simulation by exactly 1 fixed tick (50 ms at 20 Hz).
 * Deterministic and pure with respect to (state, commands).
 */
export function stepSimulation(
  state: SimState,
  commands: readonly GameCommand[] = []
): SimEvent[] {
  state.events = [];
  if (state.winnerTeamId !== null) {
    return state.events;
  }

  state.tick++;

  // Sort commands deterministically by playerId before applying
  if (commands.length > 0) {
    const ordered = [...commands].sort((a, b) => a.playerId - b.playerId);
    for (let i = 0; i < ordered.length; i++) {
      applyCommand(state, ordered[i]);
    }
  }

  checkMeltdownAndTimeLimit(state);
  if (state.winnerTeamId !== null) return state.events;

  updateEconomyAndCooldowns(state);
  updateDaemons(state);
  if (state.winnerTeamId !== null) return state.events;

  updateNodes(state);
  if (state.winnerTeamId !== null) return state.events;

  updateOperatives(state);
  if (state.winnerTeamId !== null) return state.events;

  updateVaultExfiltration(state);

  return state.events;
}

/**
 * Compute a bit-exact FNV-1a 32-bit state hash for lockstep anti-tamper & replay QA.
 */
export function computeStateHash(state: SimState): number {
  let h = FNV_OFFSET_BASIS;
  h = hashInt(h, state.tick);
  h = hashInt(h, state.rngState);
  h = hashString(h, state.mode);
  h = hashBool(h, state.meltdownActive);
  h = hashInt(h, state.winnerTeamId === null ? -1 : state.winnerTeamId);
  h = hashString(h, state.victoryReason);
  h = hashInt(h, state.nextEntityId);

  for (let i = 0; i < state.players.length; i++) {
    const p = state.players[i];
    h = hashInt(h, p.playerId);
    h = hashInt(h, p.teamId);
    h = hashInt(h, p.cpu);
    h = hashInt(h, p.cpuMilli);
    h = hashInt(h, p.bandwidth);
    h = hashInt(h, p.usedBandwidth);
    h = hashInt(h, p.zeroDay);
    h = hashInt(h, p.abilityCooldowns.EMP_OVERLOAD);
    h = hashInt(h, p.abilityCooldowns.ZERO_DAY_HIJACK);
    h = hashInt(h, p.abilityCooldowns.PACKET_SNIFFER);
    h = hashInt(h, p.abilityCooldowns.AIR_GAP_ISOLATE);
    h = hashInt(h, p.snifferTicks);
    h = hashInt(h, p.snifferX);
    h = hashInt(h, p.snifferY);
    h = hashInt(h, p.snifferRadius);
  }

  for (let i = 0; i < state.nodes.length; i++) {
    const n = state.nodes[i];
    h = hashInt(h, n.id);
    h = hashInt(h, n.ownerId);
    h = hashInt(h, n.teamId);
    h = hashInt(h, n.originalOwnerId);
    h = hashInt(h, n.originalTeamId);
    h = hashInt(h, n.hp);
    h = hashInt(h, n.firewall);
    h = hashInt(h, n.maxFirewall);
    h = hashInt(h, n.visionRange);
    h = hashInt(h, n.attackCooldown);
    h = hashString(h, n.upgrade);
    h = hashInt(h, n.ransomwareTicks);
    h = hashInt(h, n.isolatedTicks);
    h = hashInt(h, n.stunTicks);
    h = hashInt(h, n.hijackTicks);
    h = hashInt(h, n.captureProgress);
    h = hashInt(h, n.capturingTeamId);
    h = hashInt(h, n.honeypotTrappedCount);
  }

  for (let i = 0; i < state.operatives.length; i++) {
    const o = state.operatives[i];
    h = hashInt(h, o.id);
    h = hashInt(h, o.ownerId);
    h = hashInt(h, o.teamId);
    h = hashInt(h, o.x);
    h = hashInt(h, o.y);
    h = hashInt(h, o.vx);
    h = hashInt(h, o.vy);
    h = hashInt(h, o.facingX);
    h = hashInt(h, o.facingY);
    h = hashInt(h, o.hp);
    h = hashBool(h, o.cloaked);
    h = hashInt(h, o.cloakRevealTicks);
    h = hashInt(h, o.stunTicks);
    h = hashInt(h, o.attackCooldown);
    h = hashInt(h, o.targetX === null ? -1 : o.targetX);
    h = hashInt(h, o.targetY === null ? -1 : o.targetY);
    h = hashInt(h, o.targetEntityId === null ? -1 : o.targetEntityId);
    h = hashString(h, o.targetKind);
    h = hashInt(h, o.pathIndex);
    h = hashInt(h, o.path.length);
    h = hashInt(h, o.repathCooldown);
  }

  for (let i = 0; i < state.daemons.length; i++) {
    const d = state.daemons[i];
    h = hashInt(h, d.id);
    h = hashString(h, d.type);
    h = hashInt(h, d.ownerId);
    h = hashInt(h, d.teamId);
    h = hashInt(h, d.sourceNodeId);
    h = hashInt(h, d.targetNodeId);
    h = hashInt(h, d.progress);
    h = hashInt(h, d.speed);
    h = hashInt(h, d.x);
    h = hashInt(h, d.y);
    h = hashInt(h, d.trappedTicks);
  }

  const vaultKeys = Object.keys(state.vaultExfil)
    .map((k) => Number(k))
    .sort((a, b) => a - b);
  for (let i = 0; i < vaultKeys.length; i++) {
    const k = vaultKeys[i];
    h = hashInt(h, k);
    h = hashInt(h, state.vaultExfil[k]);
  }

  const statKeys = Object.keys(state.stats)
    .map((k) => Number(k))
    .sort((a, b) => a - b);
  for (let i = 0; i < statKeys.length; i++) {
    const k = statKeys[i];
    const s = state.stats[k];
    h = hashInt(h, k);
    h = hashInt(h, s.operativesTrained);
    h = hashInt(h, s.operativesLost);
    h = hashInt(h, s.enemiesEliminated);
    h = hashInt(h, s.daemonsLaunched);
    h = hashInt(h, s.nodesCaptured);
    h = hashInt(h, s.turretsHijacked);
    h = hashInt(h, s.abilitiesUsed);
    h = hashInt(h, s.damageDealt);
  }

  return h >>> 0;
}

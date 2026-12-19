/**
 * Deterministic Dual-Layer Tactical AI for ZERO DAY BREACH.
 *
 * Controls BOTH:
 * - Layer 1 (Meatspace): Squad recruitment, Vault capture/escort, lane pushes,
 *   Ghost flanking, and Rigger node repairs/Ransomware cleansing.
 * - Layer 2 (Cyberspace): Fiber conduit Daemons (DDoS, Trojan, Ransomware, Patcher),
 *   Server upgrades (Firewall, IDS, Honeypot, Fab), and 4-slot Cyber-Deck abilities.
 *
 * Invariants:
 * - 100% integer / fixed-point math (zero Math.random(), zero floats).
 * - Pure deterministic function of (state, teamId, playerId, personality).
 * - Supports any playerId / teamId slot (Solo vs AI, 2P Co-op, Auto-Pilot, AI-vs-AI).
 */

import {
  ABILITY_STATS,
  DAEMON_STATS,
  MAX_OPERATIVES_PER_TEAM,
  OPERATIVE_STATS,
  UPGRADE_COSTS,
  isOperativeVisibleToTeam,
} from '../engine.js';
import {
  FNV_OFFSET_BASIS,
  SCALE,
  distSqFixed,
  hashInt,
  mulberry32Step,
} from '../math/fixed.js';
import {
  DaemonType,
  GameCommand,
  MapNode,
  NodeUpgrade,
  Operative,
  OperativeType,
  PlayerId,
  PlayerState,
  SimState,
  TeamId,
} from '../types.js';

export type AiPersonality =
  | 'SCRIPT_KIDDIE'
  | 'SYNDICATE'
  | 'APT_GHOST'
  | 'CORP_ICE';

export const ALL_AI_PERSONALITIES: readonly AiPersonality[] = [
  'SCRIPT_KIDDIE',
  'SYNDICATE',
  'APT_GHOST',
  'CORP_ICE',
];

interface PersonalityProfile {
  decisionInterval: number; // ticks between full tactical passes
  maxSquadSize: number;
  vaultFocusWeight: number; // 0..100
  daemonAggression: number; // 0..100
  abilityAggression: number; // 0..100
  preferredOperatives: readonly OperativeType[];
  preferredUpgrades: readonly Exclude<NodeUpgrade, 'NONE'>[];
  preferredDaemons: readonly DaemonType[];
}

const PROFILES: Record<AiPersonality, PersonalityProfile> = {
  SCRIPT_KIDDIE: {
    decisionInterval: 30,
    maxSquadSize: 5,
    vaultFocusWeight: 55,
    daemonAggression: 35,
    abilityAggression: 30,
    preferredOperatives: ['ENFORCER', 'NETRUNNER', 'ENFORCER', 'RIGGER'],
    preferredUpgrades: ['FIREWALL', 'FAB'],
    preferredDaemons: ['DDOS', 'TROJAN'],
  },
  SYNDICATE: {
    decisionInterval: 16,
    maxSquadSize: 8,
    vaultFocusWeight: 70,
    daemonAggression: 65,
    abilityAggression: 65,
    preferredOperatives: ['NETRUNNER', 'ENFORCER', 'GHOST', 'RIGGER'],
    preferredUpgrades: ['FAB', 'IDS', 'FIREWALL', 'HONEYPOT'],
    preferredDaemons: ['DDOS', 'TROJAN', 'RANSOMWARE'],
  },
  APT_GHOST: {
    decisionInterval: 10,
    maxSquadSize: 10,
    vaultFocusWeight: 75,
    daemonAggression: 85,
    abilityAggression: 90,
    preferredOperatives: ['GHOST', 'NETRUNNER', 'ENFORCER', 'GHOST', 'RIGGER'],
    preferredUpgrades: ['IDS', 'FAB', 'HONEYPOT', 'FIREWALL'],
    preferredDaemons: ['TROJAN', 'RANSOMWARE', 'DDOS'],
  },
  CORP_ICE: {
    decisionInterval: 12,
    maxSquadSize: 9,
    vaultFocusWeight: 60,
    daemonAggression: 70,
    abilityAggression: 80,
    preferredOperatives: ['ENFORCER', 'RIGGER', 'NETRUNNER', 'ENFORCER', 'GHOST'],
    preferredUpgrades: ['FIREWALL', 'HONEYPOT', 'IDS', 'FAB'],
    preferredDaemons: ['DDOS', 'RANSOMWARE', 'TROJAN'],
  },
};

function getAiRng(state: SimState, playerId: PlayerId, salt: number): number {
  let h = FNV_OFFSET_BASIS;
  h = hashInt(h, state.seed);
  h = hashInt(h, state.tick);
  h = hashInt(h, playerId);
  h = hashInt(h, salt);
  return mulberry32Step(h).value;
}

function getNodeById(state: SimState, id: number): MapNode | undefined {
  for (let i = 0; i < state.nodes.length; i++) {
    if (state.nodes[i].id === id) return state.nodes[i];
  }
  return undefined;
}

function chooseOperativeToTrain(
  teamOps: readonly Operative[],
  profile: PersonalityProfile,
  rngVal: number
): OperativeType {
  let netrunners = 0;
  let enforcers = 0;
  let riggers = 0;
  let ghosts = 0;

  for (let i = 0; i < teamOps.length; i++) {
    switch (teamOps[i].type) {
      case 'NETRUNNER':
        netrunners++;
        break;
      case 'ENFORCER':
        enforcers++;
        break;
      case 'RIGGER':
        riggers++;
        break;
      case 'GHOST':
        ghosts++;
        break;
    }
  }

  // Always maintain at least 1 Netrunner and 1 Enforcer for Vault & frontline presence
  if (netrunners === 0) return 'NETRUNNER';
  if (enforcers === 0) return 'ENFORCER';
  if (riggers === 0 && teamOps.length >= 3) return 'RIGGER';
  if (ghosts === 0 && teamOps.length >= 4) return 'GHOST';

  const idx = rngVal % profile.preferredOperatives.length;
  return profile.preferredOperatives[idx];
}

function decideRecruitment(
  state: SimState,
  player: PlayerState,
  teamId: TeamId,
  teamOps: readonly Operative[],
  profile: PersonalityProfile,
  rngVal: number
): GameCommand | null {
  const cap = Math.min(MAX_OPERATIVES_PER_TEAM, profile.maxSquadSize);
  if (teamOps.length >= cap) return null;

  const opType = chooseOperativeToTrain(teamOps, profile, rngVal);
  const cost = OPERATIVE_STATS[opType].cpuCost;
  if (player.cpu < cost) return null;

  // Prefer forward FAB node if available and healthy
  let spawnNode: MapNode | undefined;
  const vault = state.nodes.find((n) => n.type === 'AIRGAP_VAULT');
  let bestDistSq = Number.MAX_SAFE_INTEGER;

  for (let i = 0; i < state.nodes.length; i++) {
    const n = state.nodes[i];
    if (
      n.teamId !== teamId ||
      n.hp <= 0 ||
      n.ransomwareTicks > 0 ||
      (n.type !== 'ROOT_CORE' && n.upgrade !== 'FAB')
    ) {
      continue;
    }
    const dSq = vault ? distSqFixed(n.x, n.y, vault.x, vault.y) : 0;
    if (!spawnNode || dSq < bestDistSq || (dSq === bestDistSq && n.id < spawnNode.id)) {
      bestDistSq = dSq;
      spawnNode = n;
    }
  }

  if (!spawnNode) return null;

  return {
    type: 'TRAIN_OPERATIVE',
    playerId: player.playerId,
    operativeType: opType,
    spawnNodeId: spawnNode.id,
  };
}

function decideNodeUpgrade(
  state: SimState,
  player: PlayerState,
  teamId: TeamId,
  profile: PersonalityProfile
): GameCommand | null {
  // Keep a small CPU buffer for operatives/daemons
  if (player.cpu < 110) return null;

  // Count existing upgrades so we diversify
  const existingCounts: Record<Exclude<NodeUpgrade, 'NONE'>, number> = {
    FIREWALL: 0,
    IDS: 0,
    HONEYPOT: 0,
    FAB: 0,
  };
  const unupgradedServers: MapNode[] = [];

  for (let i = 0; i < state.nodes.length; i++) {
    const n = state.nodes[i];
    if (n.teamId !== teamId || n.hp <= 0 || n.type !== 'SERVER') continue;
    if (n.upgrade === 'NONE') {
      unupgradedServers.push(n);
    } else {
      existingCounts[n.upgrade]++;
    }
  }

  if (unupgradedServers.length === 0) return null;

  // Pick the first preferred upgrade we don't yet have, or cycle
  let chosenUpgrade = profile.preferredUpgrades[0];
  for (let i = 0; i < profile.preferredUpgrades.length; i++) {
    const u = profile.preferredUpgrades[i];
    if (existingCounts[u] === 0) {
      chosenUpgrade = u;
      break;
    }
  }

  if (player.cpu < UPGRADE_COSTS[chosenUpgrade]) return null;

  // Pick the server closest to the center/frontline
  const vault = state.nodes.find((n) => n.type === 'AIRGAP_VAULT');
  let bestServer = unupgradedServers[0];
  let bestDistSq = vault ? distSqFixed(bestServer.x, bestServer.y, vault.x, vault.y) : 0;
  for (let i = 1; i < unupgradedServers.length; i++) {
    const s = unupgradedServers[i];
    const dSq = vault ? distSqFixed(s.x, s.y, vault.x, vault.y) : 0;
    if (dSq < bestDistSq || (dSq === bestDistSq && s.id < bestServer.id)) {
      bestDistSq = dSq;
      bestServer = s;
    }
  }

  return {
    type: 'UPGRADE_NODE',
    playerId: player.playerId,
    nodeId: bestServer.id,
    upgrade: chosenUpgrade,
  };
}

function decideDaemonLaunch(
  state: SimState,
  player: PlayerState,
  teamId: TeamId,
  profile: PersonalityProfile,
  rngVal: number
): GameCommand | null {
  // 1. Highest priority: PATCHER to cleanse Ransomware or repair critical friendly node
  const patcherBp = DAEMON_STATS.PATCHER;
  if (
    player.cpu >= patcherBp.cpuCost &&
    player.usedBandwidth + patcherBp.bwCost <= player.bandwidth
  ) {
    for (let i = 0; i < state.nodes.length; i++) {
      const target = state.nodes[i];
      if (target.teamId !== teamId || target.hp <= 0) continue;
      const needsPatch =
        target.ransomwareTicks > 0 ||
        target.firewall < Math.trunc(target.maxFirewall / 2) ||
        target.hp < Math.trunc((target.maxHp * 2) / 3);
      if (!needsPatch) continue;

      for (let j = 0; j < state.nodes.length; j++) {
        const src = state.nodes[j];
        if (
          src.teamId !== teamId ||
          src.hp <= 0 ||
          src.ransomwareTicks > 0 ||
          src.stunTicks > 0
        ) {
          continue;
        }
        if (src.conduits.includes(target.id)) {
          return {
            type: 'LAUNCH_DAEMON',
            playerId: player.playerId,
            daemonType: 'PATCHER',
            sourceNodeId: src.id,
            targetNodeId: target.id,
          };
        }
      }
    }
  }

  // 2. Offensive conduit Daemon based on personality aggression
  if (rngVal % 100 >= profile.daemonAggression) return null;

  let bestSrc: MapNode | null = null;
  let bestTarget: MapNode | null = null;
  let bestScore = -1;

  for (let i = 0; i < state.nodes.length; i++) {
    const src = state.nodes[i];
    if (
      src.teamId !== teamId ||
      src.hp <= 0 ||
      src.ransomwareTicks > 0 ||
      src.stunTicks > 0
    ) {
      continue;
    }
    for (let c = 0; c < src.conduits.length; c++) {
      const target = getNodeById(state, src.conduits[c]);
      if (!target || target.hp <= 0 || target.teamId === teamId) continue;
      if (target.type === 'AIRGAP_VAULT') continue;
      if (target.isolatedTicks > 20) continue;

      let score = 20;
      if (target.type === 'ROOT_CORE') score += 100;
      else if (target.type === 'TURRET') score += 60;
      else if (target.type === 'GATE') score += 50;
      else if (target.type === 'SERVER') score += target.teamId >= 0 ? 45 : 30;
      if (target.firewall < 100) score += 20;
      if (state.meltdownActive) score += 25;

      if (
        score > bestScore ||
        (score === bestScore && bestTarget && target.id < bestTarget.id)
      ) {
        bestScore = score;
        bestSrc = src;
        bestTarget = target;
      }
    }
  }

  if (!bestSrc || !bestTarget) return null;

  // Pick Daemon type smartly for target state
  let daemonType: DaemonType =
    profile.preferredDaemons[rngVal % profile.preferredDaemons.length];
  if (bestTarget.firewall > 150) {
    daemonType = 'DDOS';
  } else if (
    bestTarget.teamId >= 0 &&
    bestTarget.ransomwareTicks === 0 &&
    (bestTarget.type === 'TURRET' || bestTarget.type === 'SERVER')
  ) {
    daemonType = (rngVal & 1) === 0 ? 'RANSOMWARE' : 'TROJAN';
  }

  const bp = DAEMON_STATS[daemonType];
  if (player.cpu < bp.cpuCost || player.usedBandwidth + bp.bwCost > player.bandwidth) {
    return null;
  }

  return {
    type: 'LAUNCH_DAEMON',
    playerId: player.playerId,
    daemonType,
    sourceNodeId: bestSrc.id,
    targetNodeId: bestTarget.id,
  };
}

function decideCyberDeckAbility(
  state: SimState,
  player: PlayerState,
  teamId: TeamId,
  profile: PersonalityProfile,
  rngVal: number
): GameCommand | null {
  if (rngVal % 100 >= profile.abilityAggression) return null;

  // 1. ZERO_DAY_HIJACK on an actively contested enemy Turret or Gate (after 6s opening grace)
  const hijackBp = ABILITY_STATS.ZERO_DAY_HIJACK;
  if (
    state.tick >= 120 &&
    player.abilityCooldowns.ZERO_DAY_HIJACK === 0 &&
    player.cpu >= hijackBp.cpuCost &&
    player.zeroDay >= hijackBp.zeroDayCost
  ) {
    let bestTurret: MapNode | null = null;
    for (let i = 0; i < state.nodes.length; i++) {
      const n = state.nodes[i];
      if (
        (n.type !== 'TURRET' && n.type !== 'GATE') ||
        n.teamId === teamId ||
        n.teamId === -1 ||
        n.hp <= 0 ||
        n.isolatedTicks > 0
      ) {
        continue;
      }

      // Only hijack when operatives are actively fighting near this turret/gate lane
      const engageRadius = n.attackRange + 5 * SCALE;
      const engageRadiusSq = engageRadius * engageRadius;
      let hasNearbyCombat = false;
      for (let j = 0; j < state.operatives.length; j++) {
        const op = state.operatives[j];
        if (op.hp <= 0) continue;
        if (op.teamId !== teamId && !isOperativeVisibleToTeam(state, op, teamId)) continue;
        if (distSqFixed(n.x, n.y, op.x, op.y) <= engageRadiusSq) {
          hasNearbyCombat = true;
          break;
        }
      }
      if (!hasNearbyCombat) continue;

      if (
        !bestTurret ||
        (n.type === 'TURRET' && bestTurret.type !== 'TURRET') ||
        (n.type === bestTurret.type && n.id < bestTurret.id)
      ) {
        bestTurret = n;
      }
    }
    if (bestTurret) {
      return {
        type: 'USE_ABILITY',
        playerId: player.playerId,
        ability: 'ZERO_DAY_HIJACK',
        targetX: bestTurret.x,
        targetY: bestTurret.y,
        targetNodeId: bestTurret.id,
      };
    }
  }

  // 2. EMP_OVERLOAD on an enemy Turret or enemy squad cluster near the Vault
  const empBp = ABILITY_STATS.EMP_OVERLOAD;
  if (player.abilityCooldowns.EMP_OVERLOAD === 0 && player.cpu >= empBp.cpuCost) {
    const rSq = empBp.radius * empBp.radius;
    let bestX = 0;
    let bestY = 0;
    let bestCount = 0;

    for (let i = 0; i < state.operatives.length; i++) {
      const op = state.operatives[i];
      if (op.teamId === teamId || op.hp <= 0) continue;
      if (!isOperativeVisibleToTeam(state, op, teamId)) continue;
      let count = 0;
      for (let j = 0; j < state.operatives.length; j++) {
        const other = state.operatives[j];
        if (other.teamId === teamId || other.hp <= 0) continue;
        if (!isOperativeVisibleToTeam(state, other, teamId)) continue;
        if (distSqFixed(op.x, op.y, other.x, other.y) <= rSq) count++;
      }
      if (count > bestCount) {
        bestCount = count;
        bestX = op.x;
        bestY = op.y;
      }
    }

    if (bestCount >= 2) {
      return {
        type: 'USE_ABILITY',
        playerId: player.playerId,
        ability: 'EMP_OVERLOAD',
        targetX: bestX,
        targetY: bestY,
      };
    }
  }

  // 3. AIR_GAP_ISOLATE on a friendly node with hostile daemons inbound
  const isoBp = ABILITY_STATS.AIR_GAP_ISOLATE;
  if (player.abilityCooldowns.AIR_GAP_ISOLATE === 0 && player.cpu >= isoBp.cpuCost) {
    for (let i = 0; i < state.daemons.length; i++) {
      const d = state.daemons[i];
      if (d.teamId === teamId || d.trappedTicks > 0) continue;
      const target = getNodeById(state, d.targetNodeId);
      if (target && target.teamId === teamId && target.isolatedTicks === 0) {
        return {
          type: 'USE_ABILITY',
          playerId: player.playerId,
          ability: 'AIR_GAP_ISOLATE',
          targetX: target.x,
          targetY: target.y,
          targetNodeId: target.id,
        };
      }
    }
  }

  // 4. PACKET_SNIFFER over the central Vault when pushing or defending
  const sniffBp = ABILITY_STATS.PACKET_SNIFFER;
  if (
    player.abilityCooldowns.PACKET_SNIFFER === 0 &&
    player.cpu >= sniffBp.cpuCost + 60 &&
    player.snifferTicks === 0
  ) {
    const vault = state.nodes.find((n) => n.type === 'AIRGAP_VAULT');
    if (vault) {
      return {
        type: 'USE_ABILITY',
        playerId: player.playerId,
        ability: 'PACKET_SNIFFER',
        targetX: vault.x,
        targetY: vault.y,
      };
    }
  }

  return null;
}

function decideMeatspaceOrders(
  state: SimState,
  player: PlayerState,
  teamId: TeamId,
  teamOps: readonly Operative[],
  profile: PersonalityProfile
): GameCommand[] {
  if (teamOps.length === 0) return [];

  const commands: GameCommand[] = [];
  const vault = state.nodes.find((n) => n.type === 'AIRGAP_VAULT');
  const enemyCore = state.nodes.find((n) => n.type === 'ROOT_CORE' && n.teamId !== teamId);
  const myCore = state.nodes.find((n) => n.type === 'ROOT_CORE' && n.teamId === teamId);

  // Check if our Root Core is under immediate attack
  let coreThreat: Operative | null = null;
  if (myCore) {
    const threatRadiusSq = 12 * SCALE * (12 * SCALE);
    for (let i = 0; i < state.operatives.length; i++) {
      const e = state.operatives[i];
      if (e.teamId === teamId || e.hp <= 0) continue;
      if (!isOperativeVisibleToTeam(state, e, teamId)) continue;
      if (distSqFixed(myCore.x, myCore.y, e.x, e.y) <= threatRadiusSq) {
        coreThreat = e;
        break;
      }
    }
  }

  // Find nearest neutral server or exposed enemy node
  let neutralServer: MapNode | null = null;
  let bestNeutralDist = Number.MAX_SAFE_INTEGER;
  let forwardEnemyNode: MapNode | null = null;
  let bestEnemyNodeDist = Number.MAX_SAFE_INTEGER;

  for (let i = 0; i < state.nodes.length; i++) {
    const n = state.nodes[i];
    if (n.hp <= 0 || n.type === 'AIRGAP_VAULT') continue;
    const refX = myCore ? myCore.x : 32 * SCALE;
    const refY = myCore ? myCore.y : 20 * SCALE;
    const dSq = distSqFixed(refX, refY, n.x, n.y);
    if (n.teamId === -1 && n.type === 'SERVER') {
      if (
        !neutralServer ||
        dSq < bestNeutralDist ||
        (dSq === bestNeutralDist && n.id < neutralServer.id)
      ) {
        bestNeutralDist = dSq;
        neutralServer = n;
      }
    } else if (n.teamId !== teamId && n.teamId !== -1) {
      if (
        !forwardEnemyNode ||
        dSq < bestEnemyNodeDist ||
        (dSq === bestEnemyNodeDist && n.id < forwardEnemyNode.id)
      ) {
        bestEnemyNodeDist = dSq;
        forwardEnemyNode = n;
      }
    }
  }

  // Find damaged or ransomware-locked friendly node for Rigger
  let repairNode: MapNode | null = null;
  for (let i = 0; i < state.nodes.length; i++) {
    const n = state.nodes[i];
    if (n.teamId !== teamId || n.hp <= 0) continue;
    if (n.ransomwareTicks > 0 || n.hp < Math.trunc((n.maxHp * 3) / 4)) {
      repairNode = n;
      break;
    }
  }

  const vaultIds: number[] = [];
  const assaultIds: number[] = [];
  const defendIds: number[] = [];
  const riggerIds: number[] = [];
  const capNeutralIds: number[] = [];

  const enemyVaultExfil = Object.entries(state.vaultExfil).reduce((maxVal, [tStr, val]) => {
    const t = Number(tStr);
    return t !== teamId && val > maxVal ? val : maxVal;
  }, 0);
  const mustContestVault = enemyVaultExfil > 25000 || state.meltdownActive;

  for (let i = 0; i < teamOps.length; i++) {
    const op = teamOps[i];
    // Don't thrash operatives already moving with an active path unless defending Core
    if (coreThreat && (op.type === 'ENFORCER' || op.type === 'GHOST')) {
      defendIds.push(op.id);
      continue;
    }

    if (op.type === 'RIGGER' && repairNode) {
      if (distSqFixed(op.x, op.y, repairNode.x, repairNode.y) > 2500 * 2500) {
        riggerIds.push(op.id);
      }
      continue;
    }

    if (op.type === 'NETRUNNER') {
      // Netrunners prioritize the Air-Gapped Vault (2x exfil speed) or neutral servers
      if (vault && (mustContestVault || neutralServer === null || (op.id & 1) === 0)) {
        if (distSqFixed(op.x, op.y, vault.x, vault.y) > 2500 * 2500) {
          vaultIds.push(op.id);
        }
      } else if (neutralServer) {
        capNeutralIds.push(op.id);
      }
      continue;
    }

    if (op.type === 'GHOST') {
      // Ghosts flank enemy nodes / Root Core aggressively
      if (enemyCore) {
        assaultIds.push(op.id);
      } else if (vault) {
        vaultIds.push(op.id);
      }
      continue;
    }

    // ENFORCER & remaining RIGGER: split between Vault escort and lane assault
    const pushThreshold = state.meltdownActive ? 2 : 3;
    const isAggroSlot = (op.id % 100) >= profile.vaultFocusWeight || (op.id & 1) === 1;
    if (teamOps.length >= pushThreshold && isAggroSlot) {
      assaultIds.push(op.id);
    } else if (vault) {
      if (distSqFixed(op.x, op.y, vault.x, vault.y) > 3000 * 3000) {
        vaultIds.push(op.id);
      }
    }
  }

  if (coreThreat && defendIds.length > 0) {
    commands.push({
      type: 'ATTACK_TARGET',
      playerId: player.playerId,
      operativeIds: defendIds,
      targetId: coreThreat.id,
      targetKind: 'OPERATIVE',
    });
  }

  if (vault && vaultIds.length > 0) {
    commands.push({
      type: 'MOVE_OPERATIVES',
      playerId: player.playerId,
      operativeIds: vaultIds,
      targetX: vault.x,
      targetY: vault.y,
    });
  }

  if (repairNode && riggerIds.length > 0) {
    commands.push({
      type: 'MOVE_OPERATIVES',
      playerId: player.playerId,
      operativeIds: riggerIds,
      targetX: repairNode.x,
      targetY: repairNode.y,
    });
  }

  if (neutralServer && capNeutralIds.length > 0) {
    commands.push({
      type: 'MOVE_OPERATIVES',
      playerId: player.playerId,
      operativeIds: capNeutralIds,
      targetX: neutralServer.x,
      targetY: neutralServer.y,
    });
  }

  const assaultTarget =
    state.meltdownActive && enemyCore ? enemyCore : forwardEnemyNode ?? enemyCore;
  if (assaultTarget && assaultIds.length > 0) {
    commands.push({
      type: 'ATTACK_TARGET',
      playerId: player.playerId,
      operativeIds: assaultIds,
      targetId: assaultTarget.id,
      targetKind: 'NODE',
    });
  }

  return commands;
}

/**
 * Pure deterministic tactical decision function for one AI-controlled player slot.
 */
export function decideCommands(
  state: SimState,
  teamId: TeamId,
  playerId: PlayerId,
  personality: AiPersonality
): GameCommand[] {
  if (state.winnerTeamId !== null) return [];

  const profile = PROFILES[personality];
  if (state.tick % profile.decisionInterval !== 0) {
    return [];
  }

  const player = state.players.find(
    (p) => p.playerId === playerId && p.teamId === teamId
  );
  if (!player) return [];

  const commands: GameCommand[] = [];
  const teamOps = state.operatives.filter((o) => o.teamId === teamId && o.hp > 0);
  const rng1 = getAiRng(state, playerId, 1);
  const rng2 = getAiRng(state, playerId, 2);
  const rng3 = getAiRng(state, playerId, 3);

  // 1. Cyber-Deck Abilities (highest tactical leverage)
  const abilityCmd = decideCyberDeckAbility(state, player, teamId, profile, rng3);
  if (abilityCmd) commands.push(abilityCmd);

  // 2. Recruitment
  const trainCmd = decideRecruitment(state, player, teamId, teamOps, profile, rng1);
  if (trainCmd) commands.push(trainCmd);

  // 3. Node Specialization Upgrades
  const upgradeCmd = decideNodeUpgrade(state, player, teamId, profile);
  if (upgradeCmd) commands.push(upgradeCmd);

  // 4. Cyberspace Conduit Daemons
  const daemonCmd = decideDaemonLaunch(state, player, teamId, profile, rng2);
  if (daemonCmd) commands.push(daemonCmd);

  // 5. Meatspace Squad Orders
  const moveOrders = decideMeatspaceOrders(state, player, teamId, teamOps, profile);
  for (let i = 0; i < moveOrders.length; i++) {
    commands.push(moveOrders[i]);
  }

  return commands;
}

/**
 * Stateful convenience wrapper around `decideCommands` for game sessions & SIM-LAB.
 */
export class TacticalAI {
  readonly teamId: TeamId;
  readonly playerId: PlayerId;
  personality: AiPersonality;

  constructor(teamId: TeamId, playerId: PlayerId, personality: AiPersonality) {
    this.teamId = teamId;
    this.playerId = playerId;
    this.personality = personality;
  }

  decide(state: SimState): GameCommand[] {
    return decideCommands(state, this.teamId, this.playerId, this.personality);
  }
}

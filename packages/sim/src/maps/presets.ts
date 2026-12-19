/**
 * 3 Symmetric Balanced 64x40 Cyberpunk Corporate Arenas for ZERO DAY BREACH:
 * 1. NEO_SHIBUYA_ROOFTOP
 * 2. BLACKWALL_DATACENTER
 * 3. AIR_GAP_CITADEL
 *
 * Invariants:
 * - Grid size is strictly 64 x 40 integer tiles.
 * - Point-symmetric layout for Team 0 (left) vs Team 1 (right).
 * - Central AIRGAP_VAULT strictly has zero fiber conduits (physical jack-in only!).
 * - All node tiles are guaranteed walkable and mutually reachable.
 */

import { SCALE, tileToFixed } from '../math/fixed.js';
import {
  BuildingFootprint,
  MapId,
  MapNode,
  NodeType,
  TILE_BLOCKED,
  TILE_WALKABLE,
  TeamId,
} from '../types.js';

export const GRID_WIDTH = 64;
export const GRID_HEIGHT = 40;

export interface MapPresetDefinition {
  id: MapId;
  name: string;
  description: string;
  gridWidth: number;
  gridHeight: number;
  grid: Uint8Array;
  buildings: BuildingFootprint[];
  nodes: MapNode[];
}

interface NodeBlueprint {
  id: number;
  name: string;
  type: NodeType;
  tileX: number;
  tileY: number;
  teamId: TeamId;
  conduits: number[];
}

interface BuildingSpec {
  tileX: number;
  tileY: number;
  width: number;
  height: number;
  elevation: number;
  style: BuildingFootprint['style'];
}

function createNodeFromBlueprint(bp: NodeBlueprint): MapNode {
  let maxHp = 400;
  let maxFirewall = 200;
  let visionRange = 8 * SCALE;
  let attackRange = 0;
  let attackDamage = 0;
  let attackInterval = 14;

  switch (bp.type) {
    case 'ROOT_CORE':
      maxHp = 1500;
      maxFirewall = 600;
      visionRange = 11 * SCALE;
      break;
    case 'SERVER':
      maxHp = 450;
      maxFirewall = 250;
      visionRange = 8 * SCALE;
      break;
    case 'TURRET':
      maxHp = 380;
      maxFirewall = 220;
      visionRange = 9 * SCALE;
      attackRange = 7 * SCALE;
      attackDamage = 18;
      attackInterval = 12;
      break;
    case 'GATE':
      maxHp = 520;
      maxFirewall = 300;
      visionRange = 7 * SCALE;
      attackRange = 4 * SCALE;
      attackDamage = 10;
      attackInterval = 18;
      break;
    case 'AIRGAP_VAULT':
      maxHp = 9999;
      maxFirewall = 0;
      visionRange = 6 * SCALE;
      break;
  }

  const ownerId = bp.teamId >= 0 ? bp.teamId : -1;

  return {
    id: bp.id,
    name: bp.name,
    type: bp.type,
    tileX: bp.tileX,
    tileY: bp.tileY,
    x: tileToFixed(bp.tileX),
    y: tileToFixed(bp.tileY),
    ownerId,
    teamId: bp.teamId,
    originalOwnerId: ownerId,
    originalTeamId: bp.teamId,
    hp: maxHp,
    maxHp,
    firewall: bp.teamId >= 0 ? maxFirewall : Math.trunc(maxFirewall / 2),
    maxFirewall,
    upgrade: 'NONE',
    visionRange,
    attackRange,
    attackDamage,
    attackCooldown: 0,
    attackInterval,
    ransomwareTicks: 0,
    isolatedTicks: 0,
    stunTicks: 0,
    hijackTicks: 0,
    captureProgress: bp.teamId >= 0 ? 1000 : 0,
    capturingTeamId: bp.teamId,
    honeypotTrappedCount: 0,
    // Enforce invariant: AIRGAP_VAULT has zero fiber conduits
    conduits: bp.type === 'AIRGAP_VAULT' ? [] : [...bp.conduits],
  };
}

function buildArena(
  id: MapId,
  name: string,
  description: string,
  buildingSpecs: BuildingSpec[],
  nodeBlueprints: NodeBlueprint[]
): MapPresetDefinition {
  const grid = new Uint8Array(GRID_WIDTH * GRID_HEIGHT);
  grid.fill(TILE_WALKABLE);

  const buildings: BuildingFootprint[] = [];
  for (let i = 0; i < buildingSpecs.length; i++) {
    const b = buildingSpecs[i];
    buildings.push({
      id: i + 1,
      tileX: b.tileX,
      tileY: b.tileY,
      width: b.width,
      height: b.height,
      elevation: b.elevation,
      style: b.style,
    });
    for (let dy = 0; dy < b.height; dy++) {
      for (let dx = 0; dx < b.width; dx++) {
        const tx = b.tileX + dx;
        const ty = b.tileY + dy;
        if (tx >= 0 && tx < GRID_WIDTH && ty >= 0 && ty < GRID_HEIGHT) {
          grid[ty * GRID_WIDTH + tx] = TILE_BLOCKED;
        }
      }
    }
  }

  const nodes = nodeBlueprints.map(createNodeFromBlueprint);

  // Guarantee node tiles and a 1-tile clearance around Root Cores & Vault are walkable
  for (const node of nodes) {
    grid[node.tileY * GRID_WIDTH + node.tileX] = TILE_WALKABLE;
    if (node.type === 'ROOT_CORE' || node.type === 'AIRGAP_VAULT') {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const tx = node.tileX + dx;
          const ty = node.tileY + dy;
          if (tx >= 0 && tx < GRID_WIDTH && ty >= 0 && ty < GRID_HEIGHT) {
            grid[ty * GRID_WIDTH + tx] = TILE_WALKABLE;
          }
        }
      }
    }
  }

  return {
    id,
    name,
    description,
    gridWidth: GRID_WIDTH,
    gridHeight: GRID_HEIGHT,
    grid,
    buildings,
    nodes,
  };
}

function mirrorBuildings(leftHalf: BuildingSpec[]): BuildingSpec[] {
  const all: BuildingSpec[] = [...leftHalf];
  for (const b of leftHalf) {
    const mx = GRID_WIDTH - b.tileX - b.width;
    const my = GRID_HEIGHT - b.tileY - b.height;
    if (mx === b.tileX && my === b.tileY) continue;
    all.push({
      tileX: mx,
      tileY: my,
      width: b.width,
      height: b.height,
      elevation: b.elevation,
      style: b.style,
    });
  }
  return all;
}

function buildNeoShibuyaRooftop(): MapPresetDefinition {
  const buildings = mirrorBuildings([
    // Outer skyline towers framing the rooftop
    { tileX: 2, tileY: 2, width: 6, height: 4, elevation: 5, style: 'TOWER' },
    { tileX: 2, tileY: 34, width: 6, height: 4, elevation: 4, style: 'TOWER' },
    // Mid-lane corporate server blocks creating 3 clear street lanes
    { tileX: 13, tileY: 8, width: 5, height: 5, elevation: 3, style: 'SERVER_BLOCK' },
    { tileX: 13, tileY: 27, width: 5, height: 5, elevation: 3, style: 'SERVER_BLOCK' },
    // Central plaza cover walls around the Air-Gapped Vault
    { tileX: 24, tileY: 13, width: 4, height: 3, elevation: 2, style: 'PLAZA_WALL' },
    { tileX: 24, tileY: 24, width: 4, height: 3, elevation: 2, style: 'PLAZA_WALL' },
    { tileX: 27, tileY: 4, width: 4, height: 3, elevation: 4, style: 'BILLBOARD' },
  ]);

  // Node IDs:
  // 1: Team 0 Root Core, 2: Team 1 Root Core
  // 3..6: Team 0 home/forward nodes (Server N, Server S, Turret, Gate)
  // 7..10: Team 1 mirror nodes
  // 11..12: Neutral contested flank Servers (North & South)
  // 13: Central Air-Gapped Vault (conduits: [])
  const nodes: NodeBlueprint[] = [
    { id: 1, name: 'CYAN ROOT CORE', type: 'ROOT_CORE', tileX: 6, tileY: 20, teamId: 0, conduits: [3, 4, 5] },
    { id: 2, name: 'MAGENTA ROOT CORE', type: 'ROOT_CORE', tileX: 57, tileY: 19, teamId: 1, conduits: [7, 8, 9] },

    { id: 3, name: 'SHIBUYA-N1', type: 'SERVER', tileX: 16, tileY: 5, teamId: 0, conduits: [1, 5, 11] },
    { id: 4, name: 'SHIBUYA-S1', type: 'SERVER', tileX: 16, tileY: 34, teamId: 0, conduits: [1, 5, 12] },
    { id: 5, name: 'WEST TURRET', type: 'TURRET', tileX: 19, tileY: 20, teamId: 0, conduits: [1, 3, 4, 6] },
    { id: 6, name: 'WEST LASER GATE', type: 'GATE', tileX: 23, tileY: 20, teamId: 0, conduits: [5, 11, 12, 10] },

    { id: 7, name: 'SHIBUYA-S2', type: 'SERVER', tileX: 47, tileY: 34, teamId: 1, conduits: [2, 9, 12] },
    { id: 8, name: 'SHIBUYA-N2', type: 'SERVER', tileX: 47, tileY: 5, teamId: 1, conduits: [2, 9, 11] },
    { id: 9, name: 'EAST TURRET', type: 'TURRET', tileX: 44, tileY: 19, teamId: 1, conduits: [2, 7, 8, 10] },
    { id: 10, name: 'EAST LASER GATE', type: 'GATE', tileX: 40, tileY: 19, teamId: 1, conduits: [9, 11, 12, 6] },

    { id: 11, name: 'SKYLINE RELAY N', type: 'SERVER', tileX: 32, tileY: 10, teamId: -1, conduits: [3, 6, 8, 10] },
    { id: 12, name: 'SKYLINE RELAY S', type: 'SERVER', tileX: 31, tileY: 29, teamId: -1, conduits: [4, 6, 7, 10] },

    { id: 13, name: 'AIR-GAPPED VAULT', type: 'AIRGAP_VAULT', tileX: 32, tileY: 20, teamId: -1, conduits: [] },
  ];

  return buildArena(
    'NEO_SHIBUYA_ROOFTOP',
    'NEO-SHIBUYA ROOFTOP',
    'Rain-slicked three-lane corporate helipad with twin laser gates and an exposed central Vault.',
    buildings,
    nodes
  );
}

function buildBlackwallDatacenter(): MapPresetDefinition {
  const buildings = mirrorBuildings([
    // Dense server rack aisles
    { tileX: 11, tileY: 4, width: 3, height: 10, elevation: 4, style: 'SERVER_BLOCK' },
    { tileX: 11, tileY: 26, width: 3, height: 10, elevation: 4, style: 'SERVER_BLOCK' },
    { tileX: 20, tileY: 10, width: 4, height: 6, elevation: 3, style: 'SERVER_BLOCK' },
    { tileX: 20, tileY: 24, width: 4, height: 6, elevation: 3, style: 'SERVER_BLOCK' },
    { tileX: 28, tileY: 2, width: 3, height: 5, elevation: 5, style: 'TOWER' },
  ]);

  const nodes: NodeBlueprint[] = [
    { id: 1, name: 'BLACKWALL CORE A', type: 'ROOT_CORE', tileX: 5, tileY: 20, teamId: 0, conduits: [3, 4, 5] },
    { id: 2, name: 'BLACKWALL CORE B', type: 'ROOT_CORE', tileX: 58, tileY: 19, teamId: 1, conduits: [7, 8, 9] },

    { id: 3, name: 'RACK-ALPHA N', type: 'SERVER', tileX: 17, tileY: 6, teamId: 0, conduits: [1, 5, 11] },
    { id: 4, name: 'RACK-ALPHA S', type: 'SERVER', tileX: 17, tileY: 33, teamId: 0, conduits: [1, 5, 12] },
    { id: 5, name: 'AISLE TURRET W', type: 'TURRET', tileX: 17, tileY: 20, teamId: 0, conduits: [1, 3, 4, 6] },
    { id: 6, name: 'BULKHEAD GATE W', type: 'GATE', tileX: 26, tileY: 20, teamId: 0, conduits: [5, 11, 12, 10] },

    { id: 7, name: 'RACK-OMEGA S', type: 'SERVER', tileX: 46, tileY: 33, teamId: 1, conduits: [2, 9, 12] },
    { id: 8, name: 'RACK-OMEGA N', type: 'SERVER', tileX: 46, tileY: 6, teamId: 1, conduits: [2, 9, 11] },
    { id: 9, name: 'AISLE TURRET E', type: 'TURRET', tileX: 46, tileY: 19, teamId: 1, conduits: [2, 7, 8, 10] },
    { id: 10, name: 'BULKHEAD GATE E', type: 'GATE', tileX: 37, tileY: 19, teamId: 1, conduits: [9, 11, 12, 6] },

    { id: 11, name: 'MAINFRAME BUS N', type: 'SERVER', tileX: 32, tileY: 11, teamId: -1, conduits: [3, 6, 8, 10] },
    { id: 12, name: 'MAINFRAME BUS S', type: 'SERVER', tileX: 31, tileY: 28, teamId: -1, conduits: [4, 6, 7, 10] },

    { id: 13, name: 'COLD-STORAGE VAULT', type: 'AIRGAP_VAULT', tileX: 32, tileY: 20, teamId: -1, conduits: [] },
  ];

  return buildArena(
    'BLACKWALL_DATACENTER',
    'BLACKWALL DATACENTER',
    'High-density server rack corridors rewarding Ghost flanks, IDS scanners, and conduit Daemon rushes.',
    buildings,
    nodes
  );
}

function buildAirGapCitadel(): MapPresetDefinition {
  const buildings = mirrorBuildings([
    // Stepped fortress walls enclosing the central citadel
    { tileX: 12, tileY: 12, width: 3, height: 5, elevation: 4, style: 'PLAZA_WALL' },
    { tileX: 12, tileY: 23, width: 3, height: 5, elevation: 4, style: 'PLAZA_WALL' },
    { tileX: 22, tileY: 6, width: 6, height: 3, elevation: 3, style: 'PLAZA_WALL' },
    { tileX: 22, tileY: 31, width: 6, height: 3, elevation: 3, style: 'PLAZA_WALL' },
    { tileX: 25, tileY: 14, width: 3, height: 3, elevation: 5, style: 'TOWER' },
    { tileX: 25, tileY: 23, width: 3, height: 3, elevation: 5, style: 'TOWER' },
  ]);

  const nodes: NodeBlueprint[] = [
    { id: 1, name: 'CITADEL CORE A', type: 'ROOT_CORE', tileX: 6, tileY: 20, teamId: 0, conduits: [3, 4, 5] },
    { id: 2, name: 'CITADEL CORE B', type: 'ROOT_CORE', tileX: 57, tileY: 19, teamId: 1, conduits: [7, 8, 9] },

    { id: 3, name: 'BASTION SERVER N', type: 'SERVER', tileX: 18, tileY: 4, teamId: 0, conduits: [1, 5, 11] },
    { id: 4, name: 'BASTION SERVER S', type: 'SERVER', tileX: 18, tileY: 35, teamId: 0, conduits: [1, 5, 12] },
    { id: 5, name: 'CITADEL TURRET W', type: 'TURRET', tileX: 18, tileY: 20, teamId: 0, conduits: [1, 3, 4, 6] },
    { id: 6, name: 'CITADEL GATE W', type: 'GATE', tileX: 23, tileY: 20, teamId: 0, conduits: [5, 11, 12, 10] },

    { id: 7, name: 'BASTION SERVER S2', type: 'SERVER', tileX: 45, tileY: 35, teamId: 1, conduits: [2, 9, 12] },
    { id: 8, name: 'BASTION SERVER N2', type: 'SERVER', tileX: 45, tileY: 4, teamId: 1, conduits: [2, 9, 11] },
    { id: 9, name: 'CITADEL TURRET E', type: 'TURRET', tileX: 45, tileY: 19, teamId: 1, conduits: [2, 7, 8, 10] },
    { id: 10, name: 'CITADEL GATE E', type: 'GATE', tileX: 40, tileY: 19, teamId: 1, conduits: [9, 11, 12, 6] },

    { id: 11, name: 'OUTER RELAY N', type: 'SERVER', tileX: 32, tileY: 11, teamId: -1, conduits: [3, 6, 8, 10] },
    { id: 12, name: 'OUTER RELAY S', type: 'SERVER', tileX: 31, tileY: 28, teamId: -1, conduits: [4, 6, 7, 10] },

    { id: 13, name: 'CITADEL AIR-GAP VAULT', type: 'AIRGAP_VAULT', tileX: 32, tileY: 20, teamId: -1, conduits: [] },
  ];

  return buildArena(
    'AIR_GAP_CITADEL',
    'AIR-GAP CITADEL',
    'Fortified megacorp citadel with stepped bunker walls guarding the central Air-Gapped Vault.',
    buildings,
    nodes
  );
}

export const ALL_MAP_IDS: readonly MapId[] = [
  'NEO_SHIBUYA_ROOFTOP',
  'BLACKWALL_DATACENTER',
  'AIR_GAP_CITADEL',
];

export function createMapPreset(mapId: MapId): MapPresetDefinition {
  switch (mapId) {
    case 'NEO_SHIBUYA_ROOFTOP':
      return buildNeoShibuyaRooftop();
    case 'BLACKWALL_DATACENTER':
      return buildBlackwallDatacenter();
    case 'AIR_GAP_CITADEL':
      return buildAirGapCitadel();
  }
}

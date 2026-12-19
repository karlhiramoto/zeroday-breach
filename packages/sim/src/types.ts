/**
 * Core Simulation Types & Schemas for ZERO DAY BREACH.
 * Designed with indexed playerId and teamId slots (1v1, 2P Co-op, and 4P 2v2/FFA ready).
 */

export type TeamId = number; // -1 = Neutral, 0 = Team A (Cyan), 1 = Team B (Magenta), 2..3 extensible
export type PlayerId = number; // -1 = Neutral/None, 0..3 indexed players

export type OperativeType = 'NETRUNNER' | 'ENFORCER' | 'RIGGER' | 'GHOST';
export type DaemonType = 'DDOS' | 'TROJAN' | 'RANSOMWARE' | 'PATCHER';
export type NodeType = 'ROOT_CORE' | 'SERVER' | 'TURRET' | 'GATE' | 'AIRGAP_VAULT';
export type NodeUpgrade = 'NONE' | 'FIREWALL' | 'IDS' | 'HONEYPOT' | 'FAB';
export type AbilityType =
  | 'EMP_OVERLOAD'
  | 'ZERO_DAY_HIJACK'
  | 'PACKET_SNIFFER'
  | 'AIR_GAP_ISOLATE';

export type MapId =
  | 'NEO_SHIBUYA_ROOFTOP'
  | 'BLACKWALL_DATACENTER'
  | 'AIR_GAP_CITADEL';

export type GameMode = 'SKIRMISH' | 'RED_VS_BLUE' | 'COOP_VS_AI';

export type VictoryReason =
  | 'NONE'
  | 'ROOT_CORE_BREACH'
  | 'VAULT_EXFILTRATION'
  | 'TIME_LIMIT_SCORE'
  | 'SOC_CONTAINMENT';

/** Tile occupancy values for the 64x40 tactical grid. */
export const TILE_WALKABLE = 0;
export const TILE_BLOCKED = 1;

export interface BuildingFootprint {
  id: number;
  tileX: number;
  tileY: number;
  width: number;
  height: number;
  elevation: number; // Visual height tier (1..5) for 3D renderer
  style: 'TOWER' | 'SERVER_BLOCK' | 'PLAZA_WALL' | 'BILLBOARD';
}

export interface Operative {
  id: number;
  type: OperativeType;
  ownerId: PlayerId;
  teamId: TeamId;
  /** Fixed-point coordinates (SCALE = 1000). */
  x: number;
  y: number;
  vx: number;
  vy: number;
  /** Normalized integer facing direction (SCALE = 1000). */
  facingX: number;
  facingY: number;
  hp: number;
  maxHp: number;
  armor: number;
  damage: number;
  range: number; // fixed-point
  speed: number; // fixed-point per tick
  attackCooldown: number;
  attackInterval: number;
  cloaked: boolean;
  cloakRevealTicks: number;
  stunTicks: number;
  /** Movement & targeting */
  targetX: number | null;
  targetY: number | null;
  targetEntityId: number | null;
  targetKind: 'NONE' | 'OPERATIVE' | 'NODE';
  /** Cached A* path as packed tile indices (ty * gridWidth + tx). */
  path: number[];
  pathIndex: number;
  repathCooldown: number;
}

export interface MapNode {
  id: number;
  name: string;
  type: NodeType;
  tileX: number;
  tileY: number;
  /** Fixed-point center coordinates (SCALE = 1000). */
  x: number;
  y: number;
  ownerId: PlayerId;
  teamId: TeamId;
  originalOwnerId: PlayerId;
  originalTeamId: TeamId;
  hp: number;
  maxHp: number;
  firewall: number;
  maxFirewall: number;
  upgrade: NodeUpgrade;
  visionRange: number; // fixed-point
  attackRange: number; // fixed-point (>0 for TURRET)
  attackDamage: number;
  attackCooldown: number;
  attackInterval: number;
  /** Status effects (in ticks) */
  ransomwareTicks: number;
  isolatedTicks: number;
  stunTicks: number;
  hijackTicks: number;
  /** Capture state for neutral/contested nodes (0..1000) */
  captureProgress: number;
  capturingTeamId: TeamId;
  honeypotTrappedCount: number;
  /** Connected node IDs via fiber conduit. AIRGAP_VAULT strictly has []. */
  conduits: number[];
}

export interface DaemonPacket {
  id: number;
  type: DaemonType;
  ownerId: PlayerId;
  teamId: TeamId;
  sourceNodeId: number;
  targetNodeId: number;
  /** 0..1000 progress along conduit */
  progress: number;
  /** Progress units per tick */
  speed: number;
  power: number;
  bwCost: number;
  stealthed: boolean;
  trappedTicks: number;
  /** Fixed-point interpolated world position */
  x: number;
  y: number;
}

export interface PlayerState {
  playerId: PlayerId;
  teamId: TeamId;
  /** Whole integer CPU units */
  cpu: number;
  /** Fractional milli-CPU accumulator [0..999] for deterministic 20 Hz income */
  cpuMilli: number;
  bandwidth: number;
  usedBandwidth: number;
  zeroDay: number;
  abilityCooldowns: Record<AbilityType, number>;
  /** Active Packet Sniffer reveal zone */
  snifferTicks: number;
  snifferX: number;
  snifferY: number;
  snifferRadius: number;
}

export interface TeamStats {
  operativesTrained: number;
  operativesLost: number;
  enemiesEliminated: number;
  daemonsLaunched: number;
  nodesCaptured: number;
  turretsHijacked: number;
  abilitiesUsed: number;
  damageDealt: number;
}

export type GameCommand =
  | {
      type: 'MOVE_OPERATIVES';
      playerId: PlayerId;
      operativeIds: number[];
      targetX: number;
      targetY: number;
      tick?: number;
    }
  | {
      type: 'ATTACK_TARGET';
      playerId: PlayerId;
      operativeIds: number[];
      targetId: number;
      targetKind: 'OPERATIVE' | 'NODE';
      tick?: number;
    }
  | {
      type: 'TRAIN_OPERATIVE';
      playerId: PlayerId;
      operativeType: OperativeType;
      spawnNodeId?: number;
      tick?: number;
    }
  | {
      type: 'LAUNCH_DAEMON';
      playerId: PlayerId;
      daemonType: DaemonType;
      sourceNodeId: number;
      targetNodeId: number;
      tick?: number;
    }
  | {
      type: 'UPGRADE_NODE';
      playerId: PlayerId;
      nodeId: number;
      upgrade: NodeUpgrade;
      tick?: number;
    }
  | {
      type: 'USE_ABILITY';
      playerId: PlayerId;
      ability: AbilityType;
      targetX: number;
      targetY: number;
      targetNodeId?: number;
      tick?: number;
    };

export type SimEvent =
  | {
      type: 'LASER_SHOT';
      tick: number;
      teamId: TeamId;
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      heavy: boolean;
    }
  | {
      type: 'DAEMON_IMPACT';
      tick: number;
      teamId: TeamId;
      daemonType: DaemonType;
      nodeId: number;
      x: number;
      y: number;
      trapped: boolean;
    }
  | {
      type: 'NODE_CAPTURED';
      tick: number;
      nodeId: number;
      oldTeamId: TeamId;
      newTeamId: TeamId;
      x: number;
      y: number;
    }
  | {
      type: 'NODE_UPGRADED';
      tick: number;
      nodeId: number;
      upgrade: NodeUpgrade;
      teamId: TeamId;
      x: number;
      y: number;
    }
  | {
      type: 'ABILITY_CAST';
      tick: number;
      ability: AbilityType;
      teamId: TeamId;
      x: number;
      y: number;
      radius: number;
      targetNodeId?: number;
    }
  | {
      type: 'OPERATIVE_SPAWNED';
      tick: number;
      operativeId: number;
      operativeType: OperativeType;
      teamId: TeamId;
      x: number;
      y: number;
    }
  | {
      type: 'OPERATIVE_KILLED';
      tick: number;
      operativeId: number;
      operativeType: OperativeType;
      teamId: TeamId;
      killerTeamId: TeamId;
      x: number;
      y: number;
    }
  | {
      type: 'TURRET_HIJACKED';
      tick: number;
      nodeId: number;
      newTeamId: TeamId;
      x: number;
      y: number;
    }
  | {
      type: 'VAULT_PROGRESS';
      tick: number;
      teamId: TeamId;
      progressPermille: number; // 0..1000
      x: number;
      y: number;
    }
  | {
      type: 'MELTDOWN_START';
      tick: number;
    }
  | {
      type: 'MATCH_END';
      tick: number;
      winnerTeamId: TeamId;
      reason: VictoryReason;
    };

export interface PlayerSlotConfig {
  playerId: PlayerId;
  teamId: TeamId;
}

export interface MatchConfig {
  mapId: MapId;
  seed: number;
  mode?: GameMode;
  players?: PlayerSlotConfig[];
  /** Override tick for Blackwall Meltdown (default 7200 = 06:00 at 20Hz). */
  meltdownTick?: number;
  /** Maximum match duration in ticks (default 14400 = 12:00; 7200 for RED_VS_BLUE). */
  maxTicks?: number;
}

export interface SimState {
  tick: number;
  seed: number;
  rngState: number;
  mapId: MapId;
  mode: GameMode;
  gridWidth: number;
  gridHeight: number;
  /** Walkability grid: 0 = walkable, 1 = blocked building. */
  grid: Uint8Array;
  buildings: BuildingFootprint[];
  players: PlayerState[];
  nodes: MapNode[];
  operatives: Operative[];
  daemons: DaemonPacket[];
  /** TeamId -> exfiltration progress [0..100000], 100000 = 100%. */
  vaultExfil: Record<number, number>;
  meltdownTick: number;
  maxTicks: number;
  meltdownActive: boolean;
  winnerTeamId: TeamId | null;
  victoryReason: VictoryReason;
  nextEntityId: number;
  /** Events emitted on the most recent tick. */
  events: SimEvent[];
  stats: Record<number, TeamStats>;
}

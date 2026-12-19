/**
 * Custom Async Fortress Blueprints ("Hack My Fortress") for ZERO DAY BREACH.
 *
 * Invariants:
 * - Strict schema, byte-size (<= 5120 bytes), enum, and upgrade budget (<= 4) validation.
 * - Prototype-pollution safe key checks.
 * - Deterministic application onto Defender (Team 1) SERVER nodes.
 */

import { ALL_AI_PERSONALITIES, AiPersonality } from '../ai/bot.js';
import { applyServerUpgradeStats } from '../engine.js';
import { ALL_MAP_IDS, createMapPreset } from '../maps/presets.js';
import { MapId, NodeUpgrade, SimState } from '../types.js';

export const FORTRESS_UPGRADE_BUDGET = 4;
export const MAX_FORTRESS_BYTES = 5120;

export interface FortressBlueprint {
  version: 1;
  mapId: MapId;
  name: string;
  authorCallsign: string;
  aiDoctrine: AiPersonality;
  nodeUpgrades: Record<string, NodeUpgrade>;
}

const VALID_UPGRADES: readonly NodeUpgrade[] = ['NONE', 'FIREWALL', 'IDS', 'HONEYPOT', 'FAB'];
const SAFE_NAME_RE = /^[A-Za-z0-9 _-]{3,32}$/;
const SAFE_CALLSIGN_RE = /^[A-Za-z0-9_-]{3,18}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

function validateFortressBlueprint(candidate: unknown): FortressBlueprint {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new Error('Invalid fortress blueprint: expected object');
  }
  const bp = candidate as Record<string, unknown>;
  if (bp.version !== 1) {
    throw new Error(`Unsupported fortress blueprint version: ${String(bp.version)}`);
  }
  if (typeof bp.mapId !== 'string' || !ALL_MAP_IDS.includes(bp.mapId as MapId)) {
    throw new Error(`Invalid fortress mapId: ${String(bp.mapId)}`);
  }
  const mapId = bp.mapId as MapId;

  if (typeof bp.name !== 'string' || !SAFE_NAME_RE.test(bp.name.trim())) {
    throw new Error('Invalid fortress name: must be 3-32 safe characters [A-Za-z0-9 _-]');
  }
  if (typeof bp.authorCallsign !== 'string' || !SAFE_CALLSIGN_RE.test(bp.authorCallsign.trim())) {
    throw new Error('Invalid authorCallsign: must be 3-18 safe characters [A-Za-z0-9_-]');
  }
  if (
    typeof bp.aiDoctrine !== 'string' ||
    !ALL_AI_PERSONALITIES.includes(bp.aiDoctrine as AiPersonality)
  ) {
    throw new Error(`Invalid fortress aiDoctrine: ${String(bp.aiDoctrine)}`);
  }

  if (
    !bp.nodeUpgrades ||
    typeof bp.nodeUpgrades !== 'object' ||
    Array.isArray(bp.nodeUpgrades)
  ) {
    throw new Error('Invalid fortress nodeUpgrades: expected record');
  }

  // Build set of valid non-attacker SERVER node IDs on this arena (Team 1 home + neutral relays)
  const preset = createMapPreset(mapId);
  const validDefenderServerIds = new Set<string>();
  for (const n of preset.nodes) {
    if (n.type === 'SERVER' && n.teamId !== 0) {
      validDefenderServerIds.add(String(n.id));
    }
  }

  const rawUpgrades = bp.nodeUpgrades as Record<string, unknown>;
  const keys = Object.keys(rawUpgrades);
  let totalNonNone = 0;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(`Forbidden key in nodeUpgrades: ${key}`);
    }
    const val = rawUpgrades[key];
    if (typeof val !== 'string' || !VALID_UPGRADES.includes(val as NodeUpgrade)) {
      throw new Error(`Invalid upgrade "${String(val)}" for node ${key}`);
    }
    if (val !== 'NONE') totalNonNone++;
  }
  if (totalNonNone > FORTRESS_UPGRADE_BUDGET) {
    throw new Error(
      `Fortress upgrade budget exceeded: max ${FORTRESS_UPGRADE_BUDGET} upgrades allowed`
    );
  }

  const cleanUpgrades: Record<string, NodeUpgrade> = {};
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!validDefenderServerIds.has(key)) {
      throw new Error(`Invalid defender SERVER nodeId "${key}" for map ${mapId}`);
    }
    const upgrade = rawUpgrades[key] as NodeUpgrade;
    if (upgrade !== 'NONE') {
      cleanUpgrades[key] = upgrade;
    }
  }

  return {
    version: 1,
    mapId,
    name: bp.name.trim(),
    authorCallsign: bp.authorCallsign.trim(),
    aiDoctrine: bp.aiDoctrine as AiPersonality,
    nodeUpgrades: cleanUpgrades,
  };
}

/**
 * Validate and serialize a FortressBlueprint to compact JSON (strictly <= 5120 bytes).
 */
export function encodeFortressBlueprint(bp: FortressBlueprint): string {
  const validated = validateFortressBlueprint(bp);
  const json = JSON.stringify(validated);
  const byteLen = utf8ByteLength(json);
  if (byteLen > MAX_FORTRESS_BYTES) {
    throw new Error(`Fortress blueprint exceeds ${MAX_FORTRESS_BYTES} byte limit (${byteLen} bytes)`);
  }
  return json;
}

/**
 * Strictly validate and decode a serialized FortressBlueprint JSON string.
 */
export function decodeFortressBlueprint(raw: string): FortressBlueprint {
  if (typeof raw !== 'string') {
    throw new Error('Invalid fortress blueprint payload: expected string');
  }
  const byteLen = utf8ByteLength(raw);
  if (byteLen > MAX_FORTRESS_BYTES) {
    throw new Error(`Fortress blueprint exceeds ${MAX_FORTRESS_BYTES} byte limit (${byteLen} bytes)`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Invalid fortress blueprint JSON');
  }
  return validateFortressBlueprint(parsed);
}

/**
 * Deterministically apply a validated FortressBlueprint's upgrades onto Defender (Team 1)
 * SERVER nodes in `state`. Resets any pre-existing Defender SERVER upgrades first so
 * blueprint layouts are 100% reproducible.
 */
export function applyFortressBlueprint(state: SimState, bp: FortressBlueprint): SimState {
  const validated = validateFortressBlueprint(bp);
  if (validated.mapId !== state.mapId) {
    throw new Error(
      `Fortress blueprint mapId (${validated.mapId}) does not match SimState mapId (${state.mapId})`
    );
  }

  // Sort non-attacker SERVER nodes by ID for strict deterministic application
  const defenderPlayer = state.players.find((p) => p.teamId === 1);
  const defenderOwnerId = defenderPlayer ? defenderPlayer.playerId : 1;

  const candidateServers = state.nodes
    .filter((n) => n.type === 'SERVER' && n.teamId !== 0)
    .sort((a, b) => a.id - b.id);

  for (let i = 0; i < candidateServers.length; i++) {
    const node = candidateServers[i];
    const desired = validated.nodeUpgrades[String(node.id)] ?? 'NONE';
    if (desired !== 'NONE' && node.teamId === -1) {
      node.teamId = 1;
      node.ownerId = defenderOwnerId;
      node.originalTeamId = 1;
      node.originalOwnerId = defenderOwnerId;
      node.captureProgress = 1000;
      node.capturingTeamId = 1;
    }
    applyServerUpgradeStats(node, desired, state.meltdownActive);
  }

  return state;
}

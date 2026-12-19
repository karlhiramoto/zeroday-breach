/**
 * Daily Seeded Cyber-Ops & Shareable Wordle-Style Breach Cards.
 *
 * Invariants:
 * - 100% pure integer date validation & hashing (zero Math.random(), zero floats, zero TZ drift).
 */

import { ALL_AI_PERSONALITIES, AiPersonality } from '../ai/bot.js';
import { ALL_MAP_IDS } from '../maps/presets.js';
import { FNV_OFFSET_BASIS, hashInt, hashString, idiv, mulberry32Step } from '../math/fixed.js';
import { GameMode, MapId, VictoryReason } from '../types.js';

export type OpRank = 'S' | 'A' | 'B' | 'C' | 'F';

export interface DailyOpConfig {
  opNumber: number;
  dateIsoUtc: string;
  mapId: MapId;
  seed: number;
  aiPersonality: AiPersonality;
  mode: Extract<GameMode, 'RED_VS_BLUE'>;
  title: string;
}

export interface DailyOpResult {
  won: boolean;
  ticks: number;
  unitsLost: number;
  turretsHijacked: number;
  victoryReason: VictoryReason;
  rank?: OpRank;
}

const OP_PREFIXES: readonly string[] = [
  'BLACKWALL',
  'NEON',
  'PHANTOM',
  'ZERO-DAY',
  'CHROME',
  'SYNTH',
  'CYBER',
  'GHOST',
  'COBALT',
  'IRON',
  'OBSIDIAN',
  'AETHER',
];

const OP_SUFFIXES: readonly string[] = [
  'ECLIPSE',
  'BREACH',
  'PROTOCOL',
  'OVERDRIVE',
  'VORTEX',
  'CASCADE',
  'SIPHON',
  'JACKPOT',
  'MELTDOWN',
  'NEXUS',
  'VECTOR',
  'SENTINEL',
];

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

/**
 * Pure integer Gregorian date -> Julian Day Number (valid for all Gregorian dates).
 */
function gregorianToJdn(year: number, month: number, day: number): number {
  const a = idiv(14 - month, 12);
  const y = year + 4800 - a;
  const m = month + 12 * a - 3;
  return (
    day +
    idiv(153 * m + 2, 5) +
    365 * y +
    idiv(y, 4) -
    idiv(y, 100) +
    idiv(y, 400) -
    32045
  );
}

const EPOCH_JDN = gregorianToJdn(2026, 1, 1);

/**
 * Validate YYYY-MM-DD strictly (including leap-year month bounds) and parse components.
 */
export function parseValidIsoDate(dateIsoUtc: string): { year: number; month: number; day: number } {
  if (typeof dateIsoUtc !== 'string') {
    throw new Error('Invalid Daily Op date: expected YYYY-MM-DD string');
  }
  const match = DATE_RE.exec(dateIsoUtc.trim());
  if (!match) {
    throw new Error(`Invalid Daily Op date "${dateIsoUtc}": expected YYYY-MM-DD`);
  }
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  if (year < 2020 || year > 2100 || month < 1 || month > 12) {
    throw new Error(`Invalid Daily Op date "${dateIsoUtc}": out of valid range`);
  }
  const maxDay = daysInMonth(year, month);
  if (day < 1 || day > maxDay) {
    throw new Error(`Invalid Daily Op date "${dateIsoUtc}": day ${day} invalid for ${year}-${month}`);
  }
  return { year, month, day };
}

/**
 * Deterministically derive the Daily Seeded Cyber-Op configuration for a UTC date (YYYY-MM-DD).
 */
export function getDailyOpConfig(dateIsoUtc: string): DailyOpConfig {
  const normalized = dateIsoUtc.trim();
  const { year, month, day } = parseValidIsoDate(normalized);

  const jdn = gregorianToJdn(year, month, day);
  const opNumber = Math.max(1, jdn - EPOCH_JDN + 1);

  let h = FNV_OFFSET_BASIS;
  h = hashString(h, 'ZDB:DAILY_OP:V1:');
  h = hashString(h, normalized);
  h = hashInt(h, opNumber);

  const r1 = mulberry32Step(h);
  const r2 = mulberry32Step(r1.nextState);
  const r3 = mulberry32Step(r2.nextState);
  const r4 = mulberry32Step(r3.nextState);

  const seed = (r1.value >>> 0) || 1;
  const mapId = ALL_MAP_IDS[r2.value % ALL_MAP_IDS.length];
  const aiPersonality = ALL_AI_PERSONALITIES[r3.value % ALL_AI_PERSONALITIES.length];
  const prefix = OP_PREFIXES[r4.value % OP_PREFIXES.length];
  const suffix = OP_SUFFIXES[idiv(r4.value, OP_PREFIXES.length) % OP_SUFFIXES.length];

  return {
    opNumber,
    dateIsoUtc: normalized,
    mapId,
    seed,
    aiPersonality,
    mode: 'RED_VS_BLUE',
    title: `OP ${prefix} ${suffix}`,
  };
}

/**
 * Compute deterministic Cyber-Op performance rank ('S' | 'A' | 'B' | 'C' | 'F').
 */
export function computeOpRank(
  won: boolean,
  ticks: number,
  unitsLost: number,
  turretsHijacked: number
): OpRank {
  if (!won) return 'F';
  const safeTicks = Math.max(0, ticks | 0);
  const safeLost = Math.max(0, unitsLost | 0);
  const safeHijacks = Math.max(0, turretsHijacked | 0);

  if (
    (safeTicks <= 3000 && safeLost <= 1) ||
    (safeTicks <= 3600 && safeLost <= 2 && safeHijacks >= 2)
  ) {
    return 'S';
  }
  if (safeTicks <= 4800 && safeLost <= 3) {
    return 'A';
  }
  if (safeTicks <= 6600) {
    return 'B';
  }
  return 'C';
}

function formatTicksMmSs(ticks: number): string {
  const totalSec = idiv(Math.max(0, ticks | 0), 20);
  const min = idiv(totalSec, 60);
  const sec = totalSec % 60;
  return `${min < 10 ? '0' : ''}${min}:${sec < 10 ? '0' : ''}${sec}`;
}

/**
 * Format a crisp shareable Wordle-style cyberpunk terminal Breach Card.
 */
export function formatDailyBreachCard(op: DailyOpConfig, result: DailyOpResult): string {
  const rank =
    result.rank ??
    computeOpRank(result.won, result.ticks, result.unitsLost, result.turretsHijacked);
  const timeStr = formatTicksMmSs(result.ticks);
  const statusLabel = result.won ? 'BREACHED' : 'CONTAINED';

  const filledBlocks =
    rank === 'S' ? 5 : rank === 'A' ? 4 : rank === 'B' ? 3 : rank === 'C' ? 2 : 1;
  const blockGlyph = result.won ? '🟩' : '🟥';
  const bar = blockGlyph.repeat(filledBlocks) + '⬛'.repeat(5 - filledBlocks);

  return [
    `ZERO DAY BREACH // DAILY OP #${op.opNumber}`,
    `${op.dateIsoUtc} | ${op.title} (${op.mapId})`,
    `STATUS: ${statusLabel} [${result.victoryReason}] | RANK: ${rank}`,
    `${bar}  TIME ${timeStr} | LOST ${result.unitsLost} | HIJACKS ${result.turretsHijacked}`,
  ].join('\n');
}

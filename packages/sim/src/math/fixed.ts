/**
 * Deterministic Fixed-Point & Integer Math Utilities for ZERO DAY BREACH.
 *
 * Invariant: Zero Math.random(), zero Math.sqrt(), zero floating-point trig,
 * and zero non-deterministic float state anywhere in packages/sim.
 */

export const SCALE = 1000;
export const HALF_SCALE = 500;
export const TICK_RATE_HZ = 20;
export const TICK_MS = 50;

/** Convert integer tile coordinate to fixed-point tile center. */
export function tileToFixed(tile: number): number {
  return (tile | 0) * SCALE + HALF_SCALE;
}

/** Convert fixed-point coordinate to integer tile coordinate (floor). */
export function fixedToTile(fixed: number): number {
  const f = fixed | 0;
  if (f >= 0) {
    return Math.trunc(f / SCALE);
  }
  return Math.trunc((f - (SCALE - 1)) / SCALE);
}

/** Deterministic integer division truncated toward zero (guards div-by-zero). */
export function idiv(a: number, b: number): number {
  if (b === 0) return 0;
  return Math.trunc(a / b);
}

/** Deterministic fixed-point multiply: (a * b) / SCALE. */
export function fmul(a: number, b: number): number {
  return Math.trunc((a * b) / SCALE);
}

/** Deterministic fixed-point divide: (a * SCALE) / b. */
export function fdiv(a: number, b: number): number {
  if (b === 0) return 0;
  return Math.trunc((a * SCALE) / b);
}

/** Clamp integer value to [min, max], safely guarding NaN/Infinity. */
export function clampInt(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min | 0;
  if (v < min) return min | 0;
  if (v > max) return max | 0;
  return v | 0;
}

/** Integer absolute value. */
export function iabs(v: number): number {
  return v < 0 ? -v : v;
}

/**
 * Pure integer square root: returns floor(sqrt(n)) for non-negative integers.
 * Uses binary digit-by-digit / Newton integer convergence with zero Math.sqrt().
 */
export function isqrt(n: number): number {
  if (n <= 0) return 0;
  if (n === 1) return 1;
  // Safe for values up to Number.MAX_SAFE_INTEGER (2^53 - 1)
  let x = n;
  let y = Math.trunc((x + 1) / 2);
  while (y < x) {
    x = y;
    y = Math.trunc((x + Math.trunc(n / x)) / 2);
  }
  return x;
}

/** Integer Euclidean distance between two fixed-point coordinates. */
export function distFixed(ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  return isqrt(dx * dx + dy * dy);
}

/** Integer squared distance (avoids isqrt when comparing against r*r). */
export function distSqFixed(ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  return dx * dx + dy * dy;
}

/** Integer Manhattan distance. */
export function manhattan(ax: number, ay: number, bx: number, by: number): number {
  return iabs(bx - ax) + iabs(by - ay);
}

/**
 * Deterministic Mulberry32 PRNG step.
 * Takes current uint32 state, returns { value (uint32), nextState (uint32) }.
 */
export function mulberry32Step(state: number): { value: number; nextState: number } {
  const nextState = (state + 0x6d2b79f5) >>> 0;
  let t = Math.imul(nextState ^ (nextState >>> 15), 1 | nextState);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  const value = (t ^ (t >>> 14)) >>> 0;
  return { value, nextState };
}

/**
 * Deterministic integer in [minInclusive, maxInclusive] using Mulberry32.
 */
export function prngRange(
  state: number,
  minInclusive: number,
  maxInclusive: number
): { value: number; nextState: number } {
  const { value, nextState } = mulberry32Step(state);
  const span = maxInclusive - minInclusive + 1;
  if (span <= 1) {
    return { value: minInclusive | 0, nextState };
  }
  const offset = value % span;
  return { value: (minInclusive + offset) | 0, nextState };
}

/** FNV-1a 32-bit hash constants. */
export const FNV_OFFSET_BASIS = 0x811c9dc5;
export const FNV_PRIME = 0x01000193;

/** Mix a 32-bit integer into an FNV-1a hash accumulator. */
export function hashInt(hash: number, value: number): number {
  let h = hash >>> 0;
  const v = value | 0;
  h ^= v & 0xff;
  h = Math.imul(h, FNV_PRIME) >>> 0;
  h ^= (v >>> 8) & 0xff;
  h = Math.imul(h, FNV_PRIME) >>> 0;
  h ^= (v >>> 16) & 0xff;
  h = Math.imul(h, FNV_PRIME) >>> 0;
  h ^= (v >>> 24) & 0xff;
  h = Math.imul(h, FNV_PRIME) >>> 0;
  return h;
}

/** Mix a boolean into an FNV-1a hash accumulator. */
export function hashBool(hash: number, value: boolean): number {
  return hashInt(hash, value ? 1 : 0);
}

/** Mix an ASCII string into an FNV-1a hash accumulator. */
export function hashString(hash: number, text: string): number {
  let h = hash >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i) & 0xff;
    h = Math.imul(h, FNV_PRIME) >>> 0;
  }
  return h;
}

import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FNV_OFFSET_BASIS,
  SCALE,
  distFixed,
  fixedToTile,
  fdiv,
  fmul,
  hashInt,
  hashString,
  isqrt,
  mulberry32Step,
  prngRange,
  tileToFixed,
} from '../src/math/fixed.js';

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.endsWith('.ts')) {
      results.push(full);
    }
  }
  return results;
}

describe('fixed-point integer math & determinism guardrails', () => {
  it('computes exact integer square roots without Math.sqrt', () => {
    expect(isqrt(0)).toBe(0);
    expect(isqrt(1)).toBe(1);
    expect(isqrt(4)).toBe(2);
    expect(isqrt(15)).toBe(3);
    expect(isqrt(16)).toBe(4);
    expect(isqrt(1000000)).toBe(1000);
    expect(isqrt(2000000)).toBe(1414);
    expect(isqrt(64000 * 64000 + 40000 * 40000)).toBe(75471);
  });

  it('converts tiles and fixed-point coordinates consistently', () => {
    expect(tileToFixed(0)).toBe(500);
    expect(tileToFixed(32)).toBe(32500);
    expect(fixedToTile(32500)).toBe(32);
    expect(fixedToTile(32999)).toBe(32);
    expect(fmul(2500, 2000)).toBe(5000);
    expect(fdiv(5000, 2000)).toBe(2500);
    expect(distFixed(0, 0, 3 * SCALE, 4 * SCALE)).toBe(5 * SCALE);
  });

  it('produces identical Mulberry32 PRNG sequences from identical seeds', () => {
    let s1 = 0x12345678;
    let s2 = 0x12345678;
    for (let i = 0; i < 500; i++) {
      const r1 = mulberry32Step(s1);
      const r2 = mulberry32Step(s2);
      expect(r1.value).toBe(r2.value);
      expect(r1.nextState).toBe(r2.nextState);
      s1 = r1.nextState;
      s2 = r2.nextState;
    }
    const ranged = prngRange(42, 10, 20);
    expect(ranged.value).toBeGreaterThanOrEqual(10);
    expect(ranged.value).toBeLessThanOrEqual(20);
  });

  it('produces stable FNV-1a hashes', () => {
    const h1 = hashString(hashInt(FNV_OFFSET_BASIS, 12345), 'ZERO_DAY');
    const h2 = hashString(hashInt(FNV_OFFSET_BASIS, 12345), 'ZERO_DAY');
    const h3 = hashString(hashInt(FNV_OFFSET_BASIS, 12346), 'ZERO_DAY');
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });

  it('enforces zero Math.random / float-trig / Math.sqrt calls in packages/sim/src', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const srcDir = join(here, '..', 'src');
    const files = collectTsFiles(srcDir);
    const forbidden = /\bMath\.(random|sqrt|sin|cos|tan|atan2|hypot|pow|exp|log)\s*\(/;

    for (const file of files) {
      const raw = readFileSync(file, 'utf8');
      const stripped = raw
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      expect(forbidden.test(stripped), `Forbidden float Math call in ${file}`).toBe(false);
    }
  });
});

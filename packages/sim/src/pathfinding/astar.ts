/**
 * Deterministic Integer A* Pathfinder & Local Separation Steering
 * for the 64x40 ZERO DAY BREACH tactical grid.
 *
 * Invariants:
 * - 100% integer math (zero floats, zero Math.sqrt).
 * - 8-directional movement with strict corner-cut prevention.
 * - Deterministic tie-breaking by (fScore, hScore, tileIndex).
 */

import { SCALE, clampInt, iabs, idiv, isqrt } from '../math/fixed.js';
import { Operative, TILE_WALKABLE } from '../types.js';

const ORTHO_COST = 1000;
const DIAG_COST = 1414;
const INF = 0x3fffffff;

// Fixed deterministic neighbor order
const DIRS: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, ORTHO_COST],
  [-1, 0, ORTHO_COST],
  [0, 1, ORTHO_COST],
  [0, -1, ORTHO_COST],
  [1, 1, DIAG_COST],
  [1, -1, DIAG_COST],
  [-1, 1, DIAG_COST],
  [-1, -1, DIAG_COST],
];

function octileHeuristic(ax: number, ay: number, bx: number, by: number): number {
  const dx = iabs(bx - ax);
  const dy = iabs(by - ay);
  const minD = dx < dy ? dx : dy;
  const maxD = dx > dy ? dx : dy;
  return maxD * ORTHO_COST + minD * (DIAG_COST - ORTHO_COST);
}

/**
 * Deterministic binary min-heap storing immutable (tileIdx, f, h) snapshots
 * in parallel arrays so relaxing fScore/hScore never corrupts heap ordering.
 */
class DeterministicMinHeap {
  private readonly tileIds: number[] = [];
  private readonly fVals: number[] = [];
  private readonly hVals: number[] = [];

  get size(): number {
    return this.tileIds.length;
  }

  private less(i: number, j: number): boolean {
    const fi = this.fVals[i];
    const fj = this.fVals[j];
    if (fi !== fj) return fi < fj;
    const hi = this.hVals[i];
    const hj = this.hVals[j];
    if (hi !== hj) return hi < hj;
    return this.tileIds[i] < this.tileIds[j];
  }

  private swap(i: number, j: number): void {
    const tId = this.tileIds[i];
    this.tileIds[i] = this.tileIds[j];
    this.tileIds[j] = tId;

    const tF = this.fVals[i];
    this.fVals[i] = this.fVals[j];
    this.fVals[j] = tF;

    const tH = this.hVals[i];
    this.hVals[i] = this.hVals[j];
    this.hVals[j] = tH;
  }

  push(tileIdx: number, f: number, h: number): void {
    this.tileIds.push(tileIdx);
    this.fVals.push(f);
    this.hVals.push(h);
    this.siftUp(this.tileIds.length - 1);
  }

  pop(): number {
    const top = this.tileIds[0];
    const lastTile = this.tileIds.pop()!;
    const lastF = this.fVals.pop()!;
    const lastH = this.hVals.pop()!;
    if (this.tileIds.length > 0) {
      this.tileIds[0] = lastTile;
      this.fVals[0] = lastF;
      this.hVals[0] = lastH;
      this.siftDown(0);
    }
    return top;
  }

  private siftUp(i: number): void {
    let idx = i;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (this.less(idx, parent)) {
        this.swap(idx, parent);
        idx = parent;
      } else {
        break;
      }
    }
  }

  private siftDown(i: number): void {
    let idx = i;
    const len = this.tileIds.length;
    while (true) {
      const left = (idx << 1) + 1;
      const right = left + 1;
      let smallest = idx;
      if (left < len && this.less(left, smallest)) {
        smallest = left;
      }
      if (right < len && this.less(right, smallest)) {
        smallest = right;
      }
      if (smallest === idx) break;
      this.swap(idx, smallest);
      idx = smallest;
    }
  }
}

export function isTileWalkable(
  grid: Uint8Array,
  width: number,
  height: number,
  tx: number,
  ty: number
): boolean {
  if (tx < 0 || ty < 0 || tx >= width || ty >= height) return false;
  return grid[ty * width + tx] === TILE_WALKABLE;
}

/**
 * Deterministic nearest walkable tile search if the target tile is inside a building.
 */
export function findNearestWalkableTile(
  grid: Uint8Array,
  width: number,
  height: number,
  targetTx: number,
  targetTy: number
): { tx: number; ty: number } {
  const cx = clampInt(targetTx, 0, width - 1);
  const cy = clampInt(targetTy, 0, height - 1);
  if (grid[cy * width + cx] === TILE_WALKABLE) {
    return { tx: cx, ty: cy };
  }

  const maxRadius = Math.max(width, height);
  for (let r = 1; r <= maxRadius; r++) {
    let bestTx = -1;
    let bestTy = -1;
    let bestDistSq = INF;
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (iabs(dx) !== r && iabs(dy) !== r) continue;
        const nx = cx + dx;
        const ny = cy + dy;
        if (!isTileWalkable(grid, width, height, nx, ny)) continue;
        const dSq = dx * dx + dy * dy;
        if (
          dSq < bestDistSq ||
          (dSq === bestDistSq && (ny * width + nx) < (bestTy * width + bestTx))
        ) {
          bestDistSq = dSq;
          bestTx = nx;
          bestTy = ny;
        }
      }
    }
    if (bestTx >= 0) {
      return { tx: bestTx, ty: bestTy };
    }
  }
  return { tx: cx, ty: cy };
}

/**
 * Compute a deterministic A* path of packed tile indices (ty * width + tx),
 * excluding the start tile and including the goal tile.
 * Returns empty array if already at goal or unreachable.
 */
export function findPath(
  grid: Uint8Array,
  width: number,
  height: number,
  startTx: number,
  startTy: number,
  goalTx: number,
  goalTy: number
): number[] {
  const s = findNearestWalkableTile(grid, width, height, startTx, startTy);
  const g = findNearestWalkableTile(grid, width, height, goalTx, goalTy);

  const startIdx = s.ty * width + s.tx;
  const goalIdx = g.ty * width + g.tx;
  if (startIdx === goalIdx) return [];

  const total = width * height;
  const gScore = new Int32Array(total);
  const cameFrom = new Int32Array(total);
  const closed = new Uint8Array(total);

  gScore.fill(INF);
  cameFrom.fill(-1);

  gScore[startIdx] = 0;
  const startH = octileHeuristic(s.tx, s.ty, g.tx, g.ty);

  const open = new DeterministicMinHeap();
  open.push(startIdx, startH, startH);

  while (open.size > 0) {
    const current = open.pop();
    if (closed[current]) continue;
    if (current === goalIdx) {
      // Reconstruct path
      const reversed: number[] = [];
      let cur = goalIdx;
      while (cur !== -1 && cur !== startIdx) {
        reversed.push(cur);
        cur = cameFrom[cur];
      }
      reversed.reverse();
      return reversed;
    }

    closed[current] = 1;
    const cx = current % width;
    const cy = Math.trunc(current / width);
    const curG = gScore[current];

    for (let i = 0; i < DIRS.length; i++) {
      const dx = DIRS[i][0];
      const dy = DIRS[i][1];
      const stepCost = DIRS[i][2];
      const nx = cx + dx;
      const ny = cy + dy;

      if (!isTileWalkable(grid, width, height, nx, ny)) continue;

      // Strict corner-cut prevention for diagonal moves
      if (dx !== 0 && dy !== 0) {
        if (
          !isTileWalkable(grid, width, height, cx + dx, cy) ||
          !isTileWalkable(grid, width, height, cx, cy + dy)
        ) {
          continue;
        }
      }

      const nIdx = ny * width + nx;
      if (closed[nIdx]) continue;

      const tentativeG = curG + stepCost;
      if (tentativeG < gScore[nIdx]) {
        cameFrom[nIdx] = current;
        gScore[nIdx] = tentativeG;
        const h = octileHeuristic(nx, ny, g.tx, g.ty);
        open.push(nIdx, tentativeG + h, h);
      }
    }
  }

  return [];
}

/**
 * Pure integer local separation steering so operatives do not stack or wedge.
 * Returns fixed-point (dx, dy) push vector capped to maxPush.
 */
export function computeSeparationVector(
  op: Operative,
  allOperatives: readonly Operative[],
  separationRadius: number = 650,
  maxPush: number = 45
): { dx: number; dy: number } {
  let pushX = 0;
  let pushY = 0;
  const rSq = separationRadius * separationRadius;

  for (let i = 0; i < allOperatives.length; i++) {
    const other = allOperatives[i];
    if (other.id === op.id || other.hp <= 0) continue;

    const dx = op.x - other.x;
    const dy = op.y - other.y;
    const dSq = dx * dx + dy * dy;
    if (dSq >= rSq) continue;

    if (dSq === 0) {
      // Deterministic tie-breaker push based on entity ID
      const dirX = op.id > other.id ? 1 : -1;
      const dirY = (op.id & 1) === 0 ? 1 : -1;
      pushX += dirX * maxPush;
      pushY += dirY * maxPush;
    } else {
      const d = isqrt(dSq);
      const strength = idiv((separationRadius - d) * maxPush, separationRadius);
      pushX += idiv(dx * strength, d);
      pushY += idiv(dy * strength, d);
    }
  }

  const magSq = pushX * pushX + pushY * pushY;
  if (magSq > maxPush * maxPush) {
    const mag = isqrt(magSq);
    pushX = idiv(pushX * maxPush, mag);
    pushY = idiv(pushY * maxPush, mag);
  }

  return { dx: pushX, dy: pushY };
}

/**
 * Helper to check if a fixed-point position is inside a walkable tile.
 */
export function isFixedPosWalkable(
  grid: Uint8Array,
  width: number,
  height: number,
  fx: number,
  fy: number
): boolean {
  if (fx < 0 || fy < 0) return false;
  const tx = Math.trunc(fx / SCALE);
  const ty = Math.trunc(fy / SCALE);
  return isTileWalkable(grid, width, height, tx, ty);
}

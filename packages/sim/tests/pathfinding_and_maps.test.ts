import { describe, expect, it } from 'vitest';
import {
  ALL_MAP_IDS,
  GRID_HEIGHT,
  GRID_WIDTH,
  createMapPreset,
} from '../src/maps/presets.js';
import { findPath, isTileWalkable } from '../src/pathfinding/astar.js';
import { TILE_WALKABLE } from '../src/types.js';

describe('64x40 arena presets & deterministic A* reachability', () => {
  for (const mapId of ALL_MAP_IDS) {
    it(`verifies full reachability, air-gap invariant, and no corner-cutting on ${mapId}`, () => {
      const preset = createMapPreset(mapId);
      expect(preset.gridWidth).toBe(GRID_WIDTH);
      expect(preset.gridHeight).toBe(GRID_HEIGHT);
      expect(preset.grid.length).toBe(64 * 40);

      const coreA = preset.nodes.find((n) => n.type === 'ROOT_CORE' && n.teamId === 0);
      const coreB = preset.nodes.find((n) => n.type === 'ROOT_CORE' && n.teamId === 1);
      const vault = preset.nodes.find((n) => n.type === 'AIRGAP_VAULT');

      expect(coreA).toBeDefined();
      expect(coreB).toBeDefined();
      expect(vault).toBeDefined();

      // Critical Invariant: AIRGAP_VAULT has zero fiber conduits and no node connects to it
      expect(vault!.conduits).toEqual([]);
      for (const node of preset.nodes) {
        expect(node.conduits.includes(vault!.id)).toBe(false);
        expect(preset.grid[node.tileY * GRID_WIDTH + node.tileX]).toBe(TILE_WALKABLE);
      }

      // Verify reachability from both Root Cores to every single node (including Vault & enemy Core)
      for (const startCore of [coreA!, coreB!]) {
        for (const target of preset.nodes) {
          if (target.id === startCore.id) continue;
          const path = findPath(
            preset.grid,
            GRID_WIDTH,
            GRID_HEIGHT,
            startCore.tileX,
            startCore.tileY,
            target.tileX,
            target.tileY
          );
          expect(
            path.length,
            `Path from ${startCore.name} to ${target.name} on ${mapId} must exist`
          ).toBeGreaterThan(0);

          // Verify destination matches target tile
          const lastIdx = path[path.length - 1];
          expect(lastIdx % GRID_WIDTH).toBe(target.tileX);
          expect(Math.trunc(lastIdx / GRID_WIDTH)).toBe(target.tileY);

          // Verify every step is walkable and obeys strict no-corner-cutting
          let prevX = startCore.tileX;
          let prevY = startCore.tileY;
          for (const idx of path) {
            const tx = idx % GRID_WIDTH;
            const ty = Math.trunc(idx / GRID_WIDTH);
            expect(isTileWalkable(preset.grid, GRID_WIDTH, GRID_HEIGHT, tx, ty)).toBe(true);
            const dx = tx - prevX;
            const dy = ty - prevY;
            expect(Math.abs(dx)).toBeLessThanOrEqual(1);
            expect(Math.abs(dy)).toBeLessThanOrEqual(1);
            if (dx !== 0 && dy !== 0) {
              expect(
                isTileWalkable(preset.grid, GRID_WIDTH, GRID_HEIGHT, prevX + dx, prevY)
              ).toBe(true);
              expect(
                isTileWalkable(preset.grid, GRID_WIDTH, GRID_HEIGHT, prevX, prevY + dy)
              ).toBe(true);
            }
            prevX = tx;
            prevY = ty;
          }
        }
      }

      // Determinism: calling findPath twice produces identical tile arrays
      const p1 = findPath(
        preset.grid,
        GRID_WIDTH,
        GRID_HEIGHT,
        coreA!.tileX,
        coreA!.tileY,
        coreB!.tileX,
        coreB!.tileY
      );
      const p2 = findPath(
        preset.grid,
        GRID_WIDTH,
        GRID_HEIGHT,
        coreA!.tileX,
        coreA!.tileY,
        coreB!.tileX,
        coreB!.tileY
      );
      expect(p1).toEqual(p2);
    });
  }
});

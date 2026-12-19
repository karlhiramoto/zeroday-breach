import { describe, expect, it } from 'vitest';
import {
  ALL_AI_PERSONALITIES,
  TacticalAI,
  decideCommands,
} from '../src/ai/bot.js';
import { createInitialState, stepSimulation } from '../src/engine.js';
import { runAiMatch, runSoakSuite } from '../src/qa/soakRunner.js';

describe('Dual-Layer Tactical AI & Bulk AI-vs-AI Soak QA', () => {
  it('supports controlling arbitrary player/team slots deterministically', () => {
    const stateA = createInitialState({
      mapId: 'NEO_SHIBUYA_ROOFTOP',
      seed: 9001,
      players: [
        { playerId: 0, teamId: 0 },
        { playerId: 2, teamId: 1 },
      ],
    });
    const stateB = createInitialState({
      mapId: 'NEO_SHIBUYA_ROOFTOP',
      seed: 9001,
      players: [
        { playerId: 0, teamId: 0 },
        { playerId: 2, teamId: 1 },
      ],
    });

    const ai0 = new TacticalAI(0, 0, 'APT_GHOST');
    const ai2 = new TacticalAI(1, 2, 'CORP_ICE');

    let totalCmds0 = 0;
    let totalCmds2 = 0;
    for (let t = 1; t <= 120; t++) {
      const cA0 = ai0.decide(stateA);
      const cA2 = ai2.decide(stateA);
      const cB0 = decideCommands(stateB, 0, 0, 'APT_GHOST');
      const cB2 = decideCommands(stateB, 1, 2, 'CORP_ICE');

      expect(cA0).toEqual(cB0);
      expect(cA2).toEqual(cB2);
      totalCmds0 += cA0.length;
      totalCmds2 += cA2.length;

      stepSimulation(stateA, [...cA0, ...cA2]);
      stepSimulation(stateB, [...cB0, ...cB2]);
    }

    expect(totalCmds0).toBeGreaterThan(0);
    expect(totalCmds2).toBeGreaterThan(0);
  });

  it('runs a multi-map, multi-personality AI-vs-AI soak suite with 100% completion and replay determinism', () => {
    expect(ALL_AI_PERSONALITIES.length).toBe(4);
    const summary = runSoakSuite(6, 4242);

    expect(summary.totalMatches).toBe(6);
    expect(summary.failedMatches).toBe(0);
    expect(summary.passedMatches).toBe(6);

    for (const report of summary.reports) {
      expect(report.passed).toBe(true);
      expect(report.winnerTeamId).not.toBeNull();
      expect(report.replayVerified).toBe(true);
      expect(report.replayBytes).toBeLessThan(15 * 1024);
    }
  });

  it('produces identical finalHash when re-running the same AI-vs-AI match spec', () => {
    const spec = {
      mapId: 'BLACKWALL_DATACENTER' as const,
      seed: 77777,
      team0Personality: 'SYNDICATE' as const,
      team1Personality: 'APT_GHOST' as const,
    };
    const r1 = runAiMatch(spec);
    const r2 = runAiMatch(spec);

    expect(r1.passed).toBe(true);
    expect(r2.passed).toBe(true);
    expect(r1.finalHash).toBe(r2.finalHash);
    expect(r1.totalTicks).toBe(r2.totalTicks);
    expect(r1.winnerTeamId).toBe(r2.winnerTeamId);
  });

  it('exercises both Meatspace & Cyberspace actions and triggers Blackwall Meltdown cleanly in AI-vs-AI', () => {
    const report = runAiMatch({
      mapId: 'AIR_GAP_CITADEL',
      seed: 314159,
      team0Personality: 'APT_GHOST',
      team1Personality: 'CORP_ICE',
      meltdownTick: 200,
      maxTicks: 4000,
    });

    expect(report.passed).toBe(true);
    expect(report.meltdownTriggered).toBe(true);
    expect(report.winnerTeamId).not.toBeNull();
    expect(report.replayVerified).toBe(true);
    expect(report.turretsHijacked).toBeGreaterThan(0);

    // Also confirm AI directly emits Daemons, Upgrades, Abilities, and Meatspace commands
    const state = createInitialState({
      mapId: 'NEO_SHIBUYA_ROOFTOP',
      seed: 271828,
      meltdownTick: 200,
    });
    const seenTypes = new Set<string>();
    for (let t = 1; t <= 400; t++) {
      const c0 = decideCommands(state, 0, 0, 'APT_GHOST');
      const c1 = decideCommands(state, 1, 1, 'CORP_ICE');
      for (const c of [...c0, ...c1]) seenTypes.add(c.type);
      stepSimulation(state, [...c0, ...c1]);
      if (state.winnerTeamId !== null) break;
    }

    expect(seenTypes.has('MOVE_OPERATIVES')).toBe(true);
    expect(seenTypes.has('TRAIN_OPERATIVE')).toBe(true);
    expect(seenTypes.has('LAUNCH_DAEMON')).toBe(true);
    expect(seenTypes.has('UPGRADE_NODE')).toBe(true);
    expect(seenTypes.has('USE_ABILITY')).toBe(true);
  });

  it('does not waste ZERO_DAY_HIJACK during opening 6s grace window or on uncontested turrets', () => {
    const state = createInitialState({
      mapId: 'NEO_SHIBUYA_ROOFTOP',
      seed: 12345,
    });
    // Run opening 119 ticks (~6s) — AI must NOT fire ZERO_DAY_HIJACK on uncontested turrets
    for (let t = 1; t <= 119; t++) {
      const c1 = decideCommands(state, 1, 1, 'APT_GHOST');
      const hijackCmd = c1.find(
        (c) => c.type === 'USE_ABILITY' && c.ability === 'ZERO_DAY_HIJACK'
      );
      expect(hijackCmd).toBeUndefined();
      stepSimulation(state, c1);
    }
  });
});

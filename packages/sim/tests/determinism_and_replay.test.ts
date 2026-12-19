import { describe, expect, it } from 'vitest';
import { computeStateHash, createInitialState, stepSimulation } from '../src/engine.js';
import {
  MAX_REPLAY_TICKS,
  RecordedCommand,
  ReplayData,
  decodeReplay,
  detectPeakBreachMoment,
  encodeReplay,
  verifyReplay,
} from '../src/replay.js';
import { GameCommand, MatchConfig, SimEvent } from '../src/types.js';
import { tileToFixed } from '../src/math/fixed.js';

function buildDeterministicCommandSchedule(): Map<number, GameCommand[]> {
  const schedule = new Map<number, GameCommand[]>();
  const add = (tick: number, cmd: GameCommand) => {
    const arr = schedule.get(tick) ?? [];
    arr.push(cmd);
    schedule.set(tick, arr);
  };

  // Rich mix of Meatspace & Cyberspace commands across 10,000 ticks
  add(10, { type: 'UPGRADE_NODE', playerId: 0, nodeId: 3, upgrade: 'IDS' });
  add(10, { type: 'UPGRADE_NODE', playerId: 1, nodeId: 8, upgrade: 'HONEYPOT' });
  add(40, { type: 'TRAIN_OPERATIVE', playerId: 0, operativeType: 'GHOST' });
  add(40, { type: 'TRAIN_OPERATIVE', playerId: 1, operativeType: 'RIGGER' });
  add(80, {
    type: 'MOVE_OPERATIVES',
    playerId: 0,
    operativeIds: [100, 101],
    targetX: tileToFixed(28),
    targetY: tileToFixed(16),
  });
  add(80, {
    type: 'MOVE_OPERATIVES',
    playerId: 1,
    operativeIds: [102, 103],
    targetX: tileToFixed(36),
    targetY: tileToFixed(24),
  });
  add(200, {
    type: 'LAUNCH_DAEMON',
    playerId: 0,
    daemonType: 'DDOS',
    sourceNodeId: 6,
    targetNodeId: 10,
  });
  add(220, {
    type: 'LAUNCH_DAEMON',
    playerId: 1,
    daemonType: 'RANSOMWARE',
    sourceNodeId: 10,
    targetNodeId: 6,
  });
  add(300, {
    type: 'USE_ABILITY',
    playerId: 0,
    ability: 'EMP_OVERLOAD',
    targetX: tileToFixed(40),
    targetY: tileToFixed(19),
  });
  add(350, {
    type: 'USE_ABILITY',
    playerId: 1,
    ability: 'AIR_GAP_ISOLATE',
    targetX: tileToFixed(40),
    targetY: tileToFixed(19),
    targetNodeId: 10,
  });
  add(500, {
    type: 'USE_ABILITY',
    playerId: 0,
    ability: 'ZERO_DAY_HIJACK',
    targetX: tileToFixed(44),
    targetY: tileToFixed(19),
    targetNodeId: 9,
  });

  // Periodic waves across the full 10,000 ticks (avoiding Vault so match runs all 10k ticks)
  for (let tick = 800; tick <= 9600; tick += 400) {
    add(tick, { type: 'TRAIN_OPERATIVE', playerId: 0, operativeType: 'ENFORCER' });
    add(tick, { type: 'TRAIN_OPERATIVE', playerId: 1, operativeType: 'NETRUNNER' });
    add(tick + 50, {
      type: 'LAUNCH_DAEMON',
      playerId: 0,
      daemonType: 'TROJAN',
      sourceNodeId: 6,
      targetNodeId: 10,
    });
    add(tick + 60, {
      type: 'LAUNCH_DAEMON',
      playerId: 1,
      daemonType: 'PATCHER',
      sourceNodeId: 9,
      targetNodeId: 10,
    });
  }

  return schedule;
}

describe('10,000-tick bit-exact determinism & compact replay verification', () => {
  it('produces identical FNV-1a state hashes across 10,000 ticks on independent runs', () => {
    const config: MatchConfig = {
      mapId: 'NEO_SHIBUYA_ROOFTOP',
      seed: 0xdecafbad,
      maxTicks: 12000,
    };
    const schedule = buildDeterministicCommandSchedule();

    const stateA = createInitialState(config);
    const stateB = createInitialState(config);
    const recorded: RecordedCommand[] = [];
    const allEvents: SimEvent[] = [];

    const checkpointsA: number[] = [];
    const checkpointsB: number[] = [];

    for (let tick = 1; tick <= 10000; tick++) {
      const cmds = schedule.get(tick) ?? [];
      for (const cmd of cmds) {
        recorded.push({ tick, cmd });
      }
      const evsA = stepSimulation(stateA, cmds);
      stepSimulation(stateB, cmds);
      for (const e of evsA) allEvents.push(e);

      if (tick % 1000 === 0) {
        checkpointsA.push(computeStateHash(stateA));
        checkpointsB.push(computeStateHash(stateB));
      }
    }

    expect(stateA.tick).toBe(10000);
    expect(stateA.meltdownActive).toBe(true);
    expect(checkpointsA).toEqual(checkpointsB);

    // Compact replay round-trip & verification
    const finalHash = computeStateHash(stateA);
    const replay: ReplayData = {
      version: 1,
      config,
      totalTicks: stateA.tick,
      finalHash,
      winnerTeamId: stateA.winnerTeamId,
      victoryReason: stateA.victoryReason,
      commands: recorded,
    };

    const encoded = encodeReplay(replay);
    expect(encoded.length).toBeLessThan(15 * 1024); // Strictly < 15 KB

    const decoded = decodeReplay(encoded);
    const verified = verifyReplay(decoded);
    expect(verified.valid).toBe(true);
    expect(verified.computedHash).toBe(finalHash);

    // Peak Breach Moment detector
    const peak = detectPeakBreachMoment(allEvents, stateA.tick);
    expect(peak.dramaScore).toBeGreaterThan(0);
    expect(peak.endTick).toBeGreaterThanOrEqual(peak.startTick);
    expect(peak.summary.length).toBeGreaterThan(0);
  });

  it('rejects corrupted replay payloads, out-of-order ticks, and tampered finalHash', () => {
    // Corrupted payloads rejected by decodeReplay
    expect(() => decodeReplay(JSON.stringify({ v: 1, m: 99, s: 1, t: 10, h: 1, w: -1, r: 0, c: [] }))).toThrow();
    expect(() => decodeReplay(JSON.stringify({ v: 1, m: 0, s: 1, t: 10, h: 1, w: -1, r: 0, c: 'bad' }))).toThrow();
    expect(() => decodeReplay(JSON.stringify({ v: 1, m: 0, s: 1, t: 10, h: 1, w: -1, r: 0, c: [[-1, 0, 2, 0, -1]] }))).toThrow();
    expect(() => decodeReplay(JSON.stringify({ v: 1, m: 0, s: 1, t: 10, h: 1, w: -1, r: 0, c: [[1, 0, 0, 'not-array', 100, 100]] }))).toThrow();
    expect(() => decodeReplay(JSON.stringify({ v: 1, m: 0, s: 1, t: 10, h: 1, w: -1, r: 0, c: [[1, 0, 2, 99, -1]] }))).toThrow();

    // Excessive totalTicks / maxTicks / operativeIds rejected (DoS caps)
    expect(() =>
      decodeReplay(JSON.stringify({ v: 1, m: 0, s: 1, t: MAX_REPLAY_TICKS + 1, h: 1, w: -1, r: 0, c: [] }))
    ).toThrow();
    expect(() =>
      decodeReplay(JSON.stringify({ v: 1, m: 0, s: 1, t: 10, mx: MAX_REPLAY_TICKS + 1, h: 1, w: -1, r: 0, c: [] }))
    ).toThrow();
    expect(() =>
      decodeReplay(
        JSON.stringify({
          v: 1,
          m: 0,
          s: 1,
          t: 10,
          h: 1,
          w: -1,
          r: 0,
          c: [[1, 0, 0, Array.from({ length: 20 }, (_, i) => i), 1000, 1000]],
        })
      )
    ).toThrow();

    // Direct verifyReplay call enforces MAX_REPLAY_TICKS bounds too
    expect(
      verifyReplay({
        version: 1,
        config: { mapId: 'NEO_SHIBUYA_ROOFTOP', seed: 42 },
        totalTicks: MAX_REPLAY_TICKS + 1,
        finalHash: 0,
        winnerTeamId: null,
        victoryReason: 'NONE',
        commands: [],
      }).valid
    ).toBe(false);
    expect(
      verifyReplay({
        version: 1,
        config: { mapId: 'NEO_SHIBUYA_ROOFTOP', seed: 42, maxTicks: MAX_REPLAY_TICKS + 1 },
        totalTicks: 10,
        finalHash: 0,
        winnerTeamId: null,
        victoryReason: 'NONE',
        commands: [],
      }).valid
    ).toBe(false);

    // Tampered finalHash fails verifyReplay
    const config: MatchConfig = { mapId: 'NEO_SHIBUYA_ROOFTOP', seed: 42 };
    const st = createInitialState(config);
    for (let t = 0; t < 20; t++) stepSimulation(st);
    const validHash = computeStateHash(st);

    const tampered: ReplayData = {
      version: 1,
      config,
      totalTicks: 20,
      finalHash: (validHash ^ 0x12345678) >>> 0,
      winnerTeamId: null,
      victoryReason: 'NONE',
      commands: [],
    };
    expect(verifyReplay(tampered).valid).toBe(false);

    // Tampered metadata (winnerTeamId, victoryReason, or totalTicks mismatch) fails verifyReplay even with matching hash
    expect(
      verifyReplay({
        version: 1,
        config,
        totalTicks: 20,
        finalHash: validHash,
        winnerTeamId: 0,
        victoryReason: 'NONE',
        commands: [],
      }).valid
    ).toBe(false);
    expect(
      verifyReplay({
        version: 1,
        config,
        totalTicks: 20,
        finalHash: validHash,
        winnerTeamId: null,
        victoryReason: 'ROOT_CORE_BREACH',
        commands: [],
      }).valid
    ).toBe(false);

    // Out-of-order command ticks fail verifyReplay
    const outOfOrder: ReplayData = {
      version: 1,
      config,
      totalTicks: 20,
      finalHash: validHash,
      winnerTeamId: null,
      victoryReason: 'NONE',
      commands: [
        { tick: 10, cmd: { type: 'TRAIN_OPERATIVE', playerId: 0, operativeType: 'NETRUNNER' } },
        { tick: 5, cmd: { type: 'TRAIN_OPERATIVE', playerId: 0, operativeType: 'ENFORCER' } },
      ],
    };
    expect(verifyReplay(outOfOrder).valid).toBe(false);
  });
});

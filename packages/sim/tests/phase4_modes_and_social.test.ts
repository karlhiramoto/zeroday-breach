import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MELTDOWN_TICK,
  FORTRESS_UPGRADE_BUDGET,
  FortressBlueprint,
  MAX_FORTRESS_BYTES,
  TacticalAI,
  VAULT_EXFIL_MAX,
  applyFortressBlueprint,
  computeOpRank,
  computeStateHash,
  createInitialState,
  decodeFortressBlueprint,
  decodeReplay,
  encodeFortressBlueprint,
  encodeReplay,
  formatDailyBreachCard,
  getDailyOpConfig,
  stepSimulation,
  verifyReplay,
} from '../src/index.js';

describe('Phase 4: Asymmetric Red-vs-Blue, 2P Co-op, Daily Ops & Fortress Blueprints', () => {
  it('initializes RED_VS_BLUE asymmetrically and awards Blue SOC_CONTAINMENT on timeout', () => {
    const state = createInitialState({
      mapId: 'NEO_SHIBUYA_ROOFTOP',
      seed: 1001,
      mode: 'RED_VS_BLUE',
    });

    expect(state.mode).toBe('RED_VS_BLUE');
    expect(state.maxTicks).toBe(DEFAULT_MELTDOWN_TICK);
    // Red Attacker starts with +120 CPU (300) and covert NETRUNNER + GHOST squad
    expect(state.players[0].cpu).toBe(300);
    const redTypes = state.operatives
      .filter((o) => o.teamId === 0)
      .map((o) => o.type)
      .sort();
    expect(redTypes).toEqual(['GHOST', 'NETRUNNER']);

    // Blue SOC Defender starts with pre-installed FIREWALL + IDS on home servers
    const blueUpgrades = state.nodes
      .filter((n) => n.teamId === 1 && n.type === 'SERVER')
      .map((n) => n.upgrade)
      .sort();
    expect(blueUpgrades).toEqual(['FIREWALL', 'IDS']);

    // Fast-forward to maxTicks without Red breaching -> Blue wins via SOC_CONTAINMENT
    state.operatives = [];
    state.tick = state.maxTicks - 1;
    const evs = stepSimulation(state);
    expect(state.winnerTeamId).toBe(1);
    expect(state.victoryReason).toBe('SOC_CONTAINMENT');
    expect(evs.some((e) => e.type === 'MATCH_END' && e.reason === 'SOC_CONTAINMENT')).toBe(true);
  });

  it('allows Red Attacker to win RED_VS_BLUE via Vault Exfiltration and verifies replay round-trip', () => {
    const config = {
      mapId: 'BLACKWALL_DATACENTER' as const,
      seed: 2026,
      mode: 'RED_VS_BLUE' as const,
    };
    const state = createInitialState(config);
    const vault = state.nodes.find((n) => n.type === 'AIRGAP_VAULT')!;
    const redOps = state.operatives.filter((o) => o.teamId === 0);
    for (const op of redOps) {
      op.x = vault.x;
      op.y = vault.y;
    }
    state.operatives = redOps;

    for (let t = 0; t < 400; t++) {
      stepSimulation(state);
      if (state.winnerTeamId !== null) break;
    }

    expect(state.winnerTeamId).toBe(0);
    expect(state.victoryReason).toBe('VAULT_EXFILTRATION');
    expect(state.vaultExfil[0]).toBe(VAULT_EXFIL_MAX);

    // Replay round-trip preserves mode & SOC_CONTAINMENT/RED_VS_BLUE metadata
    const shortState = createInitialState({
      mapId: 'NEO_SHIBUYA_ROOFTOP',
      seed: 55,
      mode: 'RED_VS_BLUE',
      maxTicks: 10,
    });
    for (let t = 0; t < 10; t++) stepSimulation(shortState);
    expect(shortState.victoryReason).toBe('SOC_CONTAINMENT');
    const encoded = encodeReplay({
      version: 1,
      config: { mapId: 'NEO_SHIBUYA_ROOFTOP', seed: 55, mode: 'RED_VS_BLUE', maxTicks: 10 },
      totalTicks: shortState.tick,
      finalHash: computeStateHash(shortState),
      winnerTeamId: shortState.winnerTeamId,
      victoryReason: shortState.victoryReason,
      commands: [],
    });
    const decoded = decodeReplay(encoded);
    expect(decoded.config.mode).toBe('RED_VS_BLUE');
    expect(decoded.victoryReason).toBe('SOC_CONTAINMENT');
    expect(verifyReplay(decoded).valid).toBe(true);
  });

  it('runs COOP_VS_AI cleanly with 2 players sharing Team 0 vs escalated Megacorp ICE AI on Team 1', () => {
    const stateA = createInitialState({
      mapId: 'AIR_GAP_CITADEL',
      seed: 4040,
      mode: 'COOP_VS_AI',
    });
    const stateB = createInitialState({
      mapId: 'AIR_GAP_CITADEL',
      seed: 4040,
      mode: 'COOP_VS_AI',
    });

    expect(stateA.players.length).toBe(3);
    expect(stateA.players[0]).toMatchObject({ playerId: 0, teamId: 0 });
    expect(stateA.players[1]).toMatchObject({ playerId: 1, teamId: 0 });
    expect(stateA.players[2]).toMatchObject({ playerId: 2, teamId: 1 });
    expect(stateA.players[2].cpu).toBe(260);
    // Both co-op players own starter operatives on Team 0
    expect(stateA.operatives.filter((o) => o.ownerId === 0).length).toBe(2);
    expect(stateA.operatives.filter((o) => o.ownerId === 1).length).toBe(2);

    const bossAiA = new TacticalAI(1, 2, 'CORP_ICE');
    const bossAiB = new TacticalAI(1, 2, 'CORP_ICE');

    for (let t = 1; t <= 120; t++) {
      stepSimulation(stateA, bossAiA.decide(stateA));
      stepSimulation(stateB, bossAiB.decide(stateB));
    }
    expect(computeStateHash(stateA)).toBe(computeStateHash(stateB));
  });

  it('derives deterministic Daily Op configs across dates, validates dates, and formats Breach Cards', () => {
    const op1 = getDailyOpConfig('2026-07-04');
    const op1Again = getDailyOpConfig('2026-07-04');
    const op2 = getDailyOpConfig('2026-07-05');

    expect(op1).toEqual(op1Again);
    expect(op2.opNumber).toBe(op1.opNumber + 1);
    expect(op1.seed).not.toBe(op2.seed);
    expect(op1.mode).toBe('RED_VS_BLUE');
    expect(op1.title.startsWith('OP ')).toBe(true);

    // Rejects invalid calendar dates (including non-leap Feb 29)
    expect(() => getDailyOpConfig('2026-02-29')).toThrow();
    expect(() => getDailyOpConfig('2026-13-01')).toThrow();
    expect(() => getDailyOpConfig('not-a-date')).toThrow();
    // Accepts leap year Feb 29
    expect(getDailyOpConfig('2028-02-29').dateIsoUtc).toBe('2028-02-29');

    // Rank calculation & Breach Card formatting
    expect(computeOpRank(true, 2200, 0, 2)).toBe('S');
    expect(computeOpRank(true, 4000, 2, 0)).toBe('A');
    expect(computeOpRank(true, 6000, 5, 0)).toBe('B');
    expect(computeOpRank(true, 7000, 5, 0)).toBe('C');
    expect(computeOpRank(false, 7200, 4, 1)).toBe('F');

    const card = formatDailyBreachCard(op1, {
      won: true,
      ticks: 2400,
      unitsLost: 1,
      turretsHijacked: 2,
      victoryReason: 'VAULT_EXFILTRATION',
    });
    expect(card).toContain(`ZERO DAY BREACH // DAILY OP #${op1.opNumber}`);
    expect(card).toContain('RANK: S');
    expect(card).toContain('TIME 02:00');
  });

  it('validates, encodes/decodes, enforces budget on, and deterministically applies Fortress Blueprints', () => {
    const bp: FortressBlueprint = {
      version: 1,
      mapId: 'NEO_SHIBUYA_ROOFTOP',
      name: 'BLACKWALL CITADEL',
      authorCallsign: 'ICE_BREAKER',
      aiDoctrine: 'CORP_ICE',
      nodeUpgrades: {
        '7': 'HONEYPOT',
        '8': 'IDS',
        '11': 'FIREWALL',
        '12': 'FAB',
      },
    };

    const raw = encodeFortressBlueprint(bp);
    expect(raw.length).toBeLessThanOrEqual(MAX_FORTRESS_BYTES);
    const decoded = decodeFortressBlueprint(raw);
    expect(decoded).toEqual(bp);

    // Budget enforcement (> FORTRESS_UPGRADE_BUDGET = 4) rejected
    expect(() =>
      encodeFortressBlueprint({
        ...bp,
        nodeUpgrades: {
          '7': 'HONEYPOT',
          '8': 'IDS',
          '11': 'FIREWALL',
          '12': 'FAB',
          '3': 'FIREWALL',
        },
      })
    ).toThrow(/budget/i);
    expect(FORTRESS_UPGRADE_BUDGET).toBe(4);

    // Oversized payload & invalid attacker nodeId rejected
    expect(() => decodeFortressBlueprint('x'.repeat(MAX_FORTRESS_BYTES + 1))).toThrow();
    expect(() =>
      encodeFortressBlueprint({ ...bp, nodeUpgrades: { '3': 'FIREWALL' } })
    ).toThrow(/Invalid defender SERVER/i);

    // Deterministic application onto SimState
    const stA = createInitialState({ mapId: 'NEO_SHIBUYA_ROOFTOP', seed: 99, mode: 'RED_VS_BLUE' });
    const stB = createInitialState({ mapId: 'NEO_SHIBUYA_ROOFTOP', seed: 99, mode: 'RED_VS_BLUE' });
    applyFortressBlueprint(stA, decoded);
    applyFortressBlueprint(stB, decoded);

    expect(stA.nodes.find((n) => n.id === 7)!.upgrade).toBe('HONEYPOT');
    expect(stA.nodes.find((n) => n.id === 8)!.upgrade).toBe('IDS');
    expect(stA.nodes.find((n) => n.id === 11)!.upgrade).toBe('FIREWALL');
    expect(stA.nodes.find((n) => n.id === 11)!.teamId).toBe(1);
    expect(stA.nodes.find((n) => n.id === 12)!.upgrade).toBe('FAB');
    expect(computeStateHash(stA)).toBe(computeStateHash(stB));
  });
});

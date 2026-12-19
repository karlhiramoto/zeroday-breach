import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MELTDOWN_TICK,
  VAULT_EXFIL_MAX,
  createInitialState,
  isOperativeVisibleToTeam,
  stepSimulation,
} from '../src/engine.js';
import { SCALE } from '../src/math/fixed.js';

describe('ZERO DAY BREACH core gameplay mechanics', () => {
  it('handles Ghost optical cloak vs IDS scanner and Packet Sniffer', () => {
    const state = createInitialState({ mapId: 'NEO_SHIBUYA_ROOFTOP', seed: 101 });
    state.players[0].cpu = 500;
    state.players[1].cpu = 500;

    // Train a Ghost for Team 0
    stepSimulation(state, [
      { type: 'TRAIN_OPERATIVE', playerId: 0, operativeType: 'GHOST' },
    ]);
    const ghost = state.operatives.find((o) => o.type === 'GHOST' && o.teamId === 0)!;
    expect(ghost).toBeDefined();
    expect(ghost.cloaked).toBe(true);

    // Move Ghost within IDS detection range (14 tiles) of Team 1's northern server (id 8),
    // but outside Ghost weapon range (5 tiles) so it stays cloaked and does not auto-fire.
    const enemyServer = state.nodes.find((n) => n.id === 8)!;
    ghost.x = enemyServer.x - 8 * SCALE;
    ghost.y = enemyServer.y;

    // Without IDS or Packet Sniffer, Team 1 cannot see the Ghost
    expect(isOperativeVisibleToTeam(state, ghost, 1)).toBe(false);

    // Upgrade enemy server to IDS -> immediately reveals Ghost
    stepSimulation(state, [
      { type: 'UPGRADE_NODE', playerId: 1, nodeId: enemyServer.id, upgrade: 'IDS' },
    ]);
    expect(isOperativeVisibleToTeam(state, ghost, 1)).toBe(true);

    // Move Ghost far outside IDS range -> cloaked again
    ghost.x = 32 * SCALE;
    ghost.y = 20 * SCALE;
    expect(isOperativeVisibleToTeam(state, ghost, 1)).toBe(false);

    // Cast Packet Sniffer on Ghost's position -> reveals Ghost
    stepSimulation(state, [
      {
        type: 'USE_ABILITY',
        playerId: 1,
        ability: 'PACKET_SNIFFER',
        targetX: ghost.x,
        targetY: ghost.y,
      },
    ]);
    expect(isOperativeVisibleToTeam(state, ghost, 1)).toBe(true);
  });

  it('snares invading Daemons in a Honeypot sandbox loop', () => {
    const state = createInitialState({ mapId: 'NEO_SHIBUYA_ROOFTOP', seed: 202 });
    state.players[0].cpu = 500;
    state.players[1].cpu = 500;

    // Give Team 0 node 11 (connected to Team 1's server 8)
    const relayN = state.nodes.find((n) => n.id === 11)!;
    relayN.teamId = 0;
    relayN.ownerId = 0;

    // Team 1 upgrades server 8 to HONEYPOT
    const targetServer = state.nodes.find((n) => n.id === 8)!;
    stepSimulation(state, [
      { type: 'UPGRADE_NODE', playerId: 1, nodeId: targetServer.id, upgrade: 'HONEYPOT' },
    ]);
    expect(targetServer.upgrade).toBe('HONEYPOT');

    const hpBefore = targetServer.hp;
    const fwBefore = targetServer.firewall;

    // Team 0 launches a TROJAN from relay 11 -> server 8
    stepSimulation(state, [
      {
        type: 'LAUNCH_DAEMON',
        playerId: 0,
        daemonType: 'TROJAN',
        sourceNodeId: relayN.id,
        targetNodeId: targetServer.id,
      },
    ]);

    let trappedEventSeen = false;
    for (let t = 0; t < 40; t++) {
      const evs = stepSimulation(state);
      if (evs.some((e) => e.type === 'DAEMON_IMPACT' && e.trapped)) {
        trappedEventSeen = true;
        break;
      }
    }

    expect(trappedEventSeen).toBe(true);
    expect(targetServer.honeypotTrappedCount).toBe(1);
    expect(targetServer.hp).toBe(hpBefore);
    expect(targetServer.firewall).toBe(fwBefore);
    expect(state.daemons.some((d) => d.trappedTicks > 0)).toBe(true);
  });

  it('freezes node output via Ransomware and purges it via Patcher daemon', () => {
    const state = createInitialState({ mapId: 'NEO_SHIBUYA_ROOFTOP', seed: 303 });
    state.players[0].cpu = 500;
    state.players[1].cpu = 500;

    const relayN = state.nodes.find((n) => n.id === 11)!;
    relayN.teamId = 0;
    relayN.ownerId = 0;

    const targetServer = state.nodes.find((n) => n.id === 8)!;
    const team1Core = state.nodes.find((n) => n.id === 2)!;

    // Launch Ransomware from 11 -> 8
    stepSimulation(state, [
      {
        type: 'LAUNCH_DAEMON',
        playerId: 0,
        daemonType: 'RANSOMWARE',
        sourceNodeId: relayN.id,
        targetNodeId: targetServer.id,
      },
    ]);

    for (let t = 0; t < 40; t++) {
      stepSimulation(state);
      if (targetServer.ransomwareTicks > 0) break;
    }
    expect(targetServer.ransomwareTicks).toBeGreaterThan(100);

    // Team 1 sends PATCHER from Root Core (2) -> Server (8) to cleanse Ransomware
    stepSimulation(state, [
      {
        type: 'LAUNCH_DAEMON',
        playerId: 1,
        daemonType: 'PATCHER',
        sourceNodeId: team1Core.id,
        targetNodeId: targetServer.id,
      },
    ]);

    for (let t = 0; t < 40; t++) {
      stepSimulation(state);
      if (targetServer.ransomwareTicks === 0) break;
    }
    expect(targetServer.ransomwareTicks).toBe(0);
  });

  it('blocks hostile Daemons with Air-Gap Isolation and refuses Daemons targeting the Air-Gapped Vault', () => {
    const state = createInitialState({ mapId: 'NEO_SHIBUYA_ROOFTOP', seed: 404 });
    state.players[0].cpu = 500;
    state.players[1].cpu = 500;

    const relayN = state.nodes.find((n) => n.id === 11)!;
    relayN.teamId = 0;
    relayN.ownerId = 0;
    const vault = state.nodes.find((n) => n.type === 'AIRGAP_VAULT')!;
    const targetServer = state.nodes.find((n) => n.id === 8)!;

    // Attempt to launch daemon directly at AIRGAP_VAULT -> rejected
    stepSimulation(state, [
      {
        type: 'LAUNCH_DAEMON',
        playerId: 0,
        daemonType: 'DDOS',
        sourceNodeId: relayN.id,
        targetNodeId: vault.id,
      },
    ]);
    expect(state.daemons.length).toBe(0);

    // Team 1 casts AIR_GAP_ISOLATE on server 8, then Team 0 launches DDOS -> zero damage
    const hpBefore = targetServer.hp;
    const fwBefore = targetServer.firewall;
    stepSimulation(state, [
      {
        type: 'USE_ABILITY',
        playerId: 1,
        ability: 'AIR_GAP_ISOLATE',
        targetX: targetServer.x,
        targetY: targetServer.y,
        targetNodeId: targetServer.id,
      },
      {
        type: 'LAUNCH_DAEMON',
        playerId: 0,
        daemonType: 'DDOS',
        sourceNodeId: relayN.id,
        targetNodeId: targetServer.id,
      },
    ]);
    for (let t = 0; t < 35; t++) {
      stepSimulation(state);
    }
    expect(targetServer.hp).toBe(hpBefore);
    expect(targetServer.firewall).toBe(fwBefore);
  });

  it('completes physical Air-Gapped Vault exfiltration at 2x speed for Netrunners and awards victory', () => {
    const state = createInitialState({ mapId: 'NEO_SHIBUYA_ROOFTOP', seed: 505 });
    const vault = state.nodes.find((n) => n.type === 'AIRGAP_VAULT')!;

    // Place Team 0's Netrunner directly at the Vault (remove Enforcer to measure exact Netrunner rate)
    const netrunner = state.operatives.find((o) => o.teamId === 0 && o.type === 'NETRUNNER')!;
    state.operatives = [netrunner];
    netrunner.x = vault.x;
    netrunner.y = vault.y;

    const initialZeroDay = state.players[0].zeroDay;

    // 10 ticks -> 240 * 10 = 2400 progress
    for (let t = 0; t < 10; t++) stepSimulation(state);
    expect(state.vaultExfil[0]).toBe(2400);

    // Run until victory (~407 more ticks)
    for (let t = 0; t < 500; t++) {
      stepSimulation(state);
      if (state.winnerTeamId !== null) break;
    }

    expect(state.winnerTeamId).toBe(0);
    expect(state.victoryReason).toBe('VAULT_EXFILTRATION');
    expect(state.vaultExfil[0]).toBe(VAULT_EXFIL_MAX);
    // Harvested 10 shards (1 per 10% milestone)
    expect(state.players[0].zeroDay).toBe(initialZeroDay + 10);
  });

  it('temporarily flips an enemy turret via Zero-Day Hijack and reverts after 10 seconds', () => {
    const state = createInitialState({ mapId: 'NEO_SHIBUYA_ROOFTOP', seed: 606 });
    state.players[0].cpu = 500;
    state.players[0].zeroDay = 2;

    const enemyTurret = state.nodes.find((n) => n.type === 'TURRET' && n.teamId === 1)!;
    expect(enemyTurret.teamId).toBe(1);

    // Cast ZERO_DAY_HIJACK on enemy turret
    const evs = stepSimulation(state, [
      {
        type: 'USE_ABILITY',
        playerId: 0,
        ability: 'ZERO_DAY_HIJACK',
        targetX: enemyTurret.x,
        targetY: enemyTurret.y,
        targetNodeId: enemyTurret.id,
      },
    ]);

    expect(evs.some((e) => e.type === 'TURRET_HIJACKED' && e.nodeId === enemyTurret.id)).toBe(true);
    expect(enemyTurret.teamId).toBe(0);
    expect(enemyTurret.hijackTicks).toBe(199); // decremented once on the cast tick

    // Advance 199 ticks -> reverts to Team 1
    for (let t = 0; t < 199; t++) {
      stepSimulation(state);
    }
    expect(enemyTurret.hijackTicks).toBe(0);
    expect(enemyTurret.teamId).toBe(1);
  });

  it('triggers Blackwall Meltdown at tick 7200, halving Firewall armor and doubling CPU income', () => {
    const state = createInitialState({ mapId: 'BLACKWALL_DATACENTER', seed: 707 });
    // Clear operatives so no combat interferes
    state.operatives = [];

    // Advance to tick 7198 and measure CPU delta on tick 7199 (pre-meltdown)
    state.tick = DEFAULT_MELTDOWN_TICK - 2;
    const cpuBeforePre = state.players[0].cpu * 1000 + state.players[0].cpuMilli;
    stepSimulation(state); // tick 7199
    const preMeltdownIncome =
      state.players[0].cpu * 1000 + state.players[0].cpuMilli - cpuBeforePre;
    expect(state.meltdownActive).toBe(false);

    const rootCore = state.nodes.find((n) => n.id === 1)!;
    const fwBeforeMeltdown = rootCore.firewall;
    const maxFwBeforeMeltdown = rootCore.maxFirewall;

    // Tick 7200 triggers Blackwall Meltdown
    const cpuBeforePost = state.players[0].cpu * 1000 + state.players[0].cpuMilli;
    const evs = stepSimulation(state);
    const postMeltdownIncome =
      state.players[0].cpu * 1000 + state.players[0].cpuMilli - cpuBeforePost;

    expect(state.meltdownActive).toBe(true);
    expect(evs.some((e) => e.type === 'MELTDOWN_START')).toBe(true);
    expect(rootCore.maxFirewall).toBe(Math.trunc(maxFwBeforeMeltdown / 2));
    expect(rootCore.firewall).toBe(Math.trunc(fwBeforeMeltdown / 2));
    expect(postMeltdownIncome).toBe(preMeltdownIncome * 2);
  });

  it('awards ROOT_CORE_BREACH victory when enemy Root Core HP drops to 0', () => {
    const state = createInitialState({ mapId: 'NEO_SHIBUYA_ROOFTOP', seed: 808 });
    const enemyCore = state.nodes.find((n) => n.type === 'ROOT_CORE' && n.teamId === 1)!;
    enemyCore.firewall = 0;
    enemyCore.hp = 25;

    const enforcer = state.operatives.find((o) => o.teamId === 0 && o.type === 'ENFORCER')!;
    enforcer.x = enemyCore.x - 2 * SCALE;
    enforcer.y = enemyCore.y;
    state.operatives = [enforcer];

    for (let t = 0; t < 40; t++) {
      stepSimulation(state);
      if (state.winnerTeamId !== null) break;
    }

    expect(state.winnerTeamId).toBe(0);
    expect(state.victoryReason).toBe('ROOT_CORE_BREACH');
    expect(enemyCore.hp).toBe(0);
  });

  it('verifies Netrunner 2x vs Enforcer 1x vault rate and halts exfiltration when contested', () => {
    const state = createInitialState({ mapId: 'NEO_SHIBUYA_ROOFTOP', seed: 809 });
    const vault = state.nodes.find((n) => n.type === 'AIRGAP_VAULT')!;
    const enf0 = state.operatives.find((o) => o.teamId === 0 && o.type === 'ENFORCER')!;
    const enf1 = state.operatives.find((o) => o.teamId === 1 && o.type === 'ENFORCER')!;
    enf0.x = vault.x;
    enf0.y = vault.y;
    enf1.x = 55 * SCALE;
    enf1.y = 20 * SCALE;
    state.operatives = [enf0, enf1];

    // Solo Enforcer: 120/tick * 10 = 1200 (exactly half of Netrunner's 2400)
    for (let t = 0; t < 10; t++) stepSimulation(state);
    expect(state.vaultExfil[0]).toBe(1200);

    // Move Team 1 Enforcer into Vault -> contested -> exfil halts cleanly
    enf1.x = vault.x + SCALE;
    enf1.y = vault.y;
    const beforeContested = state.vaultExfil[0];
    stepSimulation(state);
    expect(state.vaultExfil[0]).toBe(beforeContested);
    expect(state.vaultExfil[1]).toBe(0);
  });

  it('freezes node CPU income and blocks Daemon launches while Ransomware-locked', () => {
    const state = createInitialState({ mapId: 'NEO_SHIBUYA_ROOFTOP', seed: 810 });
    state.operatives = [];
    state.players[1].cpu = 500;

    // Measure normal Team 1 per-tick milli-CPU income
    const m0 = state.players[1].cpu * 1000 + state.players[1].cpuMilli;
    stepSimulation(state);
    const normalIncome = state.players[1].cpu * 1000 + state.players[1].cpuMilli - m0;

    // Apply Ransomware to Team 1 server 8 (150 milli-CPU/tick)
    const server8 = state.nodes.find((n) => n.id === 8)!;
    server8.ransomwareTicks = 100;

    const m1 = state.players[1].cpu * 1000 + state.players[1].cpuMilli;
    stepSimulation(state, [
      // Attempt to launch Daemon from locked server 8 -> must be rejected
      {
        type: 'LAUNCH_DAEMON',
        playerId: 1,
        daemonType: 'DDOS',
        sourceNodeId: server8.id,
        targetNodeId: 11,
      },
    ]);
    const lockedIncome = state.players[1].cpu * 1000 + state.players[1].cpuMilli - m1;

    expect(state.daemons.length).toBe(0);
    expect(lockedIncome).toBe(normalIncome - 150);
  });

  it('prevents upgrade stat stacking and rejects cloaked Ghost ATTACK_TARGET & NaN/OOB MOVE_OPERATIVES', () => {
    const state = createInitialState({ mapId: 'NEO_SHIBUYA_ROOFTOP', seed: 811 });
    state.players[0].cpu = 1000;
    state.players[1].cpu = 1000;

    // Switching FIREWALL -> IDS -> FIREWALL must NOT stack maxFirewall or leak IDS visionRange
    const srv = state.nodes.find((n) => n.id === 3)!;
    stepSimulation(state, [{ type: 'UPGRADE_NODE', playerId: 0, nodeId: srv.id, upgrade: 'FIREWALL' }]);
    const fwAfterFirst = srv.maxFirewall;
    stepSimulation(state, [{ type: 'UPGRADE_NODE', playerId: 0, nodeId: srv.id, upgrade: 'IDS' }]);
    expect(srv.maxFirewall).toBe(250);
    expect(srv.visionRange).toBe(14 * SCALE);
    stepSimulation(state, [{ type: 'UPGRADE_NODE', playerId: 0, nodeId: srv.id, upgrade: 'FIREWALL' }]);
    expect(srv.maxFirewall).toBe(fwAfterFirst);
    expect(srv.visionRange).toBe(8 * SCALE);

    // Cloaked Ghost cannot be targeted by ATTACK_TARGET
    stepSimulation(state, [{ type: 'TRAIN_OPERATIVE', playerId: 0, operativeType: 'GHOST' }]);
    const ghost = state.operatives.find((o) => o.type === 'GHOST')!;
    const enemyEnf = state.operatives.find((o) => o.teamId === 1 && o.type === 'ENFORCER')!;
    stepSimulation(state, [
      {
        type: 'ATTACK_TARGET',
        playerId: 1,
        operativeIds: [enemyEnf.id],
        targetId: ghost.id,
        targetKind: 'OPERATIVE',
      },
    ]);
    expect(enemyEnf.targetEntityId).toBeNull();
    expect(enemyEnf.targetKind).toBe('NONE');

    // NaN / out-of-bounds MOVE_OPERATIVES clamps safely without NaN coordinates
    stepSimulation(state, [
      {
        type: 'MOVE_OPERATIVES',
        playerId: 0,
        operativeIds: [ghost.id],
        targetX: Number.NaN,
        targetY: 9999999,
      },
    ]);
    expect(Number.isFinite(ghost.targetX)).toBe(true);
    expect(Number.isFinite(ghost.targetY)).toBe(true);
    expect(ghost.targetX).toBe(0);
    expect(ghost.targetY).toBe(state.gridHeight * SCALE - 1);
  });

  it('safely ignores malformed runtime commands without NaN CPU or mid-tick throws', () => {
    const state = createInitialState({ mapId: 'NEO_SHIBUYA_ROOFTOP', seed: 812 });
    const cpuBefore = state.players[0].cpu;

    const malformed = [
      { type: 'UPGRADE_NODE', playerId: 0, nodeId: 3, upgrade: 'UNKNOWN_UPGRADE' },
      { type: 'MOVE_OPERATIVES', playerId: 0, operativeIds: 'not-an-array', targetX: 1000, targetY: 1000 },
      { type: 'ATTACK_TARGET', playerId: 0, operativeIds: null, targetId: 2, targetKind: 'NODE' },
      { type: 'TRAIN_OPERATIVE', playerId: 0, operativeType: 'BOGUS_CLASS' },
      { type: 'LAUNCH_DAEMON', playerId: 0, daemonType: 'WORM_9000', sourceNodeId: 1, targetNodeId: 3 },
      { type: 'USE_ABILITY', playerId: 0, ability: 'NUKE_ALL', targetX: 1000, targetY: 1000 },
    ] as unknown as Parameters<typeof stepSimulation>[1];

    expect(() => stepSimulation(state, malformed)).not.toThrow();
    expect(Number.isInteger(state.players[0].cpu)).toBe(true);
    expect(state.players[0].cpu).toBeGreaterThanOrEqual(cpuBefore);
    expect(state.nodes.find((n) => n.id === 3)!.upgrade).toBe('NONE');

    // Oversized operativeIds array (> MAX_OPERATIVES_PER_TEAM) is rejected safely
    const op0 = state.operatives.find((o) => o.teamId === 0)!;
    const oversizedIds = Array.from({ length: 50 }, () => op0.id);
    stepSimulation(state, [
      {
        type: 'MOVE_OPERATIVES',
        playerId: 0,
        operativeIds: oversizedIds,
        targetX: 20 * SCALE,
        targetY: 20 * SCALE,
      },
    ]);
    expect(op0.targetX).toBeNull();
  });
});

/**
 * Headless Bulk AI-vs-AI Soak, Determinism & Balance QA Runner (`npm run qa:ai-battle`).
 *
 * Runs N full AI-vs-AI matches across all 3 arenas and all 4 AI personalities,
 * asserting:
 * - Zero uncaught exceptions, zero NaN / out-of-bounds coordinates or resources
 * - 100% clean victory completion within max tick budget (<= 12,000 ticks)
 * - 100% bit-exact replay determinism (encode -> <15KB -> decode -> verifyReplay)
 */

import { ALL_AI_PERSONALITIES, AiPersonality, decideCommands } from '../ai/bot.js';
import {
  VAULT_EXFIL_MAX,
  computeStateHash,
  createInitialState,
  stepSimulation,
} from '../engine.js';
import { ALL_MAP_IDS } from '../maps/presets.js';
import { SCALE, idiv } from '../math/fixed.js';
import {
  RecordedCommand,
  ReplayData,
  decodeReplay,
  detectPeakBreachMoment,
  encodeReplay,
  verifyReplay,
} from '../replay.js';
import { GameCommand, MapId, MatchConfig, SimEvent, SimState, TeamId, VictoryReason } from '../types.js';

export interface AiMatchSpec {
  mapId: MapId;
  seed: number;
  team0Personality: AiPersonality;
  team1Personality: AiPersonality;
  maxTicks?: number;
  meltdownTick?: number;
}

export interface AiMatchReport {
  spec: AiMatchSpec;
  passed: boolean;
  failureReason?: string;
  totalTicks: number;
  winnerTeamId: TeamId | null;
  victoryReason: VictoryReason;
  meltdownTriggered: boolean;
  finalHash: number;
  replayBytes: number;
  replayVerified: boolean;
  turretsHijacked: number;
  peakDramaScore: number;
  peakSummary: string;
}

export interface SoakSuiteSummary {
  totalMatches: number;
  passedMatches: number;
  failedMatches: number;
  team0Wins: number;
  team1Wins: number;
  victoryBreakdown: Record<VictoryReason, number>;
  meltdownCount: number;
  avgTicks: number;
  avgReplayBytes: number;
  totalTurretsHijacked: number;
  avgPeakDrama: number;
  reports: AiMatchReport[];
}

function validateStateInvariants(state: SimState): string | null {
  const maxX = state.gridWidth * SCALE;
  const maxY = state.gridHeight * SCALE;

  for (let i = 0; i < state.players.length; i++) {
    const p = state.players[i];
    if (
      !Number.isInteger(p.cpu) ||
      p.cpu < 0 ||
      !Number.isInteger(p.cpuMilli) ||
      !Number.isInteger(p.bandwidth) ||
      !Number.isInteger(p.usedBandwidth) ||
      !Number.isInteger(p.zeroDay) ||
      p.zeroDay < 0
    ) {
      return `Invalid player ${p.playerId} resource values at tick ${state.tick}`;
    }
  }

  for (let i = 0; i < state.operatives.length; i++) {
    const op = state.operatives[i];
    if (
      !Number.isInteger(op.x) ||
      !Number.isInteger(op.y) ||
      !Number.isInteger(op.hp) ||
      op.x < 0 ||
      op.x >= maxX ||
      op.y < 0 ||
      op.y >= maxY
    ) {
      return `Invalid operative ${op.id} state (${op.x},${op.y},hp=${op.hp}) at tick ${state.tick}`;
    }
  }

  for (let i = 0; i < state.nodes.length; i++) {
    const n = state.nodes[i];
    if (!Number.isInteger(n.hp) || !Number.isInteger(n.firewall) || n.hp < 0 || n.firewall < 0) {
      return `Invalid node ${n.id} state (hp=${n.hp},fw=${n.firewall}) at tick ${state.tick}`;
    }
  }

  for (let i = 0; i < state.daemons.length; i++) {
    const d = state.daemons[i];
    if (
      !Number.isInteger(d.progress) ||
      d.progress < 0 ||
      !Number.isInteger(d.x) ||
      !Number.isInteger(d.y) ||
      d.x < 0 ||
      d.x >= maxX ||
      d.y < 0 ||
      d.y >= maxY ||
      !Number.isInteger(d.trappedTicks) ||
      d.trappedTicks < 0
    ) {
      return `Invalid daemon ${d.id} state (progress=${d.progress},x=${d.x},y=${d.y},trapped=${d.trappedTicks}) at tick ${state.tick}`;
    }
  }

  for (const [teamKey, exfil] of Object.entries(state.vaultExfil)) {
    if (!Number.isInteger(exfil) || exfil < 0 || exfil > VAULT_EXFIL_MAX) {
      return `Invalid vaultExfil for team ${teamKey}: ${exfil} at tick ${state.tick}`;
    }
  }

  return null;
}

/**
 * Run a single full AI-vs-AI match and verify invariants + bit-exact replay determinism.
 */
export function runAiMatch(spec: AiMatchSpec): AiMatchReport {
  const maxTicks = spec.maxTicks ?? 12000;
  const config: MatchConfig = {
    mapId: spec.mapId,
    seed: spec.seed >>> 0,
    maxTicks,
    meltdownTick: spec.meltdownTick ?? 7200,
  };

  const state = createInitialState(config);
  const recorded: RecordedCommand[] = [];
  const allEvents: SimEvent[] = [];

  for (let tick = 1; tick <= maxTicks; tick++) {
    const cmds0 = decideCommands(state, 0, 0, spec.team0Personality);
    const cmds1 = decideCommands(state, 1, 1, spec.team1Personality);
    const tickCmds: GameCommand[] = [...cmds0, ...cmds1];

    for (let i = 0; i < tickCmds.length; i++) {
      recorded.push({ tick, cmd: tickCmds[i] });
    }

    const evs = stepSimulation(state, tickCmds);
    for (let i = 0; i < evs.length; i++) {
      allEvents.push(evs[i]);
    }

    // Check invariants every 50 ticks and on final tick
    if (tick % 50 === 0 || state.winnerTeamId !== null) {
      const err = validateStateInvariants(state);
      if (err) {
        return {
          spec,
          passed: false,
          failureReason: err,
          totalTicks: state.tick,
          winnerTeamId: state.winnerTeamId,
          victoryReason: state.victoryReason,
          meltdownTriggered: state.meltdownActive,
          finalHash: computeStateHash(state),
          replayBytes: 0,
          replayVerified: false,
          turretsHijacked: 0,
          peakDramaScore: 0,
          peakSummary: 'Invariant Failure',
        };
      }
    }

    if (state.winnerTeamId !== null) break;
  }

  const finalHash = computeStateHash(state);
  const replay: ReplayData = {
    version: 1,
    config,
    totalTicks: state.tick,
    finalHash,
    winnerTeamId: state.winnerTeamId,
    victoryReason: state.victoryReason,
    commands: recorded,
  };

  const encoded = encodeReplay(replay);
  const decoded = decodeReplay(encoded);
  const verified = verifyReplay(decoded);
  const peak = detectPeakBreachMoment(allEvents, state.tick);

  const turretsHijacked =
    (state.stats[0]?.turretsHijacked ?? 0) + (state.stats[1]?.turretsHijacked ?? 0);

  let failureReason: string | undefined;
  if (state.winnerTeamId === null) {
    failureReason = `Match failed to complete within ${maxTicks} ticks`;
  } else if (!verified.valid) {
    failureReason = `Replay hash mismatch: expected ${finalHash}, got ${verified.computedHash}`;
  } else if (encoded.length >= 15 * 1024) {
    failureReason = `Replay exceeded 15 KB budget: ${encoded.length} bytes`;
  }

  return {
    spec,
    passed: failureReason === undefined,
    failureReason,
    totalTicks: state.tick,
    winnerTeamId: state.winnerTeamId,
    victoryReason: state.victoryReason,
    meltdownTriggered: state.meltdownActive,
    finalHash,
    replayBytes: encoded.length,
    replayVerified: verified.valid,
    turretsHijacked,
    peakDramaScore: peak.dramaScore,
    peakSummary: peak.summary,
  };
}

/**
 * Run a bulk suite of N AI-vs-AI matches across all 3 arenas and personality pairings.
 */
export function runSoakSuite(matchCount: number = 40, baseSeed: number = 1337): SoakSuiteSummary {
  const reports: AiMatchReport[] = [];
  let passedMatches = 0;
  let team0Wins = 0;
  let team1Wins = 0;
  let meltdownCount = 0;
  let sumTicks = 0;
  let sumReplayBytes = 0;
  let totalTurretsHijacked = 0;
  let sumPeakDrama = 0;

  const victoryBreakdown: Record<VictoryReason, number> = {
    NONE: 0,
    ROOT_CORE_BREACH: 0,
    VAULT_EXFILTRATION: 0,
    TIME_LIMIT_SCORE: 0,
    SOC_CONTAINMENT: 0,
  };

  for (let i = 0; i < matchCount; i++) {
    const pairIdx = idiv(i, 2);
    const mapId = ALL_MAP_IDS[pairIdx % ALL_MAP_IDS.length];
    const baseA = ALL_AI_PERSONALITIES[pairIdx % ALL_AI_PERSONALITIES.length];
    const baseB =
      ALL_AI_PERSONALITIES[
        (pairIdx + 1 + idiv(pairIdx, ALL_AI_PERSONALITIES.length)) %
          ALL_AI_PERSONALITIES.length
      ];
    // Mirror sides on odd indices so Team 0 and Team 1 face identical personality distributions
    const p0 = (i & 1) === 0 ? baseA : baseB;
    const p1 = (i & 1) === 0 ? baseB : baseA;

    const report = runAiMatch({
      mapId,
      seed: (baseSeed + i * 7919) >>> 0,
      team0Personality: p0,
      team1Personality: p1,
      maxTicks: 12000,
    });

    reports.push(report);
    if (report.passed) passedMatches++;
    if (report.winnerTeamId === 0) team0Wins++;
    else if (report.winnerTeamId === 1) team1Wins++;
    victoryBreakdown[report.victoryReason]++;
    if (report.meltdownTriggered) meltdownCount++;
    sumTicks += report.totalTicks;
    sumReplayBytes += report.replayBytes;
    totalTurretsHijacked += report.turretsHijacked;
    sumPeakDrama += report.peakDramaScore;
  }

  return {
    totalMatches: matchCount,
    passedMatches,
    failedMatches: matchCount - passedMatches,
    team0Wins,
    team1Wins,
    victoryBreakdown,
    meltdownCount,
    avgTicks: matchCount > 0 ? idiv(sumTicks, matchCount) : 0,
    avgReplayBytes: matchCount > 0 ? idiv(sumReplayBytes, matchCount) : 0,
    totalTurretsHijacked,
    avgPeakDrama: matchCount > 0 ? idiv(sumPeakDrama, matchCount) : 0,
    reports,
  };
}

// CLI Entrypoint (safe in both Node/tsx and non-Node bundlers without @types/node)
interface RuntimeProcessLike {
  argv?: string[];
  exit?: (code?: number) => never;
}
interface RuntimeConsoleLike {
  log: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

function runCliIfDirect(): void {
  const g = globalThis as unknown as {
    process?: RuntimeProcessLike;
    console?: RuntimeConsoleLike;
  };
  const argv = g.process?.argv;
  if (!argv || argv.length < 2) return;
  const entry = argv[1].replace(/\\/g, '/');
  if (!entry.endsWith('soakRunner.ts') && !entry.endsWith('soakRunner.js')) return;

  let matchCount = 40;
  let baseSeed = 1337;

  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--matches=')) {
      const parsed = Number.parseInt(arg.slice('--matches='.length), 10);
      if (Number.isInteger(parsed) && parsed > 0) matchCount = parsed;
    } else if (arg.startsWith('--seed=')) {
      const parsed = Number.parseInt(arg.slice('--seed='.length), 10);
      if (Number.isInteger(parsed) && parsed >= 0) baseSeed = parsed;
    }
  }

  const out = g.console;
  const summary = runSoakSuite(matchCount, baseSeed);
  const avgSec = idiv(summary.avgTicks, 20);
  const avgMin = idiv(avgSec, 60);
  const avgRemSec = avgSec % 60;
  const durationLabel = `${avgMin}m${avgRemSec < 10 ? '0' : ''}${avgRemSec}s`;

  out?.log('=== ZERO DAY BREACH — AI-vs-AI Soak & Balance QA ===');
  out?.log(`Matches:           ${summary.passedMatches}/${summary.totalMatches} PASSED`);
  out?.log(`Team Wins:         Team 0 = ${summary.team0Wins} | Team 1 = ${summary.team1Wins}`);
  out?.log(
    `Victory Types:     VAULT=${summary.victoryBreakdown.VAULT_EXFILTRATION} | CORE=${summary.victoryBreakdown.ROOT_CORE_BREACH} | TIME=${summary.victoryBreakdown.TIME_LIMIT_SCORE}`
  );
  out?.log(`Meltdown Triggered:${summary.meltdownCount}/${summary.totalMatches}`);
  out?.log(`Avg Duration:      ${summary.avgTicks} ticks (${durationLabel})`);
  out?.log(`Avg Replay Size:   ${summary.avgReplayBytes} bytes (< 15,360 budget)`);
  out?.log(`Turrets Hijacked:  ${summary.totalTurretsHijacked} | Avg Peak Drama: ${summary.avgPeakDrama}`);

  if (summary.failedMatches > 0) {
    for (const r of summary.reports) {
      if (!r.passed) {
        out?.error(
          `FAIL [${r.spec.mapId} seed=${r.spec.seed} ${r.spec.team0Personality} vs ${r.spec.team1Personality}]: ${r.failureReason}`
        );
      }
    }
    g.process?.exit?.(1);
  }
}

runCliIfDirect();

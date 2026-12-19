/**
 * Cloudflare D1 Free-Tier Social API Client for ZERO DAY BREACH (Phase 4).
 * Handles Daily Seeded Cyber-Ops leaderboards (Ed25519-signed replay submissions)
 * and Async "Hack My Fortress" blueprints with graceful offline fallbacks.
 */

import {
  type FortressBlueprint,
  type OpRank,
} from '@zdb/sim';
import {
  signReplayPayload,
  type PlayerIdentity,
} from '@zdb/net-protocol';

export interface DailyLeaderboardEntry {
  id: number;
  dateIso: string;
  callsign: string;
  won: boolean;
  ticks: number;
  unitsLost: number;
  turretsHijacked: number;
  rank: OpRank;
}

export interface RemoteFortressRecord {
  code: string;
  displayCode: string;
  mapId: string;
  name: string;
  authorCallsign: string;
  blueprintB64: string;
  attempts: number;
  breaches: number;
}

export function getTodayUtcIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (trimmed.startsWith('ws://')) return `http://${trimmed.slice(5)}`;
  if (trimmed.startsWith('wss://')) return `https://${trimmed.slice(6)}`;
  return trimmed;
}

export async function fetchDailyLeaderboard(
  baseUrl: string,
  dateIso: string
): Promise<{ ok: true; topScores: DailyLeaderboardEntry[] } | { ok: false }> {
  try {
    const res = await fetch(
      `${normalizeBaseUrl(baseUrl)}/api/daily/${encodeURIComponent(dateIso)}`,
      { method: 'GET' }
    );
    if (!res.ok) return { ok: false };
    const body = (await res.json()) as {
      topScores?: DailyLeaderboardEntry[];
    };
    return {
      ok: true,
      topScores: Array.isArray(body.topScores) ? body.topScores : [],
    };
  } catch {
    return { ok: false };
  }
}

export async function submitDailyScore(
  baseUrl: string,
  dateIso: string,
  identity: PlayerIdentity,
  params: {
    replay: string;
    won: boolean;
    ticks: number;
    unitsLost: number;
    turretsHijacked: number;
    rank: OpRank;
  }
): Promise<{ ok: true; position: number } | { ok: false }> {
  try {
    const signatureB64 = await signReplayPayload(identity, params.replay);
    const res = await fetch(
      `${normalizeBaseUrl(baseUrl)}/api/daily/${encodeURIComponent(dateIso)}/submit`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          callsign: identity.callsign,
          replay: params.replay,
          publicKeyB64: identity.publicKey,
          signatureB64,
          won: params.won,
          ticks: params.ticks,
          unitsLost: params.unitsLost,
          turretsHijacked: params.turretsHijacked,
          rank: params.rank,
        }),
      }
    );
    if (!res.ok) return { ok: false };
    const body = (await res.json()) as { position?: number };
    return { ok: true, position: body.position ?? 1 };
  } catch {
    return { ok: false };
  }
}

export async function publishFortress(
  baseUrl: string,
  blueprint: FortressBlueprint,
  encodedBlueprint: string
): Promise<
  | { ok: true; code: string; displayCode: string }
  | { ok: false; error: string }
> {
  try {
    const res = await fetch(`${normalizeBaseUrl(baseUrl)}/api/fortress`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        blueprintB64: encodedBlueprint,
        mapId: blueprint.mapId,
        name: blueprint.name,
        authorCallsign: blueprint.authorCallsign,
      }),
    });
    const body = (await res.json()) as {
      code?: string;
      displayCode?: string;
      error?: string;
    };
    if (!res.ok || !body.code || !body.displayCode) {
      return { ok: false, error: body.error ?? `HTTP ${res.status}` };
    }
    return { ok: true, code: body.code, displayCode: body.displayCode };
  } catch {
    return { ok: false, error: 'Offline — signaling API unreachable.' };
  }
}

export async function fetchFortressByCode(
  baseUrl: string,
  code: string
): Promise<
  | { ok: true; fortress: RemoteFortressRecord }
  | { ok: false; error: string }
> {
  try {
    const cleaned = code.trim().toUpperCase().replace(/^FRT-/, '');
    const res = await fetch(
      `${normalizeBaseUrl(baseUrl)}/api/fortress/${encodeURIComponent(cleaned)}`,
      { method: 'GET' }
    );
    const body = (await res.json()) as Partial<RemoteFortressRecord> & {
      error?: string;
    };
    if (!res.ok || !body.blueprintB64 || !body.code) {
      return { ok: false, error: body.error ?? `Fortress not found (${res.status})` };
    }
    return { ok: true, fortress: body as RemoteFortressRecord };
  } catch {
    return { ok: false, error: 'Offline — unable to fetch fortress code.' };
  }
}

export async function reportFortressResult(
  baseUrl: string,
  code: string,
  breached: boolean
): Promise<void> {
  try {
    const cleaned = code.trim().toUpperCase().replace(/^FRT-/, '');
    await fetch(
      `${normalizeBaseUrl(baseUrl)}/api/fortress/${encodeURIComponent(cleaned)}/result`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ breached }),
      }
    );
  } catch {
    // Best-effort reporting; ignore offline errors cleanly
  }
}

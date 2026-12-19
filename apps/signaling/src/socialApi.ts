import type {
  CfD1Database,
  CfD1PreparedStatement,
  CfD1Result,
} from './cloudflare-env';
import {
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  generateRoomCode,
} from './protocol';

export const MAX_DAILY_SUBMIT_BYTES = 24 * 1024;
export const MAX_REPLAY_BYTES = 15 * 1024;
export const MAX_FORTRESS_BLUEPRINT_BYTES = 5120;
export const MAX_FORTRESS_BODY_BYTES = 8 * 1024;
export const MAX_FORTRESS_RESULT_BYTES = 1024;
export const DAILY_TOP_LIMIT = 25;
export const FORTRESS_CODE_PREFIX = 'FRT-';
export const REPLAY_SIGNING_PREFIX = 'zdb:replay:v1:';

const ED25519_PUBLIC_KEY_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;
const MAX_TICKS_BOUND = 1_000_000;
const MAX_UNITS_LOST_BOUND = 10_000;
const MAX_TURRETS_HIJACKED_BOUND = 10_000;
const MAX_FORTRESS_CREATE_ATTEMPTS = 8;

const CALLSIGN_REGEX = /^[A-Za-z0-9_-]{3,18}$/;
const MAP_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;
const FORTRESS_NAME_REGEX = /^[A-Za-z0-9 _.-]{3,32}$/;
const ISO_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const BASE64_FLEX_REGEX = /^[A-Za-z0-9+/_-]+={0,2}$/;
const VALID_RANKS = new Set(['S', 'A', 'B', 'C', 'F']);
const FORTRESS_CODE_CHAR_SET = new Set(ROOM_CODE_ALPHABET.split(''));

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });

export type OpRank = 'S' | 'A' | 'B' | 'C' | 'F';

export interface DailyScoreRecord {
  id: number;
  dateIso: string;
  callsign: string;
  publicKeyB64: string;
  won: boolean;
  ticks: number;
  unitsLost: number;
  turretsHijacked: number;
  rank: OpRank;
  replayHash: string;
  createdAt: number;
}

export interface FortressRecord {
  code: string;
  displayCode: string;
  mapId: string;
  name: string;
  authorCallsign: string;
  blueprintB64: string;
  attempts: number;
  breaches: number;
  createdAt: number;
}

interface DailyScoreRow {
  id: number;
  date_iso: string;
  callsign: string;
  public_key_b64: string;
  won: number;
  ticks: number;
  units_lost: number;
  turrets_hijacked: number;
  rank: string;
  replay_hash: string;
  created_at: number;
}

interface FortressRow {
  code: string;
  map_id: string;
  name: string;
  author_callsign: string;
  blueprint_b64: string;
  attempts: number;
  breaches: number;
  created_at: number;
}

export function isValidIsoDate(dateStr: string): boolean {
  const match = ISO_DATE_REGEX.exec(dateStr);
  if (!match || !match[1] || !match[2] || !match[3]) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

export function normalizeFortressCode(input: unknown): string | null {
  if (typeof input !== 'string') {
    return null;
  }
  let normalized = input.trim().toUpperCase();
  if (normalized.startsWith(FORTRESS_CODE_PREFIX)) {
    normalized = normalized.slice(FORTRESS_CODE_PREFIX.length);
  }
  if (normalized.length !== ROOM_CODE_LENGTH) {
    return null;
  }
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (!ch || !FORTRESS_CODE_CHAR_SET.has(ch)) {
      return null;
    }
  }
  return normalized;
}

export function formatDisplayFortressCode(code: string): string {
  const normalized = normalizeFortressCode(code);
  if (!normalized) {
    throw new Error(`Invalid fortress code: ${code}`);
  }
  return `${FORTRESS_CODE_PREFIX}${normalized}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonResponse(
  data: unknown,
  status: number,
  corsHeaders: Record<string, string>
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders,
    },
  });
}

/**
 * Reads a JSON request body while strictly bounding memory to `maxBytes`.
 */
async function readBoundedJson(
  req: Request,
  maxBytes: number
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; status: 400 | 413; error: string }
> {
  const contentLengthHeader = req.headers.get('Content-Length');
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return {
        ok: false,
        status: 413,
        error: `Request body exceeds ${maxBytes} bytes`,
      };
    }
  }

  let rawBytes: Uint8Array;
  if (req.body) {
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return {
              ok: false,
              status: 413,
              error: `Request body exceeds ${maxBytes} bytes`,
            };
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    rawBytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      rawBytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } else {
    const text = await req.text();
    rawBytes = textEncoder.encode(text);
    if (rawBytes.byteLength > maxBytes) {
      return {
        ok: false,
        status: 413,
        error: `Request body exceeds ${maxBytes} bytes`,
      };
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(rawBytes));
  } catch {
    return { ok: false, status: 400, error: 'Malformed JSON body' };
  }

  if (!isPlainRecord(parsed)) {
    return { ok: false, status: 400, error: 'JSON body must be an object' };
  }

  return { ok: true, data: parsed };
}

/**
 * Decodes standard Base64 or Base64URL into a Uint8Array<ArrayBuffer>.
 * Returns null if the input contains invalid characters or invalid padding.
 */
function decodeBase64Flexible(raw: string): Uint8Array<ArrayBuffer> | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !BASE64_FLEX_REGEX.test(trimmed)) {
    return null;
  }
  const standard = trimmed.replace(/-/g, '+').replace(/_/g, '/');
  const mod = standard.length % 4;
  if (mod === 1) {
    return null;
  }
  const padded = mod === 0 ? standard : standard + '='.repeat(4 - mod);
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(text));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return hex;
}

async function verifyEd25519ReplaySignature(
  replay: string,
  publicKeyB64: string,
  signatureB64: string
): Promise<{ ok: true } | { ok: false; status: 400 | 401; error: string }> {
  const publicKeyBytes = decodeBase64Flexible(publicKeyB64);
  if (!publicKeyBytes || publicKeyBytes.byteLength !== ED25519_PUBLIC_KEY_BYTES) {
    return {
      ok: false,
      status: 400,
      error: 'publicKeyB64 must be a valid 32-byte raw Ed25519 public key',
    };
  }

  const signatureBytes = decodeBase64Flexible(signatureB64);
  if (!signatureBytes || signatureBytes.byteLength !== ED25519_SIGNATURE_BYTES) {
    return {
      ok: false,
      status: 400,
      error: 'signatureB64 must be a valid 64-byte Ed25519 signature',
    };
  }

  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await crypto.subtle.importKey(
      'raw',
      publicKeyBytes,
      { name: 'Ed25519' },
      false,
      ['verify']
    );
  } catch {
    return { ok: false, status: 400, error: 'Invalid Ed25519 public key material' };
  }

  const signedPayload = textEncoder.encode(`${REPLAY_SIGNING_PREFIX}${replay}`);
  let valid = false;
  try {
    valid = await crypto.subtle.verify('Ed25519', cryptoKey, signatureBytes, signedPayload);
  } catch {
    valid = false;
  }

  if (!valid) {
    return { ok: false, status: 401, error: 'Invalid Ed25519 replay signature' };
  }

  return { ok: true };
}

function mapDailyScoreRow(row: DailyScoreRow): DailyScoreRecord {
  const rank: OpRank = VALID_RANKS.has(row.rank) ? (row.rank as OpRank) : 'F';
  return {
    id: row.id,
    dateIso: row.date_iso,
    callsign: row.callsign,
    publicKeyB64: row.public_key_b64,
    won: row.won === 1,
    ticks: row.ticks,
    unitsLost: row.units_lost,
    turretsHijacked: row.turrets_hijacked,
    rank,
    replayHash: row.replay_hash,
    createdAt: row.created_at,
  };
}

function mapFortressRow(row: FortressRow): FortressRecord {
  return {
    code: row.code,
    displayCode: formatDisplayFortressCode(row.code),
    mapId: row.map_id,
    name: row.name,
    authorCallsign: row.author_callsign,
    blueprintB64: row.blueprint_b64,
    attempts: row.attempts,
    breaches: row.breaches,
    createdAt: row.created_at,
  };
}

async function fetchTopDailyScores(
  db: CfD1Database,
  dateIso: string
): Promise<DailyScoreRecord[]> {
  const res = await db
    .prepare(
      'SELECT id, date_iso, callsign, public_key_b64, won, ticks, units_lost, turrets_hijacked, rank, replay_hash, created_at FROM daily_scores WHERE date_iso = ? ORDER BY won DESC, ticks ASC, units_lost ASC, id ASC LIMIT ?'
    )
    .bind(dateIso, DAILY_TOP_LIMIT)
    .all<DailyScoreRow>();
  return res.results.map(mapDailyScoreRow);
}

/**
 * Pure Web-standard HTTP router for Phase 4 Social API (`/api/daily/*` & `/api/fortress/*`).
 * Returns `null` if the request path does not belong to the Social API.
 */
export async function handleSocialRequest(
  req: Request,
  db: CfD1Database | undefined,
  corsHeaders: Record<string, string>
): Promise<Response | null> {
  const url = new URL(req.url);
  const pathname = url.pathname;

  const isDailyPath = pathname === '/api/daily' || pathname.startsWith('/api/daily/');
  const isFortressPath = pathname === '/api/fortress' || pathname.startsWith('/api/fortress/');
  if (!isDailyPath && !isFortressPath) {
    return null;
  }

  if (!db) {
    return jsonResponse(
      { ok: false, error: 'Social database binding unavailable' },
      503,
      corsHeaders
    );
  }

  // GET /api/daily/:date
  const dailyGetMatch = /^\/api\/daily\/([^/]+)\/?$/.exec(pathname);
  if (dailyGetMatch && dailyGetMatch[1]) {
    if (req.method !== 'GET') {
      return jsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, corsHeaders);
    }
    let dateIso: string;
    try {
      dateIso = decodeURIComponent(dailyGetMatch[1]);
    } catch {
      return jsonResponse({ ok: false, error: 'Malformed date encoding' }, 400, corsHeaders);
    }
    if (!isValidIsoDate(dateIso)) {
      return jsonResponse(
        { ok: false, error: 'Invalid date format; expected YYYY-MM-DD' },
        400,
        corsHeaders
      );
    }

    const topScores = await fetchTopDailyScores(db, dateIso);
    return jsonResponse({ date: dateIso, topScores }, 200, corsHeaders);
  }

  // POST /api/daily/:date/submit
  const dailySubmitMatch = /^\/api\/daily\/([^/]+)\/submit\/?$/.exec(pathname);
  if (dailySubmitMatch && dailySubmitMatch[1]) {
    if (req.method !== 'POST') {
      return jsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, corsHeaders);
    }
    let dateIso: string;
    try {
      dateIso = decodeURIComponent(dailySubmitMatch[1]);
    } catch {
      return jsonResponse({ ok: false, error: 'Malformed date encoding' }, 400, corsHeaders);
    }
    if (!isValidIsoDate(dateIso)) {
      return jsonResponse(
        { ok: false, error: 'Invalid date format; expected YYYY-MM-DD' },
        400,
        corsHeaders
      );
    }

    const bodyResult = await readBoundedJson(req, MAX_DAILY_SUBMIT_BYTES);
    if (!bodyResult.ok) {
      return jsonResponse({ ok: false, error: bodyResult.error }, bodyResult.status, corsHeaders);
    }
    const body = bodyResult.data;

    const callsign = body['callsign'];
    if (typeof callsign !== 'string' || !CALLSIGN_REGEX.test(callsign)) {
      return jsonResponse(
        { ok: false, error: 'callsign must be 3-18 chars matching [A-Za-z0-9_-]' },
        400,
        corsHeaders
      );
    }

    const replay = body['replay'];
    if (
      typeof replay !== 'string' ||
      replay.length === 0 ||
      textEncoder.encode(replay).byteLength > MAX_REPLAY_BYTES
    ) {
      return jsonResponse(
        { ok: false, error: `replay must be a non-empty string <= ${MAX_REPLAY_BYTES} bytes` },
        400,
        corsHeaders
      );
    }

    const publicKeyB64 = body['publicKeyB64'];
    const signatureB64 = body['signatureB64'];
    if (typeof publicKeyB64 !== 'string' || typeof signatureB64 !== 'string') {
      return jsonResponse(
        { ok: false, error: 'publicKeyB64 and signatureB64 strings are required' },
        400,
        corsHeaders
      );
    }

    const won = body['won'];
    const ticks = body['ticks'];
    const unitsLost = body['unitsLost'];
    const turretsHijacked = body['turretsHijacked'];
    const rank = body['rank'];

    if (typeof won !== 'boolean') {
      return jsonResponse({ ok: false, error: 'won must be a boolean' }, 400, corsHeaders);
    }
    if (
      typeof ticks !== 'number' ||
      !Number.isInteger(ticks) ||
      ticks < 0 ||
      ticks > MAX_TICKS_BOUND
    ) {
      return jsonResponse(
        { ok: false, error: `ticks must be an integer in [0, ${MAX_TICKS_BOUND}]` },
        400,
        corsHeaders
      );
    }
    if (
      typeof unitsLost !== 'number' ||
      !Number.isInteger(unitsLost) ||
      unitsLost < 0 ||
      unitsLost > MAX_UNITS_LOST_BOUND
    ) {
      return jsonResponse(
        { ok: false, error: `unitsLost must be an integer in [0, ${MAX_UNITS_LOST_BOUND}]` },
        400,
        corsHeaders
      );
    }
    if (
      typeof turretsHijacked !== 'number' ||
      !Number.isInteger(turretsHijacked) ||
      turretsHijacked < 0 ||
      turretsHijacked > MAX_TURRETS_HIJACKED_BOUND
    ) {
      return jsonResponse(
        {
          ok: false,
          error: `turretsHijacked must be an integer in [0, ${MAX_TURRETS_HIJACKED_BOUND}]`,
        },
        400,
        corsHeaders
      );
    }
    if (typeof rank !== 'string' || !VALID_RANKS.has(rank)) {
      return jsonResponse(
        { ok: false, error: 'rank must be one of S, A, B, C, F' },
        400,
        corsHeaders
      );
    }

    const sigCheck = await verifyEd25519ReplaySignature(replay, publicKeyB64, signatureB64);
    if (!sigCheck.ok) {
      return jsonResponse({ ok: false, error: sigCheck.error }, sigCheck.status, corsHeaders);
    }

    const replayHash = await sha256Hex(replay);
    const wonInt = won ? 1 : 0;
    const createdAt = Date.now();

    const insertRes = await db
      .prepare(
        'INSERT INTO daily_scores (date_iso, callsign, public_key_b64, won, ticks, units_lost, turrets_hijacked, rank, replay_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .bind(
        dateIso,
        callsign,
        publicKeyB64.trim(),
        wonInt,
        ticks,
        unitsLost,
        turretsHijacked,
        rank,
        replayHash,
        createdAt
      )
      .run();

    const insertedId = insertRes.meta?.last_row_id ?? 0;

    const betterRow = await db
      .prepare(
        'SELECT COUNT(*) AS better_count FROM daily_scores WHERE date_iso = ? AND (won > ? OR (won = ? AND ticks < ?) OR (won = ? AND ticks = ? AND units_lost < ?) OR (won = ? AND ticks = ? AND units_lost = ? AND id < ?))'
      )
      .bind(
        dateIso,
        wonInt,
        wonInt,
        ticks,
        wonInt,
        ticks,
        unitsLost,
        wonInt,
        ticks,
        unitsLost,
        insertedId
      )
      .first<{ better_count: number }>();

    const position = (betterRow?.better_count ?? 0) + 1;
    const topScores = await fetchTopDailyScores(db, dateIso);

    return jsonResponse(
      { ok: true, date: dateIso, position, topScores },
      201,
      corsHeaders
    );
  }

  // POST /api/fortress
  if (pathname === '/api/fortress' || pathname === '/api/fortress/') {
    if (req.method !== 'POST') {
      return jsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, corsHeaders);
    }

    const bodyResult = await readBoundedJson(req, MAX_FORTRESS_BODY_BYTES);
    if (!bodyResult.ok) {
      return jsonResponse({ ok: false, error: bodyResult.error }, bodyResult.status, corsHeaders);
    }
    const body = bodyResult.data;

    const blueprintB64 = body['blueprintB64'];
    if (
      typeof blueprintB64 !== 'string' ||
      blueprintB64.trim().length === 0 ||
      textEncoder.encode(blueprintB64).byteLength > MAX_FORTRESS_BLUEPRINT_BYTES
    ) {
      return jsonResponse(
        {
          ok: false,
          error: `blueprintB64 must be a non-empty string <= ${MAX_FORTRESS_BLUEPRINT_BYTES} bytes`,
        },
        400,
        corsHeaders
      );
    }

    const mapId = body['mapId'];
    if (typeof mapId !== 'string' || !MAP_ID_REGEX.test(mapId)) {
      return jsonResponse(
        { ok: false, error: 'mapId must be 1-64 chars matching [A-Za-z0-9_-]' },
        400,
        corsHeaders
      );
    }

    const rawName = body['name'];
    if (typeof rawName !== 'string') {
      return jsonResponse({ ok: false, error: 'name must be a string' }, 400, corsHeaders);
    }
    const name = rawName.trim();
    if (!FORTRESS_NAME_REGEX.test(name)) {
      return jsonResponse(
        { ok: false, error: 'name must be 3-32 safe chars matching [A-Za-z0-9 _.-]' },
        400,
        corsHeaders
      );
    }

    const authorCallsign = body['authorCallsign'];
    if (typeof authorCallsign !== 'string' || !CALLSIGN_REGEX.test(authorCallsign)) {
      return jsonResponse(
        { ok: false, error: 'authorCallsign must be 3-18 chars matching [A-Za-z0-9_-]' },
        400,
        corsHeaders
      );
    }

    const createdAt = Date.now();
    for (let attempt = 0; attempt < MAX_FORTRESS_CREATE_ATTEMPTS; attempt++) {
      const code = generateRoomCode();
      try {
        await db
          .prepare(
            'INSERT INTO fortresses (code, map_id, name, author_callsign, blueprint_b64, attempts, breaches, created_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?)'
          )
          .bind(code, mapId, name, authorCallsign, blueprintB64.trim(), createdAt)
          .run();

        return jsonResponse(
          {
            code,
            displayCode: formatDisplayFortressCode(code),
          },
          201,
          corsHeaders
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('UNIQUE') || msg.includes('PRIMARY KEY')) {
          continue;
        }
        return jsonResponse(
          { ok: false, error: 'Failed to store fortress blueprint' },
          500,
          corsHeaders
        );
      }
    }

    return jsonResponse(
      { ok: false, error: 'Unable to allocate unique fortress code' },
      503,
      corsHeaders
    );
  }

  // GET /api/fortress/:code
  const fortressGetMatch = /^\/api\/fortress\/([^/]+)\/?$/.exec(pathname);
  if (fortressGetMatch && fortressGetMatch[1]) {
    if (req.method !== 'GET') {
      return jsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, corsHeaders);
    }
    let rawCode: string;
    try {
      rawCode = decodeURIComponent(fortressGetMatch[1]);
    } catch {
      return jsonResponse({ ok: false, error: 'Malformed fortress code encoding' }, 400, corsHeaders);
    }
    const code = normalizeFortressCode(rawCode);
    if (!code) {
      return jsonResponse(
        { ok: false, error: 'Invalid 6-char fortress code' },
        400,
        corsHeaders
      );
    }

    const row = await db
      .prepare(
        'SELECT code, map_id, name, author_callsign, blueprint_b64, attempts, breaches, created_at FROM fortresses WHERE code = ?'
      )
      .bind(code)
      .first<FortressRow>();

    if (!row) {
      return jsonResponse({ ok: false, error: 'Fortress not found' }, 404, corsHeaders);
    }

    return jsonResponse(mapFortressRow(row), 200, corsHeaders);
  }

  // POST /api/fortress/:code/result
  const fortressResultMatch = /^\/api\/fortress\/([^/]+)\/result\/?$/.exec(pathname);
  if (fortressResultMatch && fortressResultMatch[1]) {
    if (req.method !== 'POST') {
      return jsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, corsHeaders);
    }
    let rawCode: string;
    try {
      rawCode = decodeURIComponent(fortressResultMatch[1]);
    } catch {
      return jsonResponse({ ok: false, error: 'Malformed fortress code encoding' }, 400, corsHeaders);
    }
    const code = normalizeFortressCode(rawCode);
    if (!code) {
      return jsonResponse(
        { ok: false, error: 'Invalid 6-char fortress code' },
        400,
        corsHeaders
      );
    }

    const bodyResult = await readBoundedJson(req, MAX_FORTRESS_RESULT_BYTES);
    if (!bodyResult.ok) {
      return jsonResponse({ ok: false, error: bodyResult.error }, bodyResult.status, corsHeaders);
    }
    const breached = bodyResult.data['breached'];
    if (typeof breached !== 'boolean') {
      return jsonResponse({ ok: false, error: 'breached must be a boolean' }, 400, corsHeaders);
    }

    const breachInc = breached ? 1 : 0;
    const updateRes = await db
      .prepare('UPDATE fortresses SET attempts = attempts + 1, breaches = breaches + ? WHERE code = ?')
      .bind(breachInc, code)
      .run();

    if ((updateRes.meta?.changes ?? 0) === 0) {
      return jsonResponse({ ok: false, error: 'Fortress not found' }, 404, corsHeaders);
    }

    const updated = await db
      .prepare(
        'SELECT code, map_id, name, author_callsign, blueprint_b64, attempts, breaches, created_at FROM fortresses WHERE code = ?'
      )
      .bind(code)
      .first<FortressRow>();

    if (!updated) {
      return jsonResponse({ ok: false, error: 'Fortress not found' }, 404, corsHeaders);
    }

    return jsonResponse(
      {
        ok: true,
        code: updated.code,
        displayCode: formatDisplayFortressCode(updated.code),
        attempts: updated.attempts,
        breaches: updated.breaches,
      },
      200,
      corsHeaders
    );
  }

  return jsonResponse({ ok: false, error: 'Not Found' }, 404, corsHeaders);
}

/**
 * Faithful in-memory D1Database implementation for localDevServer.ts and Vitest.
 * Supports the exact parameterized SQL operations used by `handleSocialRequest`.
 */
export class InMemorySocialDb implements CfD1Database {
  private nextDailyId = 1;
  private readonly dailyScores: DailyScoreRow[] = [];
  private readonly fortresses = new Map<string, FortressRow>();

  prepare(query: string): CfD1PreparedStatement {
    const normalized = query.replace(/\s+/g, ' ').trim();
    const db = this;
    let params: unknown[] = [];

    const stmt: CfD1PreparedStatement = {
      bind(...values: unknown[]): CfD1PreparedStatement {
        params = values;
        return stmt;
      },
      async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
        const res = await db.execute<T>(normalized, params);
        const firstRow = res.results[0];
        if (firstRow === undefined) {
          return null;
        }
        if (colName !== undefined && typeof firstRow === 'object' && firstRow !== null) {
          return ((firstRow as Record<string, unknown>)[colName] ?? null) as T | null;
        }
        return firstRow;
      },
      async run<T = Record<string, unknown>>(): Promise<CfD1Result<T>> {
        return db.execute<T>(normalized, params);
      },
      async all<T = Record<string, unknown>>(): Promise<CfD1Result<T>> {
        return db.execute<T>(normalized, params);
      },
    };
    return stmt;
  }

  private async execute<T>(sql: string, params: unknown[]): Promise<CfD1Result<T>> {
    // 1. INSERT INTO daily_scores
    if (sql.startsWith('INSERT INTO daily_scores')) {
      const id = this.nextDailyId++;
      const row: DailyScoreRow = {
        id,
        date_iso: String(params[0] ?? ''),
        callsign: String(params[1] ?? ''),
        public_key_b64: String(params[2] ?? ''),
        won: Number(params[3] ?? 0),
        ticks: Number(params[4] ?? 0),
        units_lost: Number(params[5] ?? 0),
        turrets_hijacked: Number(params[6] ?? 0),
        rank: String(params[7] ?? 'F'),
        replay_hash: String(params[8] ?? ''),
        created_at: Number(params[9] ?? Date.now()),
      };
      this.dailyScores.push(row);
      return {
        results: [],
        success: true,
        meta: { changes: 1, last_row_id: id },
      };
    }

    // 2. SELECT COUNT(*) AS better_count FROM daily_scores
    if (sql.startsWith('SELECT COUNT(*) AS better_count FROM daily_scores')) {
      const dateIso = String(params[0] ?? '');
      const wonInt = Number(params[1] ?? 0);
      const ticks = Number(params[3] ?? 0);
      const unitsLost = Number(params[6] ?? 0);
      const insertedId = Number(params[10] ?? 0);

      let better = 0;
      for (const r of this.dailyScores) {
        if (r.date_iso !== dateIso) continue;
        if (
          r.won > wonInt ||
          (r.won === wonInt && r.ticks < ticks) ||
          (r.won === wonInt && r.ticks === ticks && r.units_lost < unitsLost) ||
          (r.won === wonInt && r.ticks === ticks && r.units_lost === unitsLost && r.id < insertedId)
        ) {
          better += 1;
        }
      }
      return {
        results: [{ better_count: better } as unknown as T],
        success: true,
        meta: { changes: 0 },
      };
    }

    // 3. SELECT ... FROM daily_scores WHERE date_iso = ? ORDER BY ... LIMIT ?
    if (sql.startsWith('SELECT id, date_iso, callsign') && sql.includes('FROM daily_scores')) {
      const dateIso = String(params[0] ?? '');
      const limit = Number(params[1] ?? DAILY_TOP_LIMIT);
      const sorted = this.dailyScores
        .filter((r) => r.date_iso === dateIso)
        .sort((a, b) => {
          if (a.won !== b.won) return b.won - a.won;
          if (a.ticks !== b.ticks) return a.ticks - b.ticks;
          if (a.units_lost !== b.units_lost) return a.units_lost - b.units_lost;
          return a.id - b.id;
        })
        .slice(0, limit)
        .map((r) => ({ ...r }) as unknown as T);
      return { results: sorted, success: true, meta: { changes: 0 } };
    }

    // 4. INSERT INTO fortresses
    if (sql.startsWith('INSERT INTO fortresses')) {
      const code = String(params[0] ?? '');
      if (this.fortresses.has(code)) {
        throw new Error('UNIQUE constraint failed: fortresses.code');
      }
      const row: FortressRow = {
        code,
        map_id: String(params[1] ?? ''),
        name: String(params[2] ?? ''),
        author_callsign: String(params[3] ?? ''),
        blueprint_b64: String(params[4] ?? ''),
        attempts: 0,
        breaches: 0,
        created_at: Number(params[5] ?? Date.now()),
      };
      this.fortresses.set(code, row);
      return { results: [], success: true, meta: { changes: 1 } };
    }

    // 5. SELECT ... FROM fortresses WHERE code = ?
    if (sql.startsWith('SELECT code, map_id, name') && sql.includes('FROM fortresses')) {
      const code = String(params[0] ?? '');
      const row = this.fortresses.get(code);
      return {
        results: row ? ([{ ...row }] as unknown as T[]) : [],
        success: true,
        meta: { changes: 0 },
      };
    }

    // 6. UPDATE fortresses SET attempts = attempts + 1, breaches = breaches + ? WHERE code = ?
    if (sql.startsWith('UPDATE fortresses SET attempts = attempts + 1')) {
      const breachInc = Number(params[0] ?? 0);
      const code = String(params[1] ?? '');
      const row = this.fortresses.get(code);
      if (!row) {
        return { results: [], success: true, meta: { changes: 0 } };
      }
      row.attempts += 1;
      row.breaches += breachInc;
      return { results: [], success: true, meta: { changes: 1 } };
    }

    throw new Error(`InMemorySocialDb: unsupported SQL query: ${sql}`);
  }
}

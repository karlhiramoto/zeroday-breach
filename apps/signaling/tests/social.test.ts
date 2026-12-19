import { afterEach, describe, expect, it } from 'vitest';
import type { CfDurableObjectNamespace, SignalingEnv } from '../src/cloudflare-env';
import worker from '../src/index';
import {
  createLocalSignalingServer,
  type LocalSignalingServer,
} from '../src/localDevServer';
import {
  InMemorySocialDb,
  MAX_DAILY_SUBMIT_BYTES,
  MAX_FORTRESS_BLUEPRINT_BYTES,
  MAX_REPLAY_BYTES,
  REPLAY_SIGNING_PREFIX,
  isValidIsoDate,
  normalizeFortressCode,
  type DailyScoreRecord,
  type FortressRecord,
} from '../src/socialApi';

const textEncoder = new TextEncoder();

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(bin);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function isKeyPair(v: unknown): v is { publicKey: CryptoKey; privateKey: CryptoKey } {
  return typeof v === 'object' && v !== null && 'publicKey' in v && 'privateKey' in v;
}

async function generateEd25519Signer(encoding: 'base64' | 'base64url' = 'base64url') {
  const generated = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ]);
  if (!isKeyPair(generated)) {
    throw new Error('Expected Ed25519 keypair');
  }
  const keyPair = generated;
  const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
  const encode = encoding === 'base64url' ? bytesToBase64Url : bytesToBase64;
  const publicKeyB64 = encode(rawPub);

  return {
    publicKeyB64,
    async signReplay(replay: string): Promise<string> {
      const payload = textEncoder.encode(`${REPLAY_SIGNING_PREFIX}${replay}`);
      const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', keyPair.privateKey, payload));
      return encode(sig);
    },
  };
}

function createSocialWorkerEnv(withDb = true): SignalingEnv {
  const dummyDo = {} as unknown as CfDurableObjectNamespace;
  return {
    SIGNALING_ROOM: dummyDo,
    SOCIAL_DB: withDb ? new InMemorySocialDb() : undefined,
    ALLOWED_ORIGINS: '*',
  };
}

describe('socialApi.ts — Validation helpers & Worker D1 Social API', () => {
  it('validates ISO calendar dates and fortress codes strictly', () => {
    expect(isValidIsoDate('2026-12-19')).toBe(true);
    expect(isValidIsoDate('2024-02-29')).toBe(true); // leap year
    expect(isValidIsoDate('2026-02-29')).toBe(false); // non-leap year
    expect(isValidIsoDate('2026-13-01')).toBe(false);
    expect(isValidIsoDate('2026-1-5')).toBe(false);
    expect(isValidIsoDate('not-a-date')).toBe(false);

    expect(normalizeFortressCode('frt-ab23cd')).toBe('AB23CD');
    expect(normalizeFortressCode('AB23CD')).toBe('AB23CD');
    expect(normalizeFortressCode('FRT-0B23CD')).toBeNull(); // 0 forbidden
    expect(normalizeFortressCode('FRT-IB23CD')).toBeNull(); // I forbidden
    expect(normalizeFortressCode('SHORT')).toBeNull();
  });

  it('returns 503 gracefully when SOCIAL_DB binding is absent', async () => {
    const env = createSocialWorkerEnv(false);
    const res = await worker.fetch(
      new Request('https://signal.zdb.dev/api/daily/2026-12-19'),
      env
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
  });

  it('verifies real WebCrypto Ed25519 signatures (base64 & base64url) and rejects tampered/invalid signatures', async () => {
    const env = createSocialWorkerEnv(true);
    const signerUrl = await generateEd25519Signer('base64url');
    const signerStd = await generateEd25519Signer('base64');

    const replay1 = JSON.stringify({ seed: 101, cmds: ['BREACH', 'EXTRACT'] });
    const sig1 = await signerUrl.signReplay(replay1);

    // Valid base64url Ed25519 submission
    const okRes1 = await worker.fetch(
      new Request('https://signal.zdb.dev/api/daily/2026-12-19/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          callsign: 'GHOST_01',
          replay: replay1,
          publicKeyB64: signerUrl.publicKeyB64,
          signatureB64: sig1,
          won: true,
          ticks: 1800,
          unitsLost: 1,
          turretsHijacked: 3,
          rank: 'S',
        }),
      }),
      env
    );
    expect(okRes1.status).toBe(201);
    const okBody1 = (await okRes1.json()) as {
      ok: boolean;
      position: number;
      topScores: DailyScoreRecord[];
    };
    expect(okBody1.ok).toBe(true);
    expect(okBody1.position).toBe(1);
    expect(okBody1.topScores).toHaveLength(1);
    expect(okBody1.topScores[0]?.callsign).toBe('GHOST_01');

    // Valid standard base64 Ed25519 submission (faster win -> takes position 1!)
    const replay2 = JSON.stringify({ seed: 101, cmds: ['BLITZ'] });
    const sig2 = await signerStd.signReplay(replay2);
    const okRes2 = await worker.fetch(
      new Request('https://signal.zdb.dev/api/daily/2026-12-19/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          callsign: 'ZERO-DAY',
          replay: replay2,
          publicKeyB64: signerStd.publicKeyB64,
          signatureB64: sig2,
          won: true,
          ticks: 1200,
          unitsLost: 0,
          turretsHijacked: 4,
          rank: 'S',
        }),
      }),
      env
    );
    expect(okRes2.status).toBe(201);
    const okBody2 = (await okRes2.json()) as {
      ok: boolean;
      position: number;
      topScores: DailyScoreRecord[];
    };
    expect(okBody2.position).toBe(1);
    expect(okBody2.topScores.map((s) => s.callsign)).toEqual(['ZERO-DAY', 'GHOST_01']);

    // Tampered replay with original signature -> 401
    const tamperedRes = await worker.fetch(
      new Request('https://signal.zdb.dev/api/daily/2026-12-19/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          callsign: 'GHOST_01',
          replay: `${replay1}-tampered`,
          publicKeyB64: signerUrl.publicKeyB64,
          signatureB64: sig1,
          won: true,
          ticks: 500,
          unitsLost: 0,
          turretsHijacked: 5,
          rank: 'S',
        }),
      }),
      env
    );
    expect(tamperedRes.status).toBe(401);

    // Wrong key paired with valid signature -> 401
    const wrongKeyRes = await worker.fetch(
      new Request('https://signal.zdb.dev/api/daily/2026-12-19/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          callsign: 'SPOOFED',
          replay: replay1,
          publicKeyB64: signerStd.publicKeyB64,
          signatureB64: sig1,
          won: true,
          ticks: 500,
          unitsLost: 0,
          turretsHijacked: 2,
          rank: 'S',
        }),
      }),
      env
    );
    expect(wrongKeyRes.status).toBe(401);

    // Malformed key length -> 400
    const badKeyRes = await worker.fetch(
      new Request('https://signal.zdb.dev/api/daily/2026-12-19/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          callsign: 'BADKEY',
          replay: replay1,
          publicKeyB64: 'AAAA',
          signatureB64: sig1,
          won: true,
          ticks: 500,
          unitsLost: 0,
          turretsHijacked: 0,
          rank: 'A',
        }),
      }),
      env
    );
    expect(badKeyRes.status).toBe(400);
  });

  it('orders daily leaderboard by won DESC, ticks ASC, units_lost ASC and rejects invalid dates / oversized payloads', async () => {
    const env = createSocialWorkerEnv(true);
    const signer = await generateEd25519Signer('base64url');

    const submitScore = async (
      callsign: string,
      won: boolean,
      ticks: number,
      unitsLost: number,
      rank: string
    ) => {
      const replay = JSON.stringify({ callsign, ticks, won });
      const signatureB64 = await signer.signReplay(replay);
      return worker.fetch(
        new Request('https://signal.zdb.dev/api/daily/2026-12-20/submit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            callsign,
            replay,
            publicKeyB64: signer.publicKeyB64,
            signatureB64,
            won,
            ticks,
            unitsLost,
            turretsHijacked: 1,
            rank,
          }),
        }),
        env
      );
    };

    expect((await submitScore('LOSS_FAST', false, 600, 3, 'F')).status).toBe(201);
    expect((await submitScore('WIN_SLOW', true, 2400, 2, 'B')).status).toBe(201);
    expect((await submitScore('WIN_FAST_LOSSY', true, 1500, 4, 'A')).status).toBe(201);
    expect((await submitScore('WIN_FAST_CLEAN', true, 1500, 0, 'S')).status).toBe(201);

    const getRes = await worker.fetch(
      new Request('https://signal.zdb.dev/api/daily/2026-12-20'),
      env
    );
    expect(getRes.status).toBe(200);
    const board = (await getRes.json()) as { date: string; topScores: DailyScoreRecord[] };
    expect(board.date).toBe('2026-12-20');
    expect(board.topScores.map((s) => s.callsign)).toEqual([
      'WIN_FAST_CLEAN',
      'WIN_FAST_LOSSY',
      'WIN_SLOW',
      'LOSS_FAST',
    ]);

    // Invalid date -> 400
    const badDate = await worker.fetch(
      new Request('https://signal.zdb.dev/api/daily/2026-02-30'),
      env
    );
    expect(badDate.status).toBe(400);

    // Oversized body (> 24 KB) -> 413
    const hugeBody = JSON.stringify({
      callsign: 'HUGE_RUN',
      replay: 'x'.repeat(MAX_DAILY_SUBMIT_BYTES + 100),
      publicKeyB64: signer.publicKeyB64,
      signatureB64: 'A'.repeat(86),
      won: true,
      ticks: 100,
      unitsLost: 0,
      turretsHijacked: 0,
      rank: 'S',
    });
    const hugeRes = await worker.fetch(
      new Request('https://signal.zdb.dev/api/daily/2026-12-20/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: hugeBody,
      }),
      env
    );
    expect(hugeRes.status).toBe(413);

    // Replay > 15 KB inside < 24 KB body -> 400
    const bigReplay = 'r'.repeat(MAX_REPLAY_BYTES + 10);
    const bigReplayRes = await worker.fetch(
      new Request('https://signal.zdb.dev/api/daily/2026-12-20/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          callsign: 'BIG_REPLAY',
          replay: bigReplay,
          publicKeyB64: signer.publicKeyB64,
          signatureB64: await signer.signReplay(bigReplay),
          won: true,
          ticks: 100,
          unitsLost: 0,
          turretsHijacked: 0,
          rank: 'S',
        }),
      }),
      env
    );
    expect(bigReplayRes.status).toBe(400);
  });

  it('creates, fetches, tracks attempts/breaches, and validates custom fortress blueprints', async () => {
    const env = createSocialWorkerEnv(true);

    // Create fortress
    const createRes = await worker.fetch(
      new Request('https://signal.zdb.dev/api/fortress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          blueprintB64: 'eyJ2ZXJzaW9uIjoxLCJtYXBJZCI6Im5lb24tdmF1bHQifQ==',
          mapId: 'neon-vault',
          name: 'Iron Citadel v1',
          authorCallsign: 'ARCH_01',
        }),
      }),
      env
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { code: string; displayCode: string };
    expect(created.code).toHaveLength(6);
    expect(created.code).not.toMatch(/[0O1I]/);
    expect(created.displayCode).toBe(`FRT-${created.code}`);

    // Fetch via FRT-XXXXXX display code
    const getRes = await worker.fetch(
      new Request(`https://signal.zdb.dev/api/fortress/${created.displayCode}`),
      env
    );
    expect(getRes.status).toBe(200);
    const fetched = (await getRes.json()) as FortressRecord;
    expect(fetched.code).toBe(created.code);
    expect(fetched.name).toBe('Iron Citadel v1');
    expect(fetched.attempts).toBe(0);
    expect(fetched.breaches).toBe(0);

    // Record failed attempt
    const res1 = await worker.fetch(
      new Request(`https://signal.zdb.dev/api/fortress/${created.code}/result`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ breached: false }),
      }),
      env
    );
    expect(res1.status).toBe(200);
    expect(await res1.json()).toMatchObject({ ok: true, attempts: 1, breaches: 0 });

    // Record successful breach
    const res2 = await worker.fetch(
      new Request(`https://signal.zdb.dev/api/fortress/${created.displayCode}/result`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ breached: true }),
      }),
      env
    );
    expect(res2.status).toBe(200);
    expect(await res2.json()).toMatchObject({ ok: true, attempts: 2, breaches: 1 });

    // Missing fortress -> 404
    const missingRes = await worker.fetch(
      new Request('https://signal.zdb.dev/api/fortress/AB23CD'),
      env
    );
    expect(missingRes.status).toBe(404);

    // Oversized blueprint (> 5120 bytes) -> 400
    const oversizedRes = await worker.fetch(
      new Request('https://signal.zdb.dev/api/fortress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          blueprintB64: 'A'.repeat(MAX_FORTRESS_BLUEPRINT_BYTES + 1),
          mapId: 'neon-vault',
          name: 'Too Big',
          authorCallsign: 'ARCH_01',
        }),
      }),
      env
    );
    expect(oversizedRes.status).toBe(400);
  });
});

describe('localDevServer.ts — Local Social API Integration', () => {
  let server: LocalSignalingServer | null = null;

  afterEach(async () => {
    if (server) {
      await server.stop();
      server = null;
    }
  });

  it('serves /api/daily and /api/fortress over real HTTP via InMemorySocialDb', async () => {
    server = createLocalSignalingServer({ host: '127.0.0.1', port: 0 });
    const { url } = await server.start();

    const signer = await generateEd25519Signer('base64url');
    const replay = JSON.stringify({ map: 'daily', ticks: 950 });
    const signatureB64 = await signer.signReplay(replay);

    // Submit daily score over real HTTP
    const submitRes = await fetch(`${url}/api/daily/2026-12-19/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        callsign: 'LOCAL_OP',
        replay,
        publicKeyB64: signer.publicKeyB64,
        signatureB64,
        won: true,
        ticks: 950,
        unitsLost: 0,
        turretsHijacked: 2,
        rank: 'S',
      }),
    });
    expect(submitRes.status).toBe(201);
    const submitBody = (await submitRes.json()) as {
      ok: boolean;
      position: number;
      topScores: DailyScoreRecord[];
    };
    expect(submitBody.ok).toBe(true);
    expect(submitBody.position).toBe(1);

    // Fetch daily leaderboard
    const dailyRes = await fetch(`${url}/api/daily/2026-12-19`);
    expect(dailyRes.status).toBe(200);
    const dailyBody = (await dailyRes.json()) as { topScores: DailyScoreRecord[] };
    expect(dailyBody.topScores).toHaveLength(1);
    expect(dailyBody.topScores[0]?.callsign).toBe('LOCAL_OP');

    // Create + fetch + update fortress over real HTTP
    const createFort = await fetch(`${url}/api/fortress`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        blueprintB64: 'eyJ2ZXJzaW9uIjoxfQ==',
        mapId: 'cyber-grid',
        name: 'Local Bastion',
        authorCallsign: 'LOCAL_OP',
      }),
    });
    expect(createFort.status).toBe(201);
    const { code, displayCode } = (await createFort.json()) as {
      code: string;
      displayCode: string;
    };
    expect(displayCode).toBe(`FRT-${code}`);

    const resultFort = await fetch(`${url}/api/fortress/${code}/result`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ breached: true }),
    });
    expect(resultFort.status).toBe(200);
    expect(await resultFort.json()).toMatchObject({ ok: true, attempts: 1, breaches: 1 });
  });
});

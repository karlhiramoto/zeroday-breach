import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

const SCREENSHOT_DIR =
  process.env.ZDB_SCREENSHOT_DIR ||
  path.resolve(process.cwd(), 'test-results', 'screenshots');

function ensureScreenshotDir(): void {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
}

async function stopProcessCleanly(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null) return;
  const exitPromise = new Promise<void>((resolve) => {
    proc.once('exit', () => resolve());
    proc.once('close', () => resolve());
  });
  if (process.platform === 'win32' && proc.pid) {
    try {
      execFileSync('taskkill', ['/T', '/F', '/PID', String(proc.pid)], {
        stdio: 'ignore',
      });
    } catch {
      proc.kill();
    }
  } else {
    proc.kill('SIGTERM');
  }
  await Promise.race([
    exitPromise,
    new Promise<void>((r) => setTimeout(r, 3000)),
  ]);
}

async function startLocalSignalingProcess(
  port: number
): Promise<{ proc: ChildProcess; url: string }> {
  const repoRoot = path.resolve(process.cwd(), '..', '..');
  const scriptPath = path.join(
    repoRoot,
    'apps',
    'signaling',
    'src',
    'localDevServer.ts'
  );
  const tsxCli = path.join(
    repoRoot,
    'node_modules',
    'tsx',
    'dist',
    'cli.mjs'
  );

  const proc = spawn(process.execPath, [tsxCli, scriptPath], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
    },
    stdio: 'ignore',
  });

  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/api/health`);
      if (res.ok) {
        return { proc, url };
      }
    } catch {
      // Server still starting
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  await stopProcessCleanly(proc);
  throw new Error(`Timed out waiting for local signaling server at ${url}`);
}

function parseTelemetry(text: string): {
  tick: number;
  wsClosed: boolean;
  desyncs: number;
} {
  const tickMatch = text.match(/TICK\s+(\d+)/);
  const wsClosed = text.includes('P2P_WS CLOSED');
  const desyncMatch = text.match(/DESYNCS\s+(\d+)/);
  return {
    tick: tickMatch ? Number(tickMatch[1]) : 0,
    wsClosed,
    desyncs: desyncMatch ? Number(desyncMatch[1]) : -1,
  };
}

test.describe('Phase 2 Pure-STUN WebRTC 2-Tab AI-vs-AI P2P Lockstep', () => {
  let sigProc: ChildProcess | null = null;
  let sigUrl = '';

  test.beforeAll(async () => {
    const port = 18787 + Math.floor(Math.random() * 500);
    const started = await startLocalSignalingProcess(port);
    sigProc = started.proc;
    sigUrl = started.url;
  });

  test.afterAll(async () => {
    await stopProcessCleanly(sigProc);
    sigProc = null;
  });

  test('2-tab Host + Guest WebRTC handshake, WS close, P2P chat/ping, identical checkpoint hashes (ticks 20/40/60), and mid-match disconnect UI', async ({
    browser,
  }) => {
    test.setTimeout(60_000);
    ensureScreenshotDir();

    const hostCtx = await browser.newContext({
      viewport: { width: 1280, height: 720 },
    });
    const guestCtx = await browser.newContext({
      viewport: { width: 1280, height: 720 },
    });

    const hostPage = await hostCtx.newPage();
    const guestPage = await guestCtx.newPage();

    const errors: string[] = [];
    for (const [label, page] of [
      ['host', hostPage],
      ['guest', guestPage],
    ] as const) {
      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          errors.push(`[${label} console] ${msg.text()}`);
        }
      });
      page.on('pageerror', (err) => {
        errors.push(`[${label} pageerror] ${err.message}`);
      });
    }

    try {
      // 1. Host opens app with ?signaling=... and creates a room
      await hostPage.goto(`/?signaling=${encodeURIComponent(sigUrl)}`, {
        waitUntil: 'networkidle',
      });
      await hostPage.getByTestId('btn-multiplayer-p2p').click();
      await expect(hostPage.getByTestId('p2p-lobby-overlay')).toBeVisible();
      await hostPage.getByTestId('btn-create-room').click();

      const roomCodeEl = hostPage.getByTestId('room-code-display');
      await expect(roomCodeEl).toHaveText(/^ZDB-[A-Z0-9]{6}$/, {
        timeout: 10_000,
      });
      const displayCode = ((await roomCodeEl.textContent()) ?? '').trim();
      const rawCode = displayCode.replace(/^ZDB-/, '');

      // 2. Guest opens deep link /join/<code>?signaling=... (and URL cleans up via replaceState)
      await guestPage.goto(
        `/join/${rawCode}?signaling=${encodeURIComponent(sigUrl)}`,
        { waitUntil: 'networkidle' }
      );
      await expect(guestPage.getByTestId('p2p-lobby-overlay')).toBeVisible();
      expect(new URL(guestPage.url()).pathname).toBe('/');

      // 3. Assert BOTH peers connect over real WebRTC DataChannel AND close signaling WS immediately!
      await expect(hostPage.getByTestId('p2p-transport-badge')).toContainText(
        'SIGNALING WS CLOSED',
        { timeout: 15_000 }
      );
      await expect(guestPage.getByTestId('p2p-transport-badge')).toContainText(
        'SIGNALING WS CLOSED',
        { timeout: 15_000 }
      );

      // 4. Verify live P2P Lobby Chat directly over RTCDataChannel (with signaling WS already closed!)
      await hostPage.getByTestId('p2p-chat-input').fill('HELLO_P2P_DIRECT');
      await hostPage.getByTestId('btn-p2p-chat-send').click();
      await expect(guestPage.getByTestId('p2p-chat-log')).toContainText(
        'HELLO_P2P_DIRECT',
        { timeout: 5_000 }
      );

      // 5. Both enable AI Auto-Pilot + Ready, capture Lobby screenshot, Host starts match
      await hostPage.getByTestId('btn-p2p-autopilot').click();
      await guestPage.getByTestId('btn-p2p-autopilot').click();
      await hostPage.getByTestId('btn-p2p-ready').click();
      await guestPage.getByTestId('btn-p2p-ready').click();

      await hostPage.screenshot({
        path: path.join(SCREENSHOT_DIR, 'p2p-multiplayer-lobby.png'),
      });

      await hostPage.getByTestId('btn-p2p-start').click();

      // 6. Verify both tabs enter live P2P match HUD
      await expect(hostPage.getByTestId('match-hud')).toBeVisible({
        timeout: 10_000,
      });
      await expect(guestPage.getByTestId('match-hud')).toBeVisible({
        timeout: 10_000,
      });

      // Enable Perf & Checksum Telemetry on both tabs
      await hostPage.getByTestId('btn-telemetry').click();
      await guestPage.getByTestId('btn-telemetry').click();

      // 7. Send a live P2P Tactical Ping (BREACH) from Host -> verify Guest receives it!
      await hostPage.getByTestId('btn-ping-breach').click();
      await expect(guestPage.getByTestId('p2p-ping-banner')).toContainText(
        'BREACH',
        { timeout: 5_000 }
      );

      // 8. Wait for >= 60 lockstep ticks AND >= 3 verified remote hash exchanges on BOTH tabs
      await expect
        .poll(
          async () => {
            const hEl = hostPage.getByTestId('telemetry-overlay');
            const gEl = guestPage.getByTestId('telemetry-overlay');
            const hTick = parseTelemetry((await hEl.textContent()) ?? '').tick;
            const gTick = parseTelemetry((await gEl.textContent()) ?? '').tick;
            const hVer = Number((await hEl.getAttribute('data-verified-hashes')) ?? '0');
            const gVer = Number((await gEl.getAttribute('data-verified-hashes')) ?? '0');
            return hTick >= 60 && gTick >= 60 && hVer >= 3 && gVer >= 3;
          },
          { timeout: 15_000, intervals: [250] }
        )
        .toBe(true);

      const hostEl = hostPage.getByTestId('telemetry-overlay');
      const guestEl = guestPage.getByTestId('telemetry-overlay');
      const hostTel = parseTelemetry((await hostEl.textContent()) ?? '');
      const guestTel = parseTelemetry((await guestEl.textContent()) ?? '');

      expect(hostTel.wsClosed).toBe(true);
      expect(guestTel.wsClosed).toBe(true);
      expect(hostTel.desyncs).toBe(0);
      expect(guestTel.desyncs).toBe(0);
      await expect(hostPage.getByTestId('p2p-desync-banner')).toBeHidden();
      await expect(guestPage.getByTestId('p2p-desync-banner')).toBeHidden();

      // Strictly compare checkpoint state hashes at ticks 20, 40, and 60 across BOTH tabs!
      const hostCheckpoints = JSON.parse(
        (await hostEl.getAttribute('data-checkpoints')) ?? '{}'
      ) as Record<string, string>;
      const guestCheckpoints = JSON.parse(
        (await guestEl.getAttribute('data-checkpoints')) ?? '{}'
      ) as Record<string, string>;

      for (const cpTick of ['20', '40', '60']) {
        expect(hostCheckpoints[cpTick]).toMatch(/^0x[0-9a-f]{8}$/);
        expect(guestCheckpoints[cpTick]).toBe(hostCheckpoints[cpTick]);
      }

      // 9. Close Guest mid-match -> assert Host cleanly shows Peer Disconnected modal (no freeze!)
      await guestPage.close();
      await expect(hostPage.getByTestId('p2p-disconnect-modal')).toBeVisible({
        timeout: 10_000,
      });

      // Assert zero console or uncaught page errors on both tabs
      expect(errors, `Browser errors: ${errors.join('; ')}`).toEqual([]);
    } finally {
      await hostCtx.close();
      await guestCtx.close();
    }
  });
});

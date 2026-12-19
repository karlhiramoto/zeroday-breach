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

async function startLocalSocialServer(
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
  const tsxCli = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');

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
      if (res.ok) return { proc, url };
    } catch {
      // Starting up
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  await stopProcessCleanly(proc);
  throw new Error(`Timed out waiting for local social server at ${url}`);
}

test.describe('Phase 4 Modes, Daily Cyber-Op & Fortress Builder E2E', () => {
  let sigProc: ChildProcess | null = null;
  let sigUrl = '';

  test.beforeAll(async () => {
    const port = 19400 + Math.floor(Math.random() * 400);
    const started = await startLocalSocialServer(port);
    sigProc = started.proc;
    sigUrl = started.url;
  });

  test.afterAll(async () => {
    await stopProcessCleanly(sigProc);
    sigProc = null;
  });

  test('Red vs Blue Heist, Daily Cyber-Op briefing/launch, and Fortress Builder publish -> fetch -> attack', async ({
    page,
  }) => {
    test.setTimeout(45_000);
    ensureScreenshotDir();

    const errors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });
    page.on('pageerror', (err) => errors.push(err.message));

    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(`/?signaling=${encodeURIComponent(sigUrl)}`, {
      waitUntil: 'networkidle',
    });

    // 1. RED VS BLUE HEIST launch & live rendering
    await page.getByTestId('btn-play-rvb').click();
    await expect(page.getByTestId('match-hud')).toBeVisible();
    await page.waitForTimeout(450);

    // Return to Title Menu
    await page.getByRole('button', { name: 'MENU' }).click();
    await expect(page.getByTestId('title-overlay')).toBeVisible();

    // 2. DAILY CYBER-OP modal renders today's UTC Op + live leaderboard + launches cleanly
    await page.getByTestId('btn-daily-op').click();
    const dailyModal = page.getByTestId('daily-op-modal');
    await expect(dailyModal).toBeVisible();
    await expect(page.getByTestId('daily-op-meta')).toContainText('RED VS BLUE');
    await expect(page.getByTestId('daily-leaderboard')).not.toContainText(
      'Fetching',
      { timeout: 8_000 }
    );
    await page.getByTestId('btn-launch-daily-op').click();
    await expect(page.getByTestId('match-hud')).toBeVisible();
    await page.waitForTimeout(350);

    // Return to Title Menu
    await page.getByRole('button', { name: 'MENU' }).click();
    await expect(page.getByTestId('title-overlay')).toBeVisible();

    // 3. FORTRESS BUILDER: configure 2 upgrades, publish -> FRT-XXXXXX -> load -> attack!
    await page.getByTestId('btn-fortress-builder').click();
    await expect(page.getByTestId('fortress-modal')).toBeVisible();

    await page.getByTestId('fortress-name-input').fill('NEON AEGIS FORT');
    const slotSelects = page.locator('[data-testid^="fortress-slot-"]');
    expect(await slotSelects.count()).toBeGreaterThanOrEqual(2);
    await slotSelects.nth(0).selectOption('FIREWALL');
    await slotSelects.nth(1).selectOption('IDS');
    await expect(page.getByTestId('fortress-budget')).toContainText('2 / 4');

    await page.getByTestId('btn-publish-fortress').click();
    const publishedBadge = page.getByTestId('fortress-published-code');
    await expect(publishedBadge).toBeVisible({ timeout: 8_000 });
    await expect(publishedBadge).toHaveText(/^PUBLISHED: FRT-[A-Z0-9]{6}$/);

    // Capture Phase 4 Fortress Builder screenshot
    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, 'phase4-fortress-builder.png'),
    });

    // Click ATTACK FORTRESS (fetches GET /api/fortress/:code and applies blueprint)
    await page.getByTestId('btn-attack-fortress').click();
    await expect(page.getByTestId('match-hud')).toBeVisible({ timeout: 8_000 });
    await page.waitForTimeout(450);

    expect(errors, `Browser errors: ${errors.join('; ')}`).toEqual([]);
  });
});

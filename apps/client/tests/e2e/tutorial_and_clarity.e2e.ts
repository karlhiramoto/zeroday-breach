import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

const SCREENSHOT_DIR =
  process.env.ZDB_SCREENSHOT_DIR ||
  path.resolve(process.cwd(), 'test-results', 'screenshots');

function ensureScreenshotDir(): void {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
}

test('Interactive 5-Step Tutorial, ? HOW TO PLAY modal, and 3D Floating Battlefield Callouts', async ({
  page,
}) => {
  ensureScreenshotDir();

  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/', { waitUntil: 'networkidle' });

  // 1. Open ? HOW TO PLAY modal on Title Screen and close cleanly
  await page.getByTestId('btn-help-title').click();
  const helpModal = page.getByTestId('help-modal');
  await expect(helpModal).toBeVisible();
  await expect(helpModal).toContainText('2 WAYS TO WIN');
  await expect(helpModal).toContainText('AIR-GAPPED VAULT');
  await page.getByTestId('btn-help-close').click();
  await expect(helpModal).toBeHidden();

  // 2. Start Solo vs AI -> Step 1/5 tutorial banner + 3D floating battlefield labels visible, SIM-LAB bar hidden
  await page.getByTestId('btn-play-solo').click();
  await expect(page.getByTestId('match-hud')).toBeVisible();
  await expect(page.getByTestId('simlab-bar')).toBeHidden();

  const tutBanner = page.getByTestId('tutorial-banner');
  await expect(tutBanner).toBeVisible();
  await expect(tutBanner).toContainText('1/5 MOVE SQUAD');

  const labelsLayer = page.getByTestId('world-labels-layer');
  await expect(labelsLayer).toBeVisible();
  await expect(labelsLayer).toContainText('YOUR CORE');
  await expect(labelsLayer).toContainText('AIR-GAPPED VAULT');
  await expect(labelsLayer).toContainText('ENEMY CORE');

  // Assert floating YOUR CORE and ENEMY CORE labels are strictly inside viewport
  for (const labelText of ['YOUR CORE', 'ENEMY CORE']) {
    const box = await labelsLayer
      .locator('.zdb-world-label', { hasText: labelText })
      .first()
      .boundingBox();
    expect(box, `${labelText} bounding box`).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(1280);
  }

  // Enable Perf Telemetry to verify draw calls < 40 even with selection rings + labels
  await page.getByTestId('btn-telemetry').click();
  const telemetry = page.getByTestId('telemetry-overlay');
  await expect(telemetry).toBeVisible();
  await page.waitForTimeout(300);

  // Capture visual screenshot showing tutorial banner + floating 3D callouts + role sub-labels
  await page.screenshot({
    path: path.join(SCREENSHOT_DIR, 'tutorial-and-labels.png'),
  });

  const telText = (await telemetry.textContent()) ?? '';
  const dcMatch = telText.match(/DC\s+(\d+)/);
  expect(dcMatch).not.toBeNull();
  expect(Number(dcMatch![1])).toBeLessThan(40);

  // 3. Advance Step 1 (MOVE) by tapping the arena street near center
  await page.mouse.click(640, 360);
  await expect(tutBanner).toContainText('2/5 REINFORCE', { timeout: 5_000 });

  // 4. Advance Step 2 (TRAIN) by clicking ENFORCER
  await page.getByTestId('btn-train-enforcer').click();
  await expect(tutBanner).toContainText('3/5 ENTER CYBERSPACE', {
    timeout: 5_000,
  });

  // 5. Advance Step 3 (NET_LENS) by clicking [ NET LENS ] -> assert SERVER callout appears
  await page.getByTestId('btn-net-lens').click();
  await expect(tutBanner).toContainText('4/5 LAUNCH DAEMON', {
    timeout: 5_000,
  });
  await expect(labelsLayer).toContainText('SERVER', { timeout: 3_000 });

  // 6. Dismiss tutorial cleanly with SKIP
  await page.getByTestId('tutorial-skip').click();
  await expect(tutBanner).toBeHidden();

  // 7. Return to Title via MENU -> PERF telemetry overlay hidden on Title Screen; SIM-LAB shows simlab-bar
  await page.getByRole('button', { name: 'MENU' }).click();
  await expect(page.getByTestId('title-overlay')).toBeVisible();
  await expect(telemetry).toBeHidden();

  await page.getByTestId('btn-sim-lab').click();
  await expect(page.getByTestId('simlab-bar')).toBeVisible();

  expect(errors, `Browser errors: ${errors.join('; ')}`).toEqual([]);
});

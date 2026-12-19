import path from 'node:path';
import fs from 'node:fs';
import { expect, test } from '@playwright/test';

const SCREENSHOT_DIR =
  process.env.ZDB_SCREENSHOT_DIR ||
  path.resolve(process.cwd(), 'test-results', 'screenshots');

function ensureScreenshotDir(): void {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
}

interface ViewportSpec {
  name: string;
  width: number;
  height: number;
  captureTitle: boolean;
  captureCyber: boolean;
}

const VIEWPORTS: ViewportSpec[] = [
  {
    name: 'desktop',
    width: 1280,
    height: 720,
    captureTitle: true,
    captureCyber: true,
  },
  {
    name: 'mobile-landscape',
    width: 844,
    height: 390,
    captureTitle: false,
    captureCyber: false,
  },
  {
    name: 'mobile-portrait',
    width: 390,
    height: 844,
    captureTitle: false,
    captureCyber: true,
  },
];

for (const vp of VIEWPORTS) {
  test(`ZERO DAY BREACH visual & SIM-LAB smoke (${vp.name} ${vp.width}x${vp.height})`, async ({
    page,
  }) => {
    ensureScreenshotDir();

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.goto('/', { waitUntil: 'networkidle' });

    // 1. Verify WebGL canvas & Title Screen over live AI-vs-AI attract battle
    const canvas = page.locator('#game-canvas');
    await expect(canvas).toBeVisible();
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThanOrEqual(vp.width - 2);
    expect(box!.height).toBeGreaterThanOrEqual(vp.height - 2);

    const titleOverlay = page.getByTestId('title-overlay');
    await expect(titleOverlay).toBeVisible();

    // Let attract battle render several frames
    await page.waitForTimeout(700);

    if (vp.captureTitle) {
      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, `${vp.name}-title.png`),
      });
    }

    // 2. Launch SIM-LAB AI-vs-AI at 4x + enable Perf & Checksum Telemetry
    await page.getByTestId('btn-sim-lab').click();
    await expect(titleOverlay).toBeHidden();
    await expect(page.getByTestId('match-hud')).toBeVisible();
    await expect(page.getByTestId('simlab-bar')).toBeVisible();

    await page.getByTestId('btn-speed-4x').click();
    await page.getByTestId('btn-telemetry').click();

    const telemetry = page.getByTestId('telemetry-overlay');
    await expect(telemetry).toBeVisible();

    // Let AI-vs-AI battle run at 4x so operatives move & combat starts
    await page.waitForTimeout(1100);
    const telemetryText = (await telemetry.textContent()) ?? '';
    expect(telemetryText).toContain('FPS');
    expect(telemetryText).toContain('DC');
    expect(telemetryText).toContain('TIER');
    expect(telemetryText).toContain('HASH 0x');

    // Verify draw calls remain within budget (< 40)
    const dcMatch = telemetryText.match(/DC\s+(\d+)/);
    expect(dcMatch).not.toBeNull();
    const drawCalls = Number(dcMatch![1]);
    expect(drawCalls).toBeGreaterThan(0);
    expect(drawCalls).toBeLessThan(40);

    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, `${vp.name}-simlab-meatspace.png`),
    });

    // 3. Toggle [ NET LENS ] -> Cyberspace scanline dissolve
    const lensBtn = page.getByTestId('btn-net-lens');
    await lensBtn.click();
    await expect(lensBtn).toHaveAttribute('aria-pressed', 'true');
    await page.waitForTimeout(650); // Allow 0.35s GLSL dissolve to finish

    if (vp.captureCyber) {
      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, `${vp.name}-simlab-cyberspace.png`),
      });
    }

    // 4. Verify zero console or uncaught page errors
    expect(consoleErrors, `Console errors: ${consoleErrors.join('; ')}`).toEqual(
      []
    );
    expect(pageErrors, `Page errors: ${pageErrors.join('; ')}`).toEqual([]);
  });
}

test('Phase 3 Transport Cascade bar and Nearby (LAN / BLE) tab render cleanly on Web PWA', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/', { waitUntil: 'networkidle' });

  await page.getByTestId('btn-multiplayer-p2p').click();
  await expect(page.getByTestId('p2p-lobby-overlay')).toBeVisible();

  // Verify Transport Cascade Bar displays LAN -> BLE -> CF STUN
  const cascade = page.getByTestId('transport-cascade-bar');
  await expect(cascade).toBeVisible();
  await expect(cascade).toContainText('1. LOCAL LAN (NATIVE APP ONLY)');
  await expect(cascade).toContainText('2. BLE GATT (NATIVE APP ONLY)');
  await expect(cascade).toContainText('3. CF FREE STUN (ACTIVE)');

  // Open NEARBY (LAN / BLE) tab and verify dynamic zdb-lan:// decode + QR + Auto-Fallback
  await page.getByTestId('tab-p2p-nearby').click();
  const nearbyPanel = page.getByTestId('p2p-nearby-panel');
  await expect(nearbyPanel).toBeVisible();
  await expect(page.getByTestId('lan-qr-preview')).toBeHidden();

  // Invalid LAN QR payload -> error toast, QR remains hidden
  await page.getByTestId('input-lan-qr').fill('http://evil.example.com:80');
  await page.getByTestId('btn-connect-lan').click();
  await expect(page.getByRole('status')).toContainText('Invalid zdb-lan://');
  await expect(page.getByTestId('lan-qr-preview')).toBeHidden();

  // Valid local LAN payload -> decodes cleanly and renders scannable QR preview
  await page.getByTestId('input-lan-qr').fill('zdb-lan://192.168.1.42:7777');
  await page.getByTestId('btn-connect-lan').click();
  await expect(page.getByTestId('lan-qr-preview')).toBeVisible();
  await expect(page.getByTestId('lan-qr-preview')).toContainText(
    'zdb-lan://192.168.1.42:7777'
  );
  await expect(page.getByRole('status')).toContainText('192.168.1.42:7777');

  await page.getByTestId('btn-nearby-fallback-stun').click();
  await expect(nearbyPanel).toBeHidden();
  await expect(page.getByTestId('btn-create-room')).toBeVisible();

  expect(errors, `Browser errors: ${errors.join('; ')}`).toEqual([]);
});

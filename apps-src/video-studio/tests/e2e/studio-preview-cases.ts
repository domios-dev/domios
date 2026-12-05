
import fsp from 'node:fs/promises';
import path from 'node:path';


import { expect, it } from 'vitest';

import { generateStressProject } from '../../scripts/stress-project.mjs';

import {
  REPO_ROOT,
  STILLS_DIR,
  HOST_THEME_VARS,
  computePercentile,
} from './studio-support';
import type { FrameBenchmarkStats, StudioFixture } from './studio-support';

export function registerStudioPreviewCases(getFixture: () => StudioFixture): void {
  it('maintains smooth ~60fps interaction (median <= 16.7ms, p95 <= 25ms, zero stalls > 100ms) while scrubbing, zooming, and panning the 5-minute 1080p stress timeline', async () => {
    const { app, browser, qaMetrics, openStudioContext } = getFixture();
    // Reset clean 75-clip 300s stress project before benchmark
    await generateStressProject({
      projectsDir: path.join(REPO_ROOT, 'projects'),
      slug: 'stress-5min',
    });

    const { context, page, guards } = await openStudioContext('dark');
    try {
      await page.goto(`${app.serve_url}?project=stress-5min&theme=dark`, {
        waitUntil: 'networkidle',
      });
      await page.locator('[data-testid="preview-stage"]').waitFor({ state: 'visible' });
      await page.locator('section[aria-label="Multi-track timeline"]').waitFor({ state: 'visible' });
      await page.waitForFunction(() => {
        const trigger = document.querySelector('[data-testid="project-switcher-trigger"]');
        return Boolean(trigger && trigger.textContent && trigger.textContent.toLowerCase().includes('stress'));
      });
      // Let initial Three.js shaders & Konva layers warm up for 350ms
      await page.waitForTimeout(350);

      // Start real requestAnimationFrame timestamp sampler inside browser
      await page.evaluate(() => {
        const w = window as unknown as {
          __rafRunning?: boolean;
          __rafDeltas?: number[];
          __rafStop?: () => number[];
        };
        w.__rafRunning = true;
        w.__rafDeltas = [];
        let last = performance.now();
        const loop = (now: number) => {
          const dt = now - last;
          last = now;
          if (w.__rafDeltas) w.__rafDeltas.push(dt);
          if (w.__rafRunning) {
            requestAnimationFrame(loop);
          }
        };
        requestAnimationFrame((firstNow) => {
          last = firstNow;
          if (w.__rafRunning) requestAnimationFrame(loop);
        });
        w.__rafStop = () => {
          w.__rafRunning = false;
          return (w.__rafDeltas ?? []).slice();
        };
      });

      const konvaBox = await page
        .locator('section[aria-label="Multi-track timeline"] .konvajs-content')
        .boundingBox();
      expect(konvaBox).not.toBeNull();
      const box = konvaBox!;

      // Phase A: Smooth scrubbing across the timeline ruler
      const rulerY = box.y + 14;
      await page.mouse.move(box.x + 40, rulerY);
      await page.mouse.down();
      for (let step = 0; step < 30; step++) {
        const x = box.x + 40 + (step / 29) * Math.min(box.width - 80, 760);
        await page.mouse.move(x, rulerY);
        await page.waitForTimeout(16);
      }
      await page.mouse.up();

      // Phase B: Continuous zoom in & zoom out across 20..180 px/sec
      const zoomSlider = page.locator('input[aria-label="Timeline zoom"]');
      const zoomLevels = [25, 40, 60, 90, 120, 160, 110, 75, 45, 30, 50];
      for (const z of zoomLevels) {
        await zoomSlider.fill(String(z));
        await page.waitForTimeout(32);
      }

      // Phase C: Horizontal panning across the 5-minute (300s) timeline via scrollbar & wheel
      const hScroll = page.locator('input[aria-label="Timeline horizontal scroll"]');
      const maxScroll = Number((await hScroll.getAttribute('max')) || '0');
      expect(maxScroll).toBeGreaterThan(500);
      for (let step = 0; step <= 18; step++) {
        const pos = Math.round((step / 18) * maxScroll);
        await hScroll.fill(String(pos));
        await page.waitForTimeout(24);
      }

      // Horizontal Shift+Wheel pan burst over timeline viewport
      await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
      for (let i = 0; i < 12; i++) {
        await page.mouse.wheel(180, 0);
        await page.waitForTimeout(16);
      }

      const rawDeltas = await page.evaluate(() => {
        const w = window as unknown as { __rafStop?: () => number[] };
        return w.__rafStop ? w.__rafStop() : [];
      });

      expect(rawDeltas.length).toBeGreaterThanOrEqual(40);
      const sorted = [...rawDeltas].sort((a, b) => a - b);
      const medianMs = computePercentile(sorted, 50);
      const p95Ms = computePercentile(sorted, 95);
      const maxMs = sorted[sorted.length - 1] ?? 0;
      const meanMs = rawDeltas.reduce((acc, v) => acc + v, 0) / rawDeltas.length;
      const stallsOver100Ms = rawDeltas.filter((d) => d > 100).length;

      const stats: FrameBenchmarkStats = {
        frameCount: rawDeltas.length,
        medianMs: Number(medianMs.toFixed(2)),
        p95Ms: Number(p95Ms.toFixed(2)),
        maxMs: Number(maxMs.toFixed(2)),
        meanMs: Number(meanMs.toFixed(2)),
        effectiveFps: Number((1000 / Math.max(1, medianMs)).toFixed(1)),
        stallsOver100Ms,
      };
      qaMetrics.stress60fps = stats;
      console.log('[M2 60fps Benchmark]', JSON.stringify(stats));

      // Acceptance criteria: median <= 16.7ms, p95 <= 25ms, zero stalls > 100ms
      expect(medianMs).toBeLessThanOrEqual(16.7);
      expect(p95Ms).toBeLessThanOrEqual(25.0);
      expect(stallsOver100Ms).toBe(0);

      guards.assertClean();
    } finally {
      await context.close();
    }
  });

  it('captures live dark and light screenshots (media/stills/app-m2-dark.png and app-m2-light.png) via window.domios onTheme with verified contrast & content parity', async () => {
    const { app, browser, qaMetrics, openStudioContext } = getFixture();
    const { context, page, guards } = await openStudioContext('dark');
    try {
      const iframeSrc = `${app.serve_url}?project=stress-5min`;
      await page.setContent(`<!doctype html>
<html>
<head><meta charset="utf-8"><style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;overflow:hidden;}</style></head>
<body>
  <iframe id="studio-frame" src="${iframeSrc}"></iframe>
  <script>
    window.__hostReady = false;
    window.__lastState = null;
    window.__pushTheme = (mode, vars) => {
      const frame = document.getElementById('studio-frame');
      frame.contentWindow.postMessage({
        protocol: 'domios.app/1',
        type: 'domios:theme',
        theme: { mode, vars }
      }, '*');
    };
    window.addEventListener('message', (ev) => {
      const d = ev.data;
      if (!d || typeof d !== 'object') return;
      if (d.type === 'domios:state') {
        window.__lastState = d.state;
      }
      if (d.type === 'domios:ready') {
        window.__hostReady = true;
        const frame = document.getElementById('studio-frame');
        frame.contentWindow.postMessage({
          protocol: 'domios.app/1',
          type: 'domios:init',
          appId: ${JSON.stringify(app.app_id)},
          title: 'Video Studio',
          openHandles: ['render_progress', 'scene_register', 'timeline_sync'],
          theme: { mode: 'dark', vars: ${JSON.stringify(HOST_THEME_VARS.dark)} }
        }, '*');
      }
    });
  </script>
</body>
</html>`);

      await page.waitForFunction(
        () => {
          const w = window as unknown as {
            __hostReady?: boolean;
            __lastState?: { projectSlug?: string };
          };
          return Boolean(w.__hostReady) && w.__lastState?.projectSlug === 'stress-5min';
        },
        null,
        { timeout: 15_000 },
      );

      const frameEl = await page.locator('#studio-frame').elementHandle();
      const studioFrame = await frameEl?.contentFrame();
      expect(studioFrame).not.toBeNull();

      await studioFrame!.locator('[data-testid="preview-stage"]').waitFor({ state: 'visible' });
      await studioFrame!
        .locator('section[aria-label="Multi-track timeline"]')
        .waitFor({ state: 'visible' });
      await studioFrame!.waitForFunction(() => {
        const trigger = document.querySelector('[data-testid="project-switcher-trigger"]');
        return Boolean(trigger && trigger.textContent && trigger.textContent.toLowerCase().includes('stress'));
      });

      // Verify in-app theme toggle is absent (removed per F8; theme driven strictly by host onTheme)
      await expect(
        studioFrame!.locator('button[title="Switch to light theme"]').count(),
      ).resolves.toBe(0);

      // Seek to t = 3.0s so 3D scene + lower-third title + caption cue + timeline clips are all visibly active
      await studioFrame!.evaluate(async () => {
        if (typeof window.__STUDIO_RENDER__ === 'function') {
          await window.__STUDIO_RENDER__(3.0);
        }
      });
      await page.waitForTimeout(300);

      const darkMetrics = await studioFrame!.evaluate(() => {
        const root = document.documentElement;
        const bodyBg = getComputedStyle(document.body).backgroundColor;
        const header = document.querySelector('header');
        const headerBg = header ? getComputedStyle(header).backgroundColor : '';
        const stage = document.querySelector('[data-testid="preview-stage"]') as HTMLElement | null;
        const stageRect = stage?.getBoundingClientRect();
        const stageBg = stage ? getComputedStyle(stage).backgroundColor : '';
        return {
          themeAttr: root.dataset.theme,
          bodyBg,
          headerBg,
          stageBg,
          stageWidth: Math.round(stageRect?.width ?? 0),
          stageHeight: Math.round(stageRect?.height ?? 0),
        };
      });
      expect(darkMetrics.themeAttr).toBe('dark');
      expect(darkMetrics.stageWidth).toBeGreaterThan(300);
      expect(darkMetrics.stageHeight).toBeGreaterThan(180);

      const darkPath = path.join(STILLS_DIR, 'app-m2-dark.png');
      await page.screenshot({ path: darkPath, fullPage: false });

      // Switch live app to Light theme strictly via real window.domios onTheme bridge event
      await page.evaluate((vars) => {
        const w = window as unknown as {
          __pushTheme?: (mode: 'dark' | 'light', v: Record<string, string>) => void;
        };
        w.__pushTheme?.('light', vars);
      }, HOST_THEME_VARS.light);

      await studioFrame!.waitForFunction(() => document.documentElement.dataset.theme === 'light');
      await studioFrame!.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      await page.waitForTimeout(250);

      const lightMetrics = await studioFrame!.evaluate(() => {
        const root = document.documentElement;
        const bodyBg = getComputedStyle(document.body).backgroundColor;
        const header = document.querySelector('header');
        const headerBg = header ? getComputedStyle(header).backgroundColor : '';
        const stage = document.querySelector('[data-testid="preview-stage"]') as HTMLElement | null;
        const stageRect = stage?.getBoundingClientRect();
        const stageBg = stage ? getComputedStyle(stage).backgroundColor : '';
        return {
          themeAttr: root.dataset.theme,
          bodyBg,
          headerBg,
          stageBg,
          stageWidth: Math.round(stageRect?.width ?? 0),
          stageHeight: Math.round(stageRect?.height ?? 0),
        };
      });
      expect(lightMetrics.themeAttr).toBe('light');
      expect(lightMetrics.bodyBg).not.toBe(darkMetrics.bodyBg);
      expect(lightMetrics.headerBg).not.toBe(darkMetrics.headerBg);
      // F5: Preview frame content background must NOT change between Dark and Light UI themes
      expect(lightMetrics.stageBg).toBe(darkMetrics.stageBg);
      // Layout parity: stage dimensions stay identical across dark/light switch
      expect(Math.abs(lightMetrics.stageWidth - darkMetrics.stageWidth)).toBeLessThanOrEqual(2);
      expect(Math.abs(lightMetrics.stageHeight - darkMetrics.stageHeight)).toBeLessThanOrEqual(2);

      const lightPath = path.join(STILLS_DIR, 'app-m2-light.png');
      await page.screenshot({ path: lightPath, fullPage: false });

      const [darkStat, lightStat] = await Promise.all([fsp.stat(darkPath), fsp.stat(lightPath)]);
      expect(darkStat.size).toBeGreaterThan(20_000);
      expect(lightStat.size).toBeGreaterThan(20_000);

      qaMetrics.themeParity = {
        dark: { ...darkMetrics, path: 'media/stills/app-m2-dark.png', bytes: darkStat.size },
        light: { ...lightMetrics, path: 'media/stills/app-m2-light.png', bytes: lightStat.size },
      };

      guards.assertClean();
    } finally {
      await context.close();
    }
  });

}

import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { discoverBrowser } from '../../server/capture.mjs';
import { generateStressProject } from '../../scripts/stress-project.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const STILLS_DIR = path.join(REPO_ROOT, 'media', 'stills');
const BENCH_OUTPUT_PATH = path.join(REPO_ROOT, 'media', 'stills', 'm2-e2e-metrics.json');

interface ActiveDomiosApp {
  app_id: string;
  slug: string | null;
  serve_url: string;
  revision: number;
  open_handles?: string[];
  backend_runtime?: { port: number; status: string };
}

interface FrameBenchmarkStats {
  frameCount: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
  meanMs: number;
  effectiveFps: number;
  stallsOver100Ms: number;
}

function runDomiosJson<T = unknown>(args: string[]): T {
  const raw = execFileSync('domios', [...args, '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  return JSON.parse(raw) as T;
}

const HOST_THEME_VARS: Record<'dark' | 'light', Record<string, string>> = {
  dark: {
    '--ct-bg': '#0b0f17',
    '--ct-surface': '#111827',
    '--ct-bg-elev': '#161f30',
    '--ct-bg-hover': '#1d283d',
    '--ct-bg-active': '#24324c',
    '--ct-bg-selected': '#1e2c44',
    '--ct-sidebar-bg': '#0d1320',
    '--ct-titlebar-bg': '#111827',
    '--ct-border': '#233044',
    '--ct-border-subtle': '#1c2638',
    '--ct-border-default': '#2b3a52',
    '--ct-input-border': '#2b3a52',
    '--ct-fg': '#e6edf7',
    '--ct-muted': '#64748b',
    '--ct-muted-fg': '#94a3b8',
    '--ct-accent': '#3b82f6',
    '--ct-on-accent': '#ffffff',
    '--ct-ok': '#22c55e',
    '--ct-warn': '#f59e0b',
    '--ct-err': '#ef4444',
    '--ct-red': '#f43f5e',
    '--ct-green': '#22c55e',
    '--ct-yellow': '#eab308',
    '--ct-blue': '#3b82f6',
  },
  light: {
    '--ct-bg': '#f5f7fb',
    '--ct-surface': '#ffffff',
    '--ct-bg-elev': '#ffffff',
    '--ct-bg-hover': '#e9eef6',
    '--ct-bg-active': '#dde5f1',
    '--ct-bg-selected': '#e2ecfb',
    '--ct-sidebar-bg': '#eef2f8',
    '--ct-titlebar-bg': '#ffffff',
    '--ct-border': '#cbd5e1',
    '--ct-border-subtle': '#dde3ec',
    '--ct-border-default': '#c1ccd9',
    '--ct-input-border': '#c1ccd9',
    '--ct-fg': '#0f172a',
    '--ct-muted': '#64748b',
    '--ct-muted-fg': '#475569',
    '--ct-accent': '#2563eb',
    '--ct-on-accent': '#ffffff',
    '--ct-ok': '#15803d',
    '--ct-warn': '#b45309',
    '--ct-err': '#dc2626',
    '--ct-red': '#dc2626',
    '--ct-green': '#16a34a',
    '--ct-yellow': '#ca8a04',
    '--ct-blue': '#2563eb',
  },
};

function resolveRunningVideoStudioApp(): ActiveDomiosApp {
  const envUrl = process.env.VIDEO_STUDIO_URL;
  const envAppId = process.env.VIDEO_STUDIO_APP_ID;

  const teamList = runDomiosJson<{ result?: { active?: ActiveDomiosApp[] } }>([
    'app',
    'list',
    '--scope',
    'team',
  ]);
  const active = teamList?.result?.active ?? [];
  const found =
    (envAppId ? active.find((a) => a.app_id === envAppId) : null) ??
    active.find((a) => a.slug === 'video-studio');

  if (found) {
    return found;
  }

  const allList = runDomiosJson<{ result?: { active?: ActiveDomiosApp[] } }>(['app', 'list']);
  const allActive = allList?.result?.active ?? [];
  const fallback =
    (envAppId ? allActive.find((a) => a.app_id === envAppId) : null) ??
    allActive.find((a) => a.slug === 'video-studio');
  if (fallback) {
    return fallback;
  }

  if (envUrl && envAppId) {
    return {
      app_id: envAppId,
      slug: 'video-studio',
      serve_url: envUrl,
      revision: 1,
    };
  }
  throw new Error(
    'Video Studio Workspace App (slug "video-studio") is not running. Register it via `domios app open --scope team --save --slug video-studio ...` first.',
  );
}

function appApiUrl(serveUrl: string, apiPath: string): string {
  const base = serveUrl.replace(/\/index\.html(\?.*)?$/, '/');
  return new URL(`./api/${apiPath.replace(/^\/+/, '')}`, base).href;
}

async function waitForBackendHealthy(serveUrl: string, timeoutMs = 20_000) {
  const healthUrl = appApiUrl(serveUrl, 'health');
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(healthUrl);
      if (res.ok) {
        const data = (await res.json()) as { ok?: boolean; ffmpeg?: { available?: boolean } };
        if (data?.ok) return data;
      }
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Backend at ${healthUrl} did not become healthy within ${timeoutMs}ms (${String(lastErr)})`);
}

function parseTimecodeToSec(tc: string, fps = 30): number {
  const match = tc.trim().match(/^(\d{2}):(\d{2}):(\d{2})$/);
  if (!match) return NaN;
  const mins = Number(match[1]);
  const secs = Number(match[2]);
  const frames = Number(match[3]);
  return mins * 60 + secs + frames / fps;
}

async function readTimelineTimecodeSec(page: Page, fps = 30): Promise<number> {
  const tcText = await page
    .locator('section[aria-label="Multi-track timeline"] span.vs-mono')
    .first()
    .innerText();
  return parseTimecodeToSec(tcText, fps);
}

async function waitForSavedProject(
  serveUrl: string,
  slug: string,
  predicate: (proj: Record<string, unknown>) => boolean,
  timeoutMs = 10_000,
): Promise<Record<string, unknown>> {
  const url = appApiUrl(serveUrl, `projects/${encodeURIComponent(slug)}`);
  const deadline = Date.now() + timeoutMs;
  let lastProject: Record<string, unknown> | null = null;
  while (Date.now() < deadline) {
    const res = await fetch(url);
    if (res.ok) {
      const proj = (await res.json()) as Record<string, unknown>;
      lastProject = proj;
      if (predicate(proj)) return proj;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(
    `Timed out waiting for saved project '${slug}' to satisfy predicate. Last revision: ${String(
      (lastProject?.metadata as { revision?: number } | undefined)?.revision,
    )}`,
  );
}

function computePercentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function attachErrorGuards(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const failedRequests: string[] = [];

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.stack || err.message || String(err));
  });
  page.on('response', (res) => {
    if (res.status() >= 400) {
      const url = res.url();
      // Ignore expected browser favicon lookup if absent
      if (!url.endsWith('/favicon.ico')) {
        failedRequests.push(`${res.status()} ${res.request().method()} ${url}`);
      }
    }
  });

  return {
    consoleErrors,
    pageErrors,
    failedRequests,
    assertClean() {
      expect(pageErrors, `Uncaught page errors:\n${pageErrors.join('\n')}`).toEqual([]);
      expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
      expect(failedRequests, `HTTP >=400 responses:\n${failedRequests.join('\n')}`).toEqual([]);
    },
  };
}

describe('Domios Video Studio Workspace App — Milestone 2 E2E & 60fps Stress QA', () => {
  let app: ActiveDomiosApp;
  let browser: Browser;
  const qaMetrics: Record<string, unknown> = {};

  beforeAll(async () => {
    // 1. Ensure fresh portable 5-minute 1080p synthetic stress project exists on disk
    const stressResult = await generateStressProject({
      projectsDir: path.join(REPO_ROOT, 'projects'),
      slug: 'stress-5min',
    });
    expect(stressResult.project.metadata.durationSec).toBe(300);
    expect(stressResult.project.timeline.tracks.length).toBe(5);
    expect(stressResult.project.timeline.clips.length).toBeGreaterThanOrEqual(60);

    // 2. Discover running Domios Workspace App
    app = resolveRunningVideoStudioApp();
    qaMetrics.appId = app.app_id;
    qaMetrics.slug = app.slug;
    qaMetrics.serveUrl = app.serve_url;
    qaMetrics.openHandles = app.open_handles ?? [];

    const health = await waitForBackendHealthy(app.serve_url);
    expect(health.ok).toBe(true);
    expect(health.ffmpeg?.available).toBe(true);

    // 3. Launch host Chromium via playwright-core
    const browserInfo = await discoverBrowser();
    if (!browserInfo.available || !browserInfo.executablePath) {
      throw new Error('No Chromium/Chrome/Edge browser found for Playwright E2E');
    }
    browser = await chromium.launch({
      executablePath: browserInfo.executablePath,
      headless: true,
      args: [
        '--use-gl=angle',
        '--enable-webgl',
        '--ignore-gpu-blocklist',
        '--autoplay-policy=no-user-gesture-required',
        '--disable-dev-shm-usage',
      ],
    });
    await fsp.mkdir(STILLS_DIR, { recursive: true });
  });

  afterAll(async () => {
    if (browser) {
      await browser.close().catch(() => {});
    }
    // Restore clean baseline stress-5min project on disk for future sessions
    await generateStressProject({
      projectsDir: path.join(REPO_ROOT, 'projects'),
      slug: 'stress-5min',
    }).catch(() => {});

    await fsp.mkdir(STILLS_DIR, { recursive: true }).catch(() => {});
    await fsp
      .writeFile(BENCH_OUTPUT_PATH, `${JSON.stringify(qaMetrics, null, 2)}\n`, 'utf8')
      .catch(() => {});
  });

  async function openStudioContext(colorScheme: 'dark' | 'light' = 'dark'): Promise<{
    context: BrowserContext;
    page: Page;
    guards: ReturnType<typeof attachErrorGuards>;
  }> {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
      colorScheme,
    });
    const page = await context.newPage();
    const guards = attachErrorGuards(page);
    return { context, page, guards };
  }

  it('exercises M4 read-only timeline, Preview|Library (G/Esc), Library drag-to-timeline, Cut Transition popover, ProjectSwitcher (Ctrl+P), Settings (Ctrl+,), C12 Changes & reload persistence', async () => {
    const { context, page, guards } = await openStudioContext('dark');
    try {
      const targetUrl = `${app.serve_url}?project=stress-5min&theme=dark`;
      await page.goto(targetUrl, { waitUntil: 'networkidle' });

      // Wait for Studio UI & stress-5min project to finish hydrating via ProjectSwitcher
      await page.locator('[data-testid="preview-stage"]').waitFor({ state: 'visible' });
      await page.locator('section[aria-label="Multi-track timeline"]').waitFor({ state: 'visible' });
      await page.waitForFunction(() => {
        const trigger = document.querySelector('[data-testid="project-switcher-trigger"]');
        return Boolean(trigger && trigger.textContent && trigger.textContent.toLowerCase().includes('stress'));
      });

      // 0. Verify legacy Media panel & manual timeline edit buttons are completely removed
      await expect(page.locator('aside[aria-label="Media"]').count()).resolves.toBe(0);
      await expect(page.getByRole('button', { name: 'Split', exact: true }).count()).resolves.toBe(0);
      await expect(page.getByRole('button', { name: 'Delete', exact: true }).count()).resolves.toBe(0);
      await expect(page.getByRole('button', { name: 'Snap', exact: true }).count()).resolves.toBe(0);
      await expect(page.getByRole('button', { name: 'Ripple', exact: true }).count()).resolves.toBe(0);

      // Verify Read-Only Inspector & Read-Only Captions have zero manual edit inputs
      await page.locator('[data-testid="readonly-inspector"]').waitFor({ state: 'visible' });
      await expect(
        page.locator('[data-testid="readonly-inspector"] input, [data-testid="readonly-inspector"] select, [data-testid="readonly-inspector"] textarea').count(),
      ).resolves.toBe(0);

      await page.locator('[data-testid="inspector-tab-captions"]').click();
      await page.locator('[data-testid="readonly-captions-panel"]').waitFor({ state: 'visible' });
      await expect(
        page.locator('[data-testid="readonly-captions-panel"] input, [data-testid="readonly-captions-panel"] textarea').count(),
      ).resolves.toBe(0);
      await page.locator('[data-testid="inspector-tab-clip"]').click();

      const initialProj = (await (
        await fetch(appApiUrl(app.serve_url, 'projects/stress-5min'))
      ).json()) as {
        metadata: { revision: number };
        timeline: { clips: Array<{ id: string; startSec: number; durationSec: number }> };
      };
      const initialClipCount = initialProj.timeline.clips.length;
      expect(initialClipCount).toBe(75);

      // Focus preview stage (non-editable element) so global keyboard shortcuts fire
      await page.locator('[data-testid="preview-stage"]').click();

      // 1. Space: play then pause; J/K/L shuttle
      const t0 = await readTimelineTimecodeSec(page);
      await page.keyboard.press('Space');
      await page.waitForTimeout(380);
      await page.keyboard.press('Space');
      const tAfterSpace = await readTimelineTimecodeSec(page);
      expect(tAfterSpace).toBeGreaterThan(t0 + 0.12);
      await page.waitForTimeout(180);
      const tPausedCheck = await readTimelineTimecodeSec(page);
      expect(Math.abs(tPausedCheck - tAfterSpace)).toBeLessThan(0.05);

      await page.keyboard.press('l');
      await page.keyboard.press('l');
      await page.waitForTimeout(420);
      await page.keyboard.press('k');
      const tAfterL = await readTimelineTimecodeSec(page);
      expect(tAfterL).toBeGreaterThan(tAfterSpace + 0.35);

      await page.keyboard.press('j');
      await page.waitForTimeout(320);
      await page.keyboard.press('k');
      const tAfterJ = await readTimelineTimecodeSec(page);
      expect(tAfterJ).toBeLessThan(tAfterL - 0.1);

      // 2. Verify S and Delete shortcuts do NOT mutate clips on the read-only timeline
      await page.keyboard.press('s');
      await page.keyboard.press('Delete');
      await page.waitForTimeout(250);
      const afterNoopKeysProj = (await (
        await fetch(appApiUrl(app.serve_url, 'projects/stress-5min'))
      ).json()) as { timeline: { clips: unknown[] } };
      expect(afterNoopKeysProj.timeline.clips.length).toBe(initialClipCount);

      // 3. ProjectSwitcher (Ctrl+P opens 360px popover, Esc closes)
      await page.keyboard.press('Control+p');
      await page.locator('[data-testid="project-switcher-popover"]').waitFor({ state: 'visible' });
      const popBox = await page.locator('[data-testid="project-switcher-popover"]').boundingBox();
      expect(popBox).not.toBeNull();
      expect(Math.round(popBox!.width)).toBe(360);
      await page.keyboard.press('Escape');
      await page.locator('[data-testid="project-switcher-popover"]').waitFor({ state: 'hidden' });

      // 4. Settings (Ctrl+, opens full-viewport SettingsView hiding timeline, Esc closes)
      await page.keyboard.press('Control+,');
      await page.locator('[data-testid="settings-view"]').waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');
      await page.locator('[data-testid="settings-view"]').waitFor({ state: 'hidden' });

      // 5. Preview | Library toggle via G / Esc while timeline remains visible underneath
      await page.keyboard.press('g');
      await page.locator('[data-testid="library-view"]').waitFor({ state: 'visible' });
      await expect(
        page.locator('section[aria-label="Multi-track timeline"]').isVisible(),
      ).resolves.toBe(true);

      // Select a Library tile and verify Read-Only Inspector displays its Details & Used on timeline
      const firstTile = page.locator('.vs-library-tile').first();
      await firstTile.waitFor({ state: 'visible' });
      const draggedItemId = await firstTile.getAttribute('data-library-item-id');
      expect(draggedItemId).toBeTruthy();
      await firstTile.click();
      await page.locator('[data-testid="inspector-usages-section"]').waitFor({ state: 'visible' });

      // Drag Library item onto compatible 3D Scene track right at clip_scene_01's end (t = 12s -> x = 480px at 40px/s)
      // so magnetic snap lands it cleanly adjacent to clip_scene_01 as ONE owner add_clip op!
      const stageViewport = page.locator('[data-testid="timeline-stage-viewport"]');
      const stageBox = await stageViewport.boundingBox();
      expect(stageBox).not.toBeNull();
      const dragPayload = JSON.stringify({
        id: draggedItemId,
        kind: 'scene',
        name: 'Dropped Library Scene',
        relPath: 'builtin:hero-orbit',
        durationSec: 4,
      });
      await page.evaluate(
        ({ payload, dropX, dropY }) => {
          const dt = new DataTransfer();
          dt.setData('application/x-vs-library-item', payload);
          const target = document.querySelector('[data-testid="timeline-stage-viewport"]');
          if (!target) throw new Error('timeline-stage-viewport not found');
          target.dispatchEvent(
            new DragEvent('dragover', {
              bubbles: true,
              cancelable: true,
              clientX: dropX,
              clientY: dropY,
              dataTransfer: dt,
            }),
          );
          target.dispatchEvent(
            new DragEvent('drop', {
              bubbles: true,
              cancelable: true,
              clientX: dropX,
              clientY: dropY,
              dataTransfer: dt,
            }),
          );
        },
        {
          payload: dragPayload,
          dropX: stageBox!.x + 480,
          dropY: stageBox!.y + 52,
        },
      );

      const afterDropProj = await waitForSavedProject(
        app.serve_url,
        'stress-5min',
        (p) => ((p.timeline as { clips: unknown[] })?.clips?.length ?? 0) === initialClipCount + 1,
      );
      expect((afterDropProj.timeline as { clips: unknown[] }).clips.length).toBe(
        initialClipCount + 1,
      );

      // Esc returns from Library back to Preview
      await page.keyboard.press('Escape');
      await page.locator('[data-testid="preview-stage"]').waitFor({ state: 'visible' });

      // 6. Cut Transition Handle & 240px Popover (apply wipe with direction -> owner set_transition op)
      const cutHandle = page.locator('[data-testid^="cut-handle-"]').first();
      await cutHandle.waitFor({ state: 'attached' });
      const cutRightClipId = (await cutHandle.getAttribute('data-testid'))!.replace(
        'cut-handle-',
        '',
      );
      await cutHandle.click({ force: true });
      await page.locator('[data-testid="cut-transition-popover"]').waitFor({ state: 'visible' });
      await page.locator('[data-transition-choice="wipe"]').click();
      await page.locator('[data-testid="cut-transition-direction-group"]').waitFor({ state: 'visible' });
      await page.locator('[data-direction-choice="right"]').click();
      // Instant-apply popover (Reviewer C13): no Cancel/Apply buttons; Escape closes cleanly
      await expect(page.locator('[data-testid="cut-transition-apply"]').count()).resolves.toBe(0);
      await page.keyboard.press('Escape');
      await page.locator('[data-testid="cut-transition-popover"]').waitFor({ state: 'hidden' });

      await waitForSavedProject(app.serve_url, 'stress-5min', (p) => {
        const clips = (p.timeline as {
          clips?: Array<{ id: string; transitionIn?: { type: string; direction?: string } | null }>;
        })?.clips;
        const c = clips?.find((cl) => cl.id === cutRightClipId);
        return c?.transitionIn?.type === 'wipe' && c?.transitionIn?.direction === 'right';
      });

      // 7. Apply an agent op via Ops API, then verify C12 Changes shows "Ask to revert" (never Undo)
      //    for agent op and "Undo" for owner op; and Ctrl+Z undoes ONLY the owner op!
      const agentOpRes = await fetch(appApiUrl(app.serve_url, 'projects/stress-5min/ops'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actor: { kind: 'agent', name: 'Nora' },
          ops: [{ op: 'add_marker', timeSec: 5, label: 'Beat check' }],
        }),
      });
      expect(agentOpRes.status).toBe(200);
      const agentOpJson = (await agentOpRes.json()) as { entry: { id: string } };

      await page.locator('[data-testid="inspector-tab-changes"]').click();
      await page.locator('[data-testid="changes-panel"]').waitFor({ state: 'visible' });
      await page
        .locator(`[data-testid="change-ask-revert-${agentOpJson.entry.id}"]`)
        .waitFor({ state: 'visible' });
      await expect(
        page.locator(`[data-testid="change-undo-${agentOpJson.entry.id}"]`).count(),
      ).resolves.toBe(0);

      // Clicking "Ask to revert" opens & prefills CommentComposer
      await page.locator(`[data-testid="change-ask-revert-${agentOpJson.entry.id}"]`).click();
      await page.locator('[data-testid="comment-composer"]').waitFor({ state: 'visible' });
      const prefilledText = await page.locator('[data-testid="comment-composer-input"]').inputValue();
      expect(prefilledText.toLowerCase()).toContain('revert');
      await page.keyboard.press('Escape');
      await page.locator('[data-testid="comment-composer"]').waitFor({ state: 'hidden' });

      // Ctrl+Z skips the agent op and undoes the owner transition op!
      await page.locator('[data-testid="preview-stage"]').click();
      await page.keyboard.press('Control+z');
      const beforeReloadProj = await waitForSavedProject(app.serve_url, 'stress-5min', (p) => {
        const log = (p.changeLog as Array<{ summary?: string; actor?: { kind?: string } }>) ?? [];
        const last = log[log.length - 1];
        return Boolean(last && last.actor?.kind === 'owner' && last.summary?.startsWith('undo '));
      });
      const revBeforeReload = (beforeReloadProj.metadata as { revision: number }).revision;
      expect(revBeforeReload).toBeGreaterThan(initialProj.metadata.revision);

      // Assert zero console/page errors before backend restart
      guards.assertClean();
      await page.close();

      // 8. Trigger REAL `domios app reload <APP_ID>` and verify project.json persists identically
      const reloadResp = runDomiosJson<{ result?: { revision?: number; app_id?: string } }>([
        'app',
        'reload',
        app.app_id,
      ]);
      expect(reloadResp.result?.app_id).toBe(app.app_id);
      const newRevision = reloadResp.result?.revision ?? 0;
      expect(newRevision).toBeGreaterThan(app.revision);
      app.revision = newRevision;

      const postReloadHealth = await waitForBackendHealthy(app.serve_url);
      expect(postReloadHealth.ok).toBe(true);

      const reloadedPage = await context.newPage();
      const reloadedGuards = attachErrorGuards(reloadedPage);
      await reloadedPage.goto(targetUrl, { waitUntil: 'networkidle' });
      await reloadedPage.locator('[data-testid="preview-stage"]').waitFor({ state: 'visible' });
      await reloadedPage.waitForFunction(() => {
        const trigger = document.querySelector('[data-testid="project-switcher-trigger"]');
        return Boolean(trigger && trigger.textContent && trigger.textContent.toLowerCase().includes('stress'));
      });

      const afterReloadProj = (await (
        await fetch(appApiUrl(app.serve_url, 'projects/stress-5min'))
      ).json()) as Record<string, unknown>;
      expect(afterReloadProj).toEqual(beforeReloadProj);

      const logsText = execFileSync('domios', ['app', 'logs', app.app_id, '--tail', '100'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        windowsHide: true,
      });
      expect(logsText).toContain('[video-studio-backend] listening on http://127.0.0.1:');
      expect(logsText.toLowerCase()).not.toContain('error:');

      qaMetrics.shortcutsAndReload = {
        spacePlayDeltaSec: Number((tAfterSpace - t0).toFixed(3)),
        shuttleLDeltaSec: Number((tAfterL - tAfterSpace).toFixed(3)),
        shuttleJDeltaSec: Number((tAfterJ - tAfterL).toFixed(3)),
        clipsInitial: initialClipCount,
        clipsAfterLibraryDrop: initialClipCount + 1,
        projectRevisionPersisted: revBeforeReload,
        appRevisionAfterReload: newRevision,
        identicalAfterReload: true,
      };

      reloadedGuards.assertClean();
    } finally {
      await context.close();
    }
  });

  it('updates clip status live via PATCH & timeline_sync set_clip_status (persisting across reload) and supports 4:5 preview framing & Instagram Feed (4:5) export preset', async () => {
    // 0. Verify open handles on running app exclude board_update
    if (Array.isArray(app.open_handles) && app.open_handles.length > 0) {
      expect(app.open_handles).not.toContain('board_update');
      expect(app.open_handles).toEqual(
        expect.arrayContaining(['render_progress', 'scene_register', 'timeline_sync']),
      );
    }

    const cliStatusPayload = {
      projectSlug: 'stress-5min',
      op: 'set_clip_status',
      clipId: 'clip_scene_01',
      status: 'in_review',
    };

    // 1. Verify live Domios CLI open-handle post authorization & acceptance on timeline_sync
    const cliPost = runDomiosJson<{ result?: { ok?: boolean; app_id?: string } }>([
      'app',
      'post',
      app.app_id,
      '--handle',
      'timeline_sync',
      JSON.stringify(cliStatusPayload),
    ]);
    expect(cliPost.result?.ok).toBe(true);
    expect(cliPost.result?.app_id).toBe(app.app_id);

    // 2. Mount the live running Workspace App inside a domios.app/1 host iframe harness
    //    so real `/__domios/bridge.js` -> `domios-bridge.ts` -> React UI -> `./api/projects/stress-5min/handles`
    //    is exercised end-to-end with zero mocking.
    const { context, page, guards } = await openStudioContext('dark');
    try {
      const iframeSrc = `${app.serve_url}?project=stress-5min&theme=dark`;
      await page.setContent(`<!doctype html>
<html>
<head><meta charset="utf-8"><style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;overflow:hidden;}</style></head>
<body>
  <iframe id="studio-frame" src="${iframeSrc}"></iframe>
  <script>
    window.__hostEvents = [];
    window.__lastState = null;
    window.addEventListener('message', (ev) => {
      const d = ev.data;
      if (!d || typeof d !== 'object') return;
      window.__hostEvents.push(d);
      if (d.type === 'domios:state') {
        window.__lastState = d.state;
      }
      if (d.type === 'domios:ready') {
        const frame = document.getElementById('studio-frame');
        frame.contentWindow.postMessage({
          protocol: 'domios.app/1',
          type: 'domios:init',
          appId: ${JSON.stringify(app.app_id)},
          title: 'Video Studio',
          openHandles: ['render_progress', 'scene_register', 'timeline_sync'],
          theme: { mode: 'dark', vars: {} }
        }, '*');
      }
    });
  </script>
</body>
</html>`);

      // Wait for real bridge.js domios:ready + domios:state snapshot
      await page.waitForFunction(
        () => {
          const w = window as unknown as {
            __hostEvents?: Array<{ type?: string }>;
            __lastState?: { schema?: string; projectSlug?: string };
          };
          return (
            Boolean(w.__hostEvents?.some((e) => e.type === 'domios:ready')) &&
            w.__lastState?.schema === 'video-studio.state/1' &&
            w.__lastState?.projectSlug === 'stress-5min'
          );
        },
        null,
        { timeout: 15_000 },
      );

      const stateSnapshot = await page.evaluate(
        () => (window as unknown as { __lastState: Record<string, unknown> }).__lastState,
      );
      expect(stateSnapshot.schema).toBe('video-studio.state/1');
      expect(stateSnapshot.projectSlug).toBe('stress-5min');
      expect(stateSnapshot.trackCount).toBe(5);
      expect(stateSnapshot).not.toHaveProperty('boardSummary');

      const frame = page.frameLocator('#studio-frame');
      await frame.locator('[data-testid="preview-stage"]').waitFor({ state: 'visible' });

      const frameEl = await page.locator('#studio-frame').elementHandle();
      const studioFrame = await frameEl?.contentFrame();
      expect(studioFrame).not.toBeNull();

      // Verify in-app Board button is completely removed
      await expect(frame.getByRole('button', { name: 'Board', exact: true }).count()).resolves.toBe(
        0,
      );

      // Clip 01 (clip_scene_01) is auto-selected on load; verify read-only Inspector clip status display
      const statusDisplay = frame.locator('[data-testid="clip-status-display"]');
      await statusDisplay.waitFor({ state: 'attached' });

      // 3. PATCH /api/projects/stress-5min/clips/clip_scene_01/status -> 'in_progress'
      const patchRes = await fetch(
        appApiUrl(app.serve_url, 'projects/stress-5min/clips/clip_scene_01/status'),
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'in_progress' }),
        },
      );
      expect(patchRes.status).toBe(200);
      const patchJson = (await patchRes.json()) as { ok: boolean; status: string };
      expect(patchJson.ok).toBe(true);
      expect(patchJson.status).toBe('in_progress');

      // Live SSE update reflects in Read-Only Inspector without reload
      await studioFrame!.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="clip-status-display"]');
          return el?.getAttribute('data-clip-status') === 'in_progress';
        },
        null,
        { timeout: 8_000 },
      );

      // 4. Deliver exact domios.app/1 open-handle timeline_sync (set_clip_status: in_review)
      await page.evaluate((evtPayload) => {
        const iframe = document.getElementById('studio-frame') as HTMLIFrameElement;
        iframe.contentWindow?.postMessage(
          {
            protocol: 'domios.app/1',
            type: 'domios:message',
            handle: 'timeline_sync',
            sender_tab_id: '35a71fae',
            sender_tab_title: 'Nora',
            payload: evtPayload,
          },
          '*',
        );
      }, cliStatusPayload);

      await studioFrame!.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="clip-status-display"]');
          return el?.getAttribute('data-clip-status') === 'in_review';
        },
        null,
        { timeout: 8_000 },
      );

      // Wait for backend persistence of 'in_review'
      await waitForSavedProject(app.serve_url, 'stress-5min', (p) => {
        const clips = (p.timeline as { clips?: Array<{ id: string; status?: string }> })?.clips;
        return clips?.find((c) => c.id === 'clip_scene_01')?.status === 'in_review';
      });

      // 5. Transition in_review -> done via timeline_sync open handle
      await page.evaluate(() => {
        const iframe = document.getElementById('studio-frame') as HTMLIFrameElement;
        iframe.contentWindow?.postMessage(
          {
            protocol: 'domios.app/1',
            type: 'domios:message',
            handle: 'timeline_sync',
            sender_tab_id: '35a71fae',
            sender_tab_title: 'Nora',
            payload: {
              projectSlug: 'stress-5min',
              op: 'set_clip_status',
              clipId: 'clip_scene_01',
              status: 'done',
            },
          },
          '*',
        );
      });

      await studioFrame!.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="clip-status-display"]');
          return el?.getAttribute('data-clip-status') === 'done';
        },
        null,
        { timeout: 8_000 },
      );

      await waitForSavedProject(app.serve_url, 'stress-5min', (p) => {
        const clips = (p.timeline as { clips?: Array<{ id: string; status?: string }> })?.clips;
        return clips?.find((c) => c.id === 'clip_scene_01')?.status === 'done';
      });

      // 6. Verify 4:5 aspect ratio framing in PreviewPlayer (width / height ≈ 0.8)
      const aspectSelect = frame.locator('select[aria-label="Canvas aspect ratio"]');
      await aspectSelect.selectOption('4:5');
      const stageLocator = frame.locator('[data-testid="preview-stage"]');
      await studioFrame!.waitForFunction(() => {
        const el = document.querySelector('[data-testid="preview-stage"]');
        return el?.getAttribute('data-aspect-ratio') === '4:5';
      });

      const stageBox = await stageLocator.boundingBox();
      expect(stageBox).not.toBeNull();
      const stageRatio = stageBox!.width / stageBox!.height;
      expect(Math.abs(stageRatio - 0.8)).toBeLessThan(0.02);

      // 7. Verify Instagram Feed (4:5) preset is selectable in Export sheet
      await frame.getByRole('button', { name: 'Export', exact: true }).click();
      await frame.locator('[data-testid="export-dialog"]').waitFor({ state: 'visible' });
      const igPresetBtn = frame.locator('[data-preset-option="instagram_4x5_feed"]');
      await igPresetBtn.waitFor({ state: 'visible' });
      await expect(igPresetBtn.innerText()).resolves.toContain('4:5');
      await expect(igPresetBtn.innerText()).resolves.toContain('1080×1350');
      await igPresetBtn.click();
      await expect(igPresetBtn.getAttribute('aria-checked')).resolves.toBe('true');
      await frame.getByRole('button', { name: 'Close export sheet' }).click();

      // Restore aspect ratio to 16:9 before closing so subsequent stress/theme tests start clean
      await aspectSelect.selectOption('16:9');
      await studioFrame!.waitForFunction(() => {
        const el = document.querySelector('[data-testid="preview-stage"]');
        return el?.getAttribute('data-aspect-ratio') === '16:9';
      });

      guards.assertClean();
      await page.close();

      // 8. Verify clip status 'done' persists across real `domios app reload`
      const reloadResp = runDomiosJson<{ result?: { revision?: number; app_id?: string } }>([
        'app',
        'reload',
        app.app_id,
      ]);
      expect(reloadResp.result?.app_id).toBe(app.app_id);
      app.revision = reloadResp.result?.revision ?? app.revision + 1;
      await waitForBackendHealthy(app.serve_url);

      const postReloadRes = await fetch(appApiUrl(app.serve_url, 'projects/stress-5min'));
      expect(postReloadRes.ok).toBe(true);
      const postReloadProj = (await postReloadRes.json()) as {
        timeline: { clips: Array<{ id: string; status?: string }> };
      };
      const persistedClip = postReloadProj.timeline.clips.find((c) => c.id === 'clip_scene_01');
      expect(persistedClip?.status).toBe('done');

      qaMetrics.clipStatusAnd4x5 = {
        cliPostOk: true,
        bridgeReadyReceived: true,
        stateSnapshotSchema: stateSnapshot.schema,
        persistedClipStatus: persistedClip?.status,
        previewStage4x5Ratio: Number(stageRatio.toFixed(4)),
        instagramPresetSelectable: true,
      };
    } finally {
      await context.close();
    }
  });

  it('maintains smooth ~60fps interaction (median <= 16.7ms, p95 <= 25ms, zero stalls > 100ms) while scrubbing, zooming, and panning the 5-minute 1080p stress timeline', async () => {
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

  it('renders M5 live generation boxes, 360px node-grouped queue popover, Export pending notice, and adapter-driven Read-Only Refs/Generation/Shot Inspector', async () => {
    const slug = 'm5-gen-e2e';
    // Clean any leftover test project first
    await fetch(appApiUrl(app.serve_url, `projects/${slug}`), { method: 'DELETE' }).catch(() => {});

    // Create isolated test project via real backend API
    const createRes = await fetch(appApiUrl(app.serve_url, 'projects'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug,
        title: 'M5 Generation E2E',
        fps: 30,
        aspectRatio: '16:9',
        theme: 'dark',
      }),
    });
    expect(createRes.status).toBe(201);

    // Seed generation boxes (queued, running w/ live thumb, waiting_for_node, restricted adapter, failed, completed w/ refs & shotCard)
    const sampleThumbDataUrl =
      'data:image/svg+xml;utf8,' +
      encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#1e3a5f"/><stop offset="100%" stop-color="#0f766e"/></linearGradient></defs><rect width="320" height="180" fill="url(#g)"/><circle cx="160" cy="90" r="38" fill="#38bdf8" fill-opacity="0.45"/></svg>',
      );

    const opsRes = await fetch(appApiUrl(app.serve_url, `projects/${slug}/ops`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'agent', name: 'Scene Builder', task: 'TASK-205' },
        ops: [
          {
            op: 'add_generation',
            id: 'gen_q',
            clipId: 'clip_gen_queued',
            trackId: 'trk_video_1',
            name: 'Queued Establishing Shot',
            startSec: 0,
            durationSec: 2.2,
            status: 'queued',
            engineId: 'synth-flow-v1',
            recipe: 'hero_pass',
            nodeId: 'node_alpha',
            nodeName: 'Render Node A',
            gpuLabel: 'Accelerator 24GB',
          },
          {
            op: 'add_generation',
            id: 'gen_run',
            clipId: 'clip_gen_running',
            trackId: 'trk_video_1',
            name: 'Atrium Live Render',
            startSec: 2.4,
            durationSec: 2.8,
            status: 'running',
            engineId: 'synth-flow-v1',
            recipe: 'hero_pass',
            nodeId: 'node_alpha',
            nodeName: 'Render Node A',
            gpuLabel: 'Accelerator 24GB',
            eta: 42,
            thumbPath: sampleThumbDataUrl,
            prompt: 'Sunlit glass atrium with slow dolly forward.',
          },
          {
            op: 'update_generation',
            clipId: 'clip_gen_running',
            status: 'running',
            progress: 42,
            eta: 42,
          },
          {
            op: 'add_generation',
            id: 'gen_wait',
            clipId: 'clip_gen_waiting',
            trackId: 'trk_scene3d_1',
            name: 'Offline Node Shot',
            startSec: 0.4,
            durationSec: 3.0,
            status: 'waiting_for_node',
            engineId: 'synth-flow-v1',
            recipe: 'hero_pass',
            nodeId: 'node_beta',
            nodeName: 'Render Node B',
            gpuLabel: 'Accelerator 16GB',
          },
          {
            op: 'add_generation',
            id: 'gen_noprogress',
            clipId: 'clip_gen_noprogress',
            trackId: 'trk_overlay_1',
            name: 'Opaque Adapter Pass',
            startSec: 3.0,
            durationSec: 3.0,
            status: 'running',
            engineId: 'synth-opaque-v0',
            recipe: 'default_pass',
            nodeId: 'node_alpha',
            nodeName: 'Render Node A',
            gpuLabel: 'Accelerator 24GB',
            eta: 80,
          },
          {
            op: 'update_generation',
            clipId: 'clip_gen_noprogress',
            status: 'running',
            progress: 75,
            eta: 80,
          },
          {
            op: 'add_generation',
            id: 'gen_fail',
            clipId: 'clip_gen_failed',
            trackId: 'trk_video_1',
            name: 'Failed Matte Pass',
            startSec: 5.4,
            durationSec: 2.1,
            status: 'queued',
            engineId: 'synth-flow-v1',
            recipe: 'hero_pass',
            nodeId: 'node_alpha',
            nodeName: 'Render Node A',
            gpuLabel: 'Accelerator 24GB',
          },
          {
            op: 'fail_generation',
            clipId: 'clip_gen_failed',
            reason: 'CUDA out of memory while allocating 2048x2048 latent tensor.',
          },
          {
            op: 'add_generation',
            id: 'gen_done',
            clipId: 'clip_gen_done',
            trackId: 'trk_video_1',
            name: 'Completed Hero Shot',
            startSec: 7.7,
            durationSec: 2.8,
            status: 'queued',
            engineId: 'synth-flow-v1',
            recipe: 'hero_pass',
            nodeId: 'node_alpha',
            nodeName: 'Render Node A',
            gpuLabel: 'Accelerator 24GB',
            prompt: 'Architectural pavilion at golden hour, crisp reflection, calm camera glide.',
            recipeJson: {
              sample_steps: 44,
              guidance_scale: 6.5,
              sampler_mode: 'quality',
              temporal_lock: true,
            },
          },
          {
            op: 'attach_ref',
            clipId: 'clip_gen_done',
            ref: {
              id: 'ref_orig_1',
              role: 'original_reference',
              label: 'Hero plate',
              path: sampleThumbDataUrl,
              pinned: true,
              sha256: 'sha256_pinned_hero',
            },
          },
          {
            op: 'attach_ref',
            clipId: 'clip_gen_done',
            ref: {
              id: 'ref_kf_96',
              role: 'keyframe',
              label: 'Anchor 096',
              path: sampleThumbDataUrl,
              keyframeIndex: 96,
              sourceSequenceFrame: 97,
              sobelFrameIndex: 96,
            },
          },
          {
            op: 'attach_ref',
            clipId: 'clip_gen_done',
            ref: {
              id: 'ref_cam_1',
              role: 'camera',
              label: 'Dolly arc',
              path: 'sources/camera/dolly.camera.json',
              cameraMeta: {
                frameCount: 120,
                fps: 24,
                fovMin: 35,
                fovMax: 42,
                points: [
                  { x: -2.5, z: 4.4, fov: 35 },
                  { x: -0.8, z: 2.9, fov: 37 },
                  { x: 0.9, z: 2.4, fov: 40 },
                  { x: 2.6, z: 3.8, fov: 42 },
                ],
              },
            },
          },
          {
            op: 'complete_generation',
            clipId: 'clip_gen_done',
            originalRefHash: 'sha256_drifted_take',
            gateVerdict: 'Pass',
          },
          {
            op: 'set_shot_card',
            clipId: 'clip_gen_done',
            shotCard: {
              stage: 'Lighting',
              taskKey: 'SHOT-04',
              verdict: 'Pass',
              summary: 'Golden-hour reflections match reference plate across full dolly arc.',
              gateVerdicts: {
                continuity_gate: 'Pass',
                framing_gate: 'Needs review',
              },
            },
          },
        ],
      }),
    });
    expect(opsRes.status).toBe(200);

    const { context, page, guards } = await openStudioContext('dark');
    try {
      // Supply declared model-agnostic engine manifests & render nodes via relative ./api/engines & ./api/config
      await page.route('**/api/engines', async (route) => {
        if (route.request().method() === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              engines: [
                {
                  id: 'synth-flow-v1',
                  name: 'Synthetic Flow Engine',
                  version: '1.2.0',
                  inputs: [
                    { id: 'orig', name: 'Original reference', kind: 'reference_image', role: 'original_reference', required: true },
                    { id: 'kf', name: 'Control keyframe', kind: 'keyframes', role: 'keyframe' },
                  ],
                  parameters: [
                    { id: 'sample_steps', label: 'Sampling steps', type: 'integer', default: 28, unit: 'steps' },
                    { id: 'guidance_scale', label: 'Guidance scale', type: 'number', default: 6.5 },
                    { id: 'sampler_mode', label: 'Sampler mode', type: 'enum', default: 'balanced', options: ['fast', 'balanced', 'quality'] },
                    { id: 'temporal_lock', label: 'Temporal lock', type: 'boolean', default: true },
                  ],
                  outputs: { kind: 'video', mimeTypes: ['video/mp4'] },
                  capabilities: { progress: true, eta: true, thumbnail: true, liveThumbnail: true, cancel: true },
                  transport: { kind: 'http-job-queue', pollIntervalMs: 1500 },
                  recipes: [
                    {
                      id: 'hero_pass',
                      name: 'Hero pass',
                      params: { sample_steps: 28, guidance_scale: 6.5, sampler_mode: 'balanced', temporal_lock: true },
                    },
                  ],
                },
                {
                  id: 'synth-opaque-v0',
                  name: 'Opaque Batch Adapter',
                  version: '0.5.0',
                  inputs: [{ id: 'p', name: 'Prompt', kind: 'prompt_block', role: 'prompt', required: true }],
                  parameters: [],
                  outputs: { kind: 'video', mimeTypes: ['video/mp4'] },
                  capabilities: { progress: false, eta: false, thumbnail: false, liveThumbnail: false, cancel: false },
                  transport: { kind: 'custom', pollIntervalMs: 3000 },
                  recipes: [{ id: 'default_pass', name: 'Default pass', params: {} }],
                },
              ],
            }),
          });
          return;
        }
        await route.continue();
      });

      await page.route('**/api/config', async (route) => {
        if (route.request().method() === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              config: {
                schemaVersion: 'video-studio.config/1',
                project: {
                  defaultFps: 30,
                  defaultDestination: 'youtube_16x9_1080p',
                  musicLockFileName: 'music.lock',
                  sequenceIndexBase: 1,
                  keyframeIndexBase: 0,
                },
                libraries: [],
                renderNodes: [
                  {
                    id: 'node_alpha',
                    name: 'Render Node A',
                    address: 'http://127.0.0.1:9011',
                    engines: ['synth-flow-v1', 'synth-opaque-v0'],
                    concurrency: 2,
                    gpuLabel: 'Accelerator 24GB',
                    status: 'online',
                  },
                  {
                    id: 'node_beta',
                    name: 'Render Node B',
                    address: 'http://127.0.0.1:9012',
                    engines: ['synth-flow-v1'],
                    concurrency: 1,
                    gpuLabel: 'Accelerator 16GB',
                    status: 'offline',
                  },
                ],
                gates: [
                  {
                    id: 'continuity_gate',
                    name: 'Continuity gate',
                    stage: 'Lighting',
                    verdictWords: ['Pass', 'Fail'],
                    blocks: 'export',
                  },
                ],
                destinations: [],
                deliveryTargets: [],
                importAdapters: [],
              },
            }),
          });
          return;
        }
        await route.continue();
      });

      await page.goto(`${app.serve_url}?project=${slug}&theme=dark`, {
        waitUntil: 'networkidle',
      });
      await page.locator('[data-testid="gen-box-clip_gen_running"]').waitFor({ state: 'visible' });

      // 1. Verify all 5 active generation boxes render with capability-respecting labels
      await expect(page.locator('[data-testid="gen-box-status-clip_gen_queued"]').innerText()).resolves.toContain('Queued');
      await expect(page.locator('[data-testid="gen-box-status-clip_gen_running"]').innerText()).resolves.toContain('Generating 42%');
      await expect(page.locator('[data-testid="gen-box-progress-clip_gen_running"]').count()).resolves.toBe(1);
      await expect(page.locator('[data-testid="gen-box-thumb-clip_gen_running"]').count()).resolves.toBe(1);
      await expect(page.locator('[data-testid="gen-box-status-clip_gen_waiting"]').innerText()).resolves.toContain('Waiting for Render Node B');
      await expect(page.locator('[data-testid="gen-box-status-clip_gen_failed"]').innerText()).resolves.toContain('Failed');

      // Opaque adapter box MUST omit %, ETA, progress bar, and Cancel menu
      const opaqueStatus = await page.locator('[data-testid="gen-box-status-clip_gen_noprogress"]').innerText();
      expect(opaqueStatus.trim()).toBe('Generating');
      expect(opaqueStatus).not.toContain('%');
      await expect(page.locator('[data-testid="gen-box-progress-clip_gen_noprogress"]').count()).resolves.toBe(0);
      await expect(page.locator('[data-testid="gen-box-menu-clip_gen_noprogress"]').count()).resolves.toBe(0);

      // 2. Verify toolbar "2 generating · 2 waiting" trigger & 360px node-grouped Queue Popover
      const genTrigger = page.locator('[data-testid="toolbar-generating-trigger"]');
      await genTrigger.waitFor({ state: 'visible' });
      await expect(genTrigger.innerText()).resolves.toContain('2 generating · 2 waiting');
      await genTrigger.click();

      const queuePop = page.locator('[data-testid="generation-queue-popover"]');
      await queuePop.waitFor({ state: 'visible' });
      await expect(page.locator('[data-testid="queue-node-group-node_alpha"]').count()).resolves.toBe(1);
      await expect(page.locator('[data-testid="queue-node-group-node_beta"]').count()).resolves.toBe(1);
      await expect(queuePop.innerText()).resolves.toContain('Waiting for Render Node B');
      await page.keyboard.press('Escape');

      // 3. Verify Export Dialog pending clips notice
      await page.getByRole('button', { name: 'Export', exact: true }).click();
      await page.locator('[data-testid="export-dialog"]').waitFor({ state: 'visible' });
      await expect(
        page.locator('[data-testid="export-pending-generations-notice"]').innerText(),
      ).resolves.toContain("4 clips are still generating. They'll be left out of this export.");
      await page.getByRole('button', { name: 'Close export sheet' }).click();

      // 4. Verify Failed box Inspector shows calm sentence, Retry button & collapsed Details
      await page.locator('[data-testid="gen-box-clip_gen_failed"]').click();
      await page.locator('[data-testid="inspector-generation-failed"]').waitFor({ state: 'visible' });
      await expect(page.locator('[data-testid="inspector-generation-failed"]').innerText()).resolves.toContain('GPU memory');
      await expect(page.locator('[data-testid="inspector-retry-btn"]').count()).resolves.toBe(1);

      // 5. Verify Completed clip Read-Only References, Adapter Params with "· changed", Shot Card & RefPreviewPopover SVG polyline
      await page.evaluate(() => {
        // Select completed clip via store/click helper by clicking on its timeline position or Inspector usage
      });
      await page.locator('[data-testid="viewport-tab-library"]').click();
      await page.locator('[data-testid="viewport-tab-preview"]').click();
      // Click completed clip at startSec=7.7s on video track using actual video track row center
      const konvaBox = await page
        .locator('section[aria-label="Multi-track timeline"] .konvajs-content')
        .boundingBox();
      const videoRowBox = await page
        .locator('[data-track-kind="video"]')
        .first()
        .boundingBox();
      expect(konvaBox).not.toBeNull();
      expect(videoRowBox).not.toBeNull();
      await page.mouse.click(
        konvaBox!.x + 680,
        videoRowBox!.y + videoRowBox!.height / 2,
      );
      await page.locator('[data-testid="inspector-references-section"]').waitFor({ state: 'visible' });

      const refsText = await page.locator('[data-testid="inspector-references-section"]').innerText();
      expect(refsText).toContain('Original reference · pinned');
      expect(refsText).toContain('Original reference hash changed');
      expect(refsText).toContain('kf-f096 -> seq/0097.png');
      expect(refsText).toContain("Keyframe kf-f096 doesn't match its source frame (f096 = seq/0097.png).");
      expect(refsText).toContain('120 frames · FOV 35–42°');
      expect(refsText).not.toContain('Add reference');

      // Open camera path RefPreviewPopover and verify SVG polyline
      await page.locator('[data-testid="ref-card-ref_cam_1"]').click();
      await page.locator('[data-testid="ref-camera-polyline"]').waitFor({ state: 'visible' });
      await expect(page.locator('[data-testid="ref-camera-polyline"] polyline').count()).resolves.toBe(1);
      await page.keyboard.press('Escape');

      // Verify Adapter-driven Generation parameters with "· changed" & Regenerate button
      await expect(page.locator('[data-testid="gen-param-changed-sample_steps"]').count()).resolves.toBe(1);
      await expect(page.locator('[data-testid="gen-param-changed-sampler_mode"]').count()).resolves.toBe(1);
      await expect(page.locator('[data-testid="gen-param-changed-guidance_scale"]').count()).resolves.toBe(0);
      await expect(page.locator('[data-testid="inspector-shot-section"]').innerText()).resolves.toContain('Continuity gate');

      // Click Regenerate -> opens CommentComposer with "What should be different? (optional)" + New seed + Engine/Recipe picker
      await page.locator('[data-testid="inspector-regenerate-btn"]').click();
      await page.locator('[data-testid="comment-composer-regenerate-options"]').waitFor({ state: 'visible' });
      await expect(page.locator('[data-testid="regenerate-new-seed-checkbox"]').count()).resolves.toBe(1);
      await expect(page.locator('[data-testid="regenerate-engine-select"]').count()).resolves.toBe(1);
      await page.keyboard.press('Escape');

      guards.assertClean();
    } finally {
      await context.close();
      await fetch(appApiUrl(app.serve_url, `projects/${slug}`), { method: 'DELETE' }).catch(() => {});
    }
  });

  it('exercises M8 Cross-Track Blends, Curves toggle, Compare Wipe/Side-by-Side, A/B Takes (set_active_take), Reveal/Drop owner ops, Source Transport & Export music.lock refusal / Export all', async () => {
    const slug = `m8-e2e-${Date.now().toString(36)}`;
    const createRes = await fetch(appApiUrl(app.serve_url, 'projects'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug,
        title: 'M8 Blends & Finish E2E',
        fps: 30,
        aspectRatio: '16:9',
        theme: 'dark',
      }),
    });
    expect(createRes.status).toBe(201);

    // Seed cross-track overlapping video clips with blendRegion, takes, depth ref, beatGrid, musicLock & sourceTransport
    const seedOpsRes = await fetch(appApiUrl(app.serve_url, `projects/${slug}/ops`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'agent', name: 'Director' },
        ops: [
          {
            op: 'add_clip',
            id: 'clip_lower_plate',
            trackId: 'trk_scene3d_1',
            name: 'Base Scene',
            startSec: 0,
            durationSec: 6,
            inSec: 0,
            outSec: 6,
          },
          {
            op: 'add_clip',
            id: 'clip_upper_blend',
            trackId: 'trk_video_1',
            name: 'S02',
            startSec: 1.0,
            durationSec: 5.0,
            inSec: 0,
            outSec: 5.0,
            blendMode: 'screen',
          },
          {
            op: 'set_blend_region',
            id: 'blend_s02_screen',
            upperClipId: 'clip_upper_blend',
            lowerClipId: 'clip_lower_plate',
            duration: 1.5,
            curve: 'easeInOut',
            align: 'start',
          },
          {
            op: 'attach_ref',
            clipId: 'clip_upper_blend',
            ref: {
              id: 'ref_depth_pass',
              role: 'depth',
              label: 'Depth',
              path: 'sources/passes/depth_0001.png',
            },
          },
          {
            op: 'update_generation',
            clipId: 'clip_upper_blend',
            status: 'done',
            sourceTransport: {
              kind: 'http',
              label: 'Render Node A',
              nodeName: 'Render Node A',
            },
          },
          {
            op: 'complete_generation',
            clipId: 'clip_upper_blend',
            takeId: 'take_v1',
            version: 1,
            gateVerdict: 'Pass',
            sourceTransport: {
              kind: 'http',
              label: 'Render Node A',
              nodeName: 'Render Node A',
            },
          },
          {
            op: 'complete_generation',
            clipId: 'clip_upper_blend',
            takeId: 'take_v2',
            version: 2,
            gateVerdict: 'Needs review',
            sourceTransport: {
              kind: 'mesh',
              label: 'studio-peer',
              peer: 'studio-peer',
            },
          },
          {
            op: 'complete_generation',
            clipId: 'clip_upper_blend',
            takeId: 'take_v3',
            version: 3,
            gateVerdict: 'Pass',
            sourceTransport: {
              kind: 'handle',
              label: 'agent-tab-01',
              agentTab: 'agent-tab-01',
            },
          },
          {
            op: 'set_beat_grid',
            bpm: 120,
            fps: 30,
            beats: [0, 15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180],
          },
          {
            op: 'set_music_lock',
            track: 'locked-theme.wav',
            startS: 0,
            dropFrame: 30,
            fps: 30,
          },
          {
            op: 'add_clip',
            id: 'clip_music_mismatch',
            trackId: 'trk_audio_1',
            name: 'different-track.wav',
            startSec: 0,
            durationSec: 6,
            inSec: 0,
            outSec: 6,
          },
        ],
      }),
    });
    expect(seedOpsRes.status).toBe(200);

    const { context, page, guards } = await openStudioContext('dark');
    let patchedTransportKind: string | null = null;
    let batchExportCalled = false;

    try {
      await page.route('**/api/config', async (route) => {
        if (route.request().method() === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              config: {
                schemaVersion: 'video-studio.config/1',
                project: {
                  defaultFps: 30,
                  defaultDestination: 'youtube_16x9_1080p',
                  musicLockFileName: 'music.lock',
                  sequenceIndexBase: 1,
                  keyframeIndexBase: 0,
                },
                libraries: [],
                renderNodes: [
                  {
                    id: 'node_http_1',
                    name: 'Render Node A',
                    address: 'http://127.0.0.1:9011',
                    transportKind: 'http',
                    engines: ['generic-video'],
                    concurrency: 2,
                    gpuLabel: '24 GB GPU',
                    status: 'online',
                  },
                ],
                gates: [],
                destinations: [],
                deliveryTargets: [],
                importAdapters: [],
              },
            }),
          });
          return;
        }
        if (route.request().method() === 'PATCH') {
          const body = route.request().postDataJSON() as {
            renderNodes?: Array<{ transportKind?: string }>;
          };
          patchedTransportKind = body?.renderNodes?.[0]?.transportKind ?? null;
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, config: body }),
          });
          return;
        }
        await route.continue();
      });

      await page.route(`**/api/projects/${slug}/exports/batch`, async (route) => {
        batchExportCalled = true;
        const nowIso = new Date().toISOString();
        await route.fulfill({
          status: 202,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            batchId: 'batch_e2e_1',
            status: 'queued',
            jobs: [
              {
                jobId: 'job_batch_1',
                projectSlug: slug,
                preset: 'hero_16x9_master',
                status: 'completed',
                phase: 'completed',
                progressPct: 100,
                etaSeconds: 0,
                logs: ['Audio verified · -14.0 LUFS'],
                outputs: [],
                audioVerified: {
                  ok: true,
                  hasAudio: true,
                  nonSilent: true,
                  driftSec: 0.01,
                  targetLufs: -14,
                  lufs: -14.0,
                  truePeak: -1.1,
                  summary: 'Audio verified · -14.0 LUFS',
                },
                createdAt: nowIso,
                updatedAt: nowIso,
                completedAt: nowIso,
              },
            ],
          }),
        });
      });

      await page.goto(`${app.serve_url}?project=${slug}&theme=dark`, {
        waitUntil: 'networkidle',
      });

      // 1. Cross-Track Blends: Curves toggle + clicking blend bracket selects read-only Blend Inspector + Source Transport line
      const curvesBtn = page.locator('[data-testid="track-curves-toggle-trk_video_1"]');
      await curvesBtn.waitFor({ state: 'visible' });
      await curvesBtn.click();
      await expect(curvesBtn.getAttribute('aria-pressed')).resolves.toBe('true');

      const blendBracket = page.locator('[data-agent-id="blend_s02_screen"]');
      await blendBracket.waitFor({ state: 'visible' });
      await expect(blendBracket.innerText()).resolves.toContain('Screen blend · 1.5s');
      await blendBracket.click();

      const effectInspector = page.locator('[data-testid="inspector-effect-region-section"]');
      await effectInspector.waitFor({ state: 'visible' });
      await expect(effectInspector.innerText()).resolves.toContain('Blend');
      await expect(effectInspector.innerText()).resolves.toContain('1.5s');
      // Effect Inspector header must NOT show "Via ..." transport line (kept only in Details)
      await expect(effectInspector.locator('[data-testid="inspector-source-transport"]').count()).resolves.toBe(0);

      // 2. Navigate to upper clip from Effect Inspector -> Source Transport line + Compare Takes modal (Loop 8 beats + set_active_take)
      await effectInspector.getByRole('button', { name: 'S02', exact: true }).click();
      await page.locator('[data-testid="inspector-compare-takes-btn"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="inspector-compare-takes-btn"]').click();

      const takesModal = page.locator('[data-testid="takes-compare-modal"]');
      await takesModal.waitFor({ state: 'visible' });
      await expect(page.locator('[data-testid="take-pane-take_v1"]').count()).resolves.toBe(1);
      await expect(page.locator('[data-testid="take-pane-take_v2"]').count()).resolves.toBe(1);
      await expect(page.locator('[data-testid="take-pane-take_v3"]').count()).resolves.toBe(1);
      // Takes pane headers show engine/recipe/node WITHOUT "Via ..." transport prefix
      await expect(takesModal.innerText()).resolves.not.toContain('Via HTTP API');
      await expect(takesModal.innerText()).resolves.not.toContain('Via mesh peer');

      // Toggle Loop 8 beats
      const loopBtn = page.locator('[data-testid="takes-loop-8-beats-btn"]');
      await loopBtn.click();
      await expect(loopBtn.getAttribute('aria-pressed')).resolves.toBe('true');

      // Click "Use" on take_v1 -> invokes owner op set_active_take
      await page.locator('[data-testid="take-use-btn-take_v1"]').click();
      await page.locator('[data-testid="take-active-take_v1"]').waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');
      await expect(page.locator('[data-testid="inspector-source-transport"]').innerText()).resolves.toContain('Via HTTP API · Render Node A');

      // 3. Verify Monitor/Compare bar is completely removed (owner override) and full-width Metric-Ruler Scrubber + # Guides render cleanly
      await expect(page.locator('[data-testid="preview-monitor-lane-1"]').count()).resolves.toBe(0);
      await expect(page.locator('[data-testid="preview-compare-split"]').count()).resolves.toBe(0);
      await page.locator('[data-testid="preview-metric-ruler"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="preview-ruler-playhead"]').waitFor({ state: 'visible' });

      // Switch to 9:16 and enable # Guides -> verify centered 4:5 safe zone renders
      await page.locator('select[aria-label="Canvas aspect ratio"]').selectOption('9:16');
      await page.locator('button[aria-label="Toggle safe-area framing guides"]').click();
      await page.locator('[data-testid="preview-safe-zone-4x5"]').waitFor({ state: 'visible' });
      await page.locator('button[aria-label="Toggle safe-area framing guides"]').click();
      await page.locator('select[aria-label="Canvas aspect ratio"]').selectOption('16:9');

      // 4. Diagonal Reveal via set_reveal op & Beat-Snapped Drop Marker
      await page.locator('[data-testid="music-drop-marker"]').waitFor({ state: 'visible' });
      const revealOpRes = await fetch(appApiUrl(app.serve_url, `projects/${slug}/ops`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actor: { kind: 'owner', name: 'Owner' },
          ops: [
            {
              op: 'set_reveal',
              reveal: {
                enabled: true,
                startFrame: 0,
                lengthFrames: 60,
                direction: 'sw',
              },
            },
          ],
        }),
      });
      expect(revealOpRes.status).toBe(200);
      await page.locator('[data-testid="preview-reveal-overlay"][data-reveal-direction="sw"]').waitFor({ state: 'visible' });
      await expect(
        page.locator('[data-testid="preview-reveal-overlay"]').getAttribute('data-reveal-direction'),
      ).resolves.toBe('sw');

      // 5. Settings -> Render nodes transportKind configuration persists via PATCH ./api/config
      await page.locator('[data-testid="toolbar-settings-btn"]').click();
      await page.locator('[data-settings-section="nodes"]').click();
      await expect(page.locator('[data-testid="node-transport-summary-node_http_1"]').innerText()).resolves.toContain('HTTP API');
      await page.locator('[data-testid="node-transport-kind-select"]').selectOption('mesh');
      await expect(page.locator('[data-testid="node-transport-summary-node_http_1"]').innerText()).resolves.toContain('Domios mesh peer');
      expect(patchedTransportKind).toBe('mesh');
      await page.keyboard.press('Escape');

      // 6. Export Dialog: music.lock mismatch shows "Music changed" + "Show difference" with NO "Export anyway" bypass
      await page.getByRole('button', { name: 'Export', exact: true }).click();
      const exportDialog = page.locator('[data-testid="export-dialog"]');
      await exportDialog.waitFor({ state: 'visible' });
      const lockNotice = page.locator('[data-testid="export-music-lock-notice"]');
      await lockNotice.waitFor({ state: 'visible' });
      await expect(lockNotice.innerText()).resolves.toContain('Music changed');
      await expect(exportDialog.innerText()).resolves.not.toContain('Export anyway');
      await page.locator('[data-testid="export-music-lock-diff"] summary').click();
      await expect(page.locator('[data-testid="export-music-lock-expected"]').innerText()).resolves.toContain('locked-theme.wav');
      await expect(page.locator('[data-testid="export-music-lock-actual"]').innerText()).resolves.toContain('different-track.wav');
      await page.getByRole('button', { name: 'Close export sheet' }).click();

      // Clear music.lock mismatch via ops, re-open Export Dialog, click "Export all" -> verifies /exports/batch & "Audio verified"
      await fetch(appApiUrl(app.serve_url, `projects/${slug}/ops`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actor: { kind: 'owner', name: 'Owner' },
          ops: [{ op: 'set_music_lock', musicLock: null }],
        }),
      });

      await page.getByRole('button', { name: 'Export', exact: true }).click();
      await exportDialog.waitFor({ state: 'visible' });
      await page.locator('[data-testid="export-all-btn"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="export-all-btn"]').click();
      await page.locator('[data-testid="export-audio-verified"]').waitFor({ state: 'visible' });
      expect(batchExportCalled).toBe(true);
      await expect(page.locator('[data-testid="export-audio-verified"]').innerText()).resolves.toContain('Audio verified · −14.0 LUFS');
      await page.getByRole('button', { name: 'Close export sheet' }).click();

      guards.assertClean();
    } finally {
      await context.close();
      await fetch(appApiUrl(app.serve_url, `projects/${slug}`), { method: 'DELETE' }).catch(() => {});
    }
  });

  it('renders 1.24 Audio App-Link timeline badge, double-click & MediaContextMenu openApp/Comment fallback, Inspector Linked audio section & plain-English Changes', async () => {
    const slug = `audio-link-e2e-${Date.now().toString(36)}`;
    const createRes = await fetch(appApiUrl(app.serve_url, 'projects'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug,
        title: 'Audio App-Link E2E',
        fps: 30,
        aspectRatio: '16:9',
        theme: 'dark',
      }),
    });
    expect(createRes.status).toBe(201);

    const getRes = await fetch(appApiUrl(app.serve_url, `projects/${slug}?relink=0`));
    expect(getRes.status).toBe(200);
    const project = (await getRes.json()) as {
      metadata: { revision: number; durationSec: number };
      timeline: { clips: Array<Record<string, unknown>> };
      changeLog: Array<Record<string, unknown>>;
    };
    project.metadata.durationSec = Math.max(project.metadata.durationSec ?? 10, 12);
    project.timeline.clips.push({
      id: 'clip_linked_audio',
      trackId: 'trk_audio_1',
      name: 'Theme',
      startSec: 0,
      durationSec: 8,
      inSec: 0,
      outSec: 8,
      muted: false,
      volume: 1,
      speed: 1,
      blendMode: 'normal',
      transform: {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        anchorX: 0.5,
        anchorY: 0.5,
        opacity: 1,
        crop: { top: 0, right: 0, bottom: 0, left: 0 },
      },
      keyframes: [],
      refs: [],
      takes: [],
      appLink: {
        kind: 'app-link',
        app: 'audio-studio',
        project: 'theme-01',
        target: 'mix',
        revision: 7,
        follow: 'pinned',
        title: 'Theme',
        latestRevision: 9,
        newerRevisionAvailable: true,
      },
    });
    project.changeLog = Array.isArray(project.changeLog) ? project.changeLog : [];
    project.changeLog.push({
      id: 'chg_audio_relink_e2e',
      revision: (project.metadata.revision ?? 1) + 1,
      at: new Date().toISOString(),
      actor: { kind: 'agent', name: 'Composer' },
      ops: [{ op: 'relink_audio', clipId: 'clip_linked_audio' }],
      inverseOps: [],
      summary: "Audio 'Theme' updated to rev 7",
      changedClipIds: ['clip_linked_audio'],
    });

    const putRes = await fetch(appApiUrl(app.serve_url, `projects/${slug}`), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project }),
    });
    expect(putRes.status).toBe(200);

    const { context, page, guards } = await openStudioContext('dark');
    try {
      await page.goto(`${app.serve_url}?project=${slug}&theme=dark`, {
        waitUntil: 'networkidle',
      });

      // Scroll timeline down so the bottom Audio track (trk_audio_1) is in view
      const stageViewport = page.locator('[data-testid="timeline-stage-viewport"]');
      await stageViewport.waitFor({ state: 'visible' });
      await stageViewport.hover();
      await page.mouse.wheel(0, 240);

      // 1. Timeline displays linked audio clip title + revision + calm Newer rev available badge with data-agent-id intact
      const linkedClip = stageViewport.locator('[data-agent-id="clip_linked_audio"]');
      await linkedClip.waitFor({ state: 'visible' });
      await expect(linkedClip.locator('[data-testid="linked-audio-label"]').innerText()).resolves.toBe(
        'Theme · r7',
      );
      await expect(
        linkedClip.locator('[data-testid="linked-audio-newer-badge"]').innerText(),
      ).resolves.toContain('Newer rev available');

      // 2. Selecting clip displays calm read-only Linked audio section in Inspector
      await linkedClip.click();
      const linkedSection = page.locator('[data-testid="inspector-linked-audio-section"]');
      await linkedSection.waitFor({ state: 'visible' });
      await expect(page.locator('[data-testid="linked-audio-app"]').innerText()).resolves.toBe(
        'Audio Studio',
      );
      await expect(page.locator('[data-testid="linked-audio-project"]').innerText()).resolves.toContain(
        'Theme',
      );
      await expect(page.locator('[data-testid="linked-audio-target"]').innerText()).resolves.toBe(
        'Mix',
      );
      await expect(page.locator('[data-testid="linked-audio-revision"]').innerText()).resolves.toBe(
        'rev 7',
      );
      await expect(page.locator('[data-testid="linked-audio-follow"]').innerText()).resolves.toBe(
        'Pinned',
      );
      await expect(
        page.locator('[data-testid="inspector-linked-audio-newer"]').innerText(),
      ).resolves.toContain('Newer revision available (rev 9)');
      await expect(
        page.locator('[data-testid="inspector-open-linked-app-btn"]').innerText(),
      ).resolves.toContain('Open linked app');

      // 3. Right-click -> MediaContextMenu includes "Open in Audio Studio" and falls back to Comment composer when openApp is absent
      await linkedClip.click({ button: 'right' });
      const ctxMenu = page.locator('[data-testid="media-context-menu"]');
      await ctxMenu.waitFor({ state: 'visible' });
      const openAudioMenuItem = page.locator('[data-testid="media-ctx-open-linked-app"]');
      await expect(openAudioMenuItem.innerText()).resolves.toContain('Open in Audio Studio');
      await openAudioMenuItem.click();

      const composer = page.locator('[data-testid="comment-composer"]');
      await composer.waitFor({ state: 'visible' });
      await expect(page.locator('[data-testid="comment-composer-input"]').inputValue()).resolves.toBe(
        'Owner wants to edit linked audio theme-01',
      );
      await page.keyboard.press('Escape');
      await composer.waitFor({ state: 'hidden' });

      // 4. Double-click on linked audio clip also falls back cleanly to Comment composer when openApp is absent
      await linkedClip.dblclick();
      await composer.waitFor({ state: 'visible' });
      await expect(page.locator('[data-testid="comment-composer-input"]').inputValue()).resolves.toBe(
        'Owner wants to edit linked audio theme-01',
      );
      await page.keyboard.press('Escape');
      await composer.waitFor({ state: 'hidden' });

      // 5. Feature-detect window.domios.openApp when present -> calls openApp({ slug, project }) without opening Comment composer
      await page.evaluate(() => {
        const w = window as unknown as {
          __OPEN_APP_CALLS__?: Array<unknown>;
          domios?: Record<string, unknown>;
        };
        w.__OPEN_APP_CALLS__ = [];
        w.domios = {
          ...(w.domios ?? {}),
          openApp: async (payload: unknown) => {
            w.__OPEN_APP_CALLS__?.push(payload);
            return { ok: true, opened: true };
          },
        };
      });
      await linkedClip.dblclick();
      const openAppCalls = await page.evaluate(
        () =>
          (window as unknown as { __OPEN_APP_CALLS__?: Array<{ slug: string; project: string }> })
            .__OPEN_APP_CALLS__ ?? [],
      );
      expect(openAppCalls).toEqual([{ slug: 'audio-studio', project: 'theme-01' }]);
      await expect(composer.count()).resolves.toBe(0);

      // 6. Changes tab displays plain-English "Theme audio updated to rev 7"
      await page.locator('[data-testid="inspector-tab-changes"]').click();
      const changesPanel = page.locator('[data-testid="changes-panel"]');
      await changesPanel.waitFor({ state: 'visible' });
      await expect(changesPanel.innerText()).resolves.toContain('Theme audio updated to rev 7');

      guards.assertClean();
    } finally {
      await context.close();
      await fetch(appApiUrl(app.serve_url, `projects/${slug}`), { method: 'DELETE' }).catch(() => {});
    }
  });
});

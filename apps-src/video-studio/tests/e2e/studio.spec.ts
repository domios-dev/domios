
import fsp from 'node:fs/promises';
import path from 'node:path';

import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from 'playwright-core';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
} from 'vitest';
import { discoverBrowser } from '../../server/capture.mjs';
import { generateStressProject } from '../../scripts/stress-project.mjs';

import {
  REPO_ROOT,
  STILLS_DIR,
  BENCH_OUTPUT_PATH,
  resolveRunningVideoStudioApp,
  waitForBackendHealthy,
  attachErrorGuards,
} from './studio-support';
import type { ActiveDomiosApp } from './studio-support';
import { registerStudioEditingCases } from './studio-editing-cases';
import { registerStudioPreviewCases } from './studio-preview-cases';
import { registerStudioGenerationCases } from './studio-generation-cases';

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

  const getFixture = () => ({ app, browser, qaMetrics, openStudioContext });
  registerStudioEditingCases(getFixture);
  registerStudioPreviewCases(getFixture);
  registerStudioGenerationCases(getFixture);
});

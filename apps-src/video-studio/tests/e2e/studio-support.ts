import { execFileSync } from 'node:child_process';

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, type BrowserContext, type Page } from 'playwright-core';
import { expect, it } from 'vitest';


export const __filename = fileURLToPath(import.meta.url);
export const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '..', '..');
export const STILLS_DIR = path.join(REPO_ROOT, 'media', 'stills');
export const BENCH_OUTPUT_PATH = path.join(REPO_ROOT, 'media', 'stills', 'm2-e2e-metrics.json');

export interface ActiveDomiosApp {
  app_id: string;
  slug: string | null;
  serve_url: string;
  revision: number;
  open_handles?: string[];
  backend_runtime?: { port: number; status: string };
}

export interface FrameBenchmarkStats {
  frameCount: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
  meanMs: number;
  effectiveFps: number;
  stallsOver100Ms: number;
}

export function runDomiosJson<T = unknown>(args: string[]): T {
  const raw = execFileSync('domios', [...args, '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  return JSON.parse(raw) as T;
}

export const HOST_THEME_VARS: Record<'dark' | 'light', Record<string, string>> = {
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

export function resolveRunningVideoStudioApp(): ActiveDomiosApp {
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

export function appApiUrl(serveUrl: string, apiPath: string): string {
  const base = serveUrl.replace(/\/index\.html(\?.*)?$/, '/');
  return new URL(`./api/${apiPath.replace(/^\/+/, '')}`, base).href;
}

export async function waitForBackendHealthy(serveUrl: string, timeoutMs = 20_000) {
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

export function parseTimecodeToSec(tc: string, fps = 30): number {
  const match = tc.trim().match(/^(\d{2}):(\d{2}):(\d{2})$/);
  if (!match) return NaN;
  const mins = Number(match[1]);
  const secs = Number(match[2]);
  const frames = Number(match[3]);
  return mins * 60 + secs + frames / fps;
}

export async function readTimelineTimecodeSec(page: Page, fps = 30): Promise<number> {
  const tcText = await page
    .locator('section[aria-label="Multi-track timeline"] span.vs-mono')
    .first()
    .innerText();
  return parseTimecodeToSec(tcText, fps);
}

export async function waitForSavedProject(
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

export function computePercentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function attachErrorGuards(page: Page) {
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

export interface StudioFixture {
  app: ActiveDomiosApp;
  browser: Browser;
  qaMetrics: Record<string, unknown>;
  openStudioContext: (colorScheme?: 'dark' | 'light') => Promise<{
    context: BrowserContext;
    page: Page;
    guards: ReturnType<typeof attachErrorGuards>;
  }>;
}

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { legacyDataRoot } from './data-root.mjs';
import { promisify } from 'node:util';
import { CliExitError } from './errors.mjs';
import { resolveRetryBudgetMs, retryConnection } from './retry.mjs';

const execFileAsync = promisify(execFile);

export function findExecutableOnPath(name, env = process.env) {
  const pathEnv = env.PATH || env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? (env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];

  for (const dir of dirs) {
    const hasExt = path.extname(name).length > 0;
    const candidates = hasExt ? [name] : exts.map((ext) => `${name}${ext}`);
    for (const candidate of candidates) {
      const full = path.join(dir, candidate);
      try {
        if (fs.statSync(full).isFile()) {
          return full;
        }
      } catch {
        // continue
      }
    }
  }
  return null;
}

export async function runDomiosCli(args, opts = {}) {
  const env = opts.env ?? process.env;
  const exe = findExecutableOnPath('domios', env);
  if (!exe) {
    throw new CliExitError('The domios CLI was not found on PATH.', 3);
  }

  const ext = path.extname(exe).toLowerCase();
  if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    return execFileAsync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', exe, ...args], {
      env,
      windowsHide: true,
      timeout: opts.timeoutMs ?? 10_000,
    });
  }
  return execFileAsync(exe, args, {
    env,
    windowsHide: true,
    timeout: opts.timeoutMs ?? 10_000,
  });
}

function normalizeUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

function normalizeServeBaseUrl(raw) {
  const url = normalizeUrl(raw);
  if (!url) return null;
  return url.replace(/\/[^/]+\.html$/i, '');
}

export async function probeHealth(baseUrl, timeoutMs = 3000) {
  const { health } = await probeHealthDetailed(baseUrl, timeoutMs);
  return health;
}

async function probeHealthDetailed(baseUrl, timeoutMs = 3000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const res = await fetch(`${baseUrl}/api/health`, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    if (!res.ok) return { health: null, reason: `HTTP ${res.status}` };
    const json = await res.json();
    if (json && json.ok === true) return { health: json, reason: null };
    return { health: null, reason: 'invalid health payload' };
  } catch (err) {
    const reason =
      err?.cause?.code ||
      err?.code ||
      (err?.name === 'AbortError' ? `timeout after ${timeoutMs}ms` : err?.name) ||
      err?.message ||
      'network error';
    return { health: null, reason: String(reason) };
  } finally {
    clearTimeout(timer);
  }
}

export async function listAudioStudioApps(env = process.env) {
  try {
    const { stdout } = await runDomiosCli(['app', 'list', '--json'], { env });
    const parsed = JSON.parse(stdout);
    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.result?.active)
        ? parsed.result.active
        : Array.isArray(parsed?.active)
          ? parsed.active
          : Array.isArray(parsed?.apps)
            ? parsed.apps
            : Array.isArray(parsed?.items)
              ? parsed.items
              : [];
    return items.filter((item) => item && (item.slug === 'audio-studio' || item.app_slug === 'audio-studio'));
  } catch {
    return [];
  }
}

function buildAppCandidates(apps) {
  const out = [];
  const seen = new Set();
  for (const app of apps) {
    const urls = [];
    if (app.backend_runtime?.port) urls.push(`http://127.0.0.1:${app.backend_runtime.port}`);
    if (typeof app.serve_url === 'string') urls.push(normalizeServeBaseUrl(app.serve_url));
    for (const u of urls) {
      if (u && !seen.has(u)) {
        seen.add(u);
        out.push({ url: u, source: 'domios app list', appId: app.app_id });
      }
    }
  }
  return out;
}

function discoveryCachePath(env) {
  if (!env.CODETERM_TAB_ID || !env.CODETERM_API_URL) return null;
  const scope = crypto.createHash('sha256').update(`${env.CODETERM_API_URL}\0${env.CODETERM_TAB_ID}`).digest('hex');
  return path.join(legacyDataRoot(env), 'discovery', `${scope}.json`);
}

async function readDiscoveryCache(file) {
  if (!file) return null;
  try {
    const value = JSON.parse(await fsp.readFile(file, 'utf8'));
    const url = new URL(value.url);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' || url.search || url.hash || url.username || url.password) return null;
    if (typeof value.appId !== 'string' || typeof value.instanceId !== 'string' || !value.appId || !value.instanceId) return null;
    return value;
  } catch { return null; }
}

async function writeDiscoveryCache(file, candidate, health) {
  if (!file || !candidate.appId || typeof health.instanceId !== 'string' || !health.instanceId || !/^http:\/\/127\.0\.0\.1:\d+$/.test(candidate.url)) return;
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, JSON.stringify({ url: candidate.url, appId: candidate.appId, instanceId: health.instanceId, dataRoot: health.workspaceDir ?? null }), 'utf8');
  } catch { /* Discovery remains usable without a cache. */ }
}

/**
 * Discovers the Audio Studio backend URL per CONTRACT §6:
 * AUS_URL -> DOMIOS_APP_URL / DOMIOS_APP_PORT -> domios app list --json (slug audio-studio)
 */
export async function discoverBackend(env = process.env, opts = {}) {
  const explicitCandidates = [];

  if (env.AUS_URL && env.AUS_URL.trim()) {
    const u = normalizeUrl(env.AUS_URL);
    if (u) explicitCandidates.push({ url: u, source: 'AUS_URL' });
  }
  if (env.DOMIOS_APP_URL && env.DOMIOS_APP_URL.trim()) {
    const u = normalizeUrl(env.DOMIOS_APP_URL);
    if (u) explicitCandidates.push({ url: u, source: 'DOMIOS_APP_URL' });
  }
  if (env.DOMIOS_APP_PORT && env.DOMIOS_APP_PORT.trim()) {
    const port = Number(env.DOMIOS_APP_PORT.trim());
    if (Number.isInteger(port) && port > 0) {
      explicitCandidates.push({ url: `http://127.0.0.1:${port}`, source: 'DOMIOS_APP_PORT' });
    }
  }

  const listApps = opts.listApps ?? listAudioStudioApps;
  const probeFn = opts.probeHealth
    ? async (url, timeoutMs) => {
        const health = await opts.probeHealth(url, timeoutMs);
        return { health, reason: health ? null : 'probe failed' };
      }
    : probeHealthDetailed;

  const dynamicDiscovery = explicitCandidates.length === 0;
  let candidates = explicitCandidates;
  const cacheFile = dynamicDiscovery ? discoveryCachePath(env) : null;

  if (cacheFile) {
    const cached = await readDiscoveryCache(cacheFile);
    if (cached) {
      const { health } = await probeFn(cached.url, 400);
      if (health?.instanceId === cached.instanceId) {
        return { baseUrl: cached.url, source: 'discovery cache', health };
      }
    }
  }

  // Fallback to domios app list --json filtered by slug audio-studio
  if (dynamicDiscovery) {
    candidates = buildAppCandidates(await listApps(env));
  }

  if (candidates.length === 0) {
    throw new CliExitError('Audio Studio backend is unreachable; start the app or set AUS_URL.', 3);
  }

  const budgetMs = resolveRetryBudgetMs(opts, env);
  let lastReason = null;
  try {
    return await retryConnection(
      async ({ attempt, remainingMs }) => {
        // Re-discover apps on retry so hot-upgrade port rotations are picked up immediately
        if (dynamicDiscovery && attempt > 0) {
          const refreshed = buildAppCandidates(await listApps(env));
          if (refreshed.length > 0) {
            candidates = refreshed;
          }
        }
        const probeTimeout = Math.max(400, Math.min(2000, remainingMs || 2000));
        // Probe all candidates concurrently per attempt so secondary URLs never halve retry count
        const results = await Promise.all(
          candidates.map(async (cand) => ({ cand, ...(await probeFn(cand.url, probeTimeout)) })),
        );
        for (const res of results) {
          if (res.health) {
            if (dynamicDiscovery) await writeDiscoveryCache(cacheFile, res.cand, res.health);
            return { baseUrl: res.cand.url, source: res.cand.source, health: res.health };
          }
        }
        lastReason = results.find((r) => r.reason)?.reason ?? null;
        const err = new Error(`Backend probe failed for ${candidates[0].url}${lastReason ? ` (${lastReason})` : ''}`);
        err.retryableConnection = true;
        throw err;
      },
      {
        budgetMs,
        stderr: opts.stderr,
        retryState: opts.retryState,
        initialDelayMs: opts.retryInitialDelayMs,
        maxDelayMs: opts.retryMaxDelayMs,
      },
    );
  } catch {
    const hint = candidates[0] ? ` at ${candidates[0].url}` : '';
    const detail = lastReason ? ` (${lastReason})` : '';
    throw new CliExitError(
      `Audio Studio backend is unreachable${hint}${detail}; start the app or set AUS_URL.`,
      3,
    );
  }
}

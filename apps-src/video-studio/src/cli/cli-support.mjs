import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const CONTEXT_FILENAME = '.vs-context.json';

export class CliError extends Error {
  constructor(message, exitCode = 1, details = undefined) {
    // Enforce single plain sentence
    const singleLine = String(message || 'Command failed')
      .replace(/\s+/g, ' ')
      .trim();
    super(singleLine);
    this.name = 'CliError';
    this.exitCode = exitCode;
    this.details = details;
  }
}

// ============================================================================
// Argument Parser (Zero-Dependency)
// ============================================================================

export const BOOLEAN_FLAGS = new Set([
  'help',
  'h',
  'all',
  'depth',
  'normals',
  'keep-native',
  'replace',
  'rm',
  'none',
  'force',
  'wait',
  'full',
  'off',
  'dry-run',
  'overwrite',
  'ripple',
  'no-snap',
  'pinned',
  'next',
  'prev',
  'allow-outside',
  'invert',
]);

export const GLOBAL_FLAG_NAMES = new Set([
  'project',
  'json',
  'full',
  'expect-rev',
  'dry-run',
  'actor-kind',
  'actor-name',
  'actor-tab',
  'actor-task',
  'workspace',
  'help',
  'h',
]);

export function assertKnownFlags(flags, allowedNames, cmdLabel) {
  const unknown = Object.keys(flags).filter(
    (k) => !GLOBAL_FLAG_NAMES.has(k) && !allowedNames.has(k),
  );
  if (unknown.length > 0) {
    throw new CliError(
      `Unknown flag(s) for '${cmdLabel}': ${unknown.map((k) => `--${k}`).join(', ')}. Run 'vs ${cmdLabel} --help' for valid flags.`,
    );
  }
}

export function parseArgv(argv) {
  const positionals = [];
  const flags = {};
  const multiFlags = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) {
        const key = token.slice(2, eqIdx);
        const val = token.slice(eqIdx + 1);
        recordFlag(flags, multiFlags, key, val);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        // M4: --json supports both boolean output flag (`--json`) and JSON payload (`--json '{...}'`)
        if (key === 'json') {
          if (next !== undefined && /^\s*[\[{]/.test(next)) {
            recordFlag(flags, multiFlags, key, next);
            i += 1;
          } else {
            recordFlag(flags, multiFlags, key, true);
          }
        } else if (BOOLEAN_FLAGS.has(key) || next === undefined || (next.startsWith('-') && next !== '-' && !/^-\d/.test(next))) {
          recordFlag(flags, multiFlags, key, true);
        } else {
          recordFlag(flags, multiFlags, key, next);
          i += 1;
        }
      }
    } else if (token.startsWith('-') && token.length === 2 && token !== '-') {
      const short = token.slice(1);
      const map = { p: 'project', h: 'help', t: 't', o: 'out' };
      const key = map[short] || short;
      const next = argv[i + 1];
      if (BOOLEAN_FLAGS.has(key) || next === undefined || (next.startsWith('-') && next !== '-' && !/^-\d/.test(next))) {
        recordFlag(flags, multiFlags, key, true);
      } else {
        recordFlag(flags, multiFlags, key, next);
        i += 1;
      }
    } else {
      positionals.push(token);
    }
  }

  return { positionals, flags, multiFlags };
}

export function extractAudioLinkProjectFlags(argv, flags) {
  if (typeof flags['audio-project'] === 'string' && flags['audio-project'].trim()) {
    return {
      studioProject: typeof flags.project === 'string' ? flags.project : undefined,
      audioProject: flags['audio-project'].trim(),
    };
  }
  let seenAudio = false;
  let seenLink = false;
  let studioProject = undefined;
  let audioProject = undefined;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') break;
    if (token === '-p') {
      if (i + 1 < argv.length) {
        studioProject = argv[i + 1];
        i += 1;
      }
      continue;
    }
    if (token === '--project') {
      if (i + 1 < argv.length) {
        const val = argv[i + 1];
        if (seenAudio && seenLink) audioProject = val;
        else studioProject = val;
        i += 1;
      }
      continue;
    }
    if (token.startsWith('--project=')) {
      const val = token.slice('--project='.length);
      if (seenAudio && seenLink) audioProject = val;
      else studioProject = val;
      continue;
    }
    if (token.startsWith('--')) {
      const key = token.includes('=') ? token.slice(2, token.indexOf('=')) : token.slice(2);
      if (!token.includes('=') && !BOOLEAN_FLAGS.has(key) && i + 1 < argv.length) {
        const next = argv[i + 1];
        if (!(next.startsWith('-') && next !== '-' && !/^-\d/.test(next))) {
          i += 1;
        }
      }
      continue;
    }
    if (token.startsWith('-') && token.length === 2 && token !== '-') {
      const short = token.slice(1);
      const map = { p: 'project', h: 'help', t: 't', o: 'out' };
      const key = map[short] || short;
      if (!BOOLEAN_FLAGS.has(key) && i + 1 < argv.length) {
        const next = argv[i + 1];
        if (!(next.startsWith('-') && next !== '-' && !/^-\d/.test(next))) {
          i += 1;
        }
      }
      continue;
    }
    if (!seenAudio && token === 'audio') {
      seenAudio = true;
    } else if (seenAudio && !seenLink && token === 'link') {
      seenLink = true;
    }
  }

  return { studioProject, audioProject };
}

export function recordFlag(flags, multiFlags, key, val) {
  flags[key] = val;
  if (!multiFlags[key]) multiFlags[key] = [];
  multiFlags[key].push(val);
}

export function parseNumberFlag(flags, name, { required = false, defaultValue = undefined } = {}) {
  const raw = flags[name];
  if (raw === undefined || raw === true) {
    if (required) throw new CliError(`Missing required numeric flag --${name}.`);
    return defaultValue;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new CliError(`Flag --${name} must be a finite number.`);
  }
  return n;
}

export function parseCliEasingSpec(raw) {
  if (raw === undefined || raw === true) return { easing: 'linear' };
  const str = String(raw).trim();
  const bez = /^(?:cubic-)?bezier\(\s*([^)]+)\s*\)$/i.exec(str);
  if (bez) {
    const nums = bez[1].split(',').map((s) => Number(s.trim()));
    if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) {
      throw new CliError(`Invalid --ease '${str}'; expected bezier(x1,y1,x2,y2).`);
    }
    if (nums[0] < 0 || nums[0] > 1 || nums[2] < 0 || nums[2] > 1) {
      throw new CliError(`Bezier x1 and x2 must be in [0, 1] (got '${str}').`);
    }
    return { easing: 'bezier', bezier: nums };
  }
  const lower = str.toLowerCase();
  if (['linear', 'ease', 'in', 'out', 'inout'].includes(lower)) {
    return { easing: lower };
  }
  if (lower === 'easein' || lower === 'ease-in') return { easing: 'in' };
  if (lower === 'easeout' || lower === 'ease-out') return { easing: 'out' };
  if (lower === 'easeinout' || lower === 'ease-in-out') return { easing: 'inout' };
  throw new CliError(
    `Invalid --ease '${str}'; expected linear, ease, in, out, inout, or bezier(x1,y1,x2,y2).`,
  );
}

export function parseVec2Flag(raw, flagName, { allowScalar = false } = {}) {
  const str = String(raw ?? '').trim();
  const parts = str.split(',').map((s) => Number(s.trim()));
  if (allowScalar && parts.length === 1 && Number.isFinite(parts[0])) {
    return { x: parts[0], y: parts[0], uniform: true };
  }
  if (parts.length !== 2 || parts.some((n) => !Number.isFinite(n))) {
    throw new CliError(
      `Flag --${flagName} must be '${allowScalar ? 'N or X,Y' : 'X,Y'}' (got '${str}').`,
    );
  }
  return { x: parts[0], y: parts[1], uniform: false };
}

export function parseCropFlag(raw) {
  const str = String(raw ?? '').trim();
  const parts = str.split(',').map((s) => Number(s.trim()));
  if (parts.length === 1 && Number.isFinite(parts[0])) {
    return { top: parts[0], right: parts[0], bottom: parts[0], left: parts[0] };
  }
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    throw new CliError(`Flag --crop must be 'T,R,B,L' (got '${str}').`);
  }
  return { top: parts[0], right: parts[1], bottom: parts[2], left: parts[3] };
}

export function parseMaskPointsFlag(raw) {
  const str = String(raw ?? '').trim();
  if (!str) throw new CliError('Flag --points cannot be empty.');
  if (str.startsWith('[')) {
    try {
      const parsed = JSON.parse(str);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      throw new CliError('Flag --points JSON array is malformed.');
    }
  }
  const segments = str.split(';').map((s) => s.trim()).filter(Boolean);
  if (segments.length < 3) {
    throw new CliError('Flag --points requires at least 3 points formatted as "x1,y1;x2,y2;x3,y3".');
  }
  return segments.map((seg) => {
    const nums = seg.split(',').map((s) => Number(s.trim()));
    if (nums.length === 2 && nums.every((n) => Number.isFinite(n))) {
      return { x: nums[0], y: nums[1] };
    }
    if (nums.length === 6 && nums.every((n) => Number.isFinite(n))) {
      return {
        x: nums[0],
        y: nums[1],
        inX: nums[2],
        inY: nums[3],
        outX: nums[4],
        outY: nums[5],
      };
    }
    throw new CliError(`Invalid point '${seg}' in --points; expected 'x,y' or 'x,y,inX,inY,outX,outY'.`);
  });
}

export function parseCoercedValue(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  if ((raw.startsWith('{') && raw.endsWith('}')) || (raw.startsWith('[') && raw.endsWith(']'))) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

// ============================================================================
// Auto-Discovery & Context Persistence (Zero URLs Needed!)
// ============================================================================

export function normalizeBaseUrl(rawUrl) {
  if (!rawUrl) return null;
  let cleaned = String(rawUrl).trim().replace(/[?#].*$/, '').replace(/\/+$/, '');
  cleaned = cleaned.replace(/\/index\.html$/i, '');
  cleaned = cleaned.replace(/\/api$/i, '');
  return cleaned || null;
}

export function buildRenderProgressEmbedTag(projectSlug, jobId, shotId = null) {
  const params = { project: projectSlug, jobId };
  if (shotId) params.shotId = shotId;
  return `<ds-app app="video-studio" view="render-progress" params='${JSON.stringify(params)}' />`;
}

export function parseFirstJsonObject(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Strip any leading warnings or trailing Domios `## Inbound messages` blocks
  }
  const start = trimmed.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(trimmed.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function isVideoStudioApp(app) {
  if (!app || typeof app !== 'object') return false;
  const slug = String(app.slug || '').trim().toLowerCase();
  if (slug === 'video-studio' || slug.endsWith('-video-studio')) return true;
  if (String(app.cli?.command || '').trim().toLowerCase() === 'vs') return true;
  if (String(app.skill || '').trim().toLowerCase() === 'video-studio') return true;
  if (
    String(app.title || '').trim().toLowerCase() === 'video studio' &&
    String(app.backend?.mount || '') === '/api'
  ) {
    return true;
  }
  return false;
}

export function normalizePathForCompare(p) {
  if (!p || typeof p !== 'string') return '';
  return p.replace(/^\\\\\?\\/, '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function rankDiscoveredApps(activeApps, env = process.env, workspaceDir = null) {
  const list = Array.isArray(activeApps) ? activeApps.filter(isVideoStudioApp) : [];
  if (list.length === 0) return [];

  const targetAppId = String(env.DOMIOS_APP_ID || '').trim();
  const tabId = String(env.CODETERM_TAB_ID || env.DOMIOS_TAB_ID || '').trim();
  const teamId = String(env.CODETERM_TEAM_ID || env.DOMIOS_TEAM_ID || '').trim();
  const normWs = normalizePathForCompare(workspaceDir || env.VIDEO_STUDIO_WORKSPACE_DIR || '');

  const scored = list.map((app, index) => {
    let score = 0;
    if (targetAppId && app.app_id === targetAppId) score += 1000;
    const scopeKind = String(app.scope?.kind || '').toLowerCase();
    const scopeTabId = String(app.scope?.tab_id || '').trim();
    const scopeTeamId = String(app.scope?.team_id || '').trim();
    const controllerTabId = String(app.controller_tab_id || '').trim();

    if (tabId && scopeKind === 'tab' && scopeTabId === tabId) score += 500;
    if (tabId && controllerTabId === tabId) score += 400;
    if (teamId && scopeKind === 'team' && scopeTeamId === teamId) score += 250;
    if (scopeKind === 'general') score += 60;

    if (normWs && Array.isArray(app.backend?.args)) {
      const wsIdx = app.backend.args.indexOf('--workspace');
      const appWs = wsIdx >= 0 ? app.backend.args[wsIdx + 1] : null;
      if (appWs && normalizePathForCompare(appWs) === normWs) score += 120;
    }
    if (String(app.backend_runtime?.status || '').toLowerCase() === 'running') score += 40;
    if (String(app.slug || '').toLowerCase() === 'video-studio') score += 20;

    return { app, score, index };
  });

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((s) => s.app);
}

export function resolveDomiosBin(env = process.env) {
  const fromEnv = typeof env.CODETERM_CLI_PATH === 'string' ? env.CODETERM_CLI_PATH.trim() : '';
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  return 'domios';
}

export function queryDomiosActiveApps(args, env = process.env) {
  const bin = resolveDomiosBin(env);
  try {
    const out = execFileSync(bin, args, {
      encoding: 'utf8',
      timeout: 8000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      env: { ...process.env, ...env },
    });
    const parsed = parseFirstJsonObject(out);
    const active = parsed?.result?.active || parsed?.active || [];
    return Array.isArray(active) ? active : [];
  } catch {
    return [];
  }
}

export async function probeApiBase(baseUrl) {
  try {
    const res = await fetch(`${baseUrl}/api/health`, {
      signal: AbortSignal.timeout(2500),
    });
    if (res.ok) {
      const json = await res.json().catch(() => null);
      if (json && json.ok === true) return baseUrl;
    }
  } catch {
    // unreachable
  }
  return null;
}

export async function discoverApiBase(env = process.env, opts = {}) {
  if (env.DOMIOS_APP_URL) {
    const base = normalizeBaseUrl(env.DOMIOS_APP_URL);
    if (base) return base;
  }
  if (env.VIDEO_STUDIO_API_URL) {
    const base = normalizeBaseUrl(env.VIDEO_STUDIO_API_URL);
    if (base) return base;
  }
  if (env.DOMIOS_APP_PORT) {
    const port = Number(env.DOMIOS_APP_PORT);
    if (Number.isInteger(port) && port > 0) {
      return `http://127.0.0.1:${port}`;
    }
  }

  // Auto-discover via `domios app list`: check caller's own tab scope first, then --all, then default
  const tabId = String(env.CODETERM_TAB_ID || env.DOMIOS_TAB_ID || '').trim();
  const queryPlans = [];
  if (tabId) {
    queryPlans.push(['app', 'list', '--scope', 'tab', '--tab', tabId, '--json']);
  }
  queryPlans.push(['app', 'list', '--all', '--json']);
  queryPlans.push(['app', 'list', '--json']);

  const seenAppIds = new Set();
  const collected = [];
  const runQuery = typeof opts.queryApps === 'function' ? opts.queryApps : queryDomiosActiveApps;
  const runProbe = typeof opts.probe === 'function' ? opts.probe : probeApiBase;

  for (const args of queryPlans) {
    const apps = runQuery(args, env);
    for (const app of apps) {
      const key = app?.app_id || `${app?.slug || ''}:${app?.serve_url || ''}:${app?.backend_runtime?.port || ''}`;
      if (!seenAppIds.has(key)) {
        seenAppIds.add(key);
        collected.push(app);
      }
    }
    // If tab-scoped query already found a running Video Studio for this tab, probe it first
    const rankedNow = rankDiscoveredApps(collected, env, opts.workspaceDir);
    if (tabId && rankedNow.length > 0) {
      const top = rankedNow[0];
      const isOwnTab =
        (String(top.scope?.kind || '').toLowerCase() === 'tab' && String(top.scope?.tab_id || '') === tabId) ||
        String(top.controller_tab_id || '') === tabId;
      if (isOwnTab) break;
    }
  }

  const ranked = rankDiscoveredApps(collected, env, opts.workspaceDir);
  let fallbackUrl = null;
  for (const studioApp of ranked) {
    const candidates = [];
    if (studioApp.serve_url) {
      candidates.push(normalizeBaseUrl(studioApp.serve_url));
    }
    if (studioApp.backend_runtime?.port) {
      candidates.push(`http://127.0.0.1:${studioApp.backend_runtime.port}`);
    }
    for (const cand of candidates.filter(Boolean)) {
      if (!fallbackUrl) fallbackUrl = cand;
      const alive = await runProbe(cand);
      if (alive) return alive;
    }
  }
  if (fallbackUrl) return fallbackUrl;

  throw new CliError(
    'Could not find a running Video Studio backend; launch video-studio in Domios or set DOMIOS_APP_URL.',
  );
}

export function resolveWorkspaceDir(flags, env = process.env) {
  if (typeof flags.workspace === 'string' && flags.workspace.trim()) {
    return path.resolve(flags.workspace.trim());
  }
  if (env.VIDEO_STUDIO_WORKSPACE_DIR && env.VIDEO_STUDIO_WORKSPACE_DIR.trim()) {
    return path.resolve(env.VIDEO_STUDIO_WORKSPACE_DIR.trim());
  }
  return process.cwd();
}

export function resolveContextPath(workspaceDir, env = process.env) {
  if (env.VIDEO_STUDIO_CONTEXT_FILE) {
    return path.resolve(env.VIDEO_STUDIO_CONTEXT_FILE);
  }
  return path.join(workspaceDir, CONTEXT_FILENAME);
}

export async function readContext(contextPath) {
  try {
    const text = await fsp.readFile(contextPath, 'utf8');
    return JSON.parse(text);
  } catch {
    return {};
  }
}

export async function writeContext(contextPath, patch) {
  const prev = await readContext(contextPath);
  const next = { ...prev, ...patch, updatedAt: new Date().toISOString() };
  await fsp.mkdir(path.dirname(contextPath), { recursive: true });
  await fsp.writeFile(contextPath, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}

// ============================================================================
// HTTP Client & 409 Conflict / Retry Rules
// ============================================================================

export async function apiFetch(baseUrl, apiPath, options = {}) {
  const url = `${baseUrl}${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`;
  const headers = { ...(options.headers || {}) };
  if (options.json !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  let res;
  try {
    res = await fetch(url, {
      method: options.method || 'GET',
      headers,
      body: options.json !== undefined ? JSON.stringify(options.json) : options.body,
    });
  } catch (err) {
    throw new CliError(`Failed to connect to Video Studio backend at ${baseUrl}: ${err.message}.`);
  }

  if (options.rawResponse) {
    if (!res.ok) {
      let errJson = null;
      try {
        errJson = await res.json();
      } catch {
        // non-json error
      }
      throw toCliHttpError(res.status, errJson);
    }
    return res;
  }

  let data = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    data = await res.json().catch(() => null);
  } else {
    data = await res.text().catch(() => '');
  }

  if (!res.ok) {
    throw toCliHttpError(res.status, data);
  }
  return data;
}

export function toCliHttpError(status, body) {
  if (status === 409) {
    if (body?.code === 'owner_cut_conflict') {
      const msg =
        body.error ||
        `cut recently edited by owner (rev ${body.currentRevision ?? '?'}), re-read with vs status`;
      return new CliError(msg, 1, { status, body });
    }
    if (body?.error === 'revision_conflict' || body?.code === 'revision_conflict') {
      const rev = body.currentRevision ?? body.details?.currentRevision ?? '?';
      return new CliError(`project changed (rev ${rev}), re-read with vs status`, 1, {
        status,
        code: 'revision_conflict',
        body,
      });
    }
    if (body?.code === 'stale_version' || body?.error === 'stale_version') {
      return new CliError(
        body?.message || `stale_version: version ${body?.version ?? '?'} is older than passed version ${body?.newestPassedVersion ?? '?'}.`,
        1,
        { status, code: 'stale_version', body },
      );
    }
    if (body?.code === 'music_lock_mismatch' || body?.error === 'music_lock_mismatch') {
      return new CliError(
        body?.message || 'music_lock_mismatch: audio differs from music.lock.',
        1,
        { status, code: 'music_lock_mismatch', body },
      );
    }
    if (body?.code === 'slot_speed_locked' || body?.error === 'slot_speed_locked') {
      return new CliError(
        body?.message || 'slot_speed_locked: shot slot is speed-locked at 1.0x.',
        1,
        { status, code: 'slot_speed_locked', body },
      );
    }
    if (body?.code === 'slot_on_hold' || body?.error === 'slot_on_hold') {
      return new CliError(
        body?.message || 'slot_on_hold: shot slot is on HOLD.',
        1,
        { status, code: 'slot_on_hold', body },
      );
    }
    if (body?.code === 'slot_take_exists' || body?.error === 'slot_take_exists') {
      return new CliError(
        body?.message || 'slot_take_exists: shot slot takes are append-only.',
        1,
        { status, code: 'slot_take_exists', body },
      );
    }
    return new CliError(body?.message || body?.error || 'Request conflicted with current project state.', 1, {
      status,
      body,
    });
  }
  const msg =
    (body && typeof body === 'object' && (body.message || body.error)) ||
    (typeof body === 'string' && body.trim()) ||
    `Backend request failed with HTTP ${status}.`;
  return new CliError(msg, 1, { status, body });
}

export function buildActor(flags, env = process.env) {
  const kind = flags['actor-kind'] === 'owner' ? 'owner' : 'agent';
  const actor = { kind };
  const name =
    flags['actor-name'] ||
    env.DOMIOS_AGENT_NAME ||
    env.CODETERM_TAB_TITLE ||
    (kind === 'owner' ? 'You' : 'Editor');
  const tab = flags['actor-tab'] || env.DOMIOS_TAB_ID;
  const task = flags['actor-task'] || env.DOMIOS_TASK_ID;
  if (name) actor.name = String(name);
  if (tab) actor.tab = String(tab);
  if (task) actor.task = String(task);
  return actor;
}

export function extractTargetClipIds(ops) {
  const ids = new Set();
  for (const op of ops) {
    if (op.clipId) ids.add(op.clipId);
    if (op.upperClipId) ids.add(op.upperClipId);
    if (op.lowerClipId) ids.add(op.lowerClipId);
  }
  return [...ids];
}

export function isNonConflictingOpBatch(ops, freshProject, expectedRevision = undefined) {
  // Non-conflicting when all referenced clipIds still exist and no intervening changeLog entry touched them
  const targetClipIds = extractTargetClipIds(ops);
  const currentClipIds = new Set((freshProject?.timeline?.clips || []).map((c) => c.id));
  for (const id of targetClipIds) {
    if (!currentClipIds.has(id)) return false;
  }
  const log = Array.isArray(freshProject?.changeLog) ? freshProject.changeLog : [];
  if (targetClipIds.length > 0 && log.length > 0) {
    // M4: Inspect ALL changeLog entries with revision > expectedRevision (not just .at(-1))
    let entriesToInspect;
    if (typeof expectedRevision === 'number') {
      const oldestRev = log[0]?.revision;
      if (typeof oldestRev === 'number' && oldestRev > expectedRevision + 1) {
        // ChangeLog truncated past expectedRevision; conservatively treat as conflicting
        return false;
      }
      entriesToInspect = log.filter((e) => typeof e.revision === 'number' && e.revision > expectedRevision);
    } else {
      entriesToInspect = log.slice(-1);
    }
    const touchedSince = new Set();
    for (const entry of entriesToInspect) {
      if (Array.isArray(entry?.changedClipIds)) {
        for (const cid of entry.changedClipIds) touchedSince.add(cid);
      }
    }
    for (const id of targetClipIds) {
      if (touchedSince.has(id)) return false;
    }
  }
  return true;
}

export function compactMutationResult(res, flags) {
  if (!res || typeof res !== 'object' || flags?.full) return res;
  const out = {
    ok: res.ok ?? true,
    ...(res.dryRun !== undefined ? { dryRun: res.dryRun } : {}),
    ...(res.revision !== undefined ? { revision: res.revision } : {}),
    ...(res.wouldRevision !== undefined ? { wouldRevision: res.wouldRevision } : {}),
    ...(res.previousRevision !== undefined ? { previousRevision: res.previousRevision } : {}),
    ...(res.undoneEntryId !== undefined ? { undoneEntryId: res.undoneEntryId } : {}),
    ...(res.diff !== undefined ? { diff: res.diff } : {}),
    ...(res.appliedOps !== undefined ? { appliedOps: res.appliedOps } : {}),
    ...(res.refusals !== undefined ? { refusals: res.refusals } : {}),
    ...(res.entry !== undefined ? { entry: res.entry } : {}),
  };
  return out;
}

export function parseTimeSpec(raw, flagName = 'to') {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const str = String(raw ?? '').trim();
  if (!str) throw new CliError(`Flag --${flagName} requires a valid time value.`);
  const mmss = str.match(/^(\d+):(\d+(?:\.\d+)?)$/);
  if (mmss) {
    return Number(mmss[1]) * 60 + Number(mmss[2]);
  }
  const stripped = str.replace(/s$/i, '');
  const n = Number(stripped);
  if (!Number.isFinite(n) || n < 0) {
    throw new CliError(`Flag --${flagName} must be a non-negative time in seconds or MM:SS.`);
  }
  return n;
}

export async function uploadLocalMediaFile({ baseUrl, slug, filePath, kind, name, actor = null }) {
  const absPath = path.resolve(filePath);
  if (!fs.existsSync(absPath)) {
    throw new CliError(`Media file does not exist: ${absPath}.`);
  }
  const st = await fsp.stat(absPath);
  if (!st.isFile()) {
    throw new CliError(`Media path is not a file: ${absPath}.`);
  }
  const bytes = await fsp.readFile(absPath);
  const filename = name || path.basename(absPath);
  const headers = {
    'Content-Type': 'application/octet-stream',
    'x-filename': filename,
    ...(kind ? { 'x-media-kind': kind } : {}),
    ...(actor?.kind ? { 'x-actor-kind': actor.kind } : {}),
    ...(actor?.name ? { 'x-actor-name': actor.name } : {}),
    ...(actor?.tab ? { 'x-actor-tab': actor.tab } : {}),
    ...(actor?.task ? { 'x-actor-task': actor.task } : {}),
  };
  return apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/media/upload`, {
    method: 'POST',
    headers,
    body: bytes,
  });
}

export async function applyOpsWithConflictRules({ baseUrl, slug, ops, flags, env }) {
  const actor = buildActor(flags, env);
  const dryRun = Boolean(flags['dry-run']);
  const hasExplicitExpectRev = flags['expect-rev'] !== undefined && flags['expect-rev'] !== true;
  let expectedRevision = hasExplicitExpectRev ? parseNumberFlag(flags, 'expect-rev') : undefined;

  // If --expect-rev is omitted, fetch current revision first so optimistic concurrency applies
  if (expectedRevision === undefined) {
    const proj = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
    expectedRevision = proj.metadata.revision;
  }

  const payload = { expectedRevision, actor, ops, ...(dryRun ? { dryRun: true } : {}) };

  try {
    return await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/ops`, {
      method: 'POST',
      json: payload,
    });
  } catch (err) {
    const isRevConflict = err instanceof CliError && err.details?.code === 'revision_conflict';
    // Explicit --expect-rev fails immediately on 409; owner_cut_conflict & dryRun also do not retry
    if (!isRevConflict || hasExplicitExpectRev || dryRun) {
      throw err;
    }

    // Auto-reread and retry ONCE ONLY for non-conflicting ops
    const freshProject = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
    if (!isNonConflictingOpBatch(ops, freshProject, expectedRevision)) {
      throw err;
    }
    return await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/ops`, {
      method: 'POST',
      json: { expectedRevision: freshProject.metadata.revision, actor, ops },
    });
  }
}

export async function resolveProjectSlug({ baseUrl, flags, contextPath }) {
  if (typeof flags.project === 'string' && flags.project.trim()) {
    return flags.project.trim();
  }
  const ctx = await readContext(contextPath);
  if (ctx.project) return ctx.project;

  const list = await apiFetch(baseUrl, '/api/projects');
  const first = list?.projects?.[0]?.slug;
  if (!first) {
    throw new CliError('No projects exist yet; create one with vs projects new <slug>.');
  }
  return first;
}

// ============================================================================
// FFprobe / FFmpeg Local Helpers for `vs ab` and `vs send`
// ============================================================================

export function runFfprobeJson(filePath) {
  const res = spawnSync(
    'ffprobe',
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { encoding: 'utf8', timeout: 20_000, windowsHide: true },
  );
  if (res.status !== 0) {
    throw new CliError(`ffprobe failed on ${filePath}.`);
  }
  return JSON.parse(res.stdout || '{}');
}

export function measureAudioVolumeDb(filePath) {
  const res = spawnSync(
    'ffmpeg',
    [
      '-v',
      'info',
      '-i',
      filePath,
      '-af',
      'volumedetect,loudnorm=I=-14:TP=-1:LRA=11:print_format=json',
      '-f',
      'null',
      process.platform === 'win32' ? 'NUL' : '/dev/null',
    ],
    { encoding: 'utf8', timeout: 30_000, windowsHide: true },
  );
  const text = `${res.stderr || ''}\n${res.stdout || ''}`;
  const meanMatch = text.match(/mean_volume:\s*(-?[0-9.]+)\s*dB/i);
  const maxMatch = text.match(/max_volume:\s*(-?[0-9.]+)\s*dB/i);
  let lufs = null;
  let truePeak = null;
  const jsonBlocks = text.match(/\{[\s\S]*?"input_i"[\s\S]*?\}/g);
  if (jsonBlocks && jsonBlocks.length > 0) {
    try {
      const ln = JSON.parse(jsonBlocks[jsonBlocks.length - 1]);
      if (Number.isFinite(Number(ln.input_i))) lufs = Number(Number(ln.input_i).toFixed(1));
      if (Number.isFinite(Number(ln.input_tp))) truePeak = Number(Number(ln.input_tp).toFixed(1));
    } catch {
      // ignore
    }
  }
  return {
    meanVolumeDb: meanMatch ? Number(meanMatch[1]) : null,
    maxVolumeDb: maxMatch ? Number(maxMatch[1]) : null,
    lufs,
    truePeak,
  };
}

export function readJsonInputSyncOrFile(target, stdinText) {
  if (target === '-') {
    const raw = stdinText !== undefined ? stdinText : fs.readFileSync(0, 'utf8');
    return JSON.parse(raw);
  }
  const raw = fs.readFileSync(path.resolve(target), 'utf8');
  return JSON.parse(raw);
}

export function readTextInputSyncOrFile(target, stdinText) {
  if (target === '-') {
    return stdinText !== undefined ? stdinText : fs.readFileSync(0, 'utf8');
  }
  return fs.readFileSync(path.resolve(target), 'utf8');
}

export function setDottedKey(target, keyPath, value) {
  const parts = keyPath.split('.').filter(Boolean);
  if (parts.length === 0) return target;
  let cur = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    if (!cur[seg] || typeof cur[seg] !== 'object') cur[seg] = {};
    cur = cur[seg];
  }
  cur[parts[parts.length - 1]] = value;
  return target;
}

export function getDottedKey(target, keyPath) {
  const parts = keyPath.split('.').filter(Boolean);
  let cur = target;
  for (const seg of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[seg];
  }
  return cur;
}

// ============================================================================
// Export Progress Polling / Streaming Helper
// ============================================================================

export async function waitForExportJob(baseUrl, jobId, { emitProgress, jsonMode }) {
  const deadline = Date.now() + 180_000;
  let lastPct = -1;
  while (Date.now() < deadline) {
    const job = await apiFetch(baseUrl, `/api/exports/${encodeURIComponent(jobId)}`);
    if (!jsonMode && job.progressPct !== lastPct) {
      lastPct = job.progressPct;
      emitProgress(`[${job.preset}] ${job.status} (${job.progressPct}%)`);
    }
    if (job.status === 'completed') {
      return job;
    }
    if (job.status === 'failed' || job.status === 'cancelled') {
      throw new CliError(`Render job ${jobId} ${job.status}: ${job.error || 'unknown error'}.`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new CliError(`Render job ${jobId} timed out waiting for completion.`);
}

// ============================================================================
// Main CLI Entrypoint
// ============================================================================


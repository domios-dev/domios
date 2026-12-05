import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_LOCK_TIMEOUT_MS = 1_500;
export const DEFAULT_LOCK_STALE_MS = 30_000;
export const DEFAULT_RENDER_LEASE_STALE_MS = 5 * 60_000;

export class ProjectBusyError extends Error {
  readonly status = 503 as const;
  readonly code = 'project_busy' as const;
  constructor(slugOrName: string) {
    super(`Project "${slugOrName}" is busy in another process; retry shortly.`);
  }
}

export interface FileLockOptions {
  timeoutMs?: number;
  staleMs?: number;
  slug?: string;
  now?: () => number;
  pid?: number;
}

interface LockFileRecord {
  pid?: number;
  at?: number;
  nonce?: string;
}

export interface RenderLeaseRecord {
  id: string;
  pid: number;
  revision: number;
  at: number;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // On Windows/POSIX, EPERM means the process exists but belongs to another user/context.
    return code === 'EPERM';
  }
}

async function isLockStale(lockPath: string, nowMs: number, staleMs: number): Promise<boolean> {
  try {
    const [raw, stat] = await Promise.all([fs.readFile(lockPath, 'utf8'), fs.stat(lockPath)]);
    const trimmed = raw.trim();
    if (!trimmed) {
      // Allow a brief grace window for a writer that just opened 'wx' and is writing its JSON body.
      return nowMs - stat.mtimeMs > 250;
    }
    try {
      const parsed = JSON.parse(trimmed) as LockFileRecord;
      if (typeof parsed.at === 'number' && nowMs - parsed.at > staleMs) {
        return true;
      }
      if (typeof parsed.pid === 'number' && !isPidAlive(parsed.pid)) {
        return true;
      }
      return false;
    } catch {
      return nowMs - stat.mtimeMs > 250;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return false;
    return false;
  }
}

/**
 * Cross-process exclusive project lock backed by `<projectDir>/.lock` opened with `wx`.
 * Retries with bounded backoff up to `timeoutMs` (default 2s), recovers stale locks whose
 * PID is dead or timestamp is older than `staleMs` (default 30s), and throws ProjectBusyError (503).
 */
export async function withProjectFileLock<T>(
  projectDir: string,
  fn: () => Promise<T>,
  opts: FileLockOptions = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = opts.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const now = opts.now ?? (() => Date.now());
  const pid = opts.pid ?? process.pid;
  const label = opts.slug ?? path.basename(projectDir);
  const lockPath = path.join(projectDir, '.lock');

  await fs.mkdir(projectDir, { recursive: true });

  const deadline = now() + timeoutMs;
  const nonce = crypto.randomBytes(6).toString('hex');
  let attempt = 0;

  while (true) {
    try {
      const handle = await fs.open(lockPath, 'wx');
      try {
        const payload = `${JSON.stringify({ pid, at: now(), nonce })}\n`;
        await handle.writeFile(payload, 'utf8');
      } finally {
        await handle.close();
      }
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EACCES') {
        throw err;
      }

      if (await isLockStale(lockPath, now(), staleMs)) {
        await fs.unlink(lockPath).catch(() => {});
        continue;
      }

      const remaining = deadline - now();
      if (remaining <= 0) {
        throw new ProjectBusyError(label);
      }

      attempt += 1;
      const backoffMs = Math.min(remaining, Math.min(60, 10 + attempt * 8));
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }
  }

  try {
    return await fn();
  } finally {
    await fs.unlink(lockPath).catch(() => {});
  }
}

// ---------- Cross-process active render leases (stored under <projectDir>/.render-active.json) ----------

function renderLeasesPath(projectDir: string): string {
  return path.join(projectDir, '.render-active.json');
}

async function readRenderLeasesRaw(projectDir: string): Promise<RenderLeaseRecord[]> {
  try {
    const raw = await fs.readFile(renderLeasesPath(projectDir), 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('Invalid render lease file');
    return parsed as RenderLeaseRecord[];
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return [];
    throw err;
  }
}

function filterLiveLeases(
  leases: RenderLeaseRecord[],
  nowMs: number,
  staleMs: number = DEFAULT_RENDER_LEASE_STALE_MS,
): RenderLeaseRecord[] {
  return leases.filter(
    (entry) =>
      entry &&
      typeof entry.id === 'string' &&
      typeof entry.pid === 'number' &&
      Number.isInteger(entry.revision) &&
      typeof entry.at === 'number' &&
      nowMs - entry.at <= staleMs &&
      isPidAlive(entry.pid),
  );
}

/**
 * Caller must already hold `withProjectFileLock(projectDir, ...)`.
 */
export async function readActiveRenderRevisionsLocked(
  projectDir: string,
  nowMs: number = Date.now(),
): Promise<number[]> {
  const live = filterLiveLeases(await readRenderLeasesRaw(projectDir), nowMs);
  return live.map((entry) => entry.revision);
}

export async function registerRenderLease(
  projectDir: string,
  revision: number,
  leaseId: string,
  opts: FileLockOptions = {},
): Promise<void> {
  const now = opts.now ?? (() => Date.now());
  const pid = opts.pid ?? process.pid;
  await withProjectFileLock(
    projectDir,
    async () => {
      const nowMs = now();
      const live = filterLiveLeases(await readRenderLeasesRaw(projectDir), nowMs).filter(
        (entry) => entry.id !== leaseId,
      );
      live.push({ id: leaseId, pid, revision, at: nowMs });
      await fs.writeFile(renderLeasesPath(projectDir), `${JSON.stringify(live, null, 2)}\n`, 'utf8');
    },
    opts,
  );
}

export async function releaseRenderLease(
  projectDir: string,
  leaseId: string,
  opts: FileLockOptions = {},
): Promise<void> {
  const now = opts.now ?? (() => Date.now());
  await withProjectFileLock(
    projectDir,
    async () => {
      const live = filterLiveLeases(await readRenderLeasesRaw(projectDir), now()).filter(
        (entry) => entry.id !== leaseId,
      );
      if (live.length === 0) {
        await fs.unlink(renderLeasesPath(projectDir)).catch(() => {});
      } else {
        await fs.writeFile(renderLeasesPath(projectDir), `${JSON.stringify(live, null, 2)}\n`, 'utf8');
      }
    },
    opts,
  );
}

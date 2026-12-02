// Caller: scripts/cache-policy.sh, scripts/cache-retention.mjs
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadRetentionConfig } from './cache-retention-config.mjs';

const CHUNK_BYTES = 4 * 1024 * 1024;

function assertNoLinks(filePath) {
  if (!filePath || !path.isAbsolute(filePath)) throw new Error(`unsafe log path: ${filePath}`);
  let cursor = path.resolve(filePath);
  while (true) {
    if (fs.existsSync(cursor) && fs.lstatSync(cursor).isSymbolicLink()) {
      throw new Error(`unsafe symlinked log path: ${cursor}`);
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}

function copyTailBounded(source, destination, maxBytes) {
  const stat = fs.lstatSync(source);
  const start = Math.max(0, stat.size - maxBytes);
  const length = stat.size - start;
  const temp = `${destination}.${process.pid}.tmp`;
  const readFd = fs.openSync(source, 'r');
  let writeFd;
  try {
    writeFd = fs.openSync(temp, 'wx');
    const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(length, 1)));
    let position = start;
    let remaining = length;
    while (remaining > 0) {
      const toRead = Math.min(buffer.length, remaining);
      const read = fs.readSync(readFd, buffer, 0, toRead, position);
      if (read <= 0) break;
      fs.writeSync(writeFd, buffer, 0, read);
      position += read;
      remaining -= read;
    }
    fs.closeSync(writeFd);
    writeFd = undefined;
    fs.renameSync(temp, destination);
  } catch (error) {
    if (writeFd !== undefined) {
      try { fs.closeSync(writeFd); } catch {}
    }
    try { fs.rmSync(temp, { force: true }); } catch {}
    throw error;
  } finally {
    fs.closeSync(readFd);
  }
}

function compilerProcessActive(runner = spawnSync) {
  if (process.platform === 'win32') {
    const check = runner('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      'if (Get-Process cargo,rustc -ErrorAction SilentlyContinue) { exit 0 }; exit 1',
    ], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    return check.status === 0;
  }
  const cargo = runner('pgrep', ['-x', 'cargo'], { encoding: 'utf8' });
  if (cargo.status === 0) return true;
  const rustc = runner('pgrep', ['-x', 'rustc'], { encoding: 'utf8' });
  return rustc.status === 0;
}

export function rotateSccacheLog(logPath, {
  dryRun = false,
  gateway = null,
  maxBytes = null,
  stopIfRunning = false,
  runner = spawnSync,
  env = process.env,
  log = (message) => console.log(`[sccache-log] ${message}`),
} = {}) {
  const config = loadRetentionConfig({ gateway, env });
  const limit = maxBytes ?? Math.floor(config.sccacheLogMaxMb * 1024 * 1024);
  if (!Number.isFinite(limit) || limit <= 0) throw new Error(`invalid sccache log limit: ${limit}`);
  assertNoLinks(logPath);
  const resolved = path.resolve(logPath);
  const backup = `${resolved}.1`;
  assertNoLinks(backup);

  let reclaimed = 0;
  if (fs.existsSync(backup)) {
    const backupStat = fs.lstatSync(backup);
    if (!backupStat.isFile()) throw new Error(`unsafe backup log entry: ${backup}`);
    if (backupStat.size > limit && !fs.existsSync(resolved)) {
      const saved = backupStat.size - limit;
      log(`${dryRun ? 'would trim' : 'trim'} oversized rotated log ${backup}: ${backupStat.size} bytes -> ${limit} byte cap`);
      if (!dryRun) copyTailBounded(backup, backup, limit);
      reclaimed += saved;
    }
  }

  if (!fs.existsSync(resolved)) {
    return { status: reclaimed ? (dryRun ? 'would trim' : 'trimmed') : 'absent', bytes: reclaimed };
  }
  const stat = fs.lstatSync(resolved);
  if (!stat.isFile()) throw new Error(`unsafe log entry: ${resolved}`);
  if (stat.size <= limit) {
    return { status: 'within cap', bytes: reclaimed, sizeBytes: stat.size, maxBytes: limit };
  }

  const prevBackupSize = fs.existsSync(backup) ? fs.lstatSync(backup).size : 0;
  const reclaimable = Math.max(0, stat.size + prevBackupSize - limit);
  if (dryRun) {
    log(`would rotate ${resolved}: ${(stat.size / 1024 ** 2).toFixed(1)} MiB exceeds ${config.sccacheLogMaxMb} MiB cap (~${(reclaimable / 1024 ** 2).toFixed(1)} MiB reclaimable)`);
    return { status: 'would rotate', bytes: reclaimable, sizeBytes: stat.size, maxBytes: limit };
  }

  let stoppedIdleServer = false;
  if (stopIfRunning) {
    if (compilerProcessActive(runner)) {
      log(`rotation deferred for ${resolved}: cargo or rustc is active; will rotate on next idle sccache start`);
      return { status: 'deferred', bytes: 0, reason: 'compiler active', sizeBytes: stat.size, maxBytes: limit };
    }
    const probe = runner('sccache', ['--show-stats'], { encoding: 'utf8', windowsHide: true, timeout: 5_000 });
    if (probe.status === 0) {
      const stop = runner('sccache', ['--stop-server'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
      stoppedIdleServer = stop.status === 0;
    }
  }

  copyTailBounded(resolved, backup, limit);
  try {
    fs.unlinkSync(resolved);
  } catch (error) {
    if (['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) {
      log(`rotation deferred for ${resolved}: log file is held open (${error.code}); will rotate on next idle sccache start`);
      return { status: 'deferred', bytes: 0, reason: error.code, sizeBytes: stat.size, maxBytes: limit };
    }
    throw error;
  }

  log(`rotated ${resolved}: ${(stat.size / 1024 ** 2).toFixed(1)} MiB -> ${backup} (capped at ${config.sccacheLogMaxMb} MiB; reclaimed ${(reclaimable / 1024 ** 2).toFixed(1)} MiB${stoppedIdleServer ? '; idle sccache stopped' : ''})`);
  return { status: 'rotated', bytes: reclaimable, sizeBytes: stat.size, maxBytes: limit, stoppedIdleServer };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args[0] !== 'rotate' || !args[1]) throw new Error('usage: node scripts/sccache-log.mjs rotate <log-path> [--dry-run] [--gateway <dir>]');
    const dryRun = args.includes('--dry-run');
    const gwIndex = args.indexOf('--gateway');
    const gateway = gwIndex !== -1 ? args[gwIndex + 1] : null;
    rotateSccacheLog(args[1], { dryRun, gateway });
  } catch (error) {
    console.error(`[sccache-log] ${error.message}`);
    process.exitCode = 2;
  }
}

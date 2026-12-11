import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

// The gate serializes writer registration and inspection against migration.
function paths(root) {
  const base = `${path.resolve(root)}.aus-fence`;
  return { base, gate: path.join(base, 'gate'), writers: path.join(base, 'writers') };
}
async function gate(p) {
  await fs.mkdir(p.writers, { recursive: true });
  try { await fs.mkdir(p.gate); } catch (e) {
    if (e.code === 'EEXIST') throw new Error('Workspace fence is held; stop and investigate before retrying');
    throw e;
  }
}
function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    return null;
  }
}
async function inspectWriters(p) {
  const live = [];
  for (const name of await fs.readdir(p.writers)) {
    const token = path.join(p.writers, name);
    let record;
    try { record = JSON.parse(await fs.readFile(token, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      // A token interrupted during startup can have an incomplete body.
      record = { pid: Number(/^([0-9]+)-/.exec(name)?.[1]) };
    }
    const state = alive(record?.pid);
    if (state === null) throw new Error(`Cannot determine writer fence PID for ${name}`);
    let stale = !state;
    if (state) {
      let url;
      try {
        url = new URL(record.url);
        if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' || url.search || url.hash || url.username || url.password || typeof record.instanceId !== 'string' || !record.instanceId) throw new Error('invalid identity');
        const response = await fetch(new URL('/api/health', url), { signal: AbortSignal.timeout(1000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const health = await response.json();
        if (health?.ok !== true || typeof health.instanceId !== 'string' || !health.instanceId) throw new Error('invalid health response');
        stale = health.instanceId !== record.instanceId;
      } catch {
        throw new Error(`Audio Studio writer fence PID ${record.pid} is alive but its health identity is unreachable or not yet available`);
      }
    }
    if (stale) {
      await fs.unlink(token);
      console.warn(`Removed stale Audio Studio writer token ${name} (PID ${record.pid})`);
    } else live.push(record.pid);
  }
  return live;
}
/** @param {string} root @param {string} instanceId */
export async function registerWriter(root, instanceId = crypto.randomUUID()) {
  const p = paths(root); await gate(p);
  const token = path.join(p.writers, `${process.pid}-${crypto.randomUUID()}.json`);
  try {
    await inspectWriters(p);
    // Missing URL intentionally blocks migration until the server is listening.
    await fs.writeFile(token, JSON.stringify({ pid: process.pid, instanceId }), { flag: 'wx' });
  } finally { await fs.rmdir(p.gate); }
  let released = false;
  const release = async () => { if (!released) { await fs.unlink(token); released = true; } };
  release.activate = async (url) => {
    await gate(p);
    try { await fs.writeFile(token, JSON.stringify({ pid: process.pid, instanceId, url })); }
    finally { await fs.rmdir(p.gate); }
  };
  return release;
}
export async function withMigrationFence(root, fn) {
  const p = paths(root); await gate(p);
  try {
    const live = await inspectWriters(p);
    if (live.length) throw new Error(`Audio Studio writer fence is held by PID ${live.join(', ')}`);
    return await fn();
  } finally { await fs.rmdir(p.gate); }
}

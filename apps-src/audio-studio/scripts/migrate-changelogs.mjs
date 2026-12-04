#!/usr/bin/env node
import { open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { projectExists } from '../server/project-locator.mjs';

const help = `Usage: node scripts/migrate-changelogs.mjs --workspace PATH --health-url URL [--undo-retention N]

One-off cutover (all three steps are required):
1. Stop the old Audio Studio backend so no writes are possible.
2. Run this script over the workspace, specifying that backend's /api/health URL.
3. Start the new backend revision only after the script succeeds for every project.

The script refuses to run while the health endpoint answers. It acquires each
project's existing lock, stages files, verifies entry counts and indexes, then
renames them into place. It is idempotent. The retention defaults to the
workspace's undoRetention setting, or 200. If a previous interrupted run left
*.migration-backup files, restore them before retrying.
`;
const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) { console.log(help); process.exit(0); }
function option(name) {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}
const workspaceArg = option('--workspace');
const healthArg = option('--health-url');
if (!workspaceArg || !healthArg) { console.error(help); process.exit(2); }
const workspace = path.resolve(workspaceArg);
const health = new URL(healthArg);
if (!['http:', 'https:'].includes(health.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(health.hostname) || !health.pathname.endsWith('/api/health')) {
  throw new Error('--health-url must name the stopped local backend /api/health endpoint');
}
async function assertStopped() {
  try { await fetch(health, { signal: AbortSignal.timeout(1500) }); }
  catch (error) {
    if (error?.cause?.code === 'ECONNREFUSED') return;
    throw new Error(`Cannot verify that the backend is stopped: ${error.message}`);
  }
  throw new Error('Backend health endpoint answered; stop the old app before migrating.');
}
async function exists(file) {
  try { await stat(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
function parseLines(raw, name) {
  return raw.split('\n').filter((line) => line.trim()).map((line, i) => {
    try { return JSON.parse(line); } catch { throw new Error(`${name}: invalid JSON at entry ${i + 1}`); }
  });
}
function packed(entries) {
  let position = 0;
  const lines = [], offsets = [];
  for (const entry of entries) {
    const line = Buffer.from(`${JSON.stringify(entry)}\n`);
    const index = Buffer.alloc(24);
    index.writeBigUInt64LE(BigInt(position), 0);
    index.writeBigUInt64LE(BigInt(line.length), 8);
    index.writeBigUInt64LE(BigInt(entry.revision), 16);
    lines.push(line); offsets.push(index); position += line.length;
  }
  return { data: Buffer.concat(lines), index: Buffer.concat(offsets) };
}
async function verifyStaged(dataFile, indexFile, expected) {
  const [data, index] = await Promise.all([readFile(dataFile), readFile(indexFile)]);
  if (index.length !== expected * 24) throw new Error(`${indexFile}: index count mismatch`);
  const records = parseLines(data.toString('utf8'), dataFile);
  if (records.length !== expected) throw new Error(`${dataFile}: entry count mismatch`);
  let position = 0;
  for (let i = 0; i < expected; i++) {
    const offset = Number(index.readBigUInt64LE(i * 24));
    const length = Number(index.readBigUInt64LE(i * 24 + 8));
    const revision = Number(index.readBigUInt64LE(i * 24 + 16));
    if (offset !== position || length < 1 || offset + length > data.length) throw new Error(`${indexFile}: invalid offset`);
    const record = JSON.parse(data.subarray(offset, offset + length).toString('utf8'));
    if (record.revision !== revision || record.entryId !== records[i].entryId) throw new Error(`${indexFile}: entry mismatch`);
    position += length;
  }
  if (position !== data.length) throw new Error(`${indexFile}: trailing data`);
}
async function migrate(projectDir, retention) {
  const lockPath = path.join(projectDir, '.lock');
  const lock = await open(lockPath, 'wx');
  try {
    await lock.writeFile(`${JSON.stringify({ pid: process.pid, at: Date.now(), nonce: crypto.randomBytes(6).toString('hex') })}\n`);
    await lock.close();
    const historyPath = path.join(projectDir, 'changelog.jsonl');
    const undoPath = path.join(projectDir, 'undo.jsonl');
    if (!await exists(historyPath)) {
      for (const name of ['changelog.idx', 'undo.jsonl', 'undo.idx']) if (await exists(path.join(projectDir, name))) throw new Error(`${projectDir}: ${name} exists without changelog`);
      return { history: 0, undo: 0 };
    }
    const history = parseLines(await readFile(historyPath, 'utf8'), historyPath);
    const oldUndo = await exists(undoPath) ? parseLines(await readFile(undoPath, 'utf8'), undoPath) : [];
    const payloads = new Map(oldUndo.map((entry) => [entry.entryId, entry]));
    let previous = -1;
    const summaries = history.map((entry) => {
      if (typeof entry.entryId !== 'string' || !Number.isSafeInteger(entry.revision) || entry.revision <= previous || !Array.isArray(entry.touchedIds)) {
        throw new Error(`${historyPath}: invalid identity, revision order, or touchedIds`);
      }
      previous = entry.revision;
      if (Array.isArray(entry.undoSteps)) payloads.set(entry.entryId, { entryId: entry.entryId, revision: entry.revision, patches: entry.patches ?? [], undoSteps: entry.undoSteps });
      return { entryId: entry.entryId, revision: entry.revision, actor: entry.actor, summary: entry.summary, at: entry.at,
        diff: entry.diff, touchedIds: entry.touchedIds, ...(entry.undoes ? { undoes: entry.undoes } : {}) };
    });
    const retained = summaries.slice(-retention).map((entry) => payloads.get(entry.entryId)).filter(Boolean);
    if (summaries.length && retained.at(-1)?.entryId !== summaries.at(-1).entryId) {
      throw new Error(`${historyPath}: the latest undo payload is missing; restore a backup before migration`);
    }
    for (const entry of retained) {
      const summary = summaries.find((item) => item.entryId === entry.entryId);
      if (!summary || summary.revision !== entry.revision || !Array.isArray(entry.undoSteps) || !Array.isArray(entry.patches)) throw new Error(`${undoPath}: invalid undo payload`);
    }
    const h = packed(summaries), u = packed(retained);
    const targets = [historyPath, path.join(projectDir, 'changelog.idx'), undoPath, path.join(projectDir, 'undo.idx')];
    const buffers = [h.data, h.index, u.data, u.index];
    for (const target of targets) if (await exists(`${target}.migration-backup`)) throw new Error(`${target}.migration-backup exists; restore it before retrying`);
    const nonce = crypto.randomBytes(6).toString('hex');
    const temps = targets.map((target) => `${target}.${nonce}.tmp`);
    const backups = [];
    const installed = [];
    try {
      for (let i = 0; i < temps.length; i++) await writeFile(temps[i], buffers[i], { flag: 'wx' });
      await verifyStaged(temps[0], temps[1], history.length);
      await verifyStaged(temps[2], temps[3], retained.length);
      await assertStopped();
      for (const target of targets) {
        const backup = `${target}.migration-backup`;
        if (await exists(target)) { await rename(target, backup); backups.push([target, backup]); }
      }
      for (let i = 0; i < targets.length; i++) { await rename(temps[i], targets[i]); installed.push(targets[i]); }
    } catch (error) {
      for (const target of installed) await rm(target, { force: true });
      for (const [target, backup] of backups.reverse()) {
        if (await exists(backup)) await rename(backup, target);
      }
      throw error;
    } finally { for (const temp of temps) await rm(temp, { force: true }); }
    // Cleanup is outside rollback: once a backup is deleted, it cannot restore a previous file.
    for (const [, backup] of backups) {
      try { await rm(backup); } catch (error) { console.warn(`Remove verified migration backup ${backup}: ${error.message}`); }
    }
    return { history: history.length, undo: retained.length };
  } finally {
    await lock.close().catch(() => {});
    await rm(lockPath, { force: true });
  }
}

await assertStopped();
let config = {};
try { config = JSON.parse(await readFile(path.join(workspace, 'aus.config.json'), 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const retention = Number(option('--undo-retention') ?? config.undoRetention ?? 200);
if (!Number.isInteger(retention) || retention < 1 || retention > 10000) throw new Error('undo retention must be 1..10000');
const projectsRoot = path.resolve(workspace, config.projectsRoot ?? 'projects');
let projects = [];
try { projects = await readdir(projectsRoot, { withFileTypes: true }); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
for (const project of projects.filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
  const dir = path.join(projectsRoot, project.name);
  if (await projectExists(dir)) continue;
  if (!await exists(path.join(dir, 'project.json'))) continue;
  await assertStopped();
  const result = await migrate(dir, retention);
  console.log(`${project.name}: ${result.history} history entries; ${result.undo} undo payloads`);
}

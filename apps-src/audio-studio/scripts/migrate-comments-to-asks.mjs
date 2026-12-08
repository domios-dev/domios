#!/usr/bin/env node
// Offline cutover. The indexed-history migration must already be complete.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { projectExists } from '../server/project-locator.mjs';
import { convertDoc, convertUndoRecords, makeIndex, verifyPair } from './ask-migration-lib.mjs';

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log('Usage: node scripts/migrate-comments-to-asks.mjs --projects-root <path> --health-url <stopped-backend/api/health> (--all | --project <slug>...) [--apply]');
  process.exit(0);
}
const option = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const rootArg = option('--projects-root');
const healthArg = option('--health-url');
const all = args.includes('--all');
const apply = args.includes('--apply');
const requested = args.flatMap((arg, i) => arg === '--project' && args[i + 1] ? [args[i + 1]] : []);
if (!rootArg || !healthArg || (all && requested.length) || (!all && !requested.length) || requested.some((slug) => !/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug))) {
  throw new Error('Usage: node scripts/migrate-comments-to-asks.mjs --projects-root <path> --health-url <stopped-backend/api/health> (--all | --project <slug>...) [--apply]');
}
const root = path.resolve(rootArg);
const health = new URL(healthArg);
if (!['http:', 'https:'].includes(health.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(health.hostname) || !health.pathname.endsWith('/api/health')) throw new Error('Health URL must name the stopped local backend.');
async function assertStopped() {
  try { await fetch(health, { signal: AbortSignal.timeout(1500) }); }
  catch (error) { if (error?.cause?.code === 'ECONNREFUSED') return; throw new Error(`Cannot verify backend stopped: ${error.message}`); }
  throw new Error('Backend health endpoint answered; stop it first.');
}
async function optional(file) { try { return await fs.readFile(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }
function undoLegacy(entry) { return entry.patches.some((patch) => patch.path?.[0] === 'comments') || entry.undoSteps.some((step) => step.collection === 'comments'); }
function convertSummary(entry) {
  if (!(entry.touchedIds?.length && entry.touchedIds.every((id) => /^cmt\d+$/.test(id)))) return entry;
  const summary = entry.summary.replace(/\bcomments\b/g, 'questions').replace(/\bcomment\b/g, 'question').replace(/\bComment\b/g, 'Question');
  return summary === entry.summary ? entry : { ...entry, summary };
}
await assertStopped();
const dirs = (await fs.readdir(root, { withFileTypes: true })).filter((item) => item.isDirectory() && /^[a-z0-9][a-z0-9-]{0,63}$/.test(item.name) && (all || requested.includes(item.name)));
if (!all && requested.some((slug) => !dirs.some((dir) => dir.name === slug))) throw new Error('A named project was not found.');
let documents = 0, questions = 0, historyRecords = 0;
for (const item of dirs) {
  const dir = path.join(root, item.name); const lockPath = path.join(dir, '.lock');
  const lock = await fs.open(lockPath, 'wx');
  const plans = [];
  try {
    await lock.writeFile(`${JSON.stringify({ pid: process.pid, at: Date.now(), nonce: crypto.randomBytes(6).toString('hex') })}\n`);
    if (await projectExists(dir)) throw new Error(`${dir}: generation project detected; use the asks history repair script`);
    const docRaw = await optional(path.join(dir, 'project.json'));
    const legacyDoc = docRaw ? JSON.parse(docRaw.toString('utf8')) : null;
    async function planDoc(file) {
      const raw = await optional(file); if (!raw) return;
      const converted = convertDoc(JSON.parse(raw.toString('utf8'))); if (!converted) return;
      plans.push({ file, raw, next: Buffer.from(`${JSON.stringify(converted.doc, null, 2)}\n`), count: converted.count, kind: 'document' });
      documents++; questions += converted.count;
    }
    await planDoc(path.join(dir, 'project.json'));
    const revDir = path.join(dir, 'revisions'); let revisions = [];
    try { revisions = await fs.readdir(revDir); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const name of revisions.filter((name) => /^\d+\.json$/.test(name))) await planDoc(path.join(revDir, name));
    for (const kind of ['changelog', 'undo']) {
      const file = path.join(dir, `${kind}.jsonl`), idxFile = path.join(dir, `${kind}.idx`);
      const raw = await optional(file), index = await optional(idxFile);
      if (!raw && !index) continue;
      if (!raw || !index) throw new Error(`${dir}: indexed ${kind} pair missing; migrate changelogs first`);
      const { lines, records } = verifyPair(raw, index, file);
      if (kind === 'undo' && records.some(undoLegacy) && records.some(entry=>entry.patches.some(patch=>patch.path?.[0]==='asks') || entry.undoSteps.some(step=>step.collection==='asks'))) throw new Error(`${file}: mixed legacy and migrated undo requires restoring the backup`);
      const nextRecords = kind === 'undo' ? (records.some(undoLegacy) ? convertUndoRecords(legacyDoc, records) : records) : records.map(convertSummary);
      const nextLines = lines.map((line, i) => JSON.stringify(records[i]) === JSON.stringify(nextRecords[i]) ? line : JSON.stringify(nextRecords[i]));
      const changed = nextLines.reduce((count, line, i) => count + (line === lines[i] ? 0 : 1), 0);
      if (!changed) continue;
      if (kind === 'undo' && nextRecords.some(undoLegacy)) throw new Error(`${file}: legacy undo remains`);
      const next = Buffer.from(nextLines.map((line) => `${line}\n`).join(''));
      const nextIndex = makeIndex(nextLines, nextRecords); verifyPair(next, nextIndex, file);
      if (nextRecords.length !== records.length) throw new Error(`${file}: record count changed`);
      plans.push({ file, raw, next, count: records.length, kind: 'indexed' }, { file: idxFile, raw: index, next: nextIndex, kind: 'index' });
      historyRecords += changed;
    }
    if (!apply || !plans.length) continue;
    await assertStopped();
    const temps = [], installed = [];
    try {
      for (const plan of plans) {
        const backup = `${plan.file}.ask-migration-backup`;
        await fs.writeFile(backup, plan.raw, { flag: 'wx' });
        const temp = `${plan.file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
        await fs.writeFile(temp, plan.next, { flag: 'wx' }); temps.push(temp);
      }
      await assertStopped();
      for (let i = 0; i < plans.length; i++) { await fs.rename(temps[i], plans[i].file); installed.push(plans[i]); }
      for (const plan of plans) {
        const actual = await fs.readFile(plan.file); if (!actual.equals(plan.next)) throw new Error(`${plan.file}: verification failed`);
        if (plan.kind === 'document') { const doc = JSON.parse(actual.toString('utf8')); if (doc.comments !== undefined || doc.asks.length !== plan.count) throw new Error(`${plan.file}: question count mismatch`); }
        if (plan.kind === 'indexed') { const idx = await fs.readFile(plan.file.replace(/\.jsonl$/, '.idx')); if (verifyPair(actual, idx, plan.file).records.length !== plan.count) throw new Error(`${plan.file}: record count mismatch`); }
      }
    } catch (error) {
      for (const plan of installed) await fs.writeFile(plan.file, plan.raw);
      throw error;
    } finally { for (const temp of temps) await fs.rm(temp, { force: true }); }
  } finally { await lock.close(); await fs.rm(lockPath, { force: true }); }
}
console.log(`${apply ? 'Migrated' : 'Would migrate'} ${documents} documents containing ${questions} questions and ${historyRecords} indexed history records.`);

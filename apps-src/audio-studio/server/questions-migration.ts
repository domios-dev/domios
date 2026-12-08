import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile } from './atomic-write';
import { readProjectDocument } from './project-locator.mjs';
import { classifyHistoricalKinds } from '../src/shared/music-revision';

const journalPath = (dir: string) => path.join(dir, 'questions-migration.wal');
type Migration = { files: Array<{ name: string; data: string }> };
async function readOptional(file: string): Promise<Buffer | null> {
  try { return await fs.readFile(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
async function backup(file: string, data: Buffer): Promise<void> {
  const target = `${file}.questions-migration-backup`;
  const existing = await readOptional(target);
  if (existing) { if (!existing.equals(data)) throw new Error(`Question migration backup differs: ${target}`); return; }
  await atomicWriteFile(target, data);
}
async function replay(dir: string, journal: Migration, hook?: (name: string) => void): Promise<void> {
  for (const file of journal.files) { await atomicWriteFile(path.join(dir, file.name), Buffer.from(file.data, 'base64')); hook?.(file.name); }
  await fs.unlink(journalPath(dir));
}

/** Finish an interrupted migration before inspecting the project head. */
export async function recoverQuestionsMigration(dir: string): Promise<void> {
  const pending = await readOptional(journalPath(dir));
  if (pending) await replay(dir, JSON.parse(pending.toString('utf8')) as Migration);
}

/** Called under the existing project file lock during startup. */
export async function migrateQuestions(dir: string, hook?: (name: string) => void): Promise<boolean> {
  const { head, doc } = await readProjectDocument(dir);
  const legacyAsks = Array.isArray(doc.asks) ? doc.asks : [];
  const oldDocument = head.document;
  const oldHistory = head.history ?? 'changelog';
  const historyBytes = await fs.readFile(path.join(dir, `${oldHistory}.jsonl`));
  const indexBytes = await fs.readFile(path.join(dir, `${oldHistory}.idx`));
  const records = [] as Array<Record<string, any>>;
  let changedHistory = false;
  for (let i = 0; i < head.historyIndexLen; i += 24) {
    const start = Number(indexBytes.readBigUInt64LE(i)), length = Number(indexBytes.readBigUInt64LE(i + 8));
    const record = JSON.parse(historyBytes.subarray(start, start + length).toString('utf8'));
    const kind = classifyHistoricalKinds(record)[0];
    if (!record.kinds && (kind === 'ask' || kind === 'analysis')) { record.kinds = [kind]; changedHistory = true; }
    records.push(record);
  }
  const history = Buffer.from(records.map(record => `${JSON.stringify(record)}\n`).join(''));
  if (!legacyAsks.length && !changedHistory) return false;
  const files: Array<{ name: string; bytes: Buffer }> = [];
  const generation = crypto.randomBytes(12).toString('hex');
  await backup(path.join(dir, 'head.json'), await fs.readFile(path.join(dir, 'head.json')));
  if (legacyAsks.length) {
    if (await readOptional(path.join(dir, 'asks.json'))) throw new Error(`Question store already exists in ${dir}; refusing to overwrite it`);
    const nextId = Math.max(0, Number(doc.nextId?.ask ?? 0), ...legacyAsks.map((ask: { id: string }) => Number(/^ask(\d+)$/.exec(ask.id)?.[1] ?? 0)));
    files.push({ name: 'asks.json', bytes: Buffer.from(`${JSON.stringify({ nextId, asks: legacyAsks }, null, 2)}\n`) });
    delete doc.asks;
    if (doc.nextId) { delete doc.nextId.ask; delete doc.nextId.cmt; }
    const bytes = Buffer.from(`${JSON.stringify(doc, null, 2)}\n`);
    await backup(path.join(dir, oldDocument), await fs.readFile(path.join(dir, oldDocument)));
    head.document = `project.${head.revision}.questions-${generation}.json`;
    files.push({ name: head.document, bytes });
    head.docSha = crypto.createHash('sha256').update(bytes).digest('hex');
  }
  if (changedHistory) {
    let offset = 0;
    const indexes = records.map(record => {
      const length = Buffer.byteLength(`${JSON.stringify(record)}\n`), buf = Buffer.alloc(24);
      buf.writeBigUInt64LE(BigInt(offset)); buf.writeBigUInt64LE(BigInt(length), 8); buf.writeBigUInt64LE(BigInt(record.revision), 16);
      offset += length; return buf;
    });
    const idx = Buffer.concat(indexes);
    await backup(path.join(dir, `${oldHistory}.jsonl`), historyBytes);
    await backup(path.join(dir, `${oldHistory}.idx`), indexBytes);
    head.history = `changelog.questions-${generation}`;
    files.push({ name: `${head.history}.jsonl`, bytes: history }, { name: `${head.history}.idx`, bytes: idx });
    head.historyLen = history.length; head.historyIndexLen = idx.length;
  }
  files.push({ name: 'head.json', bytes: Buffer.from(`${JSON.stringify(head)}\n`) });
  const journal = { files: files.map(file => ({ name: file.name, data: file.bytes.toString('base64') })) };
  await atomicWriteFile(journalPath(dir), JSON.stringify(journal));
  await replay(dir, journal, hook);
  return true;
}

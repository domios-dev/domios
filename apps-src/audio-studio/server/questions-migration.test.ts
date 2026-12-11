import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { initializeProjectTransaction } from './project-transaction';
import { migrateQuestions, recoverQuestionsMigration } from './questions-migration';
import { readProjectDocument } from './project-locator.mjs';
import type { ProjectDoc } from '../src/shared/contract';
const base = { schema: 'aus.project/1', slug: 'test', title: 'Test', revision: 0, nextId: { ask: 2 } } as ProjectDoc;
const question = { id: 'ask1', author: { kind: 'owner' }, createdAt: '', question: 'Why?', status: 'open', selection: { kind: 'item', targetId: 'project' }, revision: 0, context: {}, capturedStill: null, replies: [] };

it('moves questions once and preserves a backup', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aus-question-migrate-'));
  try {
    await initializeProjectTransaction(dir, { ...base, asks: [question] } as unknown as ProjectDoc);
    expect(await migrateQuestions(dir)).toBe(true);
    expect((await readProjectDocument(dir)).doc.asks).toBeUndefined();
    expect(JSON.parse(await readFile(path.join(dir, 'asks.json'), 'utf8'))).toMatchObject({ nextId: 2, asks: [question] });
    expect(JSON.parse(await readFile(path.join(dir, 'project.0.json.questions-migration-backup'), 'utf8')).asks).toEqual([question]);
    expect(await migrateQuestions(dir)).toBe(false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('makes no writes to a clean project', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aus-question-clean-'));
  try {
    await initializeProjectTransaction(dir, { ...base, asks: [] } as unknown as ProjectDoc);
    const names = await readdir(dir);
    const before = await Promise.all(names.map(async name => ({ name, data: await readFile(path.join(dir, name)), mtime: (await stat(path.join(dir, name))).mtimeMs })));
    expect(await migrateQuestions(dir)).toBe(false);
    expect(await readdir(dir)).toEqual(names);
    for (const file of before) {
      expect(await readFile(path.join(dir, file.name))).toEqual(file.data);
      expect((await stat(path.join(dir, file.name))).mtimeMs).toBe(file.mtime);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
import { writeFile } from 'node:fs/promises';
import { commitProjectTransaction } from './project-transaction';
import { musicChangedBetween, readHistory } from './changelog';
import type { ChangelogEntry } from './ops-engine';

it('marks only unambiguous old question history and preserves mixed and unknown history', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aus-question-history-'));
  try {
    await initializeProjectTransaction(dir, { ...base, asks: [] } as unknown as ProjectDoc);
    const diffs = [
      { added: ['ask1'], updated: [], removed: [] },
      { added: [], updated: ['ask1', 'clip1'], removed: [] },
      { added: [], updated: [], removed: [] },
    ];
    for (let revision = 1; revision <= 3; revision++) {
      const diff = diffs[revision - 1];
      const entry: ChangelogEntry = { entryId: `e${revision}`, revision, actor: { kind: 'owner' }, summary: 'Edit', at: '', ops: [{ op: 'test' }], diff, touchedIds: [...diff.added, ...diff.updated], patches: [], inversePatches: [], undoSteps: [] };
      await commitProjectTransaction(dir, { ...base, revision, asks: [] } as unknown as ProjectDoc, entry, 10);
    }
    const records = (await readHistory(dir, 10)).map(({ kinds: _kinds, ...record }) => record);
    const lines = records.map(record => Buffer.from(`${JSON.stringify(record)}\n`));
    let offset = 0;
    const indexes = lines.map((line, index) => { const buf = Buffer.alloc(24); buf.writeBigUInt64LE(BigInt(offset)); buf.writeBigUInt64LE(BigInt(line.length), 8); buf.writeBigUInt64LE(BigInt(index + 1), 16); offset += line.length; return buf; });
    await writeFile(path.join(dir, 'changelog.jsonl'), Buffer.concat(lines));
    await writeFile(path.join(dir, 'changelog.idx'), Buffer.concat(indexes));
    const headPath = path.join(dir, 'head.json');
    const head = JSON.parse(await readFile(headPath, 'utf8')); head.historyLen = offset;
    await writeFile(headPath, JSON.stringify(head));
    expect(await migrateQuestions(dir)).toBe(true);
    const migrated = await readHistory(dir, 10);
    expect(migrated.map(item => item.kinds)).toEqual([['ask'], undefined, undefined]);
    expect(await musicChangedBetween(dir, 0, 1)).toBe(false);
    expect(await musicChangedBetween(dir, 1, 2)).toBe(true);
    const next: ChangelogEntry = { entryId: 'e4', revision: 4, actor: { kind: 'owner' }, summary: 'Edit', at: '', ops: [{ op: 'clip.add' }], diff: { added: ['clip2'], updated: [], removed: [] }, touchedIds: ['clip2'], patches: [], inversePatches: [], undoSteps: [] };
    await commitProjectTransaction(dir, { ...base, revision: 4 }, next, 10);
    expect((await readHistory(dir, 10)).map(item => item.entryId)).toEqual(['e1', 'e2', 'e3', 'e4']);
    expect(await migrateQuestions(dir)).toBe(false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});


it('finishes an interrupted migration from its journal', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aus-question-recover-'));
  try {
    await initializeProjectTransaction(dir, { ...base, asks: [question] } as unknown as ProjectDoc);
    await expect(migrateQuestions(dir, name => { if (name.startsWith('project.0.questions-')) throw new Error('interrupted'); })).rejects.toThrow('interrupted');
    await recoverQuestionsMigration(dir);
    expect((await readProjectDocument(dir)).doc.asks).toBeUndefined();
    expect(JSON.parse(await readFile(path.join(dir, 'asks.json'), 'utf8')).asks).toEqual([question]);
    expect(await migrateQuestions(dir)).toBe(false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

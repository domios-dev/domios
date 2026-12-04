import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createProjectStore } from './store';
import { createEventBus } from './events';
import { defaultConfig } from './config';

it('stores question and answer without creating a music revision', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'aus-questions-'));
  try {
    const store = createProjectStore({ config: defaultConfig(root), events: createEventBus(), services: {} });
    await store.create('test');
    const before = await readFile(path.join(store.dir('test'), 'project.0.json'), 'utf8');
    const add = await store.applyOps('test', { expectedRevision: 0, actor: { kind: 'owner' }, ops: [{ op: 'ask.add', question: 'Why?', selection: { kind: 'item', targetId: 'project' }, context: {}, capturedStill: null }] });
    expect(add.revision).toBe(0);
    expect(add.diff.added).toEqual(['ask1']);
    const answer = await store.applyOps('test', { expectedRevision: 0, actor: { kind: 'agent', label: 'Composer' }, ops: [{ op: 'ask.reply', id: 'ask1', text: 'Because.' }] });
    expect(answer.revision).toBe(0);
    expect(await store.getAsks('test')).toMatchObject([{ id: 'ask1', status: 'answered', replies: [{ text: 'Because.' }] }]);
    expect((await store.get('test')).revision).toBe(0);
    expect(await store.log('test')).toEqual([]);
    expect(await readFile(path.join(store.dir('test'), 'project.0.json'), 'utf8')).toBe(before);
  } finally { await rm(root, { recursive: true, force: true }); }
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createServerApp } from '../server/app';
import { loadEntries } from '../src/domains/essence/cli.mjs';

let temp = '';
afterEach(async () => { if (temp) await fs.rm(temp, { recursive: true, force: true }); });
it('applies each native recipe and its lane using the project operation path', async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-essence-'));
  const { store } = await createServerApp({ workspaceDir: temp });
  await store.create('scratch', 'Essence validation');
  const entries = loadEntries().filter((e: any) => e.kind === 'essence' && e.recipe.type === 'native');
  expect(entries.length).toBeGreaterThanOrEqual(10);
  for (const entry of entries) {
    const doc = await store.get('scratch');
    const result = await store.applyOps('scratch', { expectedRevision: doc.revision, actor: { kind: 'agent' }, ops: [
      { op: 'instrument.add', name: entry.name, engine: entry.recipe.engine, params: entry.recipe.patch },
      { op: 'lane.add', name: entry.name, kind: 'instrument', instrumentId: '+0', ...(entry.recipe.lane ?? {}) },
    ] });
    expect(result.applied, entry.id).toBe(2);
    const saved = await store.get('scratch');
    expect(saved.lanes.at(-1)?.instrumentId, entry.id).toBe(saved.instruments.at(-1)?.id);
  }
});

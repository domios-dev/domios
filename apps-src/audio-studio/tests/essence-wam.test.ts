import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createServerApp } from '../server/app';
import { loadEntries } from '../src/domains/essence/cli.mjs';

let temp = '';
afterEach(async () => { if (temp) await fs.rm(temp, { recursive: true, force: true }); });
it('builds the bundled MIT processor into the plugin store and applies each layer', async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-dune-'));
  const { app, store } = await createServerApp({ workspaceDir: temp });
  await store.create('scratch', 'Essence validation');
  const entries = loadEntries().filter((e: any) => e.kind === 'essence' && e.recipe.type === 'wam');
  expect(entries.length).toBe(27);
  for (const plugin of ['dune-calc', 'essence-lab']) {
    const install = () => app.request(`http://localhost/api/plugins-bundled/${plugin}/install`, { method: 'POST' });
    const response = await install();
    expect(response.status, await response.clone().text()).toBe(201);
    const { pin, descriptor } = await response.json();
    expect(descriptor.license).toBe('MIT');
    const second = await install();
    expect(second.status).toBe(201);
    expect((await second.json()).pin).toEqual(pin);
    for (const entry of entries.filter((e: any) => e.recipe.plugin === plugin)) {
      const doc = await store.get('scratch');
      const result = await store.applyOps('scratch', { expectedRevision: doc.revision, actor: { kind: 'agent' }, ops: [
        { op: 'instrument.add', name: entry.name, engine: 'wam', plugin: pin, params: entry.recipe.state },
        { op: 'lane.add', name: entry.name, kind: 'instrument', instrumentId: '+0' },
      ] });
      expect(result.applied, entry.id).toBe(2);
    }
  }
}, 30000);

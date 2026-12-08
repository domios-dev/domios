import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createServerApp } from '../server/app';
import essenceCli from '../src/domains/essence/cli.mjs';
import { runBatch } from '../src/cli/batch.mjs';

let temp = '';
afterEach(async () => { if (temp) await fs.rm(temp, { recursive: true, force: true }); });
it('applies composition scores and curves atomically, including in batch', async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-composition-apply-'));
  const { app, store } = await createServerApp({ workspaceDir: temp });
  await store.create('scratch');
  const api = {
    cwd: temp, requireProject: () => 'scratch',
    get: async (rel: string) => (await app.request(`http://localhost/api/${rel}`)).json(),
    ops: async (ops: any[], opts: any = {}) => { const doc = await store.get('scratch'); return store.applyOps('scratch', { expectedRevision: opts.expectedRevision ?? doc.revision, actor: { kind: 'agent' }, ops, dryRun: opts.dryRun }); },
    print: () => {}, fail: (message: string) => { throw new Error(message); },
  };
  await essenceCli.nouns.essence.verbs.apply.run({ _: ['composition-timbre-motion'], flags: { 'new-lane': 'Texture', 'with-score': true, at: '1:1' } }, api);
  let doc = await store.get('scratch');
  expect(doc.patterns[0].notes).toHaveLength(1);
  expect(doc.clips[0].source).toEqual({ kind: 'pattern', patternId: doc.patterns[0].id });
  expect(doc.automation?.[0].points[1].expression).toContain('smoothstep');
  await fs.writeFile(path.join(temp, 'composition-batch.txt'), 'essence apply composition-voice-leading --new-lane Voices --with-score --at 2:1\n');
  await runBatch({ _: ['composition-batch.txt'], flags: {} }, api);
  doc = await store.get('scratch');
  expect(doc.patterns[1].notes.some(note => note.pitchExpression)).toBe(true);
  expect(doc.clips[1].startBeat).toBe(4);
  expect(doc.clips[1].laneId).toBe(doc.lanes[1].id);
  const revision = doc.revision;
  await expect(essenceCli.nouns.essence.verbs.apply.run({ _: ['composition-energy-arc'], flags: { lane: doc.lanes[0].id, 'with-score': true } }, api)).rejects.toThrow('--with-score requires');
  await expect(essenceCli.nouns.essence.verbs.apply.run({ _: ['composition-energy-arc'], flags: { 'new-lane': 'Bad', 'with-score': true, at: '0:1' } }, api)).rejects.toThrow('--at must be');
  expect((await store.get('scratch')).revision).toBe(revision);
});
it('auditions without project edits, varies reproducibly and applies atomically', async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-essence-cli-'));
  const { app, store } = await createServerApp({ workspaceDir: temp });
  await store.create('scratch', 'Essences');
  const printed: any[] = [];
  const post = async (p: string, body: unknown) => {
    const response = await app.request(`http://localhost/api/${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) throw new Error(JSON.stringify(data));
    return data;
  };
  const api = { cwd: temp, project: 'scratch', requireProject: () => 'scratch', post, get: async (p: string) => (await app.request(`http://localhost/api/${p}`)).json(),
    ops: async (ops: any[]) => { const doc = await store.get('scratch'); return store.applyOps('scratch', { expectedRevision: doc.revision, actor: { kind: 'agent' }, ops }); },
    print: (v: unknown) => printed.push(v), fail: (message: string) => { throw new Error(message); } };
  const verbs = essenceCli.nouns.essence.verbs;
  await verbs.audition.run({ _: ['reese-bass'], flags: { dur: '0.5', note: 'D3', out: 'probe.wav' } }, api);
  expect((await fs.stat(path.join(temp, 'probe.wav'))).size).toBeGreaterThan(1000);
  expect(printed.at(-1).metrics.clipping.clipping).toBe(false);
  expect((await store.get('scratch')).instruments).toHaveLength(0);
  await verbs.vary.run({ _: ['reese-bass'], flags: { seed: '7' } }, api);
  const first = printed.at(-1);
  await verbs.vary.run({ _: ['reese-bass'], flags: { seed: '7' } }, api);
  expect(printed.at(-1)).toEqual(first);
  expect(first.params['filter.cutoff']).toBeGreaterThanOrEqual(300);
  expect(first.params['filter.cutoff']).toBeLessThanOrEqual(1200);
  await verbs.apply.run({ _: ['reese-bass'], flags: { 'new-lane': 'Bass' } }, api);
  const saved = await store.get('scratch');
  expect(saved.revision).toBe(1);
  expect(saved.lanes[0].instrumentId).toBe(saved.instruments[0].id);
  await verbs.apply.run({ _: ['dune-kick'], flags: { 'new-lane': 'Kick' } }, api);
  const after = await store.get('scratch');
  expect(after.lanes[1].instrumentId).toBe(after.instruments[1].id);
  expect(after.instruments[1].params.layer).toBe(0);
  await fs.writeFile(path.join(temp, 'edits.txt'), 'lane add Empty --kind instrument\nessence apply clean-sub --new-lane Sub\n');
  await runBatch({ _: ['edits.txt'], flags: {} }, api);
  const batched = await store.get('scratch');
  expect(batched.lanes.at(-1)?.instrumentId).toBe(batched.instruments.at(-1)?.id);
}, 30000);



it('applies each space recipe atomically to the target lane and bus', async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-space-'));
  const { app, store } = await createServerApp({ workspaceDir: temp });
  await store.create('scratch', 'Spaces');
  let doc = await store.get('scratch');
  await store.applyOps('scratch', { expectedRevision: doc.revision, actor: { kind: 'agent' }, ops: [{ op: 'lane.add', kind: 'audio', name: 'Source' }] });
  const printed: any[] = [];
  const api = { ops: async (ops: any[]) => { const current = await store.get('scratch'); return store.applyOps('scratch', { expectedRevision: current.revision, actor: { kind: 'agent' }, ops }); }, print: (value: any, text: () => string) => printed.push({ value, text: text() }), fail: (message: string) => { throw new Error(message); } };
  for (const id of ['space-room', 'space-hall', 'space-plate', 'space-ambient-tail', 'space-tape-echo']) {
    await essenceCli.nouns.essence.verbs.apply.run({ _: [id], flags: { lane: 'lane1' } }, api);
    doc = await store.get('scratch');
    const recipe = (await import('../src/domains/essence/cli.mjs')).loadEntries().find((e: any) => e.id === id).recipe;
    expect(doc.lanes[0].sends).toMatchObject(recipe.lane.sends);
    expect(doc.buses).toMatchObject(recipe.bus);
    expect(printed.at(-1).value.changes.buses).toEqual(recipe.bus);
    expect(printed.at(-1).text).toContain('shared buses:');
    expect(printed.at(-1).text).toContain('undo: aus undo');
    const res = await app.request(`http://localhost/api/essences/${id}/vary`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({seed: 7}) });
    expect(res.status).toBe(200);
    expect(Object.keys((await res.json()).params).length).toBeGreaterThan(0);
  }
});

it.skipIf(!process.env.AUS_ESSENCE_ASSETS)('imports and applies a licensed sliced break as a mapped sampler kit', async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-break-kit-'));
  await fs.writeFile(path.join(temp, 'aus.config.json'), JSON.stringify({ autosaveIdleSec: 0 }));
  const assetDir = path.join(temp, 'assets', 'genre-palettes');
  await fs.cp(process.env.AUS_ESSENCE_ASSETS!, assetDir, { recursive: true });
  const { app, store } = await createServerApp({ workspaceDir: temp });
  await store.create('scratch', 'Break');
  const post = async (p: string, body: unknown) => {
    const response = await app.request(`http://localhost/api/${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) throw new Error(JSON.stringify(data));
    return data;
  };
  const api = { requireProject: () => 'scratch', post, get: async (p: string) => { const res = await app.request(`http://localhost/api/${p}`); if (!res.ok) throw new Error(await res.text()); return res.json(); },
    ops: async (ops: any[], opts: any = {}) => { const doc = await store.get('scratch'); return store.applyOps('scratch', { expectedRevision: opts.revisionAfterImport ?? doc.revision, actor: { kind: 'agent' }, ops }); },
    print: () => {}, fail: (message: string) => { throw new Error(message); } };
  await essenceCli.nouns.essence.verbs.apply.run({ _: ['break-eatme-108'], flags: { 'new-lane': 'Break' } }, api);
  const doc = await store.get('scratch');
  expect(doc.revision).toBe(2);
  expect(doc.samples).toHaveLength(1);
  const sample = doc.samples[0];
  const map = doc.instruments[0].params.map as Record<string, { slice: string }>;
  expect(sample.slices).toHaveLength(8);
  expect(Object.keys(map)).toHaveLength(8);
  expect(new Set(Object.values(map).map(value => value.slice))).toEqual(new Set(sample.slices.map((slice: any) => slice.id)));
  expect(doc.lanes[0].instrumentId).toBe(doc.instruments[0].id);
  for (let note = 36; note < 44; note++) {
    const result = await post('essences/break-eatme-108/audition', { note, duration: 1.5 });
    expect(result.metrics.peakDbfs, `slice ${note}`).toBeGreaterThan(-70);
    expect(result.metrics.clipping.clipping, `slice ${note}`).toBe(false);
  }
}, 30000);


it('reports the fetch command when a sampler asset is missing and refuses an incorrect hash before import', async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-missing-asset-'));
  const { app, store } = await createServerApp({ workspaceDir: temp });
  await store.create('scratch', 'Missing asset');
  const response = await app.request('http://localhost/api/essences/salamander-piano-c4/asset');
  expect(response.status).toBe(404);
  expect((await response.json()).message).toContain('python scripts/fetch-genre-assets.py <workspace>');
  const api = { requireProject: () => 'scratch', get: async (p: string) => { const r = await app.request(`http://localhost/api/${p}`); const body = await r.json(); if (!r.ok) throw new Error(body.message); return body; }, fail: (message: string) => { throw new Error(message); } };
  await expect(essenceCli.nouns.essence.verbs.apply.run({ _: ['salamander-piano-c4'], flags: { 'new-lane': 'Piano' } }, api)).rejects.toThrow('python scripts/fetch-genre-assets.py <workspace>');
  expect((await store.get('scratch')).revision).toBe(0);
  if (process.env.AUS_ESSENCE_ASSETS) {
    const response2 = await app.request('http://localhost/api/projects/scratch/samples', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: path.join(process.env.AUS_ESSENCE_ASSETS, 'break.wav'), expectedSha256: '0'.repeat(64) }) });
    expect(response2.ok).toBe(false);
    expect((await store.get('scratch')).samples).toHaveLength(0);
  }
});

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createServerApp } from '../../../server/app';

it('prints and applies WAM parameters and state through the patch operation', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aus-wam-patch-'));
  try {
    const { app, store } = await createServerApp({ workspaceDir: dir });
    await store.create('scratch');
    const installed = await app.request('http://localhost/api/plugins-bundled/dune-calc/install', { method: 'POST' });
    expect(installed.status).toBe(201);
    const { pin } = await installed.json();
    await store.applyOps('scratch', { expectedRevision: 0, actor: { kind: 'agent' }, ops: [{ op: 'instrument.add', name: 'WAM', engine: 'wam', plugin: pin, params: { gain: 0.25 } }] });
    const response = await app.request('http://localhost/api/projects/scratch/instruments/ins1/patch.txt');
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain('param.gain: 0.25');
    expect(text).toContain('state: ');
    const noChange = await app.request('http://localhost/api/projects/scratch/text/patch/apply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
    expect((await noChange.json()).applied).toBe(0);
    const edited = text.replace('param.gain: 0.25', 'param.gain: 0.75').replace('"bright":0.5', '"bright":0.2');
    const result = await store.applyOps('scratch', { expectedRevision: 1, actor: { kind: 'agent' }, ops: [{ op: 'instrument.patch', text: edited }] });
    expect(result.applied).toBe(1);
    const doc = await store.get('scratch');
    expect(doc.instruments[0].params.gain).toBe(0.75);
    expect(doc.instruments[0].pluginState?.bright).toBe(0.2);
    const bad = edited.replace('param.gain: 0.75', 'param.gain: 3').replace('rev 1 version 1', 'rev 2 version 2');
    await expect(store.applyOps('scratch', { expectedRevision: 2, actor: { kind: 'agent' }, ops: [{ op: 'instrument.patch', text: bad }] })).rejects.toMatchObject({ status: 400 });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

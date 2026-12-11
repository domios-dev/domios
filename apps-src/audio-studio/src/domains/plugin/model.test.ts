import { afterEach, describe, expect, it } from 'vitest';
import { produce } from 'immer';
import { projectDocSchema } from '../../../server/schemas';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ApplyContext, ProjectDoc } from '../../shared/contract';
import { createSynthDomain } from '../synth/server';
import { arrangeOps } from '../arrange/ops';
import { renderProject } from '../render/core/mix';
import { buildPluginProject, createPluginProject } from './dev';
import { readPluginSync } from './store';

let dir = '';
afterEach(async () => { if (dir) await fs.rm(dir, { recursive: true, force: true }); });
describe('pinned WAM project model', () => {
  it('pins installed instrument and effect versions and refuses an unhosted render', async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-plugin-model-'));
    await createPluginProject(dir, 'synth', 'instrument'); const synth = await buildPluginProject(dir, 'synth');
    await createPluginProject(dir, 'drive', 'effect'); const drive = await buildPluginProject(dir, 'drive');
    const ctx: ApplyContext = { actor: { kind: 'agent' }, newId: () => 'ins1', refuse: (_rule, message) => { throw new Error(message); }, services: { 'plugin.resolve': (pin) => readPluginSync(dir, pin) } };
    const initial: ProjectDoc = { schema: 'aus.project/1', slug: 'x', title: 'X', revision: 1, sampleRate: 48000, tempo: { bpm: 120, sig: [4, 4] }, bars: 2, nextId: {}, instruments: [], samples: [], patterns: [], sections: [], lanes: [{ id: 'lane1', name: 'Audio', kind: 'audio', gainDb: 0, pan: 0, mute: false, solo: false, stem: 'audio' }], clips: [] };
    const synthOp = { op: 'instrument.add', name: 'Bass', engine: 'wam', plugin: synth.pin };
    const insertOp = { op: 'lane.set', id: 'lane1', insert: { slot: 1, plugin: drive.pin }, insertParam: { slot: 1, param: 'gain', value: 0.75 } };
    const doc = produce(initial, (draft) => {
      createSynthDomain().ops!['instrument.add'].apply(draft, synthOp, ctx);
      arrangeOps['lane.set'].apply(draft, insertOp, ctx);
      arrangeOps['auto.set'].apply(draft, { op: 'auto.set', target: 'lane1', param: 'lane.ins1.gain', points: [{ beat: 0, value: 0.3 }] }, ctx);
    });
    expect(projectDocSchema.parse(doc).instruments[0].plugin).toEqual(synth.pin);
    expect(doc.automation?.[0].param).toBe('lane.ins1.gain');
    expect(doc.lanes[0].inserts?.[0]).toMatchObject({ plugin: drive.pin, params: { gain: 0.75 } });
    expect(() => produce(doc, (draft) => arrangeOps['auto.set'].apply(draft, { op: 'auto.set', target: 'lane1', param: 'lane.ins1.gain', points: [{ beat: 0, value: 2 }] }, ctx))).toThrow(/out of range/);
    await expect(renderProject(doc)).rejects.toThrow('plugin.wam-host');
    expect(() => produce(initial, (draft) => createSynthDomain().ops!['instrument.add'].apply(draft, { ...synthOp, plugin: { ...synth.pin, sha256: '0'.repeat(64) } }, ctx))).toThrow(/pin/);
  });
});

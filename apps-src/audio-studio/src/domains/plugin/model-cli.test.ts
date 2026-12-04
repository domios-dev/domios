import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runBatch } from '../../cli/batch.mjs';
import synthCli from '../synth/cli.mjs';
import arrangeCli from '../arrange/cli.mjs';

let dir = '';
afterEach(async () => { if (dir) await fs.rm(dir, { recursive: true, force: true }); });
describe('WAM CLI operation construction', () => {
  it('pins WAM instruments, inserts, and automation in an atomic batch', async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-plugin-batch-'));
    const pin = { id: 'fx', version: '1', sha256: 'a'.repeat(64) };
    const synthPin = { ...pin, id: 'synth' };
    const ops: any[] = [];
    const api = {
      cwd: dir, requireProject: () => 'x', fail: (message: string) => { throw new Error(message); }, print: () => {},
      get: async (route: string) => route === 'projects/x' ? { revision: 1, tempo: { sig: [4, 4] } } : { plugins: route.endsWith('synth') ? [{ pin: synthPin, descriptor: { kind: 'instrument', determinism: 'deterministic' } }] : [{ pin, descriptor: { kind: 'effect', determinism: 'deterministic' } }] },
      ops: async (value: any[]) => { ops.push(...value); return { revision: 2, applied: value.length, diff: { added: ['ins1'] } }; },
    };
    await synthCli.nouns.instrument.verbs.new.run({ _: [], flags: { engine: 'wam', name: 'Bass', plugin: 'synth' } }, api);
    await arrangeCli.nouns.lane.verbs.set.run({ _: ['lane1'], flags: { insert: '1:wam:fx', 'insert-param': '1.gain=0.5' } }, api);
    expect(ops[0].plugin).toEqual(synthPin); expect(ops[1].insert.plugin).toEqual(pin);
    ops.length = 0;
    await fs.writeFile(path.join(dir, 'batch.txt'), 'instrument new --engine wam --name Bass --plugin synth\nlane set lane1 --insert 1:wam:fx --insert-param 1.gain=0.5\nauto set lane1 lane.ins1.gain 1:1=0.5\n');
    await runBatch({ _: ['batch.txt'], flags: {} }, api);
    expect(ops).toHaveLength(3);
    expect(ops[2]).toMatchObject({ op: 'auto.set', param: 'lane.ins1.gain' });
  });
});

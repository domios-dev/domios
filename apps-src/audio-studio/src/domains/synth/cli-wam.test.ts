import { describe, expect, it } from 'vitest';
import synthCli from './cli.mjs';

describe('WAM instrument parameter CLI', () => {
  it('passes repeated numeric overrides through shared instrument operations', async () => {
    const calls: unknown[] = [];
    const api = {
      get: async () => ({ plugins: [{ descriptor: { kind: 'instrument', determinism: 'deterministic' }, pin: { id: 'synth', version: '1', sha256: 'a'.repeat(64) } }] }),
      ops: async (ops: unknown) => { calls.push(ops); return { revision: 1, diff: { added: ['ins1'] } }; },
      print: () => undefined,
      fail: (message: string) => { throw new Error(message); },
    };
    await synthCli.nouns.instrument.verbs.new.run({ _: [], flags: { engine: 'wam', name: 'Lead', plugin: 'synth', param: ['gain=0.25', 'tone=0.75'] } }, api);
    expect(calls[0]).toEqual([{ op: 'instrument.add', engine: 'wam', name: 'Lead', params: { gain: 0.25, tone: 0.75 }, plugin: { id: 'synth', version: '1', sha256: 'a'.repeat(64) } }]);
    await synthCli.nouns.instrument.verbs.update.run({ _: ['ins1'], flags: { param: 'gain=0.5' } }, api);
    expect(calls[1]).toEqual([{ op: 'instrument.set', id: 'ins1', params: { gain: 0.5 } }]);
    await expect(synthCli.nouns.instrument.verbs.update.run({ _: ['ins1'], flags: { param: 'gain=NaN' } }, api)).rejects.toThrow(/id=number/);
  });
});

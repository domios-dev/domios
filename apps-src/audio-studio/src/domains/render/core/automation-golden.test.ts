import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { createFixtureDoc } from '../../arrange/test-helpers';
import { createVoiceFromGraph } from '../../synth/core/graph';
import { BUILT_IN_ENGINE_MAP, defaultParamsForEngine } from '../../synth/core/registry';
import { renderProject } from './mix';

// Captured from the pre-sampler renderer at e722049, using this scratch project.
it('preserves the breakpoint automation project golden', async () => {
  const engine = BUILT_IN_ENGINE_MAP.get('subtractive')!;
  const doc = createFixtureDoc({ slug: 'automation-golden', sampleRate: 8000, bars: 1, sections: [], samples: [] });
  doc.instruments[0].params = { ...defaultParamsForEngine(engine), 'osc1.wave': 'sine' };
  doc.patterns[0].notes = [{ id: 'n1', pitch: 60, startBeat: 0, durBeats: 2, velocity: 1 }];
  doc.lanes = [{ ...doc.lanes[0], drive: { mode: 'tanh', amount: 0.1 }, filter: { mode: 'lp', cutoffHz: 500, res: 0.2 } }];
  doc.clips = [{ ...doc.clips[0], lengthBeats: 4, loop: false }];
  doc.master = { gainDb: 0 };
  doc.automation = [
    { target: 'lane1', param: 'filter.cutoff', points: [{ beat: 0, value: 300 }, { beat: 4, value: 1200, curve: 'exp' }] },
    { target: 'lane1', param: 'drive.amount', points: [{ beat: 0, value: 0.1 }, { beat: 4, value: 0.8, curve: 'lin' }] },
    { target: 'lane1', param: 'gain', points: [{ beat: 0, value: -3 }, { beat: 4, value: 0, curve: 'lin' }] },
    { target: 'master', param: 'master.gain', points: [{ beat: 0, value: -1 }, { beat: 4, value: -4, curve: 'lin' }] },
  ];
  const output = await renderProject(doc, { fromBeat: 0, toBeat: 4, bits: 24, stems: true }, {
    createVoice: (instrument, note, rate, pcm) => createVoiceFromGraph(engine, instrument, note, rate, pcm),
  });
  const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  expect(sha(output.mix)).toBe('8c2a0ff30e96cef313cba49ba795c9d6b46ad4e6793f9415715bb5a6eb0645fe');
  expect(output.stems.map(stem => [stem.name, sha(stem.wav)])).toEqual([['bass', '4d8ef1c5db0ab17319d09384df694d6ffef0e5dff08323b13b0bc47557fb8bff']]);
});

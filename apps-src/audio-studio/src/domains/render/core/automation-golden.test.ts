import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { createFixtureDoc } from '../../arrange/test-helpers';
import { createVoiceFromGraph } from '../../synth/core/graph';
import { BUILT_IN_ENGINE_MAP, defaultParamsForEngine } from '../../synth/core/registry';
import { renderProject } from './mix';

// Captured from the pre-sampler renderer at e722049, using this scratch project;
// re-captured when lane taps became Float32 for the lane-f32-1 cache.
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
  expect(sha(output.mix)).toBe('3625d1113347878bf923941f5130be044ef847afe5fc5afd3e84fcd5adfca0f1');
  expect(output.stems.map(stem => [stem.name, sha(stem.wav)])).toEqual([['bass', 'cbd7ca5319c7a2b4374b15bac65c9aa20d5480b69cd42dcac66eb5395687574c']]);
});

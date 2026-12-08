import { describe, expect, it } from 'vitest';
import { createFixtureDoc } from '../../arrange/test-helpers';
import { createVoiceFromGraph } from '../../synth/core/graph';
import { BUILT_IN_ENGINE_MAP, defaultParamsForEngine } from '../../synth/core/registry';
import { renderVoicesForSchedule, renderVoicesForScheduleAsync } from './mix';
import { scheduleProject } from './schedule';

const engine = BUILT_IN_ENGINE_MAP.get('subtractive')!;
const factory = (instrument: Parameters<typeof createVoiceFromGraph>[1], note: Parameters<typeof createVoiceFromGraph>[2], rate: number) => createVoiceFromGraph(engine, instrument, note, rate, () => undefined);
function crossings(samples: Float64Array, start: number, end: number): number {
  let count = 0;
  for (let i = start + 1; i < end; i++) if (samples[i - 1] <= 0 && samples[i] > 0) count++;
  return count;
}

describe('lane pitch automation', () => {
  it('bends the native oscillator continuously in semitones', async () => {
    const doc = createFixtureDoc({ sampleRate: 8000, bars: 1, sections: [], samples: [] });
    doc.instruments[0].params = { ...defaultParamsForEngine(engine), 'osc1.wave': 'sine' };
    doc.patterns[0].notes = [{ id: 'n1', pitch: 60, startBeat: 0, durBeats: 2, velocity: 1 }];
    doc.clips = [{ ...doc.clips[0], lengthBeats: 4, loop: false }];
    doc.automation = [{ target: 'lane1', param: 'pitch', points: [{ beat: 0, value: 12 }] }];
    const schedule = scheduleProject(doc);
    const bent = renderVoicesForSchedule(schedule, doc, factory, () => undefined);
    const asyncBent = await renderVoicesForScheduleAsync(schedule, doc, factory, () => undefined);
    expect(asyncBent.laneVoiceBuffers.lane1.left).toEqual(bent.laneVoiceBuffers.lane1.left);
    const up = crossings(bent.laneVoiceBuffers.lane1.left, 800, 2800);
    doc.automation = [];
    const baseline = renderVoicesForSchedule(scheduleProject(doc), doc, factory, () => undefined);
    const base = crossings(baseline.laneVoiceBuffers.lane1.left, 800, 2800);
    expect(base * 4).toBeCloseTo(261.6, -1);
    expect(up / base).toBeCloseTo(2, 1);
  });

  it('bends mapped sampler voices without changing their default unpitched mapping', () => {
    const sampler = BUILT_IN_ENGINE_MAP.get('sampler')!;
    const samples = Float32Array.from({ length: 8000 }, (_, i) => Math.sin(2 * Math.PI * 100 * i / 8000));
    const instrument = { id: 'kit', name: 'kit', engine: 'sampler', version: 1, params: { ...defaultParamsForEngine(sampler), map: { C1: { slice: 'hit' } } } };
    const voice = createVoiceFromGraph(sampler, instrument, { pitch: 24, velocity: 1, seed: 1 }, 8000, () => ({ sampleRate: 8000, channels: [samples] }));
    voice.setPitchOffset?.(12);
    const left = new Float32Array(2000), right = new Float32Array(2000);
    voice.render(left, right, 0, left.length);
    expect(crossings(Float64Array.from(left), 100, 1900) * 8000 / 1800).toBeCloseTo(200, -1);
  });

  it('renders a note-local exponential pitch drop', () => {
    const doc = createFixtureDoc({ sampleRate: 8000, bars: 1, sections: [], samples: [] });
    doc.instruments[0].params = { ...defaultParamsForEngine(engine), 'osc1.wave': 'sine' };
    doc.patterns[0].notes = [{ id: 'n1', pitch: 60, startBeat: 0, durBeats: 2, velocity: 1, pitchExpression: '12*exp(-14*t)' }];
    doc.clips = [{ ...doc.clips[0], lengthBeats: 4, loop: false }];
    const output = renderVoicesForSchedule(scheduleProject(doc), doc, factory, () => undefined).laneVoiceBuffers.lane1.left;
    const early = crossings(output, 0, 800);
    const late = crossings(output, 4000, 7200);
    expect(early * 10).toBeGreaterThan(late * 2.5 * 1.2);
    expect(late * 2.5).toBeCloseTo(261.6, -1);
  });

  it('lets chord voices follow different note-local glide targets', () => {
    const doc = createFixtureDoc({ sampleRate: 8000, bars: 1, sections: [], samples: [] });
    doc.instruments[0].params = { ...defaultParamsForEngine(engine), 'osc1.wave': 'sine' };
    doc.clips = [{ ...doc.clips[0], lengthBeats: 4, loop: false }];
    const notes = [
      { id: 'n1', pitch: 60, startBeat: 0, durBeats: 2, velocity: 1, pitchExpression: '7*smoothstep(0.5,0.8,phase)' },
      { id: 'n2', pitch: 67, startBeat: 0, durBeats: 2, velocity: 1, pitchExpression: '-5*smoothstep(0.5,0.8,phase)' },
    ];
    const isolated = notes.map(note => {
      doc.patterns[0].notes = [note];
      return renderVoicesForSchedule(scheduleProject(doc), doc, factory, () => undefined).laneVoiceBuffers.lane1.left;
    });
    expect(crossings(isolated[0], 6800, 7600) * 10).toBeCloseTo(392, -1);
    expect(crossings(isolated[1], 6800, 7600) * 10).toBeCloseTo(293.7, -1);
    doc.patterns[0].notes = notes;
    const chord = renderVoicesForSchedule(scheduleProject(doc), doc, factory, () => undefined).laneVoiceBuffers.lane1.left;
    for (let i = 0; i < 8000; i++) expect(chord[i]).toBe(isolated[0][i] + isolated[1][i]);
  });
});

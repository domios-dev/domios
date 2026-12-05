import { describe, expect, it } from 'vitest';
import { createFixtureDoc } from '../../arrange/test-helpers';
import { decodePngToRgba } from '../../analysis/core/png';
import { pitchTraces, renderPitchCurvesPng } from './curves';

describe('pitch curve plot', () => {
  it('plots separate voices with lane and note offsets and filters lanes', () => {
    const doc = createFixtureDoc({ sampleRate: 8000, bars: 2, sections: [] });
    doc.patterns[0].notes = [
      { id: 'n1', pitch: 60, startBeat: 0, durBeats: 2, velocity: 1, pitchExpression: '12*phase' },
      { id: 'n2', pitch: 67, startBeat: 0, durBeats: 2, velocity: 1, pitchExpression: '-7*phase' },
    ];
    doc.clips = [{ ...doc.clips[0], lengthBeats: 4, loop: false }];
    doc.automation = [{ target: 'lane1', param: 'pitch', points: [{ beat: 0, value: 2 }] }];
    const traces = pitchTraces(doc, 0, 4, 201, ['lane1']);
    expect(traces).toHaveLength(2);
    expect(traces[0].samples[0].value).toBe(62);
    expect(traces[1].samples[0].value).toBe(69);
    expect(traces[0].samples.at(-1)!.value).toBeGreaterThan(73);
    expect(traces[1].samples.at(-1)!.value).toBeLessThan(63);
    expect(pitchTraces(doc, 0, 4, 201, ['lane2'])).toEqual([]);
    const png = renderPitchCurvesPng(doc, 0, 4, 320, 180, ['lane1']);
    const image = decodePngToRgba(png);
    expect([image.width, image.height]).toEqual([320, 180]);
    expect(png).toEqual(renderPitchCurvesPng(doc, 0, 4, 320, 180, ['lane1']));
  });

  it('shows a lane sweep holding its endpoint without snapping back', () => {
    const doc = createFixtureDoc({ sampleRate: 8000, bars: 2, sections: [] });
    doc.patterns[0].notes = [{ id: 'n1', pitch: 60, startBeat: 0, durBeats: 8, velocity: 1 }];
    doc.clips = [{ ...doc.clips[0], lengthBeats: 8, loop: false }];
    doc.automation = [{ target: 'lane1', param: 'pitch', points: [{ beat: 0, value: 0 }, { beat: 4, value: 0, curve: 'expression', expression: '12*phase' }] }];
    const trace = pitchTraces(doc, 0, 8, 201, ['lane1'])[0];
    expect(trace.samples[100].value).toBe(72);
    expect(trace.samples[150].value).toBe(72);
    expect(trace.samples[99].value).toBeGreaterThan(71.8);
  });
});

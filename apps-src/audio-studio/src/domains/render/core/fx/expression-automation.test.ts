import { describe, expect, it } from 'vitest';
import { evalAutomationAtBeat, sampleAutomation } from './automation';
import { formatAutoLine, parseAutoPointToken } from '../../../arrange/core/units';

describe('expression automation', () => {
  it('uses absolute musical time and segment phase deterministically', () => {
    const points = [{ beat: 2, value: 0 }, { beat: 6, value: 0, curve: 'expression' as const, expression: 't + beat + bar + phase' }];
    const timing = { bpm: 120, beatsPerBar: 4 };
    const output = sampleAutomation(points, 2, 1, new Float64Array(4), undefined, timing);
    expect([...output]).toEqual([3.5, 5.5, 7.5, 9.5]);
    expect([...sampleAutomation(points, 2, 1, new Float64Array(4), undefined, timing)]).toEqual([...output]);
    points[1].expression = 'beat * 2';
    expect(evalAutomationAtBeat(points, 3, timing)).toBe(6);
  });
  it('preserves expression bytes in arrangement text', () => {
    const expression = '  sin(beat * 2) + 1  ';
    const text = formatAutoLine({ target: 'lane1', param: 'pan', points: [{ beat: 0, value: 0 }, { beat: 4, value: 0, curve: 'expression', expression }] }, [4, 4]);
    const token = text.split(' ').at(-1)!;
    const result = parseAutoPointToken(token, 'pan', [4, 4]);
    expect(result.ok && result.value.expression).toBe(expression);
  });

  it('holds an expression endpoint and uses it as the following segment anchor', () => {
    const points = [{ beat: 0, value: 0 }, { beat: 4, value: 0, curve: 'expression' as const, expression: '12*phase' }];
    expect(evalAutomationAtBeat(points, 3.999)).toBeCloseTo(12, 2);
    expect(evalAutomationAtBeat(points, 4)).toBe(12);
    expect(evalAutomationAtBeat(points, 5)).toBe(12);
    const continued = [...points, { beat: 8, value: 0, curve: 'lin' as const }];
    expect(evalAutomationAtBeat(continued, 4)).toBe(12);
    expect(evalAutomationAtBeat(continued, 4.001)).toBeCloseTo(12, 2);
    expect(evalAutomationAtBeat(continued, 6)).toBe(6);
  });

  it('expresses bar as a fractional bar position in different meters', () => {
    const points = [{ beat: 0, value: 0 }, { beat: 12, value: 0, curve: 'expression' as const, expression: 'bar' }];
    expect(evalAutomationAtBeat(points, 6, { bpm: 120, beatsPerBar: 4 })).toBe(1.5);
    expect(evalAutomationAtBeat(points, 6, { bpm: 120, beatsPerBar: 3 })).toBe(2);
  });
});

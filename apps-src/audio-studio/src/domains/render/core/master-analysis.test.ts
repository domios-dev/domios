import { describe, expect, it } from 'vitest';
import { analyzeMasterSections } from './master-analysis';

describe('master section analysis', () => {
  it('reports loudness, peak ratios, correlation and observed processor telemetry', () => {
    const sampleRate=48000, n=sampleRate*4;
    const left=Float32Array.from({length:n},(_,i)=>.5*Math.sin(2*Math.PI*100*i/sampleRate));
    const right=left.slice();
    const sections=[{ id:'sec1', name:'Drop', startBeat:0, endBeat:8 }];
    const report=analyzeMasterSections({sampleRate,channels:[left,right]},sections,120,[{ pumpDepth:.6,limiterAvgDb:1.2,limiterMaxDb:2.5 }]);
    expect(report).toHaveLength(1);
    expect(report[0].lufs).toBeGreaterThan(-20);
    expect(report[0].shortTermMaxLufs).not.toBeNull();
    expect(report[0].plrDb).toBeGreaterThan(0);
    expect(report[0].crestDb).toBeCloseTo(3.01,1);
    expect(report[0].lowCorrelation).toBeCloseTo(1,6);
    expect(report[0].pumpDepth).toBe(.6);
    expect(report[0].limiterAvgDb).toBe(1.2);
    expect(report[0].limiterMaxDb).toBe(2.5);
  });
  it('reports unavailable pump or limiter telemetry as null rather than a guessed value', () => {
    const report=analyzeMasterSections({sampleRate:48000,channels:[new Float32Array(48000),new Float32Array(48000)]},[{id:'s',name:'Silence',startBeat:0,endBeat:2}],120);
    expect(report[0].pumpDepth).toBeNull();
    expect(report[0].limiterAvgDb).toBeNull();
    expect(report[0].shortTermMaxLufs).toBeNull();
    expect(report[0].lowCorrelation).toBeNull();
  });
});

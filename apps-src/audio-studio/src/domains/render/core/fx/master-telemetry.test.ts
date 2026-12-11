import { describe, expect, it } from 'vitest';
import { makeTelemetrySeries, summarizeTelemetry } from './master-telemetry';
import { applyMasterPump } from './master-pump';
import { applyTruePeakLimiterStereo } from './limiter';

describe('master render telemetry', () => {
  it('captures exact pump depth while preserving output samples', () => {
    const key=new Float64Array(64).fill(1), source=new Float64Array(64).fill(.25);
    const left=new Float64Array(64).fill(1.25), right=left.slice();
    const series=makeTelemetrySeries(8000,[0,32,64]);
    applyMasterPump(left,right,{left:key,right:key},{left:source,right:source},
      {source:'lane1',depth:.75,attackMs:0,releaseMs:100},8000,120,0,undefined,series);
    expect(left[0]).toBe(.5);
    expect(summarizeTelemetry(series,[{start:0,end:64}])[0].pumpDepth).toBeCloseTo(.75,12);
  });

  it('captures exact limiter reduction without changing samples', () => {
    const left=Float64Array.from({length:5000},(_,i)=>Math.sin(i*.1)*1.5), right=left.slice();
    const before=left.slice(), plainL=left.slice(), plainR=right.slice();
    const series=makeTelemetrySeries(8000,[0,2500,5000]);
    applyTruePeakLimiterStereo(left,right,-6,8000,series.blocks);
    applyTruePeakLimiterStereo(plainL,plainR,-6,8000);
    expect(left).toEqual(plainL); expect(right).toEqual(plainR);
    let sum=0,count=0,max=0;
    for (let i=0;i<before.length;i++) {
      const pre=Math.abs(before[i]); if (pre<1e-8) continue;
      const db=Math.max(0,20*Math.log10(pre/Math.max(Math.abs(left[i]),1e-12)));
      sum+=db; count++; max=Math.max(max,db);
    }
    const result=summarizeTelemetry(series,[{start:0,end:5000}])[0];
    expect(result.limiterAvgDb).toBeCloseTo(sum/count,10);
    expect(result.limiterMaxDb).toBeCloseTo(max,10);
  });

  it('combines block sums and counts exactly for aligned windows', () => {
    const series=makeTelemetrySeries(8000,[0,4,8]);
    Object.assign(series.blocks[0],{pumpSum:1.5,pumpCount:2,limiterSum:12,limiterCount:2,limiterMax:7});
    Object.assign(series.blocks[1],{pumpSum:.5,pumpCount:1,limiterSum:2,limiterCount:1,limiterMax:2});
    expect(summarizeTelemetry(series,[{start:0,end:8}])).toEqual([{pumpDepth:2/3,limiterAvgDb:14/3,limiterMaxDb:7}]);
    expect(summarizeTelemetry(series,[{start:1,end:8}])).toEqual([{pumpDepth:null,limiterAvgDb:null,limiterMaxDb:null}]);
  });
});

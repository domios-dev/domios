export interface MasterTelemetryBlock {
  start: number; end: number;
  pumpSum: number; pumpCount: number;
  limiterSum: number; limiterCount: number; limiterMax: number;
}
export interface MasterTelemetrySeries { sampleRate: number; blocks: MasterTelemetryBlock[] }
export function makeTelemetrySeries(sampleRate:number, boundaries:number[]): MasterTelemetrySeries {
  return { sampleRate, blocks: boundaries.slice(0,-1).map((start,i) => ({
    start, end:boundaries[i+1], pumpSum:0, pumpCount:0, limiterSum:0, limiterCount:0, limiterMax:0,
  })) };
}
export interface FrameRange { start:number; end:number }
export interface TelemetrySummary { pumpDepth:number|null; limiterAvgDb:number|null; limiterMaxDb:number|null }
export function summarizeTelemetry(series:MasterTelemetrySeries, ranges:FrameRange[]): TelemetrySummary[] {
  return ranges.map(({start,end}) => {
    const blocks=series.blocks.filter(block=>block.start>=start && block.end<=end);
    if (!blocks.length || blocks[0].start!==start || blocks[blocks.length-1].end!==end)
      return {pumpDepth:null,limiterAvgDb:null,limiterMaxDb:null};
    const pumpCount=blocks.reduce((sum,b)=>sum+b.pumpCount,0);
    const limiterCount=blocks.reduce((sum,b)=>sum+b.limiterCount,0);
    return {
      pumpDepth:pumpCount ? blocks.reduce((sum,b)=>sum+b.pumpSum,0)/pumpCount : null,
      limiterAvgDb:limiterCount ? blocks.reduce((sum,b)=>sum+b.limiterSum,0)/limiterCount : 0,
      limiterMaxDb:blocks.reduce((max,b)=>Math.max(max,b.limiterMax),0),
    };
  });
}

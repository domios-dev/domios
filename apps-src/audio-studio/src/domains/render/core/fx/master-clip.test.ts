import { describe, expect, it } from 'vitest';
import { applyMasterClipStereo } from './master-clip';

function amplitude(x: Float64Array, hz: number): number {
  let re=0, im=0; const start=4096, n=24000;
  for(let i=0;i<n;i++) { const p=2*Math.PI*hz*(start+i)/48000; re+=x[start+i]*Math.cos(p); im-=x[start+i]*Math.sin(p); }
  return 2*Math.hypot(re,im)/n;
}
describe('oversampled master clipper', () => {
  it('compensates the oversampler impulse delay', () => {
    const left=new Float64Array(256); left[32]=.1; const right=left.slice();
    applyMasterClipStereo(left,right,{ceilingDb:0,knee:0},48000);
    let peak=0; for(let i=1;i<left.length;i++) if(Math.abs(left[i])>Math.abs(left[peak])) peak=i;
    expect(peak).toBe(32);
  });
  it.each([0, .5, 1])('suppresses aliased 10 kHz harmonics below -80 dB at knee %s', (knee) => {
    const left=Float64Array.from({length:32000},(_,i)=>1.4*Math.sin(2*Math.PI*10000*i/48000)),right=left.slice();
    applyMasterClipStereo(left,right,{ceilingDb:0,knee},48000);
    const fundamental=amplitude(left,10000);
    expect(20*Math.log10(amplitude(left,18000)/fundamental)).toBeLessThan(-80);
    expect(20*Math.log10(amplitude(left,2000)/fundamental)).toBeLessThan(-80);
    expect(left).toEqual(right);
  });
});

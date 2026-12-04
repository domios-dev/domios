import { describe, expect, it } from 'vitest';
import { applyAutomatedWidth } from './master-width-auto';

describe('automated master width', () => {
  it('moves from mono to stereo as the curve increases', () => {
    const l=Float64Array.from({length:48000},(_,i)=>Math.sin(i*.2));
    const r=Float64Array.from(l,x=>-x);
    applyAutomatedWidth(l,r,48000,i=>i<24000?0:1);
    expect(l[10000]).toBeCloseTo(r[10000],12);
    let sidePower=0; for(let i=30000;i<40000;i++) sidePower+=(l[i]-r[i])**2;
    expect(sidePower).toBeGreaterThan(10);
  });
});

import { describe, expect, it } from 'vitest';
import { createLrAllpass, createThreeBandSplitter, applyMultibandStereo } from './master-multiband';

describe('Linkwitz-Riley master crossover', () => {
  it('idle bands null against the matching cascaded LR all-pass reference within -90 dB', () => {
    const splitter = createThreeBandSplitter(48000, 200, 3000);
    const a = createLrAllpass(48000, 200), b = createLrAllpass(48000, 3000);
    let error = 0, power = 0;
    for (let i = 0; i < 48000; i++) {
      const x = .4 * Math.sin(i*.031) + .25 * Math.sin(i*.7);
      const bands = splitter(x, x), ref = b(a(x));
      const sum = bands[0] + bands[2] + bands[4];
      error += (sum-ref)*(sum-ref); power += ref*ref;
    }
    expect(10*Math.log10(error/power)).toBeLessThan(-90);
  });
  it('has a flat summed magnitude from 20 Hz to 20 kHz', () => {
    const splitter = createThreeBandSplitter(48000, 200, 3000);
    const impulse = new Float64Array(48000);
    for (let i=0;i<impulse.length;i++) { const b=splitter(i===0?1:0, i===0?1:0); impulse[i]=b[0]+b[2]+b[4]; }
    for (const hz of [20, 50, 200, 1000, 3000, 10000, 20000]) {
      let re=0, im=0;
      for (let i=0;i<impulse.length;i++) { const p=2*Math.PI*hz*i/48000; re+=impulse[i]*Math.cos(p); im-=impulse[i]*Math.sin(p); }
      expect(Math.abs(20*Math.log10(Math.hypot(re, im)))).toBeLessThan(.1);
    }
  });
  it('automates the low-band threshold without resetting compressor state', () => {
    const source=Float64Array.from({length:48000},(_,i)=>.8*Math.sin(2*Math.PI*80*i/48000));
    const fixed=source.slice(), fixedR=source.slice(), moving=source.slice(), movingR=source.slice();
    const band={thresholdDb:-12,ratio:4,attackMs:5,releaseMs:100};
    const cfg={lowHz:200,highHz:3000,low:band,mid:{...band,ratio:1},high:{...band,ratio:1}};
    applyMultibandStereo(fixed,fixedR,cfg,48000);
    applyMultibandStereo(moving,movingR,cfg,48000,i=>i<24000?-12:-30);
    expect(moving.slice(0,24000)).toEqual(fixed.slice(0,24000));
    let fixedPower=0,movingPower=0; for(let i=40000;i<48000;i++){fixedPower+=fixed[i]**2;movingPower+=moving[i]**2;}
    expect(movingPower).toBeLessThan(fixedPower*.2);
  });
  it('compresses an over-threshold low band', () => {
    const l=Float64Array.from({length:48000},(_,i)=>.8*Math.sin(2*Math.PI*80*i/48000)), r=l.slice();
    const band={thresholdDb:-24,ratio:4,attackMs:5,releaseMs:100};
    applyMultibandStereo(l,r,{lowHz:200,highHz:3000,low:band,mid:{...band,ratio:1},high:{...band,ratio:1}},48000);
    let sum=0; for(let i=40000;i<48000;i++) sum+=l[i]*l[i];
    expect(Math.sqrt(sum/8000)).toBeLessThan(.3);
  });
});

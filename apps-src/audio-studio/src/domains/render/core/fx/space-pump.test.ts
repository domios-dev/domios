import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { applyDelay, applyReverb, applyDuck, applyTape, applyWidth, seededNoise } from './space-pump';

describe('space and pump DSP', () => {
  it('has a deterministic decaying reverb tail', () => {
    const inputL = new Float64Array(48000*4), inputR=inputL.slice(); inputL[0] = 1; inputR[0]=1;
    const params={ decay: 1.2, predelayMs: 0, damp: 0.3, size: 0.8 };
    const a=applyReverb(inputL,inputR,48000,params), b=applyReverb(inputL,inputR,48000,params);
    const energy = (channels:Float64Array[],from: number, to: number) => channels.reduce((total,ch)=>{let sum=0;for(let i=from;i<to;i++)sum+=ch[i]*ch[i];return total+sum;},0);
    expect(energy([a.left,a.right],20000,30000)).toBeGreaterThan(energy([a.left,a.right],40000,48000));
    const points:Array<[number,number]>=[];
    for(let start=48000*.2;start<48000*2.8;start+=48000/5) points.push([start/48000,10*Math.log10(energy([a.left,a.right],start,start+48000/5)/(2*(48000/5)))]);
    const meanT=points.reduce((s,p)=>s+p[0],0)/points.length, meanDb=points.reduce((s,p)=>s+p[1],0)/points.length;
    let cov=0,variance=0;for(const [t,db] of points){cov+=(t-meanT)*(db-meanDb);variance+=(t-meanT)**2;}
    const measuredRt60=-60/(cov/variance);
    expect(Math.abs(measuredRt60-params.decay)/params.decay).toBeLessThan(0.2);
    expect(a.left.some((v,i)=>Math.abs(v-a.right[i])>1e-10)).toBe(true);
    const bytes=Buffer.concat([Buffer.from(a.left.buffer),Buffer.from(a.right.buffer)]), bytesB=Buffer.concat([Buffer.from(b.left.buffer),Buffer.from(b.right.buffer)]);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(createHash('sha256').update(bytesB).digest('hex'));
  });
  it('places a tempo echo at the exact requested frame', () => {
    const l = new Float64Array(24000), r = new Float64Array(24000); l[0] = 1;
    const out = applyDelay(l, r, 48000, 120, { division: '1/8', feedback: 0, toneHz: 12000, pingpong: true });
    const firstEcho=out.right.findIndex((sample)=>sample!==0);
    expect(out.right[12000]).toBeGreaterThan(0); expect(Math.abs(firstEcho-12000)).toBeLessThanOrEqual(1);
  });
  it('ducks with a smoothed attack and release, narrows stereo and keeps processing deterministic', () => {
    const target = new Float64Array(9600).fill(1), source = new Float64Array(9600); source.fill(1, 0, 4800);
    const ducked = applyDuck(target, source, 48000, 0.7, 100);
    // 2 ms one-pole attack at 48 kHz: the first sample is barely ducked (a raw transient
    // step never reaches the gain), the envelope settles near full duck, then releases.
    const a = Math.exp(-1 / 96);
    expect(ducked[0]).toBeCloseTo(1 - 0.7 * (1 - a), 5);
    expect(ducked[8]).toBeCloseTo(1 - 0.7 * (1 - a ** 9), 5);
    expect(ducked[480]).toBeCloseTo(1 - 0.7 * (1 - a ** 481), 5);
    expect(ducked[9599]).toBeGreaterThan(ducked[480]);
    const l = new Float64Array([1,1]), r = new Float64Array([-1,1]);
    const mono = applyWidth(l,r,0); expect(mono.left[0]).toBe(mono.right[0]);
    const lowL=new Float64Array(4800), lowR=new Float64Array(4800);
    for(let i=0;i<lowL.length;i++){lowL[i]=Math.sin(2*Math.PI*100*i/48000);lowR[i]=-lowL[i];}
    const widened=applyWidth(lowL,lowR,2,48000);
    expect(Math.abs(widened.left[1000]-widened.right[1000])).toBeLessThan(0.2);
    const tapeInputA=new Float64Array([-1,1]),tapeInputB=new Float64Array([-1,1]);
    expect(applyTape(tapeInputA,0.3,48000)).toEqual(applyTape(tapeInputB,0.3,48000));
    const noise=seededNoise(48000, 42); expect(noise).toEqual(seededNoise(48000, 42));
    const rms=Math.sqrt(noise.reduce((sum,x)=>sum+x*x,0)/noise.length);
    expect(20*Math.log10(rms)).toBeGreaterThan(-63); expect(20*Math.log10(rms)).toBeLessThan(-61);
  });
});

export interface MasterBand { thresholdDb: number; ratio: number; attackMs: number; releaseMs: number }
export interface MasterMultiband { lowHz: number; highHz: number; low: MasterBand; mid: MasterBand; high: MasterBand }

/** A fourth-order LR low/high pair from cascaded Butterworth biquads. */
function createPair(sampleRate: number, hz: number) {
  const w = 2 * Math.PI * Math.max(1, Math.min(hz, sampleRate * .49)) / sampleRate;
  const c = Math.cos(w), alpha = Math.sin(w) / Math.SQRT2, a0 = 1 + alpha;
  const a1 = -2*c/a0, a2 = (1-alpha)/a0;
  const lb0 = (1-c)*.5/a0, lb1 = (1-c)/a0;
  const hb0 = (1+c)*.5/a0, hb1 = -(1+c)/a0;
  const state = new Float64Array(8), out = new Float64Array(2);
  return (x: number): Float64Array => {
    let y = lb0*x + state[0]; state[0] = lb1*x - a1*y + state[1]; state[1] = lb0*x - a2*y;
    let z = lb0*y + state[2]; state[2] = lb1*y - a1*z + state[3]; state[3] = lb0*y - a2*z; out[0] = z;
    y = hb0*x + state[4]; state[4] = hb1*x - a1*y + state[5]; state[5] = hb0*x - a2*y;
    z = hb0*y + state[6]; state[6] = hb1*y - a1*z + state[7]; state[7] = hb0*y - a2*z; out[1] = z;
    return out;
  };
}

/** Reference LR all-pass, used when aligning another split's phase. */
export function createLrAllpass(sampleRate: number, hz: number): (sample: number) => number {
  const pair = createPair(sampleRate, hz);
  return x => { const y = pair(x); return y[0] + y[1]; };
}

/** Returns reused [lowL, lowR, midL, midR, highL, highR]. */
export function createThreeBandSplitter(sampleRate: number, lowHz: number, highHz: number): (l: number, r: number) => Float64Array {
  const lowL=createPair(sampleRate,lowHz), lowR=createPair(sampleRate,lowHz);
  const alignL=createLrAllpass(sampleRate,highHz), alignR=createLrAllpass(sampleRate,highHz);
  const highL=createPair(sampleRate,highHz), highR=createPair(sampleRate,highHz);
  const out=new Float64Array(6);
  return (l,r) => {
    const l1=lowL(l), r1=lowR(r);
    out[0]=alignL(l1[0]); out[1]=alignR(r1[0]);
    const l2=highL(l1[1]), r2=highR(r1[1]);
    out[2]=l2[0]; out[3]=r2[0]; out[4]=l2[1]; out[5]=r2[1];
    return out;
  };
}

/** Linked detectors and independent gain reduction for each band. */
export function applyMultibandStereo(left: Float64Array, right: Float64Array, params: MasterMultiband, sampleRate: number, lowThresholdAtFrame?: (frame: number) => number): void {
  if (!(sampleRate > 0)) return;
  const split=createThreeBandSplitter(sampleRate,params.lowHz,params.highHz);
  const bands=[params.low,params.mid,params.high];
  const powers=new Float64Array(3), reductions=new Float64Array(3);
  const gains=new Float64Array([1,1,1]), steps=new Float64Array(3);
  const rms=Math.exp(-1/(.01*sampleRate));
  // Ballistics are evaluated once per 32 frames; gains interpolate per sample.
  const attacks=bands.map(b=>Math.exp(-32/(Math.max(.1,b.attackMs)*.001*sampleRate)));
  const releases=bands.map(b=>Math.exp(-32/(Math.max(1,b.releaseMs)*.001*sampleRate)));
  let threshold=params.low.thresholdDb;
  for(let i=0;i<left.length;i++) {
    const update=(i&31)===0;
    if (lowThresholdAtFrame && update) threshold=lowThresholdAtFrame(i);
    const v=split(left[i],right[i]); let l=0,r=0;
    for(let b=0;b<3;b++) {
      const x=v[b*2], y=v[b*2+1], cfg=bands[b];
      powers[b]=rms*powers[b]+(1-rms)*.5*(x*x+y*y);
      if(update && cfg.ratio>1) {
        const level=powers[b]>1e-24?10*Math.log10(powers[b]):-240;
        const target=Math.max(0,level-(b===0?threshold:cfg.thresholdDb))*(1-1/cfg.ratio);
        const coeff=target>reductions[b]?attacks[b]:releases[b];
        reductions[b]=coeff*reductions[b]+(1-coeff)*target;
        steps[b]=(Math.exp(-reductions[b]*Math.LN10/20)-gains[b])/32;
      }
      l+=x*gains[b]; r+=y*gains[b]; gains[b]+=steps[b];
    }
    left[i]=l;right[i]=r;
  }
}

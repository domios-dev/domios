/** Stereo-linked parallel glue compression with 32-frame gain interpolation. */
export function applyParallelCompressionStereo(
  left: Float64Array, right: Float64Array,
  params: { thresholdDb: number; ratio: number; mix: number }, sampleRate: number,
): void {
  const mix=Math.max(0,Math.min(1,params.mix));
  if (mix===0 || params.ratio<=1 || !(sampleRate>0)) return;
  const rms=Math.exp(-1/(.015*sampleRate)), attack=Math.exp(-32/(.03*sampleRate)), release=Math.exp(-32/(.25*sampleRate));
  const slope=1-1/params.ratio;
  let power=0, reduction=0, gain=1, step=0;
  for(let i=0;i<left.length;i++) {
    const l=left[i],r=right[i];
    power=rms*power+(1-rms)*.5*(l*l+r*r);
    if((i&31)===0) {
      const level=power>1e-24?10*Math.log10(power):-240, x=level-params.thresholdDb;
      const target=x>=3?x*slope:x>-3?slope*(x+3)*(x+3)/12:0;
      const coeff=target>reduction?attack:release;
      reduction=coeff*reduction+(1-coeff)*target;
      step=(1-mix+mix*Math.exp(-reduction*Math.LN10/20)-gain)/32;
    }
    left[i]=l*gain;right[i]=r*gain;gain+=step;
  }
}

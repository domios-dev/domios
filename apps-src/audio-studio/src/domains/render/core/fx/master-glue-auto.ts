/** Glue compressor with sample-varying threshold and continuous detector state. */
export function applyAutomatedGlue(left: Float64Array, right: Float64Array, ratio: number, sampleRate: number, threshold: (frame: number) => number): void {
  if (!(ratio > 1) || !(sampleRate > 0)) return;
  const rms = Math.exp(-1 / (.015 * sampleRate));
  const attack = Math.exp(-1 / (.03 * sampleRate));
  const release = Math.exp(-1 / (.25 * sampleRate));
  const slope = 1 - 1 / ratio;
  let power = 0, reduction = 0, thr = threshold(0);
  for (let i = 0; i < left.length; i++) {
    if ((i & 31) === 0) thr = threshold(i);
    const l = left[i], r = right[i];
    power = rms * power + (1 - rms) * .5 * (l*l + r*r);
    const x = (power > 1e-24 ? Math.log(power) * 10 / Math.LN10 : -240) - thr;
    const target = x >= 3 ? x * slope : x > -3 ? slope * (x+3)*(x+3)/12 : 0;
    const coeff = target > reduction ? attack : release;
    reduction = coeff * reduction + (1-coeff) * target;
    if (reduction > 1e-12) {
      const g = Math.exp(-reduction * Math.LN10 / 20);
      left[i] = l*g; right[i] = r*g;
    }
  }
}

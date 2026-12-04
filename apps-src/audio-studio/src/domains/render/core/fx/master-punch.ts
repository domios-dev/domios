/** Linked stereo differential-envelope transient shaper. */
export function applyPunchStereo(
  left: Float64Array, right: Float64Array,
  params: { attack: number; sustain: number }, sampleRate: number, attackAtFrame?: (frame: number) => number,
): void {
  let attack = Math.max(-1, Math.min(1, params.attack));
  const sustain = Math.max(-1, Math.min(1, params.sustain));
  if ((!attackAtFrame && attack === 0 && sustain === 0) || !(sampleRate > 0)) return;
  const fastCoeff = Math.exp(-1 / (0.002 * sampleRate));
  const slowCoeff = Math.exp(-1 / (0.05 * sampleRate));
  let fast = 0, slow = 0;
  for (let i = 0; i < left.length; i++) {
    if (attackAtFrame && (i & 31) === 0) attack = Math.max(-1, Math.min(1, attackAtFrame(i)));
    const level = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    fast = Math.max(level, fastCoeff * fast);
    slow = slowCoeff * slow + (1 - slowCoeff) * level;
    const diff = (fast - slow) / Math.max(fast, slow, 1e-12);
    const gain = Math.max(0, 1 + attack * Math.max(0, diff) + sustain * Math.max(0, -diff));
    left[i] *= gain;
    right[i] *= gain;
  }
}

export interface LoudnessResult {
  loudnessLufs: number;
  peakDbfs: number;
}

/**
 * ITU-R BS.1770-4 / EBU R128 integrated loudness (LUFS) with two-stage
 * K-weighting and absolute (-70 LUFS) + relative (-10 LU) gating, plus
 * sample peak dBFS.
 *
 * Self-contained (no outer helper dependencies) so it can be executed verbatim
 * both directly and inside a `node:worker_threads` worker.
 */
export function measureLoudness(
  channels: ReadonlyArray<ArrayLike<number>>,
  sampleRate: number,
): LoudnessResult {
  const MIN_DB = -120;
  const numChannels = channels.length;
  const numFrames = numChannels > 0 ? channels[0].length : 0;

  if (numChannels === 0 || numFrames === 0 || sampleRate <= 0) {
    return { loudnessLufs: MIN_DB, peakDbfs: MIN_DB };
  }

  // 1. Sample peak across all channels
  let maxPeak = 0;
  for (let ch = 0; ch < numChannels; ch++) {
    const buf = channels[ch];
    for (let i = 0; i < numFrames; i++) {
      const a = Math.abs(buf[i]);
      if (a > maxPeak) maxPeak = a;
    }
  }
  const peakDbfsRaw = maxPeak > 0 ? 20 * Math.log10(maxPeak) : MIN_DB;
  const peakDbfs = Math.round(Math.max(MIN_DB, peakDbfsRaw) * 1000) / 1000;

  // 2. K-weighting biquad coefficients (BS.1770-4)
  let s1b0: number, s1b1: number, s1b2: number, s1a1: number, s1a2: number;
  let s2b0: number, s2b1: number, s2b2: number, s2a1: number, s2a2: number;

  if (sampleRate === 48000) {
    // Exact ITU-R BS.1770-4 Table 1 & Table 2 coefficients at 48 kHz
    s1b0 = 1.53512485958697;
    s1b1 = -2.69169618940638;
    s1b2 = 1.19839281085285;
    s1a1 = -1.69065929318241;
    s1a2 = 0.73248077421585;

    s2b0 = 1.0;
    s2b1 = -2.0;
    s2b2 = 1.0;
    s2a1 = -1.99004745483398;
    s2a2 = 0.99007225036621;
  } else {
    // Bilinear transform from the BS.1770-4 analog prototypes
    const db = 3.999843853973347;
    const f0Pre = 1681.974450955533;
    const qPre = 0.7071752369554196;
    const kPre = Math.tan((Math.PI * f0Pre) / sampleRate);
    const vh = Math.pow(10, db / 20);
    const vb = Math.pow(vh, 0.4996667741545416);
    const a0Pre = 1 + kPre / qPre + kPre * kPre;
    s1b0 = (vh + (vb * kPre) / qPre + kPre * kPre) / a0Pre;
    s1b1 = (2 * (kPre * kPre - vh)) / a0Pre;
    s1b2 = (vh - (vb * kPre) / qPre + kPre * kPre) / a0Pre;
    s1a1 = (2 * (kPre * kPre - 1)) / a0Pre;
    s1a2 = (1 - kPre / qPre + kPre * kPre) / a0Pre;

    const f0Rlb = 38.13547087602444;
    const qRlb = 0.5003270373238773;
    const kRlb = Math.tan((Math.PI * f0Rlb) / sampleRate);
    const a0Rlb = 1 + kRlb / qRlb + kRlb * kRlb;
    s2b0 = 1 / a0Rlb;
    s2b1 = -2 / a0Rlb;
    s2b2 = 1 / a0Rlb;
    s2a1 = (2 * (kRlb * kRlb - 1)) / a0Rlb;
    s2a2 = (1 - kRlb / qRlb + kRlb * kRlb) / a0Rlb;
  }

  // 3. Apply two-stage K-weighting filter per channel (Direct Form II Transposed)
  const filtered: Float64Array[] = new Array(numChannels);
  for (let ch = 0; ch < numChannels; ch++) {
    const src = channels[ch];
    const dst = new Float64Array(numFrames);
    let z1_1 = 0, z1_2 = 0;
    let z2_1 = 0, z2_2 = 0;
    for (let i = 0; i < numFrames; i++) {
      const x = Number.isFinite(src[i]) ? src[i] : 0;
      // Stage 1
      const y1 = s1b0 * x + z1_1;
      z1_1 = s1b1 * x - s1a1 * y1 + z1_2;
      z1_2 = s1b2 * x - s1a2 * y1;
      // Stage 2
      const y2 = s2b0 * y1 + z2_1;
      z2_1 = s2b1 * y1 - s2a1 * y2 + z2_2;
      z2_2 = s2b2 * y1 - s2a2 * y2;
      dst[i] = y2;
    }
    filtered[ch] = dst;
  }

  // Channel weights per BS.1770-4 (L, R, C = 1.0; Ls, Rs = 1.41)
  const weights: number[] = new Array(numChannels);
  for (let ch = 0; ch < numChannels; ch++) {
    weights[ch] = ch < 3 ? 1.0 : 1.41;
  }

  // 4. 400 ms gating blocks with 75% overlap (100 ms hop)
  const blockLen = Math.max(1, Math.round(0.4 * sampleRate));
  const hopLen = Math.max(1, Math.round(0.1 * sampleRate));

  const blockEnergies: number[] = [];

  if (numFrames < blockLen) {
    // Shorter than a single 400 ms block: compute energy over the available frames
    let sumWeighted = 0;
    for (let ch = 0; ch < numChannels; ch++) {
      const buf = filtered[ch];
      let sq = 0;
      for (let i = 0; i < numFrames; i++) {
        sq += buf[i] * buf[i];
      }
      sumWeighted += weights[ch] * (sq / numFrames);
    }
    if (sumWeighted > 0) {
      const l = -0.691 + 10 * Math.log10(sumWeighted);
      if (l > -70) {
        blockEnergies.push(sumWeighted);
      }
    }
  } else {
    for (let start = 0; start + blockLen <= numFrames; start += hopLen) {
      let sumWeighted = 0;
      for (let ch = 0; ch < numChannels; ch++) {
        const buf = filtered[ch];
        let sq = 0;
        const end = start + blockLen;
        for (let i = start; i < end; i++) {
          sq += buf[i] * buf[i];
        }
        sumWeighted += weights[ch] * (sq / blockLen);
      }
      if (sumWeighted > 0) {
        const l = -0.691 + 10 * Math.log10(sumWeighted);
        // Absolute gate: -70 LUFS
        if (l > -70) {
          blockEnergies.push(sumWeighted);
        }
      }
    }
  }

  if (blockEnergies.length === 0) {
    return { loudnessLufs: MIN_DB, peakDbfs };
  }

  // 5. Relative gate: -10 LU below ungated (above -70) mean
  let absSum = 0;
  for (let i = 0; i < blockEnergies.length; i++) {
    absSum += blockEnergies[i];
  }
  const absMean = absSum / blockEnergies.length;
  const relThresholdDb = -0.691 + 10 * Math.log10(absMean) - 10;

  let relSum = 0;
  let relCount = 0;
  for (let i = 0; i < blockEnergies.length; i++) {
    const e = blockEnergies[i];
    const l = -0.691 + 10 * Math.log10(e);
    if (l > relThresholdDb) {
      relSum += e;
      relCount++;
    }
  }

  if (relCount === 0) {
    return { loudnessLufs: MIN_DB, peakDbfs };
  }

  const integrated = -0.691 + 10 * Math.log10(relSum / relCount);
  const loudnessLufs = Math.round(Math.max(MIN_DB, integrated) * 1000) / 1000;
  return { loudnessLufs, peakDbfs };
}

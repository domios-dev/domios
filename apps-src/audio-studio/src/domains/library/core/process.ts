import type { Pcm } from '../../../shared/contract';

export interface ProcessOptions {
  crop?: { startSec: number; endSec: number };
  trimSilenceDb?: number;
  reverse?: boolean;
  pitchSemitones?: number;
  stretchRatio?: number;
  gainDb?: number;
  normalizeDbfs?: number;
  fadeInMs?: number;
  fadeOutMs?: number;
  mono?: boolean;
}

export interface ProcessOpRecord {
  op: string;
  [param: string]: unknown;
}

export interface ProcessResult {
  pcm: Pcm;
  ops: ProcessOpRecord[];
}

export const SINC_HALF_WIDTH = 32; // 64-tap windowed sinc kernel (>= 32 taps)

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function dbToGain(db: number): number {
  return Math.pow(10, db / 20);
}

/**
 * Parse a seconds range string like "0.5..1.25" or "0.5s..1.25s".
 */
export function parseSecRange(raw: string): { startSec: number; endSec: number } {
  const trimmed = raw.trim();
  const m = /^([0-9]+(?:\.[0-9]+)?)s?\.\.([0-9]+(?:\.[0-9]+)?)s?$/.exec(trimmed);
  if (!m) {
    throw new Error(`Invalid time range "${raw}"; expected <start>..<end> in seconds (e.g. 0.25..1.5).`);
  }
  const startSec = Number(m[1]);
  const endSec = Number(m[2]);
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) {
    throw new Error(`Invalid time range "${raw}"; start must be >= 0 and end must be > start.`);
  }
  return { startSec, endSec };
}

/**
 * Parse a 1-based bar range string ("1..2" -> bar 1 = [0, beatsPerBar) beats; single "3" -> bar 3 = [2*bpb, 3*bpb))
 * and convert to seconds using project BPM and time signature numerator.
 */
export function parseBarsRangeToSec(
  raw: string,
  beatsPerBar: number,
  bpm: number,
): { startBar: number; endBar: number; startBeat: number; endBeat: number; startSec: number; endSec: number } {
  const trimmed = raw.trim();
  let startBar: number;
  let endBar: number;

  const rangeMatch = /^(\d+)\.\.(\d+)$/.exec(trimmed);
  if (rangeMatch) {
    startBar = Number(rangeMatch[1]);
    endBar = Number(rangeMatch[2]);
    if (!Number.isInteger(startBar) || !Number.isInteger(endBar) || startBar < 1 || endBar <= startBar) {
      throw new Error(`Invalid bar range "${raw}"; expected <a>..<b> with 1 <= a < b.`);
    }
  } else {
    const singleMatch = /^(\d+)$/.exec(trimmed);
    if (!singleMatch) {
      throw new Error(`Invalid bar range "${raw}"; expected <a>..<b> (e.g. 1..2).`);
    }
    startBar = Number(singleMatch[1]);
    if (!Number.isInteger(startBar) || startBar < 1) {
      throw new Error(`Invalid bar "${raw}"; expected a positive integer.`);
    }
    endBar = startBar + 1;
  }

  const bpb = beatsPerBar > 0 ? beatsPerBar : 4;
  const safeBpm = bpm > 0 ? bpm : 120;
  const startBeat = (startBar - 1) * bpb;
  const endBeat = (endBar - 1) * bpb;
  const secPerBeat = 60 / safeBpm;
  return {
    startBar,
    endBar,
    startBeat,
    endBeat,
    startSec: startBeat * secPerBeat,
    endSec: endBeat * secPerBeat,
  };
}

/**
 * Crop PCM to [startSec, endSec].
 */
export function cropPcm(pcm: Pcm, startSec: number, endSec: number): Pcm {
  const frameCount = pcm.channels[0]?.length ?? 0;
  const durationSec = pcm.sampleRate > 0 ? frameCount / pcm.sampleRate : 0;
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) {
    throw new Error(`Invalid crop range ${startSec}..${endSec}s; start must be >= 0 and end > start.`);
  }
  if (startSec >= durationSec) {
    throw new Error(`Crop start ${startSec.toFixed(3)}s is past sample end ${durationSec.toFixed(3)}s.`);
  }
  const startFrame = clamp(Math.round(startSec * pcm.sampleRate), 0, Math.max(0, frameCount - 1));
  const endFrame = clamp(Math.round(endSec * pcm.sampleRate), startFrame + 1, frameCount);
  return {
    sampleRate: pcm.sampleRate,
    channels: pcm.channels.map((ch) => ch.slice(startFrame, endFrame)),
  };
}

/**
 * Trim leading and trailing frames below thresholdDbfs across all channels.
 */
export function trimSilencePcm(pcm: Pcm, thresholdDbfs: number): Pcm {
  const frameCount = pcm.channels[0]?.length ?? 0;
  if (frameCount === 0) return { sampleRate: pcm.sampleRate, channels: pcm.channels.map((c) => new Float32Array(c)) };

  const threshold = dbToGain(thresholdDbfs);
  const numCh = pcm.channels.length;

  let first = -1;
  for (let i = 0; i < frameCount; i++) {
    let peak = 0;
    for (let ch = 0; ch < numCh; ch++) {
      const a = Math.abs(pcm.channels[ch][i]);
      if (a > peak) peak = a;
    }
    if (peak >= threshold) {
      first = i;
      break;
    }
  }

  if (first === -1) {
    // Entire signal is below threshold: return 1 silent frame so resulting sample is valid
    return {
      sampleRate: pcm.sampleRate,
      channels: pcm.channels.map(() => new Float32Array(1)),
    };
  }

  let last = first;
  for (let i = frameCount - 1; i >= first; i--) {
    let peak = 0;
    for (let ch = 0; ch < numCh; ch++) {
      const a = Math.abs(pcm.channels[ch][i]);
      if (a > peak) peak = a;
    }
    if (peak >= threshold) {
      last = i;
      break;
    }
  }

  return {
    sampleRate: pcm.sampleRate,
    channels: pcm.channels.map((ch) => ch.slice(first, last + 1)),
  };
}

/**
 * Reverse PCM in time.
 */
export function reversePcm(pcm: Pcm): Pcm {
  return {
    sampleRate: pcm.sampleRate,
    channels: pcm.channels.map((ch) => {
      const n = ch.length;
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        out[i] = ch[n - 1 - i];
      }
      return out;
    }),
  };
}

/**
 * 4-term Blackman-Harris window for x in [-1, 1] (stopband attenuation > 92 dB).
 */
function blackmanHarris(u: number): number {
  const x = (u + 1) * 0.5; // [0, 1]
  if (x <= 0 || x >= 1) return 0;
  const t = 2 * Math.PI * x;
  return 0.35875 - 0.48829 * Math.cos(t) + 0.14128 * Math.cos(2 * t) - 0.01168 * Math.cos(3 * t);
}

function sinc(x: number): number {
  if (Math.abs(x) < 1e-12) return 1;
  const px = Math.PI * x;
  return Math.sin(px) / px;
}

/**
 * Band-limited resampling for pitch shift (windowed sinc, 64 taps = half-width 32).
 * Positive semitones shift pitch up (rate ratio > 1, anti-aliasing cutoff scaled by 1/ratio).
 * Deterministic and phase-coherent across channels.
 */
export function resamplePitchPcm(pcm: Pcm, semitones: number, halfWidth = SINC_HALF_WIDTH): Pcm {
  if (Math.abs(semitones) < 1e-9) {
    return {
      sampleRate: pcm.sampleRate,
      channels: pcm.channels.map((ch) => new Float32Array(ch)),
    };
  }

  const inLen = pcm.channels[0]?.length ?? 0;
  if (inLen === 0) {
    return { sampleRate: pcm.sampleRate, channels: pcm.channels.map(() => new Float32Array(0)) };
  }

  const ratio = Math.pow(2, semitones / 12);
  const outLen = Math.max(1, Math.round(inLen / ratio));
  // When upshifting pitch (downsampling time), scale low-pass cutoff below Nyquist / ratio to prevent aliasing
  const cutoff = ratio > 1 ? 0.96 / ratio : 0.98;
  // Scale kernel support in input samples when cutoff < 1 so filter keeps full >= 64-tap transition steepness
  const support = Math.max(halfWidth, Math.ceil(halfWidth / cutoff));

  const numCh = pcm.channels.length;
  const outChannels = pcm.channels.map(() => new Float32Array(outLen));
  const weights = new Float64Array(support * 2 + 2);

  for (let n = 0; n < outLen; n++) {
    const srcPos = n * ratio;
    const center = Math.floor(srcPos);
    const kStart = Math.max(0, center - support + 1);
    const kEnd = Math.min(inLen - 1, center + support);
    const count = kEnd - kStart + 1;

    let wSum = 0;
    for (let idx = 0; idx < count; idx++) {
      const k = kStart + idx;
      const dx = srcPos - k;
      const u = dx / support;
      if (u <= -1 || u >= 1) {
        weights[idx] = 0;
      } else {
        const w = cutoff * sinc(cutoff * dx) * blackmanHarris(u);
        weights[idx] = w;
        wSum += w;
      }
    }

    const invSum = Math.abs(wSum) > 1e-12 ? 1 / wSum : 1;
    for (let ch = 0; ch < numCh; ch++) {
      const src = pcm.channels[ch];
      let acc = 0;
      for (let idx = 0; idx < count; idx++) {
        acc += src[kStart + idx] * weights[idx];
      }
      outChannels[ch][n] = acc * invSum;
    }
  }

  return {
    sampleRate: pcm.sampleRate,
    channels: outChannels,
  };
}

/**
 * Deterministic WSOLA (Waveform Similarity Overlap-Add) time-stretch without pitch change.
 * ratio > 1 lengthens duration; ratio < 1 shortens duration.
 * Uses phase-coherent mono correlation so stereo channels remain locked in phase.
 */
export function wsolaStretchPcm(pcm: Pcm, ratio: number): Pcm {
  if (!Number.isFinite(ratio) || ratio <= 0) {
    throw new Error(`Invalid stretch ratio ${ratio}; must be a positive number.`);
  }
  if (Math.abs(ratio - 1) < 1e-6) {
    return {
      sampleRate: pcm.sampleRate,
      channels: pcm.channels.map((ch) => new Float32Array(ch)),
    };
  }

  const inLen = pcm.channels[0]?.length ?? 0;
  if (inLen === 0) {
    return { sampleRate: pcm.sampleRate, channels: pcm.channels.map(() => new Float32Array(0)) };
  }

  const outLen = Math.max(1, Math.round(inLen * ratio));
  const numCh = pcm.channels.length;

  // Choose an even Hann window ~40 ms (covers >= 2 periods down to 50 Hz), clamped to input size
  let winLen = Math.round(pcm.sampleRate * 0.04);
  if (winLen > inLen) winLen = inLen;
  if (winLen < 32) winLen = Math.min(inLen, 32);
  winLen = winLen - (winLen % 2);
  if (winLen < 4 || inLen < 8) {
    // Degenerate ultra-short signal fallback: nearest-copy to target length
    return {
      sampleRate: pcm.sampleRate,
      channels: pcm.channels.map((ch) => {
        const out = new Float32Array(outLen);
        for (let i = 0; i < outLen; i++) {
          out[i] = ch[Math.min(inLen - 1, Math.floor(i / ratio))];
        }
        return out;
      }),
    };
  }

  const hopSyn = winLen >>> 1; // 50% overlap -> exact Hann COLA
  const deltaMax = Math.min(hopSyn, Math.max(1, Math.floor((inLen - winLen) / 2)));

  // Mono downmix for correlation search
  const mono = new Float32Array(inLen);
  if (numCh === 1) {
    mono.set(pcm.channels[0]);
  } else {
    const invCh = 1 / numCh;
    for (let i = 0; i < inLen; i++) {
      let s = 0;
      for (let ch = 0; ch < numCh; ch++) s += pcm.channels[ch][i];
      mono[i] = s * invCh;
    }
  }

  // Periodic Hann window (exact COLA at 50% overlap)
  const hann = new Float64Array(winLen);
  for (let i = 0; i < winLen; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / winLen));
  }

  const bufLen = outLen + winLen;
  const accChannels = pcm.channels.map(() => new Float64Array(bufLen));
  const winSum = new Float64Array(bufLen);

  const maxStart = Math.max(0, inLen - winLen);
  const corrLen = hopSyn; // overlap region length
  const coarseStep = corrLen >= 128 ? 4 : 1;

  const evalNcc = (refStart: number, candStart: number, stride: number): number => {
    let dot = 0;
    let eRef = 0;
    let eCand = 0;
    for (let i = 0; i < corrLen; i += stride) {
      const r = mono[refStart + i];
      const c = mono[candStart + i];
      dot += r * c;
      eRef += r * r;
      eCand += c * c;
    }
    const denom = Math.sqrt(eRef * eCand);
    if (denom < 1e-12) return 0;
    return dot / denom;
  };

  let prevActualPos = 0;
  let frameIndex = 0;

  for (let outPos = 0; outPos < outLen; outPos += hopSyn) {
    const nominalPos = clamp(Math.round(outPos / ratio), 0, maxStart);
    let actualPos = nominalPos;

    if (frameIndex > 0 && deltaMax > 0) {
      const naturalPos = prevActualPos + hopSyn;
      if (naturalPos + corrLen <= inLen) {
        // Check if reference has measurable energy
        let refEnergy = 0;
        for (let i = 0; i < corrLen; i += coarseStep) {
          const v = mono[naturalPos + i];
          refEnergy += v * v;
        }
        if (refEnergy > 1e-10) {
          const searchLo = clamp(nominalPos - deltaMax, 0, maxStart);
          const searchHi = clamp(nominalPos + deltaMax, 0, maxStart);

          if (coarseStep === 1) {
            let bestPos = nominalPos;
            let bestScore = -2;
            for (let p = searchLo; p <= searchHi; p++) {
              const score = evalNcc(naturalPos, p, 1);
              if (score > bestScore) {
                bestScore = score;
                bestPos = p;
              }
            }
            actualPos = bestPos;
          } else {
            // Coarse pass (keep top 2 distinct peaks to avoid local aliasing)
            let top1Pos = nominalPos;
            let top1Score = -2;
            let top2Pos = nominalPos;
            let top2Score = -2;
            for (let p = searchLo; p <= searchHi; p += coarseStep) {
              const score = evalNcc(naturalPos, p, coarseStep);
              if (score > top1Score) {
                if (Math.abs(p - top1Pos) > coarseStep * 2) {
                  top2Score = top1Score;
                  top2Pos = top1Pos;
                }
                top1Score = score;
                top1Pos = p;
              } else if (score > top2Score && Math.abs(p - top1Pos) > coarseStep * 2) {
                top2Score = score;
                top2Pos = p;
              }
            }

            // Fine pass around top 2 candidates
            let bestPos = top1Pos;
            let bestScore = -2;
            const centers = top2Score > -2 ? [top1Pos, top2Pos] : [top1Pos];
            for (const cPos of centers) {
              const fineLo = Math.max(searchLo, cPos - coarseStep);
              const fineHi = Math.min(searchHi, cPos + coarseStep);
              for (let p = fineLo; p <= fineHi; p++) {
                const score = evalNcc(naturalPos, p, 1);
                if (score > bestScore) {
                  bestScore = score;
                  bestPos = p;
                }
              }
            }
            actualPos = bestPos;
          }
        }
      }
    }

    // Overlap-add all channels with Hann window
    for (let ch = 0; ch < numCh; ch++) {
      const src = pcm.channels[ch];
      const dst = accChannels[ch];
      for (let i = 0; i < winLen; i++) {
        dst[outPos + i] += src[actualPos + i] * hann[i];
      }
    }
    for (let i = 0; i < winLen; i++) {
      winSum[outPos + i] += hann[i];
    }

    prevActualPos = actualPos;
    frameIndex += 1;
  }

  // Normalize by window sum and slice to exact target length
  const outChannels = accChannels.map((acc) => {
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const ws = winSum[i];
      out[i] = ws > 1e-6 ? acc[i] / ws : acc[i];
    }
    return out;
  });

  return {
    sampleRate: pcm.sampleRate,
    channels: outChannels,
  };
}

/**
 * Apply linear gain in dB to all channels.
 */
export function applyGainPcm(pcm: Pcm, gainDb: number): Pcm {
  const g = dbToGain(gainDb);
  return {
    sampleRate: pcm.sampleRate,
    channels: pcm.channels.map((ch) => {
      const out = new Float32Array(ch.length);
      for (let i = 0; i < ch.length; i++) {
        out[i] = ch[i] * g;
      }
      return out;
    }),
  };
}

/**
 * Normalize peak amplitude across all channels to targetDbfs.
 */
export function normalizePcm(pcm: Pcm, targetDbfs: number): Pcm {
  let peak = 0;
  for (const ch of pcm.channels) {
    for (let i = 0; i < ch.length; i++) {
      const a = Math.abs(ch[i]);
      if (a > peak) peak = a;
    }
  }
  if (peak <= 1e-12) {
    return { sampleRate: pcm.sampleRate, channels: pcm.channels.map((c) => new Float32Array(c)) };
  }
  const targetAmp = dbToGain(targetDbfs);
  const scale = targetAmp / peak;
  return {
    sampleRate: pcm.sampleRate,
    channels: pcm.channels.map((ch) => {
      const out = new Float32Array(ch.length);
      for (let i = 0; i < ch.length; i++) {
        out[i] = ch[i] * scale;
      }
      return out;
    }),
  };
}

/**
 * Apply smooth raised-cosine fade-in and/or fade-out in milliseconds.
 */
export function applyFadesPcm(pcm: Pcm, fadeInMs?: number, fadeOutMs?: number): Pcm {
  const frameCount = pcm.channels[0]?.length ?? 0;
  const inFrames = fadeInMs && fadeInMs > 0 ? Math.min(frameCount, Math.round((fadeInMs / 1000) * pcm.sampleRate)) : 0;
  const outFrames = fadeOutMs && fadeOutMs > 0 ? Math.min(frameCount, Math.round((fadeOutMs / 1000) * pcm.sampleRate)) : 0;

  return {
    sampleRate: pcm.sampleRate,
    channels: pcm.channels.map((ch) => {
      const out = new Float32Array(ch);
      if (inFrames > 0) {
        for (let i = 0; i < inFrames; i++) {
          const w = 0.5 * (1 - Math.cos((Math.PI * i) / inFrames));
          out[i] *= w;
        }
      }
      if (outFrames > 0) {
        const start = frameCount - outFrames;
        for (let i = 0; i < outFrames; i++) {
          const w = 0.5 * (1 + Math.cos((Math.PI * (i + 1)) / outFrames));
          out[start + i] *= w;
        }
      }
      return out;
    }),
  };
}

/**
 * Downmix multi-channel PCM to mono by equal-weight averaging.
 */
export function toMonoPcm(pcm: Pcm): Pcm {
  const numCh = pcm.channels.length;
  if (numCh <= 1) {
    return { sampleRate: pcm.sampleRate, channels: pcm.channels.map((c) => new Float32Array(c)) };
  }
  const frameCount = pcm.channels[0].length;
  const out = new Float32Array(frameCount);
  const inv = 1 / numCh;
  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    for (let ch = 0; ch < numCh; ch++) {
      sum += pcm.channels[ch][i];
    }
    out[i] = sum * inv;
  }
  return { sampleRate: pcm.sampleRate, channels: [out] };
}

/**
 * Deterministic sample processing chain in FIXED order (CONTRACT §15.1):
 * crop -> trim-silence -> reverse -> pitch -> stretch -> gain -> normalize -> fades -> mono.
 */
export function processPcm(input: Pcm, opts: ProcessOptions): ProcessResult {
  let cur: Pcm = {
    sampleRate: input.sampleRate,
    channels: input.channels.map((c) => new Float32Array(c)),
  };
  const ops: ProcessOpRecord[] = [];

  // 1. crop
  if (opts.crop !== undefined) {
    cur = cropPcm(cur, opts.crop.startSec, opts.crop.endSec);
    ops.push({ op: 'crop', startSec: opts.crop.startSec, endSec: opts.crop.endSec });
  }

  // 2. trim-silence
  if (opts.trimSilenceDb !== undefined) {
    if (!Number.isFinite(opts.trimSilenceDb) || opts.trimSilenceDb > 0 || opts.trimSilenceDb < -120) {
      throw new Error(`Invalid trim-silence threshold ${opts.trimSilenceDb} dBFS (expected -120..0).`);
    }
    cur = trimSilencePcm(cur, opts.trimSilenceDb);
    ops.push({ op: 'trim-silence', thresholdDbfs: opts.trimSilenceDb });
  }

  // 3. reverse
  if (opts.reverse) {
    cur = reversePcm(cur);
    ops.push({ op: 'reverse' });
  }

  // 4. pitch (band-limited windowed-sinc resampling)
  if (opts.pitchSemitones !== undefined && opts.pitchSemitones !== 0) {
    if (!Number.isFinite(opts.pitchSemitones) || opts.pitchSemitones < -48 || opts.pitchSemitones > 48) {
      throw new Error(`Invalid pitch shift ${opts.pitchSemitones} st (expected -48..+48).`);
    }
    cur = resamplePitchPcm(cur, opts.pitchSemitones);
    ops.push({ op: 'pitch', semitones: opts.pitchSemitones });
  }

  // 5. stretch (WSOLA, pitch-preserving)
  if (opts.stretchRatio !== undefined && opts.stretchRatio !== 1) {
    if (!Number.isFinite(opts.stretchRatio) || opts.stretchRatio < 0.25 || opts.stretchRatio > 4) {
      throw new Error(`Invalid stretch ratio ${opts.stretchRatio} (expected 0.25..4).`);
    }
    cur = wsolaStretchPcm(cur, opts.stretchRatio);
    ops.push({ op: 'stretch', ratio: opts.stretchRatio });
  }

  // 6. gain / normalize
  if (opts.gainDb !== undefined && opts.gainDb !== 0) {
    if (!Number.isFinite(opts.gainDb) || opts.gainDb < -60 || opts.gainDb > 36) {
      throw new Error(`Invalid gain ${opts.gainDb} dB (expected -60..+36).`);
    }
    cur = applyGainPcm(cur, opts.gainDb);
    ops.push({ op: 'gain', db: opts.gainDb });
  }
  if (opts.normalizeDbfs !== undefined) {
    if (!Number.isFinite(opts.normalizeDbfs) || opts.normalizeDbfs > 0 || opts.normalizeDbfs < -60) {
      throw new Error(`Invalid normalize target ${opts.normalizeDbfs} dBFS (expected -60..0).`);
    }
    cur = normalizePcm(cur, opts.normalizeDbfs);
    ops.push({ op: 'normalize', targetDbfs: opts.normalizeDbfs });
  }

  // 7. fades
  if ((opts.fadeInMs !== undefined && opts.fadeInMs > 0) || (opts.fadeOutMs !== undefined && opts.fadeOutMs > 0)) {
    if (opts.fadeInMs !== undefined && (!Number.isFinite(opts.fadeInMs) || opts.fadeInMs < 0)) {
      throw new Error(`Invalid fade-in ${opts.fadeInMs} ms (expected >= 0).`);
    }
    if (opts.fadeOutMs !== undefined && (!Number.isFinite(opts.fadeOutMs) || opts.fadeOutMs < 0)) {
      throw new Error(`Invalid fade-out ${opts.fadeOutMs} ms (expected >= 0).`);
    }
    cur = applyFadesPcm(cur, opts.fadeInMs, opts.fadeOutMs);
    if (opts.fadeInMs && opts.fadeInMs > 0) {
      ops.push({ op: 'fade-in', ms: opts.fadeInMs });
    }
    if (opts.fadeOutMs && opts.fadeOutMs > 0) {
      ops.push({ op: 'fade-out', ms: opts.fadeOutMs });
    }
  }

  // 8. mono
  if (opts.mono) {
    cur = toMonoPcm(cur);
    ops.push({ op: 'mono' });
  }

  // Final safety clamp to [-1, 1]
  for (const ch of cur.channels) {
    for (let i = 0; i < ch.length; i++) {
      const v = ch[i];
      if (!Number.isFinite(v)) ch[i] = 0;
      else if (v > 1) ch[i] = 1;
      else if (v < -1) ch[i] = -1;
    }
  }

  return { pcm: cur, ops };
}

import type { Pcm } from '../../shared/contract';

/**
 * Deterministic xorshift32 PRNG (ADR-001 D3 — never Math.random).
 */
export function makePrng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    // Uniform in [-1, 1]
    return ((s >>> 0) / 0xffffffff) * 2 - 1;
  };
}

/**
 * Synthetic tone 220 Hz with partials 1:1, 2:0.5, 3:0.25 (t60 = 2s, 1s, 0.5s) + 5% white noise energy.
 * Returns PCM + exact ground-truth values.
 */
export function make220HzFixture(sampleRate = 48000, durationSec = 2.0): {
  pcm: Pcm;
  truth: {
    f0Hz: number;
    partials: Array<{ ratio: number; amp: number; levelDb: number; t60Sec: number }>;
    noiseEnergyRatio: number;
  };
} {
  const n = Math.round(sampleRate * durationSec);
  const tone = new Float32Array(n);
  const partials = [
    { ratio: 1, amp: 1.0, levelDb: 0, t60Sec: 2.0 },
    { ratio: 2, amp: 0.5, levelDb: 20 * Math.log10(0.5), t60Sec: 1.0 },
    { ratio: 3, amp: 0.25, levelDb: 20 * Math.log10(0.25), t60Sec: 0.5 },
  ];

  const f0 = 220;
  const ln1000 = Math.log(1000); // 10^(-3 * t / t60) = exp(-ln(1000) * t / t60)
  let toneEnergy = 0;

  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    let v = 0;
    for (const p of partials) {
      const env = Math.exp((-ln1000 * t) / p.t60Sec);
      v += p.amp * env * Math.sin(2 * Math.PI * f0 * p.ratio * t);
    }
    tone[i] = v;
    toneEnergy += v * v;
  }

  // Generate white noise calibrated to exactly 5% of total signal energy (E_noise / (E_tone + E_noise) = 0.05)
  const rng = makePrng(0x220a1b2c);
  const rawNoise = new Float32Array(n);
  let rawNoiseEnergy = 0;
  for (let i = 0; i < n; i++) {
    const r = rng();
    rawNoise[i] = r;
    rawNoiseEnergy += r * r;
  }

  const targetNoiseRatio = 0.05;
  const targetNoiseEnergy = (targetNoiseRatio / (1 - targetNoiseRatio)) * toneEnergy;
  const noiseScale = Math.sqrt(targetNoiseEnergy / rawNoiseEnergy);

  const mixed = new Float32Array(n);
  let peak = 0;
  let actualNoiseEnergy = 0;
  for (let i = 0; i < n; i++) {
    const ns = rawNoise[i] * noiseScale;
    actualNoiseEnergy += ns * ns;
    const m = tone[i] + ns;
    mixed[i] = m;
    if (Math.abs(m) > peak) peak = Math.abs(m);
  }

  // Normalize peak to -1 dBFS (0.89125) so waveform never clips
  const norm = peak > 0 ? 0.89125 / peak : 1;
  for (let i = 0; i < n; i++) {
    mixed[i] *= norm;
  }

  return {
    pcm: { sampleRate, channels: [mixed] },
    truth: {
      f0Hz: f0,
      partials,
      noiseEnergyRatio: actualNoiseEnergy / (toneEnergy + actualNoiseEnergy),
    },
  };
}

/**
 * Inharmonic bell fixture (ratios 1, 2.76, 5.40).
 */
export function makeBellFixture(sampleRate = 48000, durationSec = 1.8): {
  pcm: Pcm;
  truth: { baseHz: number; ratios: number[] };
} {
  const n = Math.round(sampleRate * durationSec);
  const out = new Float32Array(n);
  const baseHz = 330;
  const spec = [
    { ratio: 1.0, amp: 1.0, t60: 1.8 },
    { ratio: 2.76, amp: 0.55, t60: 1.1 },
    { ratio: 5.4, amp: 0.3, t60: 0.65 },
  ];
  const ln1000 = Math.log(1000);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    let v = 0;
    for (const s of spec) {
      v += s.amp * Math.exp((-ln1000 * t) / s.t60) * Math.sin(2 * Math.PI * baseHz * s.ratio * t);
    }
    out[i] = v;
    if (Math.abs(v) > peak) peak = Math.abs(v);
  }
  const norm = peak > 0 ? 0.9 / peak : 1;
  for (let i = 0; i < n; i++) out[i] *= norm;

  return {
    pcm: { sampleRate, channels: [out] },
    truth: { baseHz, ratios: [1.0, 2.76, 5.4] },
  };
}

/**
 * Click loop at 120 bpm: 8 crisp percussive clicks, 0.5 s apart.
 */
export function makeClickLoopFixture(sampleRate = 48000): {
  pcm: Pcm;
  truth: { onsetsSec: number[]; bpm: number };
} {
  const durationSec = 4.2;
  const n = Math.round(sampleRate * durationSec);
  const out = new Float32Array(n);
  const onsetsSec = [0.1, 0.6, 1.1, 1.6, 2.1, 2.6, 3.1, 3.6];
  const rng = makePrng(0x120b0001);
  const clickLen = Math.round(sampleRate * 0.015); // 15 ms sharp click

  for (const onset of onsetsSec) {
    const startIdx = Math.round(onset * sampleRate);
    for (let j = 0; j < clickLen && startIdx + j < n; j++) {
      const t = j / sampleRate;
      const env = Math.exp(-t / 0.0025);
      // Broadband impulse + high click transient
      out[startIdx + j] += 0.85 * env * (0.6 * rng() + 0.4 * Math.sin(2 * Math.PI * 2400 * t));
    }
  }

  return {
    pcm: { sampleRate, channels: [out] },
    truth: { onsetsSec, bpm: 120 },
  };
}

import FFT from 'fft.js';
import type { Pcm } from '../../../shared/contract';
import type { StftResult } from './types';

export const DEFAULT_FRAME_SIZE = 2048;
export const DEFAULT_HOP_SIZE = 512;

/**
 * Downmix multi-channel PCM to mono by averaging channels.
 */
export function downmixToMono(pcm: Pcm): Float32Array {
  if (pcm.channels.length === 0) return new Float32Array(0);
  if (pcm.channels.length === 1) return pcm.channels[0];
  const len = pcm.channels[0].length;
  const out = new Float32Array(len);
  const invCh = 1 / pcm.channels.length;
  for (let c = 0; c < pcm.channels.length; c++) {
    const ch = pcm.channels[c];
    for (let i = 0; i < len; i++) {
      out[i] += ch[i] * invCh;
    }
  }
  return out;
}

/**
 * Periodic Hann window: w[n] = 0.5 * (1 - cos(2*pi*n / N)).
 */
export function hannWindow(size: number): Float64Array {
  const w = new Float64Array(size);
  const scale = (2 * Math.PI) / size;
  for (let i = 0; i < size; i++) {
    w[i] = 0.5 * (1 - Math.cos(scale * i));
  }
  return w;
}

export interface StftOptions {
  frameSize?: number;
  hopSize?: number;
}

/**
 * Compute Short-Time Fourier Transform using fft.js.
 * Frames are centered at sample index `i * hopSize` (zero-padded at boundaries),
 * so frame 0 is centered at t = 0.000s and frames cover [0, durationSec].
 */
export function computeStft(
  mono: Float32Array,
  sampleRate: number,
  opts: StftOptions = {},
): StftResult {
  const frameSize = opts.frameSize ?? DEFAULT_FRAME_SIZE;
  const hopSize = opts.hopSize ?? DEFAULT_HOP_SIZE;
  if ((frameSize & (frameSize - 1)) !== 0 || frameSize < 64) {
    throw new Error(`frameSize must be a power of two >= 64, got ${frameSize}`);
  }
  if (hopSize < 1) {
    throw new Error(`hopSize must be >= 1, got ${hopSize}`);
  }

  const numBins = (frameSize >>> 1) + 1;
  const halfFrame = frameSize >>> 1;
  const len = mono.length;
  const durationSec = sampleRate > 0 ? len / sampleRate : 0;
  const numFrames = len === 0 ? 0 : Math.floor((len - 1) / hopSize) + 1;

  const win = hannWindow(frameSize);
  let windowSum = 0;
  let windowEnergy = 0;
  for (let i = 0; i < frameSize; i++) {
    windowSum += win[i];
    windowEnergy += win[i] * win[i];
  }

  const fft = new FFT(frameSize);
  const frameBuf = new Float64Array(frameSize);
  const specOut = fft.createComplexArray();

  const times = new Float64Array(numFrames);
  const magnitudes: Float32Array[] = new Array(numFrames);
  const powers: Float32Array[] = new Array(numFrames);

  // Sinusoid peak amplitude normalization: for A*cos(w*n), |X[k]| = A * windowSum / 2
  const ampScale = 2 / windowSum;
  // Parseval normalization for one-sided power:
  // sum_{n} (x[n]*w[n])^2 / windowEnergy = (1 / (frameSize * windowEnergy)) * (|X[0]|^2 + 2*sum_{k=1..N/2-1}|X[k]|^2 + |X[N/2]|^2)
  const pwrScale = 1 / (frameSize * windowEnergy);

  for (let f = 0; f < numFrames; f++) {
    const center = f * hopSize;
    times[f] = center / sampleRate;
    const start = center - halfFrame;

    for (let i = 0; i < frameSize; i++) {
      const idx = start + i;
      frameBuf[i] = idx >= 0 && idx < len ? mono[idx] * win[i] : 0;
    }

    fft.realTransform(specOut, frameBuf as unknown as number[]);

    const mag = new Float32Array(numBins);
    const pwr = new Float32Array(numBins);

    for (let k = 0; k < numBins; k++) {
      const re = specOut[k << 1];
      const im = specOut[(k << 1) + 1];
      const magSq = re * re + im * im;
      const isEdge = k === 0 || k === numBins - 1;
      mag[k] = Math.sqrt(magSq) * (isEdge ? ampScale * 0.5 : ampScale);
      pwr[k] = magSq * pwrScale * (isEdge ? 1 : 2);
    }

    magnitudes[f] = mag;
    powers[f] = pwr;
  }

  return {
    sampleRate,
    frameSize,
    hopSize,
    window: 'hann',
    numBins,
    numFrames,
    durationSec,
    times,
    magnitudes,
    powers,
    windowEnergy,
    windowSum,
  };
}

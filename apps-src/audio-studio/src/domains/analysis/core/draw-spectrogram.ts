import { ampToDb } from './features';
import type { StftResult } from './types';

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface SpectrogramDrawOptions {
  width?: number;
  height?: number;
  minHz?: number;
  maxHz?: number;
  minDb?: number;
  maxDb?: number;
  showTicks?: boolean;
}

export const SPEC_MIN_HZ = 20;
export const SPEC_DEFAULT_WIDTH = 800;
export const SPEC_DEFAULT_HEIGHT = 256;
export const SPEC_MIN_DB = -80;
export const SPEC_MAX_DB = 0;

// Fixed Inferno-inspired perceptual colour map (control stops, linearly interpolated to 256 RGB entries)
const PALETTE_STOPS: ReadonlyArray<[number, number, number, number]> = [
  [0.0, 8, 7, 20],
  [0.15, 42, 12, 84],
  [0.32, 114, 24, 110],
  [0.5, 182, 54, 90],
  [0.68, 232, 108, 48],
  [0.85, 250, 178, 32],
  [1.0, 252, 254, 168],
];

const PALETTE_RGB: Uint8Array = buildPalette();

function buildPalette(): Uint8Array {
  const lut = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let s0 = PALETTE_STOPS[0];
    let s1 = PALETTE_STOPS[PALETTE_STOPS.length - 1];
    for (let j = 0; j < PALETTE_STOPS.length - 1; j++) {
      if (t >= PALETTE_STOPS[j][0] && t <= PALETTE_STOPS[j + 1][0]) {
        s0 = PALETTE_STOPS[j];
        s1 = PALETTE_STOPS[j + 1];
        break;
      }
    }
    const span = s1[0] - s0[0];
    const u = span > 0 ? (t - s0[0]) / span : 0;
    lut[i * 3] = Math.round(s0[1] + (s1[1] - s0[1]) * u);
    lut[i * 3 + 1] = Math.round(s0[2] + (s1[2] - s0[2]) * u);
    lut[i * 3 + 2] = Math.round(s0[3] + (s1[3] - s0[3]) * u);
  }
  return lut;
}

/**
 * Map frequency (Hz) to pixel row y (0 = top = maxHz, height - 1 = bottom = minHz) on a log axis.
 */
export function freqToY(
  hz: number,
  height: number,
  minHz = SPEC_MIN_HZ,
  maxHz = 24000,
): number {
  if (height <= 1) return 0;
  const lo = Math.max(1, minHz);
  const hi = Math.max(lo + 1, maxHz);
  const clamped = Math.max(lo, Math.min(hi, hz));
  const norm = Math.log(clamped / lo) / Math.log(hi / lo);
  return (1 - norm) * (height - 1);
}

/**
 * Inverse of freqToY: map pixel row y to frequency (Hz) on the log axis.
 */
export function yToFreq(
  y: number,
  height: number,
  minHz = SPEC_MIN_HZ,
  maxHz = 24000,
): number {
  const lo = Math.max(1, minHz);
  const hi = Math.max(lo + 1, maxHz);
  if (height <= 1) return lo;
  const norm = 1 - Math.max(0, Math.min(1, y / (height - 1)));
  return lo * Math.pow(hi / lo, norm);
}

export function timeToX(sec: number, durationSec: number, width: number): number {
  if (width <= 1 || durationSec <= 0) return 0;
  const norm = Math.max(0, Math.min(1, sec / durationSec));
  return norm * (width - 1);
}

export function xToTime(x: number, durationSec: number, width: number): number {
  if (width <= 1 || durationSec <= 0) return 0;
  const norm = Math.max(0, Math.min(1, x / (width - 1)));
  return norm * durationSec;
}

/**
 * Render an STFT onto an RGBA buffer (shared between PNG output and UI canvas).
 * Uses Catmull-Rom cubic interpolation in dB when pixel spacing < 1 FFT bin so
 * inter-bin sinusoid peaks align accurately to their true log-frequency row (±1 px).
 */
export function drawSpectrogramRgba(
  stft: StftResult,
  opts: SpectrogramDrawOptions = {},
): RgbaImage {
  const width = Math.max(1, Math.round(opts.width ?? SPEC_DEFAULT_WIDTH));
  const height = Math.max(1, Math.round(opts.height ?? SPEC_DEFAULT_HEIGHT));
  const minHz = opts.minHz ?? SPEC_MIN_HZ;
  const maxHz = opts.maxHz ?? stft.sampleRate / 2;
  const minDb = opts.minDb ?? SPEC_MIN_DB;
  const maxDb = opts.maxDb ?? SPEC_MAX_DB;
  const showTicks = opts.showTicks ?? true;

  const data = new Uint8ClampedArray(width * height * 4);
  const { numFrames, numBins, sampleRate, frameSize, magnitudes } = stft;

  // Fill background with palette index 0
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    data[o] = PALETTE_RGB[0];
    data[o + 1] = PALETTE_RGB[1];
    data[o + 2] = PALETTE_RGB[2];
    data[o + 3] = 255;
  }

  if (numFrames === 0 || numBins < 2) {
    return { width, height, data };
  }

  const binHz = sampleRate / frameSize;
  const dbSpan = Math.max(1, maxDb - minDb);

  // Precompute dB spectrogram per frame
  const dbFrames: Float32Array[] = new Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    const mag = magnitudes[f];
    const dbs = new Float32Array(numBins);
    for (let k = 0; k < numBins; k++) {
      dbs[k] = ampToDb(mag[k], minDb - 20);
    }
    dbFrames[f] = dbs;
  }

  // Precompute frequency-bin mapping for each pixel row y
  const rowBins = new Float64Array(height);
  const rowBinLo = new Int32Array(height);
  const rowBinHi = new Int32Array(height);
  const rowUseMaxPool = new Uint8Array(height);
  for (let y = 0; y < height; y++) {
    const hz = yToFreq(y, height, minHz, maxHz);
    const hzTop = yToFreq(Math.max(0, y - 0.5), height, minHz, maxHz);
    const hzBot = yToFreq(Math.min(height - 1, y + 0.5), height, minHz, maxHz);
    rowBins[y] = hz / binHz;
    rowBinLo[y] = Math.max(0, Math.floor(hzBot / binHz));
    rowBinHi[y] = Math.min(numBins - 1, Math.ceil(hzTop / binHz));
    rowUseMaxPool[y] = (hzTop - hzBot) / binHz >= 1.5 ? 1 : 0;
  }

  // Draw pixel grid
  for (let x = 0; x < width; x++) {
    const fracF = numFrames > 1 ? (x / Math.max(1, width - 1)) * (numFrames - 1) : 0;
    const f0 = Math.floor(fracF);
    const f1 = Math.min(numFrames - 1, f0 + 1);
    const ft = fracF - f0;
    const dbs0 = dbFrames[f0];
    const dbs1 = dbFrames[f1];

    for (let y = 0; y < height; y++) {
      const bCenter = rowBins[y];
      const bLo = rowBinLo[y];
      const bHi = rowBinHi[y];

      let v0: number;
      let v1: number;
      if (rowUseMaxPool[y] === 1) {
        // High frequencies where one pixel covers multiple FFT bins: max-pool to preserve narrow partials
        v0 = -Infinity;
        v1 = -Infinity;
        for (let k = bLo; k <= bHi; k++) {
          if (dbs0[k] > v0) v0 = dbs0[k];
          if (dbs1[k] > v1) v1 = dbs1[k];
        }
      } else {
        // Low/mid frequencies where pixel spacing < 1 FFT bin: Catmull-Rom cubic interpolation in dB
        v0 = sampleCubic(dbs0, bCenter);
        v1 = sampleCubic(dbs1, bCenter);
      }

      const db = v0 + (v1 - v0) * ft;
      const norm = Math.max(0, Math.min(1, (db - minDb) / dbSpan));
      const idx = Math.round(norm * 255) * 3;
      const off = (y * width + x) * 4;
      data[off] = PALETTE_RGB[idx];
      data[off + 1] = PALETTE_RGB[idx + 1];
      data[off + 2] = PALETTE_RGB[idx + 2];
      data[off + 3] = 255;
    }
  }

  if (showTicks && width >= 120 && height >= 64) {
    drawFrequencyTicks(data, width, height, minHz, maxHz);
  }

  return { width, height, data };
}

function sampleCubic(arr: Float32Array, pos: number): number {
  const n = arr.length;
  const i = Math.floor(pos);
  const t = pos - i;
  const p0 = arr[Math.max(0, Math.min(n - 1, i - 1))];
  const p1 = arr[Math.max(0, Math.min(n - 1, i))];
  const p2 = arr[Math.max(0, Math.min(n - 1, i + 1))];
  const p3 = arr[Math.max(0, Math.min(n - 1, i + 2))];
  // Catmull-Rom spline
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

// Tiny 3x5 bitmap font for subtle axis labels (digits, k, ., s, H, z)
const FONT_3X5: Record<string, string[]> = {
  '0': ['111', '101', '101', '101', '111'],
  '1': ['010', '110', '010', '010', '111'],
  '2': ['111', '001', '111', '100', '111'],
  '3': ['111', '001', '111', '001', '111'],
  '4': ['101', '101', '111', '001', '001'],
  '5': ['111', '100', '111', '001', '111'],
  '6': ['111', '100', '111', '101', '111'],
  '7': ['111', '001', '001', '010', '010'],
  '8': ['111', '101', '111', '101', '111'],
  '9': ['111', '101', '111', '001', '111'],
  k: ['101', '101', '110', '101', '101'],
  '.': ['000', '000', '000', '000', '010'],
  s: ['000', '011', '100', '010', '110'],
};

export function drawBitmapText(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  x0: number,
  y0: number,
  text: string,
  r: number,
  g: number,
  b: number,
  alpha = 0.65,
): void {
  let cursorX = Math.round(x0);
  const startY = Math.round(y0);
  for (let c = 0; c < text.length; c++) {
    const glyph = FONT_3X5[text[c]];
    if (glyph) {
      for (let gy = 0; gy < 5; gy++) {
        const py = startY + gy;
        if (py < 0 || py >= height) continue;
        const row = glyph[gy];
        for (let gx = 0; gx < 3; gx++) {
          if (row[gx] !== '1') continue;
          const px = cursorX + gx;
          if (px < 0 || px >= width) continue;
          const off = (py * width + px) * 4;
          data[off] = Math.round(data[off] * (1 - alpha) + r * alpha);
          data[off + 1] = Math.round(data[off + 1] * (1 - alpha) + g * alpha);
          data[off + 2] = Math.round(data[off + 2] * (1 - alpha) + b * alpha);
        }
      }
    }
    cursorX += 4;
  }
}

function drawFrequencyTicks(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  minHz: number,
  maxHz: number,
): void {
  const ticks: Array<{ hz: number; label: string }> = [
    { hz: 50, label: '50' },
    { hz: 100, label: '100' },
    { hz: 200, label: '200' },
    { hz: 500, label: '500' },
    { hz: 1000, label: '1k' },
    { hz: 2000, label: '2k' },
    { hz: 5000, label: '5k' },
    { hz: 10000, label: '10k' },
  ];

  for (const tk of ticks) {
    if (tk.hz <= minHz * 1.1 || tk.hz >= maxHz * 0.92) continue;
    const y = Math.round(freqToY(tk.hz, height, minHz, maxHz));
    if (y < 6 || y >= height - 6) continue;
    // Short subtle left tick mark (muted brightness so it never competes with spectral peaks)
    for (let x = 0; x < 4; x++) {
      const off = (y * width + x) * 4;
      data[off] = Math.round(data[off] * 0.5 + 90);
      data[off + 1] = Math.round(data[off + 1] * 0.5 + 95);
      data[off + 2] = Math.round(data[off + 2] * 0.5 + 110);
    }
    drawBitmapText(data, width, height, 6, y - 2, tk.label, 170, 178, 195, 0.55);
  }
}

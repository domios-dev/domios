import { drawBitmapText, type RgbaImage } from './draw-spectrogram';

export interface WaveformDrawOptions {
  width?: number;
  height?: number;
  sampleRate?: number;
  showTicks?: boolean;
}

export const WAVE_DEFAULT_WIDTH = 800;
export const WAVE_DEFAULT_HEIGHT = 128;

// Fixed studio dark palette (deterministic across PNG and UI canvas)
const BG = [16, 18, 24] as const;
const GRID = [38, 42, 54] as const;
const PEAK_COLOR = [84, 158, 232] as const;
const RMS_COLOR = [148, 206, 255] as const;

/**
 * Render mono PCM waveform (min/max peak envelope + inner RMS band + zero centerline)
 * into an RGBA buffer shared by PNG encoding and UI canvas rendering.
 */
export function drawWaveformRgba(
  mono: Float32Array,
  opts: WaveformDrawOptions = {},
): RgbaImage {
  const width = Math.max(1, Math.round(opts.width ?? WAVE_DEFAULT_WIDTH));
  const height = Math.max(1, Math.round(opts.height ?? WAVE_DEFAULT_HEIGHT));
  const showTicks = opts.showTicks ?? true;
  const data = new Uint8ClampedArray(width * height * 4);

  // Fill dark background
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    data[o] = BG[0];
    data[o + 1] = BG[1];
    data[o + 2] = BG[2];
    data[o + 3] = 255;
  }

  const midY = Math.floor(height / 2);
  // Subtle zero centerline
  for (let x = 0; x < width; x++) {
    const o = (midY * width + x) * 4;
    data[o] = GRID[0];
    data[o + 1] = GRID[1];
    data[o + 2] = GRID[2];
  }

  const len = mono.length;
  if (len === 0) {
    return { width, height, data };
  }

  const halfH = Math.max(1, (height - 4) / 2);

  for (let x = 0; x < width; x++) {
    const s0 = Math.floor((x * len) / width);
    const s1 = Math.max(s0 + 1, Math.floor(((x + 1) * len) / width));
    const end = Math.min(len, s1);

    let minV = 0;
    let maxV = 0;
    let sumSq = 0;
    let count = 0;
    for (let i = s0; i < end; i++) {
      const v = mono[i];
      if (count === 0 || v < minV) minV = v;
      if (count === 0 || v > maxV) maxV = v;
      sumSq += v * v;
      count++;
    }
    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;

    const yTopPeak = clampY(Math.round(midY - Math.max(-1, Math.min(1, maxV)) * halfH), height);
    const yBotPeak = clampY(Math.round(midY - Math.max(-1, Math.min(1, minV)) * halfH), height);
    const yLoPeak = Math.min(yTopPeak, yBotPeak);
    const yHiPeak = Math.max(yTopPeak, yBotPeak);

    for (let y = yLoPeak; y <= yHiPeak; y++) {
      const o = (y * width + x) * 4;
      data[o] = PEAK_COLOR[0];
      data[o + 1] = PEAK_COLOR[1];
      data[o + 2] = PEAK_COLOR[2];
    }

    const yTopRms = clampY(Math.round(midY - Math.min(1, rms) * halfH), height);
    const yBotRms = clampY(Math.round(midY + Math.min(1, rms) * halfH), height);
    for (let y = yTopRms; y <= yBotRms; y++) {
      const o = (y * width + x) * 4;
      data[o] = RMS_COLOR[0];
      data[o + 1] = RMS_COLOR[1];
      data[o + 2] = RMS_COLOR[2];
    }
  }

  if (showTicks && opts.sampleRate && opts.sampleRate > 0 && width >= 120 && height >= 40) {
    const durationSec = len / opts.sampleRate;
    const step = pickTimeStep(durationSec);
    for (let t = step; t < durationSec * 0.96; t += step) {
      const x = Math.round((t / durationSec) * (width - 1));
      if (x < 4 || x > width - 24) continue;
      for (let y = height - 4; y < height; y++) {
        const o = (y * width + x) * 4;
        data[o] = 110;
        data[o + 1] = 118;
        data[o + 2] = 135;
      }
      const label = step < 1 ? `${t.toFixed(1)}s` : `${Math.round(t)}s`;
      drawBitmapText(data, width, height, x + 2, height - 8, label, 165, 175, 195, 0.7);
    }
  }

  return { width, height, data };
}

function clampY(y: number, height: number): number {
  return Math.max(0, Math.min(height - 1, y));
}

function pickTimeStep(durationSec: number): number {
  if (durationSec <= 0.5) return 0.1;
  if (durationSec <= 1.5) return 0.2;
  if (durationSec <= 4) return 0.5;
  if (durationSec <= 10) return 1;
  if (durationSec <= 30) return 5;
  return 10;
}

import type { RgbaImage } from './core/draw-spectrogram';

// Monotonic luminance curve of the Inferno spectrogram palette (matches draw-spectrogram.ts stops)
const INFERNO_LUM_STOPS: ReadonlyArray<[number, number]> = [
  [8.78, 0.0],
  [29.18, 0.15],
  [60.72, 0.32],
  [96.38, 0.5],
  [138.24, 0.68],
  [182.89, 0.85],
  [243.6, 1.0],
];

function invertInfernoLuminance(r: number, g: number, b: number): number {
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  if (lum <= INFERNO_LUM_STOPS[0][0]) return 0;
  const last = INFERNO_LUM_STOPS[INFERNO_LUM_STOPS.length - 1];
  if (lum >= last[0]) return 1;
  for (let i = 0; i < INFERNO_LUM_STOPS.length - 1; i += 1) {
    const [l0, t0] = INFERNO_LUM_STOPS[i];
    const [l1, t1] = INFERNO_LUM_STOPS[i + 1];
    if (lum >= l0 && lum <= l1) {
      const span = l1 - l0;
      const u = span > 0 ? (lum - l0) / span : 0;
      return t0 + (t1 - t0) * u;
    }
  }
  return 0;
}

function lerpChannel(a: number, b: number, w: number): number {
  return Math.round(a + (b - a) * w);
}

function buildLightSpectrogramLut(
  bgRgb: [number, number, number],
  accentRgb: [number, number, number],
): Uint8Array {
  const deepRgb: [number, number, number] = [
    Math.round(accentRgb[0] * 0.4),
    Math.round(accentRgb[1] * 0.4),
    Math.round(accentRgb[2] * 0.42),
  ];
  const stops: ReadonlyArray<[number, number, number, number]> = [
    [0.0, bgRgb[0], bgRgb[1], bgRgb[2]],
    [0.15, lerpChannel(bgRgb[0], accentRgb[0], 0.06), lerpChannel(bgRgb[1], accentRgb[1], 0.06), lerpChannel(bgRgb[2], accentRgb[2], 0.06)],
    [0.32, lerpChannel(bgRgb[0], accentRgb[0], 0.22), lerpChannel(bgRgb[1], accentRgb[1], 0.22), lerpChannel(bgRgb[2], accentRgb[2], 0.22)],
    [0.5, lerpChannel(bgRgb[0], accentRgb[0], 0.58), lerpChannel(bgRgb[1], accentRgb[1], 0.58), lerpChannel(bgRgb[2], accentRgb[2], 0.58)],
    [0.68, lerpChannel(bgRgb[0], accentRgb[0], 0.9), lerpChannel(bgRgb[1], accentRgb[1], 0.9), lerpChannel(bgRgb[2], accentRgb[2], 0.9)],
    [0.85, lerpChannel(accentRgb[0], deepRgb[0], 0.45), lerpChannel(accentRgb[1], deepRgb[1], 0.45), lerpChannel(accentRgb[2], deepRgb[2], 0.45)],
    [1.0, deepRgb[0], deepRgb[1], deepRgb[2]],
  ];

  const lut = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i += 1) {
    const t = i / 255;
    let s0 = stops[0];
    let s1 = stops[stops.length - 1];
    for (let j = 0; j < stops.length - 1; j += 1) {
      if (t >= stops[j][0] && t <= stops[j + 1][0]) {
        s0 = stops[j];
        s1 = stops[j + 1];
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
 * Remap a Dark (Inferno) spectrogram RGBA image to a Light-anchored sequential map:
 * low energy = bgRgb (--ct-bg), high energy = accentRgb (lane hue or --ct-accent) into a deep peak tone.
 */
export function remapSpectrogramToLightRgba(
  source: RgbaImage,
  bgRgb: [number, number, number] = [244, 246, 250],
  accentRgb: [number, number, number] = [37, 99, 235],
): RgbaImage {
  const lut = buildLightSpectrogramLut(bgRgb, accentRgb);
  const out = new Uint8ClampedArray(source.data.length);
  for (let i = 0; i < source.data.length; i += 4) {
    const t = invertInfernoLuminance(source.data[i], source.data[i + 1], source.data[i + 2]);
    const idx = Math.round(t * 255) * 3;
    out[i] = lut[idx];
    out[i + 1] = lut[idx + 1];
    out[i + 2] = lut[idx + 2];
    out[i + 3] = source.data[i + 3];
  }
  return { width: source.width, height: source.height, data: out };
}


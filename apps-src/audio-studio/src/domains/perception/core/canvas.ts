import type { RgbaImage } from '../../analysis/core/draw-spectrogram';

export type Rgb = readonly [number, number, number];

export function createCanvas(width: number, height: number, bg: Rgb): RgbaImage {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    data[o] = bg[0];
    data[o + 1] = bg[1];
    data[o + 2] = bg[2];
    data[o + 3] = 255;
  }
  return { width: w, height: h, data };
}

export function setPixel(
  img: RgbaImage,
  x: number,
  y: number,
  color: Rgb,
  alpha = 1,
): void {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || ix >= img.width || iy < 0 || iy >= img.height) return;
  const o = (iy * img.width + ix) * 4;
  if (alpha >= 1) {
    img.data[o] = color[0];
    img.data[o + 1] = color[1];
    img.data[o + 2] = color[2];
    img.data[o + 3] = 255;
  } else if (alpha > 0) {
    const inv = 1 - alpha;
    img.data[o] = Math.round(img.data[o] * inv + color[0] * alpha);
    img.data[o + 1] = Math.round(img.data[o + 1] * inv + color[1] * alpha);
    img.data[o + 2] = Math.round(img.data[o + 2] * inv + color[2] * alpha);
    img.data[o + 3] = 255;
  }
}

export function fillRect(
  img: RgbaImage,
  x: number,
  y: number,
  w: number,
  h: number,
  color: Rgb,
  alpha = 1,
): void {
  const x0 = Math.max(0, Math.round(x));
  const y0 = Math.max(0, Math.round(y));
  const x1 = Math.min(img.width, Math.round(x + w));
  const y1 = Math.min(img.height, Math.round(y + h));
  if (x1 <= x0 || y1 <= y0) return;
  const inv = 1 - alpha;
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      const o = (py * img.width + px) * 4;
      if (alpha >= 1) {
        img.data[o] = color[0];
        img.data[o + 1] = color[1];
        img.data[o + 2] = color[2];
        img.data[o + 3] = 255;
      } else {
        img.data[o] = Math.round(img.data[o] * inv + color[0] * alpha);
        img.data[o + 1] = Math.round(img.data[o + 1] * inv + color[1] * alpha);
        img.data[o + 2] = Math.round(img.data[o + 2] * inv + color[2] * alpha);
        img.data[o + 3] = 255;
      }
    }
  }
}

export function drawRect(
  img: RgbaImage,
  x: number,
  y: number,
  w: number,
  h: number,
  color: Rgb,
  alpha = 1,
): void {
  const x0 = Math.round(x);
  const y0 = Math.round(y);
  const rw = Math.round(w);
  const rh = Math.round(h);
  if (rw <= 0 || rh <= 0) return;
  drawHLine(img, x0, x0 + rw - 1, y0, color, alpha);
  drawHLine(img, x0, x0 + rw - 1, y0 + rh - 1, color, alpha);
  drawVLine(img, x0, y0, y0 + rh - 1, color, alpha);
  drawVLine(img, x0 + rw - 1, y0, y0 + rh - 1, color, alpha);
}

export function drawHLine(
  img: RgbaImage,
  x0: number,
  x1: number,
  y: number,
  color: Rgb,
  alpha = 1,
): void {
  const iy = Math.round(y);
  if (iy < 0 || iy >= img.height) return;
  const lo = Math.max(0, Math.min(Math.round(x0), Math.round(x1)));
  const hi = Math.min(img.width - 1, Math.max(Math.round(x0), Math.round(x1)));
  for (let px = lo; px <= hi; px++) {
    setPixel(img, px, iy, color, alpha);
  }
}

export function drawVLine(
  img: RgbaImage,
  x: number,
  y0: number,
  y1: number,
  color: Rgb,
  alpha = 1,
  dashed = false,
): void {
  const ix = Math.round(x);
  if (ix < 0 || ix >= img.width) return;
  const lo = Math.max(0, Math.min(Math.round(y0), Math.round(y1)));
  const hi = Math.min(img.height - 1, Math.max(Math.round(y0), Math.round(y1)));
  for (let py = lo; py <= hi; py++) {
    if (dashed && ((py - lo) & 4) !== 0) continue;
    setPixel(img, ix, py, color, alpha);
  }
}

export function blitCanvas(dst: RgbaImage, src: RgbaImage, dx: number, dy: number): void {
  const x0 = Math.round(dx);
  const y0 = Math.round(dy);
  for (let sy = 0; sy < src.height; sy++) {
    const ty = y0 + sy;
    if (ty < 0 || ty >= dst.height) continue;
    for (let sx = 0; sx < src.width; sx++) {
      const tx = x0 + sx;
      if (tx < 0 || tx >= dst.width) continue;
      const so = (sy * src.width + sx) * 4;
      const to = (ty * dst.width + tx) * 4;
      dst.data[to] = src.data[so];
      dst.data[to + 1] = src.data[so + 1];
      dst.data[to + 2] = src.data[so + 2];
      dst.data[to + 3] = 255;
    }
  }
}

/**
 * Deterministic 5x7 ASCII bitmap font for bar numbers, section names, lane names,
 * note names (C4, F#3), and revision headers.
 */
const FONT_5X7: Readonly<Record<string, readonly string[]>> = {
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11100', '10010', '10001', '10001', '10001', '10010', '11100'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01110'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  a: ['00000', '00000', '01110', '00001', '01111', '10001', '01111'],
  b: ['10000', '10000', '11110', '10001', '10001', '10001', '11110'],
  c: ['00000', '00000', '01110', '10000', '10000', '10001', '01110'],
  d: ['00001', '00001', '01111', '10001', '10001', '10001', '01111'],
  e: ['00000', '00000', '01110', '10001', '11111', '10000', '01110'],
  f: ['00110', '01001', '01000', '11100', '01000', '01000', '01000'],
  g: ['00000', '01111', '10001', '10001', '01111', '00001', '01110'],
  h: ['10000', '10000', '11110', '10001', '10001', '10001', '10001'],
  i: ['00100', '00000', '01100', '00100', '00100', '00100', '01110'],
  j: ['00010', '00000', '00110', '00010', '00010', '10010', '01100'],
  k: ['10000', '10000', '10010', '10100', '11000', '10100', '10010'],
  l: ['01100', '00100', '00100', '00100', '00100', '00100', '01110'],
  m: ['00000', '00000', '11010', '10101', '10101', '10001', '10001'],
  n: ['00000', '00000', '11110', '10001', '10001', '10001', '10001'],
  o: ['00000', '00000', '01110', '10001', '10001', '10001', '01110'],
  p: ['00000', '00000', '11110', '10001', '11110', '10000', '10000'],
  q: ['00000', '00000', '01111', '10001', '01111', '00001', '00001'],
  r: ['00000', '00000', '10110', '11001', '10000', '10000', '10000'],
  s: ['00000', '00000', '01111', '10000', '01110', '00001', '11110'],
  t: ['01000', '01000', '11100', '01000', '01000', '01001', '00110'],
  u: ['00000', '00000', '10001', '10001', '10001', '10011', '01101'],
  v: ['00000', '00000', '10001', '10001', '10001', '01010', '00100'],
  w: ['00000', '00000', '10001', '10001', '10101', '10101', '01010'],
  x: ['00000', '00000', '10001', '01010', '00100', '01010', '10001'],
  y: ['00000', '00000', '10001', '10001', '01111', '00001', '01110'],
  z: ['00000', '00000', '11111', '00010', '00100', '01000', '11111'],
  '#': ['01010', '01010', '11111', '01010', '11111', '01010', '01010'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '+': ['00000', '00100', '00100', '11111', '00100', '00100', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  ',': ['00000', '00000', '00000', '00000', '00100', '00100', '01000'],
  ':': ['00000', '00100', '00100', '00000', '00100', '00100', '00000'],
  '/': ['00001', '00010', '00010', '00100', '01000', '01000', '10000'],
  '(': ['00010', '00100', '01000', '01000', '01000', '00100', '00010'],
  ')': ['01000', '00100', '00010', '00010', '00010', '00100', '01000'],
  '=': ['00000', '00000', '11111', '00000', '11111', '00000', '00000'],
  '_': ['00000', '00000', '00000', '00000', '00000', '00000', '11111'],
  '!': ['00100', '00100', '00100', '00100', '00100', '00000', '00100'],
  '?': ['01110', '10001', '00010', '00100', '00100', '00000', '00100'],
  '|': ['00100', '00100', '00100', '00100', '00100', '00100', '00100'],
  '[': ['01110', '01000', '01000', '01000', '01000', '01000', '01110'],
  ']': ['01110', '00010', '00010', '00010', '00010', '00010', '01110'],
  '"': ['01010', '01010', '01010', '00000', '00000', '00000', '00000'],
  "'": ['00100', '00100', '00100', '00000', '00000', '00000', '00000'],
  '@': ['01110', '10001', '10111', '10101', '10110', '10000', '01110'],
  '%': ['11001', '11001', '00010', '00100', '01000', '10011', '10011'],
  '&': ['01100', '10010', '10100', '01000', '10101', '10010', '01101'],
  '*': ['00000', '00100', '10101', '01110', '10101', '00100', '00000'],
  ';': ['00000', '00100', '00100', '00000', '00100', '00100', '01000'],
  '<': ['00010', '00100', '01000', '10000', '01000', '00100', '00010'],
  '>': ['01000', '00100', '00010', '00001', '00010', '00100', '01000'],
  '~': ['00000', '00000', '01001', '10110', '00000', '00000', '00000'],
  '^': ['00100', '01010', '10001', '00000', '00000', '00000', '00000'],
  '$': ['00100', '01111', '10100', '01110', '00101', '11110', '00100'],
  '\\': ['10000', '01000', '01000', '00100', '00010', '00010', '00001'],
  '{': ['00110', '00100', '00100', '01000', '00100', '00100', '00110'],
  '}': ['01100', '00100', '00100', '00010', '00100', '00100', '01100'],
  '`': ['01000', '00100', '00010', '00000', '00000', '00000', '00000'],
};

export function hasGlyph5x7(ch: string): boolean {
  return Object.prototype.hasOwnProperty.call(FONT_5X7, ch);
}

export function measureText5x7(text: string, scale = 1): number {
  if (!text) return 0;
  return text.length * 6 * scale - scale;
}

export function drawText5x7(
  img: RgbaImage,
  x0: number,
  y0: number,
  text: string,
  color: Rgb,
  opts: { scale?: number; alpha?: number; maxWidth?: number } = {},
): void {
  const scale = Math.max(1, Math.round(opts.scale ?? 1));
  const alpha = opts.alpha ?? 1;
  const maxWidth = opts.maxWidth;
  let cursorX = Math.round(x0);
  const startY = Math.round(y0);
  const stepX = 6 * scale;

  for (let i = 0; i < text.length; i++) {
    if (maxWidth !== undefined && cursorX - x0 + 5 * scale > maxWidth) break;
    const ch = text[i];
    const glyph = FONT_5X7[ch] ?? FONT_5X7[ch.toUpperCase()] ?? FONT_5X7['?'];
    if (glyph) {
      for (let gy = 0; gy < 7; gy++) {
        const row = glyph[gy];
        for (let gx = 0; gx < 5; gx++) {
          if (row[gx] !== '1') continue;
          if (scale === 1) {
            setPixel(img, cursorX + gx, startY + gy, color, alpha);
          } else {
            fillRect(img, cursorX + gx * scale, startY + gy * scale, scale, scale, color, alpha);
          }
        }
      }
    }
    cursorX += stepX;
  }
}

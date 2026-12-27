#!/usr/bin/env node
// Deterministic 3x-retina APNG motion sprite generator for Domios.
// Run: node scripts/generate-motion-sprites.mjs
// Zero external dependencies; outputs grayscale+alpha (colorType 4) masks for CSS mask-image + currentColor.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(ROOT, "packages", "chat-ui", "src", "motion", "assets");

// All sprites share ONE exact base tick (83ms ~= 12 fps) so simultaneous indicators
// stay phase-aligned instead of beating out of phase on WebView2's compositor.
const TICK_MS = 83;
const DELAY_DEN = 1000;
const SUBSAMPLES = 9;

// 9 Hann-weighted temporal subsamples eliminate stepped ghosting while keeping rest/apex crisp.
const HANN_OFFSETS = [];
const HANN_WEIGHTS = [];
{
  let weightSum = 0;
  for (let i = 0; i < SUBSAMPLES; i++) {
    const u = SUBSAMPLES === 1 ? 0 : (i / (SUBSAMPLES - 1)) * 2 - 1; // [-1, 1]
    const w = 0.55 + 0.45 * Math.cos(Math.PI * u);
    HANN_OFFSETS.push(u * 0.5); // [-0.5, 0.5] of shutter window
    HANN_WEIGHTS.push(w);
    weightSum += w;
  }
  for (let i = 0; i < SUBSAMPLES; i++) HANN_WEIGHTS[i] /= weightSum;
}

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

// Grayscale + Alpha (colorType 4): 2 bytes per pixel (L=255, A=alpha) -> ~40% smaller than RGBA.
function encodeGrayAlpha(alphaBuf, w, h) {
  const stride = w * 2;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    const dst = y * (stride + 1);
    raw[dst] = 0; // filter None
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      raw[dst + 1 + x * 2] = 255;
      raw[dst + 2 + x * 2] = alphaBuf[rowOff + x];
    }
  }
  return zlib.deflateSync(raw, { level: 9 });
}

// Collapse consecutive identical frames into one longer-delay frame (saves bytes and GPU commits).
function collapseIdenticalFrames(frames) {
  const merged = [];
  for (const frame of frames) {
    const prev = merged[merged.length - 1];
    if (prev && prev.alpha.equals(frame.alpha)) {
      prev.delayMs += frame.delayMs;
    } else {
      merged.push({ alpha: frame.alpha, delayMs: frame.delayMs });
    }
  }
  // Also merge wrap-around tail into frame 0 if identical.
  if (merged.length > 1 && merged[0].alpha.equals(merged[merged.length - 1].alpha)) {
    merged[0].delayMs += merged.pop().delayMs;
  }
  return merged;
}

function encodeApngMask(w, h, rawFrames) {
  const frames = rawFrames.length > 1 ? collapseIdenticalFrames(rawFrames) : rawFrames;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 4; // colorType: grayscale + alpha
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const chunks = [sig, chunk("IHDR", ihdr)];
  if (frames.length > 1) {
    const actl = Buffer.alloc(8);
    actl.writeUInt32BE(frames.length, 0);
    actl.writeUInt32BE(0, 4); // infinite loop
    chunks.push(chunk("acTL", actl));
  }

  let seq = 0;
  for (let i = 0; i < frames.length; i++) {
    const compressed = encodeGrayAlpha(frames[i].alpha, w, h);
    if (frames.length > 1) {
      const fctl = Buffer.alloc(26);
      fctl.writeUInt32BE(seq++, 0);
      fctl.writeUInt32BE(w, 4);
      fctl.writeUInt32BE(h, 8);
      fctl.writeUInt32BE(0, 12);
      fctl.writeUInt32BE(0, 16);
      fctl.writeUInt16BE(frames[i].delayMs, 20);
      fctl.writeUInt16BE(DELAY_DEN, 22);
      fctl[24] = 1; // DISPOSE_OP_BACKGROUND
      fctl[25] = 0; // BLEND_OP_SOURCE
      chunks.push(chunk("fcTL", fctl));
    }
    if (i === 0) {
      chunks.push(chunk("IDAT", compressed));
    } else {
      const seqBuf = Buffer.alloc(4);
      seqBuf.writeUInt32BE(seq++, 0);
      chunks.push(chunk("fdAT", Buffer.concat([seqBuf, compressed])));
    }
  }
  chunks.push(chunk("IEND", Buffer.alloc(0)));
  return { bytes: Buffer.concat(chunks), frameCount: frames.length };
}

function smoothstep(x) {
  const c = Math.max(0, Math.min(1, x));
  return c * c * (3 - 2 * c);
}

// Exact ct-dots-squash-jump keyframes (normalized to 1 cycle)
function evalDotPose(uRaw, peakJump = -0.65) {
  const u = ((uRaw % 1) + 1) % 1;
  const kf = [
    { t: 0.00, op: 0.64, dy: 0.00, sx: 1.00, sy: 1.00 },
    { t: 0.10, op: 0.90, dy: 0.15, sx: 1.28, sy: 0.64 },
    { t: 0.24, op: 1.00, dy: peakJump, sx: 0.92, sy: 1.10 },
    { t: 0.42, op: 0.95, dy: 0.08, sx: 1.20, sy: 0.70 },
    { t: 0.54, op: 0.76, dy: 0.00, sx: 1.00, sy: 1.00 },
    { t: 0.62, op: 0.64, dy: 0.00, sx: 1.00, sy: 1.00 },
    { t: 1.00, op: 0.64, dy: 0.00, sx: 1.00, sy: 1.00 },
  ];
  let i = 0;
  while (i < kf.length - 2 && u > kf[i + 1].t) i++;
  const a = kf[i], b = kf[i + 1];
  const f = b.t === a.t ? 0 : smoothstep((u - a.t) / (b.t - a.t));
  return {
    op: a.op + (b.op - a.op) * f,
    dy: a.dy + (b.dy - a.dy) * f,
    sx: a.sx + (b.sx - a.sx) * f,
    sy: a.sy + (b.sy - a.sy) * f,
  };
}

function renderDotsAlpha({ w, h, count, dotDia, gap, baselineY, peakJump, cyclePos, dtCycle, shutter, still = false }) {
  const out = Buffer.alloc(w * h);
  const r = dotDia / 2;
  const totalW = dotDia * count + gap * (count - 1);
  const startX = (w - totalW) / 2 + r;
  const stagger = 0.12 / 1.162;

  const subCount = still ? 1 : SUBSAMPLES;
  const poses = [];
  for (let s = 0; s < subCount; s++) {
    const t = still ? 0 : cyclePos + HANN_OFFSETS[s] * shutter * dtCycle;
    const row = [];
    for (let d = 0; d < count; d++) row.push(evalDotPose(t - stagger * d, peakJump));
    poses.push(row);
  }

  const aa = 3;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let s = 0; s < subCount; s++) {
        const dotPoses = poses[s];
        let subAlpha = 0;
        for (let d = 0; d < count; d++) {
          const p = dotPoses[d];
          const cx = startX + d * (dotDia + gap);
          const rx = r * p.sx;
          const ry = r * p.sy;
          const cy = baselineY + p.dy * dotDia - ry;
          if (x + 1 < cx - rx || x > cx + rx || y + 1 < cy - ry || y > cy + ry) continue;
          let hits = 0;
          for (let sy = 0; sy < aa; sy++) {
            const ny = (y + (sy + 0.5) / aa - cy) / ry;
            const ny2 = ny * ny;
            for (let sx = 0; sx < aa; sx++) {
              const nx = (x + (sx + 0.5) / aa - cx) / rx;
              if (nx * nx + ny2 <= 1.0) hits++;
            }
          }
          if (hits > 0) subAlpha = Math.max(subAlpha, (hits / (aa * aa)) * p.op);
        }
        sum += subAlpha * (still ? 1 : HANN_WEIGHTS[s]);
      }
      out[y * w + x] = Math.round(Math.min(1, sum) * 255);
    }
  }
  return out;
}

// Single pulsing dot (compact rail / micro / live pulse / entity card)
function renderPulseDotAlpha(w, h, cyclePos, dtCycle, shutter, still = false) {
  const out = Buffer.alloc(w * h);
  const cx = w / 2, cy = h / 2;
  const maxR = w * 0.44;
  const subCount = still ? 1 : SUBSAMPLES;
  const aa = 3;

  const states = [];
  for (let s = 0; s < subCount; s++) {
    const t = still ? 0.5 : ((cyclePos + HANN_OFFSETS[s] * shutter * dtCycle) % 1 + 1) % 1;
    const wave = 0.5 - 0.5 * Math.cos(t * Math.PI * 2); // 0 -> 1 -> 0
    states.push({
      r: maxR * (0.86 + 0.14 * wave),
      op: 0.56 + 0.44 * wave,
    });
  }

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let s = 0; s < subCount; s++) {
        const { r, op } = states[s];
        const r2 = r * r;
        let hits = 0;
        for (let sy = 0; sy < aa; sy++) {
          const dy = y + (sy + 0.5) / aa - cy;
          for (let sx = 0; sx < aa; sx++) {
            const dx = x + (sx + 0.5) / aa - cx;
            if (dx * dx + dy * dy <= r2) hits++;
          }
        }
        sum += (hits / (aa * aa)) * op * (still ? 1 : HANN_WEIGHTS[s]);
      }
      out[y * w + x] = Math.round(Math.min(1, sum) * 255);
    }
  }
  return out;
}

// Tapered comet spinner (12 frames * 83ms = 996ms, 9 Hann-weighted angular subsamples)
function renderSpinnerAlpha(w, h, cyclePos, dtCycle, shutter, still = false) {
  const out = Buffer.alloc(w * h);
  const cx = w / 2, cy = h / 2;
  const rad = w * 0.36;
  const stroke = w * 0.115;
  const halfStroke = stroke / 2;
  const arcLen = Math.PI * 1.45;
  const subCount = still ? 1 : SUBSAMPLES;
  const aa = 3;

  const angles = [];
  for (let s = 0; s < subCount; s++) {
    const t = still ? 0 : cyclePos + HANN_OFFSETS[s] * shutter * dtCycle;
    const head = (t * Math.PI * 2) % (Math.PI * 2);
    const tail = head - arcLen;
    angles.push({
      head,
      tail,
      headX: Math.cos(head) * rad,
      headY: Math.sin(head) * rad,
    });
  }

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let s = 0; s < subCount; s++) {
        const { head, headX, headY } = angles[s];
        let arcCov = 0;
        let trackCov = 0;
        for (let sy = 0; sy < aa; sy++) {
          const py = y + (sy + 0.5) / aa - cy;
          for (let sx = 0; sx < aa; sx++) {
            const px = x + (sx + 0.5) / aa - cx;
            const dist = Math.hypot(px, py);
            if (Math.abs(dist - rad) <= halfStroke) {
              trackCov++;
              // Angular distance behind head (0 at head -> arcLen at tail)
              let behind = head - Math.atan2(py, px);
              behind = ((behind % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
              if (behind <= arcLen) {
                const taper = Math.pow(1 - behind / arcLen, 0.72);
                arcCov += 0.22 + 0.78 * taper;
              } else if (Math.hypot(px - headX, py - headY) <= halfStroke) {
                arcCov += 1;
              }
            }
          }
        }
        const subAlpha = Math.max(arcCov / (aa * aa), (trackCov / (aa * aa)) * 0.18);
        sum += subAlpha * (still ? 1 : HANN_WEIGHTS[s]);
      }
      out[y * w + x] = Math.round(Math.min(1, sum) * 255);
    }
  }
  return out;
}

// Exact Domios THRESHOLD brand mark polygon in viewBox "-4 -4 72 72"
function buildBrandPolygon() {
  const pts = [];
  const cubic = (p0, p1, p2, p3, steps) => {
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const mt = 1 - t;
      pts.push([
        mt ** 3 * p0[0] + 3 * mt ** 2 * t * p1[0] + 3 * mt * t ** 2 * p2[0] + t ** 3 * p3[0],
        mt ** 3 * p0[1] + 3 * mt ** 2 * t * p1[1] + 3 * mt * t ** 2 * p2[1] + t ** 3 * p3[1],
      ]);
    }
  };
  pts.push([8, 8], [32, 8]);
  cubic([32, 8], [46, 8], [56, 18], [56, 32], 24);
  cubic([56, 32], [56, 46], [46, 56], [32, 56], 24);
  pts.push([24, 56], [40, 40], [40, 24], [24, 24], [24, 40], [8, 56]);
  return pts;
}

function pointInPolyEvenOdd(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1];
    const xj = poly[j][0], yj = poly[j][1];
    if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) {
      inside = !inside;
    }
  }
  return inside;
}

function rasterizeBrandBase(w, h) {
  const poly = buildBrandPolygon();
  const base = new Float32Array(w * h);
  const aa = 4;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let hits = 0;
      for (let sy = 0; sy < aa; sy++) {
        const vy = -4 + ((y + (sy + 0.5) / aa) / h) * 72;
        for (let sx = 0; sx < aa; sx++) {
          const vx = -4 + ((x + (sx + 0.5) / aa) / w) * 72;
          if (pointInPolyEvenOdd(vx, vy, poly)) hits++;
        }
      }
      base[y * w + x] = hits / (aa * aa);
    }
  }
  return base;
}

function renderBrandFrame(base, opacity) {
  const out = Buffer.alloc(base.length);
  for (let i = 0; i < base.length; i++) {
    out[i] = Math.round(base[i] * opacity * 255);
  }
  return out;
}

// Horizontal 12 fps shimmer alpha mask (240x4, 29 ticks * 83ms = 2407ms).
// Band: 0.12 W full-alpha core + 0.30 W linear ramps on both sides (0.72 W total);
// center travels linearly from -0.5 W to 1.5 W so start/end frames sit at pure rest.
function renderShimmerAlpha(w, h, center, restAlpha, still = false) {
  const out = Buffer.alloc(w * h);
  if (still) {
    out.fill(255);
    return out;
  }
  const halfPlateau = 0.06;
  const ramp = 0.30;
  const row = Buffer.alloc(w);
  for (let x = 0; x < w; x++) {
    const u = (x + 0.5) / w;
    const dist = Math.abs(u - center);
    let alpha;
    if (dist <= halfPlateau) alpha = 1;
    else if (dist >= halfPlateau + ramp) alpha = restAlpha;
    else alpha = 1 - ((dist - halfPlateau) / ramp) * (1 - restAlpha);
    row[x] = Math.round(alpha * 255);
  }
  for (let y = 0; y < h; y++) row.copy(out, y * w);
  return out;
}

fs.mkdirSync(OUT_DIR, { recursive: true });
const report = [];

function writeSprite(name, w, h, frames) {
  const { bytes, frameCount } = encodeApngMask(w, h, frames);
  const outPath = path.join(OUT_DIR, name);
  fs.writeFileSync(outPath, bytes);
  report.push({ name, dims: `${w}x${h}`, frames: frameCount, kb: +(bytes.length / 1024).toFixed(2) });
}

// 1. dots-3 (60x27 @ 3x -> 20x9 CSS, 14 ticks = 1162ms)
{
  const ticks = 14;
  const cfg = { w: 60, h: 27, count: 3, dotDia: 12, gap: 9, baselineY: 24, peakJump: -0.65, dtCycle: 1 / ticks, shutter: 0.58 };
  const frames = Array.from({ length: ticks }, (_, i) => ({
    alpha: renderDotsAlpha({ ...cfg, cyclePos: i / ticks }),
    delayMs: TICK_MS,
  }));
  writeSprite("dots-3.png", 60, 27, frames);
  writeSprite("dots-3-still.png", 60, 27, [{ alpha: renderDotsAlpha({ ...cfg, cyclePos: 0, still: true }), delayMs: 1000 }]);
}

// 2. dots-2 (workspace-badge: 36x21 @ 3x -> 12x7 CSS, 14 ticks = 1162ms)
{
  const ticks = 14;
  const cfg = { w: 36, h: 21, count: 2, dotDia: 10, gap: 6, baselineY: 18.5, peakJump: -0.45, dtCycle: 1 / ticks, shutter: 0.58 };
  const frames = Array.from({ length: ticks }, (_, i) => ({
    alpha: renderDotsAlpha({ ...cfg, cyclePos: i / ticks }),
    delayMs: TICK_MS,
  }));
  writeSprite("dots-2.png", 36, 21, frames);
  writeSprite("dots-2-still.png", 36, 21, [{ alpha: renderDotsAlpha({ ...cfg, cyclePos: 0, still: true }), delayMs: 1000 }]);
}

// 3. dots-1 (micro / compact rail / live pulse / entity card: 24x24 @ 3x -> 8x8 CSS, 14 ticks = 1162ms)
{
  const ticks = 14;
  const frames = Array.from({ length: ticks }, (_, i) => ({
    alpha: renderPulseDotAlpha(24, 24, i / ticks, 1 / ticks, 0.58),
    delayMs: TICK_MS,
  }));
  writeSprite("dots-1.png", 24, 24, frames);
  writeSprite("dots-1-still.png", 24, 24, [{ alpha: renderPulseDotAlpha(24, 24, 0.5, 0, 0, true), delayMs: 1000 }]);
}

// 4. spinner (36x36 @ 3x -> 12x12 CSS, 12 frames * 83ms = 996ms)
{
  const ticks = 12;
  const frames = Array.from({ length: ticks }, (_, i) => ({
    alpha: renderSpinnerAlpha(36, 36, i / ticks, 1 / ticks, 0.55),
    delayMs: TICK_MS,
  }));
  writeSprite("spinner.png", 36, 36, frames);
  writeSprite("spinner-still.png", 36, 36, [{ alpha: renderSpinnerAlpha(36, 36, 0, 0, 0, true), delayMs: 1000 }]);
}

// 5. brand-breathe (48x48 @ 3x -> 16x16 CSS, 14 ticks = 1162ms, opacity 0.56 -> 1.0)
{
  const base = rasterizeBrandBase(48, 48);
  const ticks = 14;
  const frames = Array.from({ length: ticks }, (_, i) => {
    const wave = 0.5 - 0.5 * Math.cos((i / ticks) * Math.PI * 2);
    return { alpha: renderBrandFrame(base, 0.56 + 0.44 * wave), delayMs: TICK_MS };
  });
  writeSprite("brand-breathe.png", 48, 48, frames);
  writeSprite("brand-breathe-still.png", 48, 48, [{ alpha: renderBrandFrame(base, 1.0), delayMs: 1000 }]);
}

// 6. shimmer-dark / shimmer-light (240x4 horizontal alpha masks, 29 ticks * 83ms = 2407ms)
for (const { name, restAlpha } of [
  { name: "shimmer-dark", restAlpha: 0.56 },
  { name: "shimmer-light", restAlpha: 0.65 },
]) {
  const w = 240;
  const h = 4;
  const ticks = 29;
  const frames = Array.from({ length: ticks }, (_, i) => ({
    alpha: renderShimmerAlpha(w, h, -0.5 + (i / ticks) * 2.0, restAlpha),
    delayMs: TICK_MS,
  }));
  writeSprite(`${name}.png`, w, h, frames);
  writeSprite(`${name}-still.png`, w, h, [{ alpha: renderShimmerAlpha(w, h, 0, restAlpha, true), delayMs: 1000 }]);
}

console.log(JSON.stringify(report, null, 2));

import fs from 'node:fs';
import path from 'node:path';
import { TARGET_SHARE_BYTES } from './constants.mjs';

export function escapeFilterPath(filePath) {
  // FFmpeg filtergraph path escaping (critical on Windows C:\...)
  return path
    .resolve(filePath)
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

let cachedFontFile = undefined;

export function resolveSystemFontFile() {
  if (cachedFontFile !== undefined) return cachedFontFile;
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Windows\\Fonts\\arial.ttf',
          'C:\\Windows\\Fonts\\segoeui.ttf',
          'C:\\Windows\\Fonts\\calibri.ttf',
          'C:\\Windows\\Fonts\\tahoma.ttf',
        ]
      : process.platform === 'darwin'
        ? [
            '/System/Library/Fonts/Supplemental/Arial.ttf',
            '/System/Library/Fonts/Helvetica.ttc',
          ]
        : [
            '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
            '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
          ];
  for (const p of candidates) {
    try {
      if (fs.statSync(p).isFile()) {
        cachedFontFile = p;
        return cachedFontFile;
      }
    } catch {
      // continue
    }
  }
  cachedFontFile = null;
  return null;
}

export function escapeDrawtext(text) {
  return String(text ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%')
    .replace(/\r?\n/g, ' ');
}

export function cssColorToFfmpeg(color, fallback = '0x0b0f17') {
  if (!color || typeof color !== 'string') return fallback;
  const trimmed = color.trim();
  const hexMatch = trimmed.match(/^#([0-9a-fA-F]{6})$/);
  if (hexMatch) return `0x${hexMatch[1]}`;
  const hex3Match = trimmed.match(/^#([0-9a-fA-F]{3})$/);
  if (hex3Match) {
    const [r, g, b] = hex3Match[1].split('');
    return `0x${r}${r}${g}${g}${b}${b}`;
  }
  const rgbaMatch = trimmed.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)/i);
  if (rgbaMatch) {
    const r = Number(rgbaMatch[1]).toString(16).padStart(2, '0');
    const g = Number(rgbaMatch[2]).toString(16).padStart(2, '0');
    const b = Number(rgbaMatch[3]).toString(16).padStart(2, '0');
    const a = rgbaMatch[4] !== undefined ? Number(rgbaMatch[4]) : 1;
    return `0x${r}${g}${b}@${Math.max(0, Math.min(1, a)).toFixed(2)}`;
  }
  return fallback;
}

export function computeShareBitrate(durationSec, scaleFactor = 1.0) {
  const AUDIO_BPS = 128_000;
  const OVERHEAD_BPS = 64_000;
  const totalBps = Math.floor(((TARGET_SHARE_BYTES * scaleFactor) * 8) / Math.max(durationSec, 1));
  const videoBps = Math.max(300_000, Math.min(6_000_000, totalBps - AUDIO_BPS - OVERHEAD_BPS));
  return {
    videoBps,
    maxrateBps: Math.round(videoBps * 1.25),
    bufsizeBps: Math.round(videoBps * 2.0),
    audioBps: AUDIO_BPS,
  };
}

// Evaluate static or representative keyframe values / linear expressions for FFmpeg filters
export function getKeyframesFor(clip, property) {
  return (clip.keyframes || [])
    .filter((k) => k.property === property)
    .sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);
}

export function buildLinearScalarExpr(kfs, fallbackValue, relStart, timeVar = 't') {
  if (!kfs || kfs.length === 0) return String(fallbackValue);
  if (kfs.length === 1) return String(kfs[0].value);
  const k0 = kfs[0];
  const k1 = kfs[kfs.length - 1];
  const dt = Math.max(0.001, k1.timeOffsetSec - k0.timeOffsetSec);
  const t0 = (relStart + k0.timeOffsetSec).toFixed(3);
  const t1 = (relStart + k1.timeOffsetSec).toFixed(3);
  const v0 = Number(k0.value);
  const v1 = Number(k1.value);
  return `if(lt(${timeVar},${t0}),${v0},if(gt(${timeVar},${t1}),${v1},${v0}+(${v1 - v0})*(${timeVar}-${t0})/${dt.toFixed(3)}))`;
}

// ============================================================================
// Streaming FFmpeg Runner with -progress pipe:1 Parsing
// ============================================================================

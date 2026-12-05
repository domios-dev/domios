import { EXPORT_PRESET_CONFIGS } from './presets.mjs';

export function buildLoudnormFilter(presetOrLufs, truePeakDbtp = -1) {
  const targetLufs =
    typeof presetOrLufs === 'string'
      ? (EXPORT_PRESET_CONFIGS[presetOrLufs]?.targetLufs ?? -14)
      : Number(presetOrLufs ?? -14);
  const tp =
    typeof presetOrLufs === 'string'
      ? (EXPORT_PRESET_CONFIGS[presetOrLufs]?.truePeakDbtp ?? truePeakDbtp)
      : Number(truePeakDbtp ?? -1);
  return `loudnorm=I=${targetLufs}:TP=${tp}:LRA=11,aresample=48000`;
}

export function buildAspectFramingFilters({ targetW, targetH, framing = null, scaleFlags = 'lanczos' }) {
  const scaleMul = Math.max(1, Number(framing?.scale ?? 1));
  const panX = Number.isFinite(framing?.x) ? Number(framing.x) : 0;
  const panY = Number.isFinite(framing?.y) ? Number(framing.y) : 0;

  const scaledW = Math.max(targetW, Math.round((targetW * scaleMul) / 2) * 2);
  const scaledH = Math.max(targetH, Math.round((targetH * scaleMul) / 2) * 2);

  const xExpr =
    panX === 0
      ? `(iw-${targetW})/2`
      : Math.abs(panX) <= 1
        ? `max(0,min(iw-${targetW},(iw-${targetW})/2+(${panX.toFixed(4)})*(iw-${targetW})/2))`
        : `max(0,min(iw-${targetW},(iw-${targetW})/2+(${Math.round(panX)})))`;

  const yExpr =
    panY === 0
      ? `(ih-${targetH})/2`
      : Math.abs(panY) <= 1
        ? `max(0,min(ih-${targetH},(ih-${targetH})/2+(${panY.toFixed(4)})*(ih-${targetH})/2))`
        : `max(0,min(ih-${targetH},(ih-${targetH})/2+(${Math.round(panY)})))`;

  return [
    `scale=${scaledW}:${scaledH}:force_original_aspect_ratio=increase:flags=${scaleFlags}`,
    `crop=${targetW}:${targetH}:x='${xExpr}':y='${yExpr}'`,
  ];
}

export function buildReelsBlurredFillFilter(inputLabel = 'v4x5', outputLabel = 'vout') {
  return [
    `[${inputLabel}]split=2[${inputLabel}_fg][${inputLabel}_bg]`,
    `[${inputLabel}_bg]scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920,boxblur=24:4,eq=brightness=-0.22:saturation=0.85[${inputLabel}_blur]`,
    `[${inputLabel}_blur][${inputLabel}_fg]overlay=x=0:y=285[${outputLabel}]`,
  ].join(';');
}

export const FFMPEG_BLEND_MODE_MAP = Object.freeze({
  normal: 'normal',
  screen: 'screen',
  multiply: 'multiply',
  overlay: 'overlay',
  add: 'addition',
  lighten: 'lighten',
  darken: 'darken',
  difference: 'difference',
});

export function buildPiecewiseOpacityExpr(kfs, fallbackOpacity = 1, relStart = 0, timeVar = 'T') {
  const clamp01 = (v) => Math.max(0, Math.min(1, Number(v)));
  if (!kfs || kfs.length === 0) return clamp01(fallbackOpacity).toFixed(4);
  const sorted = [...kfs].sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);
  if (sorted.length === 1) return clamp01(sorted[0].value).toFixed(4);

  let expr = clamp01(sorted[sorted.length - 1].value).toFixed(4);
  for (let i = sorted.length - 2; i >= 0; i--) {
    const a = sorted[i];
    const b = sorted[i + 1];
    const t0 = (relStart + a.timeOffsetSec).toFixed(4);
    const t1 = (relStart + b.timeOffsetSec).toFixed(4);
    const v0 = clamp01(a.value);
    const v1 = clamp01(b.value);
    const dt = Math.max(0.0001, b.timeOffsetSec - a.timeOffsetSec).toFixed(4);
    let seg;
    if (Math.abs(v1 - v0) < 1e-5) {
      seg = v0.toFixed(4);
    } else {
      const u = `clip((${timeVar}-${t0})/${dt},0,1)`;
      const easing = a.easing || 'linear';
      let easedU = u;
      if (easing === 'easeIn') {
        easedU = `(${u}*${u})`;
      } else if (easing === 'easeOut') {
        easedU = `(1-(1-${u})*(1-${u}))`;
      } else if (easing === 'easeInOut') {
        easedU = `if(lt(${u},0.5),2*${u}*${u},1-pow(-2*${u}+2,2)/2)`;
      }
      seg = `(${v0.toFixed(4)}+(${(v1 - v0).toFixed(4)})*${easedU})`;
    }
    expr = `if(lt(${timeVar},${t1}),${seg},${expr})`;
  }
  const firstT = (relStart + sorted[0].timeOffsetSec).toFixed(4);
  const firstV = clamp01(sorted[0].value).toFixed(4);
  return `if(lt(${timeVar},${firstT}),${firstV},${expr})`;
}

export function buildDiagonalClayRevealFilter({
  startFrame = 0,
  endFrame,
  lengthFrames,
  direction = 'se',
  bandWidth = 0.08,
  clayLabel = 'clay_in',
  finalLabel = 'final_in',
  outputLabel = 'reveal_out',
} = {}) {
  const sf = Math.max(0, Math.floor(Number(startFrame) || 0));
  const len = Math.max(
    1,
    Math.floor(
      lengthFrames !== undefined
        ? Number(lengthFrames)
        : endFrame !== undefined
          ? Number(endFrame) - sf
          : 24,
    ),
  );
  const bw = Math.max(0.001, Math.min(0.4, Number(bandWidth) || 0.08));
  const halfBw = (bw / 2).toFixed(4);
  const diag =
    direction === 'sw'
      ? '(((W-X)/W)+(Y/H))/2'
      : '((X/W)+(Y/H))/2';
  const progress = `clip((N-${sf})/${len},0,1)`;
  const expr = `if(lte(${diag},${progress}-${halfBw}),B,if(gte(${diag},${progress}+${halfBw}),A,A+(B-A)*((${progress}+${halfBw}-${diag})/${bw.toFixed(4)})))`;
  return `[${clayLabel}][${finalLabel}]blend=all_expr='${expr}'[${outputLabel}]`;
}

export function buildPiecewiseVolumeExpr(kfs, fallbackVolume = 1, relStart = 0, timeVar = 't') {
  if (!kfs || kfs.length === 0) return String(fallbackVolume);
  const sorted = [...kfs].sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);
  if (sorted.length === 1) return Number(sorted[0].value).toFixed(4);

  // Build nested if(lt(t, t_i), interp(i-1, i), ...) expression
  let expr = Number(sorted[sorted.length - 1].value).toFixed(4);
  for (let i = sorted.length - 2; i >= 0; i--) {
    const a = sorted[i];
    const b = sorted[i + 1];
    const t0 = (relStart + a.timeOffsetSec).toFixed(3);
    const t1 = (relStart + b.timeOffsetSec).toFixed(3);
    const v0 = Number(a.value).toFixed(4);
    const v1 = Number(b.value).toFixed(4);
    const dt = Math.max(0.001, b.timeOffsetSec - a.timeOffsetSec).toFixed(3);
    const seg =
      Math.abs(b.value - a.value) < 1e-4
        ? v0
        : `(${v0}+(${(b.value - a.value).toFixed(4)})*(${timeVar}-${t0})/${dt})`;
    expr = `if(lt(${timeVar},${t1}),${seg},${expr})`;
  }
  const firstT = (relStart + sorted[0].timeOffsetSec).toFixed(3);
  const firstV = Number(sorted[0].value).toFixed(4);
  return `if(lt(${timeVar},${firstT}),${firstV},${expr})`;
}

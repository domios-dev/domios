import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  formatBpm,
  formatChannels,
  formatDb,
  formatHz,
  formatLufs,
  formatSampleRate,
  formatSeconds,
  laneHueIndex,
  laneHueVars,
  plural,
} from '../../app/format';
import { useSelection } from '../../app/selection';
import type { PanelProps, ProjectDoc, Sample, Selection, UiModule } from '../../shared/contract';
import {
  drawSpectrogramRgba,
  freqToY,
  SPEC_MIN_HZ,
  timeToX,
  xToTime,
  yToFreq,
  type RgbaImage,
} from './core/draw-spectrogram';
import { drawWaveformRgba } from './core/draw-waveform';
import type { AnalysisResult, StftResult } from './core/types';

const SPEC_VIEW_WIDTH = 640;
const SPEC_IMG_FETCH_WIDTH = 1280;
const SPEC_VIEW_HEIGHT = 160;
const WAVE_VIEW_HEIGHT = 56;
const AXIS_WIDTH = 52;
const AXIS_GAP = 4;

const FREQ_AXIS_TICKS = [50, 100, 200, 500, 1000, 2000, 5000, 10000];

/**
 * Paint an RgbaImage onto an HTMLCanvasElement (shared pixel buffer with PNG renderer).
 */
export function paintRgbaToCanvas(canvas: HTMLCanvasElement, image: RgbaImage): void {
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext?.('2d');
  if (!ctx) return;
  if (typeof ImageData !== 'undefined') {
    const imgData = new ImageData(new Uint8ClampedArray(image.data), image.width, image.height);
    ctx.putImageData(imgData, 0, 0);
  }
}

export function renderSpectrogramToCanvas(
  canvas: HTMLCanvasElement,
  stft: StftResult,
  width = SPEC_VIEW_WIDTH,
  height = SPEC_VIEW_HEIGHT,
): void {
  paintRgbaToCanvas(canvas, drawSpectrogramRgba(stft, { width, height }));
}

export function renderWaveformToCanvas(
  canvas: HTMLCanvasElement,
  mono: Float32Array,
  sampleRate: number,
  width = SPEC_VIEW_WIDTH,
  height = WAVE_VIEW_HEIGHT,
): void {
  paintRgbaToCanvas(canvas, drawWaveformRgba(mono, { width, height, sampleRate }));
}

interface DragState {
  mode: 'rect' | 'band';
  startX: number;
  startY: number;
  curX: number;
  curY: number;
  width: number;
  height: number;
}

interface PeaksResponse {
  peaks?: Array<[number, number]>;
}

function resolveSelectedSample(samples: Sample[], selection: Selection | null): Sample | null {
  if (samples.length === 0) return null;
  if (selection) {
    if (selection.kind === 'spectrogram_region' || selection.kind === 'sample_range') {
      const found = samples.find((s) => s.id === selection.sampleId);
      if (found) return found;
    } else if (selection.kind === 'item') {
      const found = samples.find((s) => s.id === selection.targetId);
      if (found) return found;
    }
  }
  return samples[0];
}

function resolveSampleLaneHueIndex(doc: ProjectDoc, sample: Sample): number | null {
  const directClip = doc.clips.find(
    (c) => c.source.kind === 'sample' && c.source.sampleId === sample.id,
  );
  if (directClip) return laneHueIndex(doc, directClip.laneId);

  const sliceIds = new Set(sample.slices.map((s) => s.id));
  for (const ins of doc.instruments) {
    let matches = ins.source?.sampleId === sample.id || ins.params.sample === sample.id;
    if (!matches && sliceIds.size > 0) {
      for (const [k, val] of Object.entries(ins.params)) {
        if (k === 'map' && val && typeof val === 'object' && !Array.isArray(val)) {
          for (const entry of Object.values(val as Record<string, unknown>)) {
            if (
              entry &&
              typeof entry === 'object' &&
              'slice' in entry &&
              typeof (entry as { slice: unknown }).slice === 'string' &&
              sliceIds.has((entry as { slice: string }).slice)
            ) {
              matches = true;
              break;
            }
          }
        }
        if (matches) break;
      }
    }
    if (matches) {
      const lane = doc.lanes.find((l) => l.instrumentId === ins.id);
      if (lane) return laneHueIndex(doc, lane.id);
    }
  }
  return null;
}

function readCssColor(el: HTMLElement | null, varName: string, fallback: string): string {
  if (typeof window === 'undefined' || typeof getComputedStyle !== 'function') return fallback;
  const fromEl = el ? getComputedStyle(el).getPropertyValue(varName).trim() : '';
  if (fromEl) return fromEl;
  const fromRoot = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
  return fromRoot || fallback;
}

export function parseCssRgb(color: string, fallback: [number, number, number]): [number, number, number] {
  const s = color.trim();
  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return [r, g, b];
    } else if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return [r, g, b];
    }
  }
  const rgbMatch = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i.exec(s);
  if (rgbMatch) {
    const r = Math.max(0, Math.min(255, Math.round(Number(rgbMatch[1]))));
    const g = Math.max(0, Math.min(255, Math.round(Number(rgbMatch[2]))));
    const b = Math.max(0, Math.min(255, Math.round(Number(rgbMatch[3]))));
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return [r, g, b];
  }
  return fallback;
}

function detectLightTheme(): boolean {
  if (typeof document === 'undefined') return false;
  const attr = document.documentElement.getAttribute('data-ct-theme');
  if (attr === 'light') return true;
  if (attr === 'dark' || attr === 'emerald') return false;
  if (typeof window !== 'undefined') {
    const domiosTheme = (window as unknown as { domios?: { theme?: { mode?: string } | string } }).domios?.theme;
    const mode = typeof domiosTheme === 'string' ? domiosTheme : domiosTheme?.mode;
    if (mode === 'light') return true;
    if (mode === 'dark') return false;
    if (typeof getComputedStyle === 'function') {
      const rootStyle = getComputedStyle(document.documentElement);
      if (rootStyle.colorScheme === 'light') return true;
      const bgVar = rootStyle.getPropertyValue('--ct-bg').trim();
      if (bgVar) {
        const [r, g, b] = parseCssRgb(bgVar, [13, 17, 23]);
        return 0.299 * r + 0.587 * g + 0.114 * b > 128;
      }
    }
  }
  return false;
}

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

function useThemeTick(): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const bump = () => setTick((t) => t + 1);
    window.addEventListener('domios-theme-change', bump);
    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(bump);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-ct-theme', 'style', 'class'],
      });
    }
    return () => {
      window.removeEventListener('domios-theme-change', bump);
      observer?.disconnect();
    };
  }, []);
  return tick;
}

function pickTimeStep(durationSec: number): number {
  if (durationSec <= 0.5) return 0.1;
  if (durationSec <= 1.5) return 0.25;
  if (durationSec <= 4) return 0.5;
  if (durationSec <= 10) return 1;
  if (durationSec <= 30) return 5;
  return 10;
}

function buildTimeTicks(durationSec: number): Array<{ sec: number; pct: number; align: 'left' | 'center' | 'right' }> {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return [];
  const step = pickTimeStep(durationSec);
  const ticks: Array<{ sec: number; pct: number; align: 'left' | 'center' | 'right' }> = [
    { sec: 0, pct: 0, align: 'left' },
  ];
  for (let t = step; t < durationSec; t += step) {
    const pct = (t / durationSec) * 100;
    if (pct >= 10 && pct <= 90) {
      ticks.push({ sec: t, pct, align: 'center' });
    }
  }
  ticks.push({ sec: durationSec, pct: 100, align: 'right' });
  return ticks;
}

function formatEngineLabel(engine: string): string {
  switch (engine.toLowerCase()) {
    case 'fm':
      return 'FM';
    case 'additive':
      return 'Additive';
    case 'subtractive':
      return 'Subtractive';
    case 'wavetable':
      return 'Wavetable';
    case 'sampler':
      return 'Sampler';
    default:
      return engine.replace(/^./, (c) => c.toUpperCase());
  }
}

function formatSoundClass(soundClass: string): string {
  return soundClass.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

const ENVELOPE_MAX_CHARS = 28;

export function formatEnvelopeSummaryParts(
  attackMs: number,
  decayMs: number,
): { attackValue: string; attackLabel: string; decayValue: string; decayLabel: string } {
  const attackValue = formatSeconds(attackMs / 1000, { ms: true });
  const decayValue = formatSeconds(decayMs / 1000, { ms: true });
  const full = `${attackValue} attack · ${decayValue} decay`;
  if (full.length > ENVELOPE_MAX_CHARS) {
    return { attackValue, attackLabel: 'atk', decayValue, decayLabel: 'dec' };
  }
  return { attackValue, attackLabel: 'attack', decayValue, decayLabel: 'decay' };
}

export function AnalysisPanel(props: PanelProps): React.ReactElement {
  const { slug, doc, revision, changedIds, api } = props;
  const selection = useSelection((s) => s.selection);
  const setSelection = useSelection((s) => s.set);
  const themeTick = useThemeTick();

  const [manualSampleId, setManualSampleId] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<AnalysisResult | null>(null);
  const [peaks, setPeaks] = useState<Array<[number, number]>>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [playheadSec, setPlayheadSec] = useState<number | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const specBoxRef = useRef<HTMLDivElement | null>(null);
  const specImgRef = useRef<HTMLImageElement | null>(null);
  const specCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const axisRef = useRef<HTMLDivElement | null>(null);
  const waveCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [specImgVersion, setSpecImgVersion] = useState(0);
  const [lightRemapReady, setLightRemapReady] = useState(false);

  const isLightTheme = useMemo(() => detectLightTheme(), [themeTick]);

  const activeSample = useMemo(() => {
    if (manualSampleId) {
      const manual = doc.samples.find((s) => s.id === manualSampleId);
      if (manual) return manual;
    }
    return resolveSelectedSample(doc.samples, selection);
  }, [doc.samples, manualSampleId, selection]);

  const laneHueIdx = useMemo(
    () => (activeSample ? resolveSampleLaneHueIndex(doc, activeSample) : null),
    [doc, activeSample],
  );
  const laneHue = laneHueIdx !== null ? laneHueVars(laneHueIdx) : null;

  // Listen to shared transport playhead events (CONTRACT §9)
  useEffect(() => {
    const onPlayhead = (ev: Event) => {
      const detail = (ev as CustomEvent<{ beat: number; sec: number; playing: boolean }>).detail;
      if (!detail) return;
      setPlayheadSec(detail.playing ? detail.sec : null);
    };
    window.addEventListener('aus:playhead', onPlayhead);
    return () => window.removeEventListener('aus:playhead', onPlayhead);
  }, []);

  // Fetch analysis JSON and waveform peaks for the active sample
  useEffect(() => {
    if (!activeSample) {
      setAnalysis(null);
      setPeaks([]);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .get<AnalysisResult>(
        `projects/${encodeURIComponent(slug)}/samples/${encodeURIComponent(activeSample.id)}/analysis.json`,
      )
      .then((data) => {
        if (!cancelled) {
          setAnalysis(data);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setAnalysis(null);
          setError(err instanceof Error ? err.message : 'Unable to load analysis');
          setLoading(false);
        }
      });

    api
      .get<PeaksResponse>(
        `projects/${encodeURIComponent(slug)}/samples/${encodeURIComponent(activeSample.id)}/peaks?px=600`,
      )
      .then((res) => {
        if (!cancelled) {
          setPeaks(Array.isArray(res?.peaks) ? res.peaks : []);
        }
      })
      .catch(() => {
        if (!cancelled) setPeaks([]);
      });

    return () => {
      cancelled = true;
    };
  }, [api, slug, activeSample?.id, activeSample?.sha256, revision]);

  // Draw waveform peaks on token canvas in the lane hue (or --ct-fg at 70%)
  useEffect(() => {
    const canvas = waveCanvasRef.current;
    if (!canvas || !activeSample) return;
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return;

    const width = canvas.width;
    const height = canvas.height;
    ctx.clearRect(0, 0, width, height);

    ctx.strokeStyle = readCssColor(canvas, '--ct-border', 'rgba(128, 128, 128, 0.25)');
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, height / 2);
    ctx.lineTo(width, height / 2);
    ctx.stroke();

    if (peaks.length > 0) {
      if (laneHueIdx !== null) {
        ctx.fillStyle = readCssColor(canvas, `--aus-hue-${laneHueIdx}`, '#3b82f6');
        ctx.globalAlpha = 1;
      } else {
        ctx.fillStyle = readCssColor(canvas, '--ct-fg', '#c9d1d9');
        ctx.globalAlpha = 0.7;
      }
      const step = width / peaks.length;
      const mid = height / 2;
      for (let i = 0; i < peaks.length; i += 1) {
        const [minV, maxV] = peaks[i];
        const yTop = mid - maxV * (height * 0.44);
        const yBot = mid - minV * (height * 0.44);
        const barH = Math.max(1, yBot - yTop);
        ctx.fillRect(i * step, yTop, Math.max(1, step - 0.5), barH);
      }
      ctx.globalAlpha = 1;
    }
  }, [activeSample, peaks, laneHueIdx, themeTick]);

  const durationSec = analysis?.sound.durationSec ?? activeSample?.durationSec ?? 0;
  const maxHz = (analysis?.sound.sampleRate ?? activeSample?.sampleRate ?? doc.sampleRate) / 2;
  const minHz = SPEC_MIN_HZ;
  const timeTicks = useMemo(() => buildTimeTicks(durationSec), [durationSec]);

  const commitDrag = useCallback(
    (st: DragState) => {
      if (!activeSample || durationSec <= 0) return;
      const y1 = Math.max(0, Math.min(st.height, st.startY));
      const y2 = Math.max(0, Math.min(st.height, st.curY));
      const fA = yToFreq(y1, st.height, minHz, maxHz);
      const fB = yToFreq(y2, st.height, minHz, maxHz);
      const lowHz = Math.round(Math.min(fA, fB) * 10) / 10;
      const highHz = Math.round(Math.max(fA, fB) * 10) / 10;

      if (st.mode === 'band') {
        setSelection({
          kind: 'spectrogram_region',
          sampleId: activeSample.id,
          startSec: 0,
          endSec: Math.round(durationSec * 1000) / 1000,
          lowHz,
          highHz,
        });
      } else {
        const x1 = Math.max(0, Math.min(st.width, st.startX));
        const x2 = Math.max(0, Math.min(st.width, st.curX));
        const tA = xToTime(x1, durationSec, st.width);
        const tB = xToTime(x2, durationSec, st.width);
        setSelection({
          kind: 'spectrogram_region',
          sampleId: activeSample.id,
          startSec: Math.round(Math.min(tA, tB) * 1000) / 1000,
          endSec: Math.round(Math.max(tA, tB) * 1000) / 1000,
          lowHz,
          highHz,
        });
      }
    },
    [activeSample, durationSec, minHz, maxHz, setSelection],
  );

  const getLocalCoords = (el: HTMLElement | null, clientX: number, clientY: number, fallbackW: number, fallbackH: number) => {
    const rect = el?.getBoundingClientRect();
    const width = rect && rect.width > 0 ? rect.width : fallbackW;
    const height = rect && rect.height > 0 ? rect.height : fallbackH;
    const left = rect ? rect.left : 0;
    const top = rect ? rect.top : 0;
    return {
      x: Math.max(0, Math.min(width, clientX - left)),
      y: Math.max(0, Math.min(height, clientY - top)),
      width,
      height,
    };
  };

  const startDrag = (mode: 'rect' | 'band', clientX: number, clientY: number) => {
    const el = mode === 'rect' ? specBoxRef.current : axisRef.current;
    const { x, y, width, height } = getLocalCoords(
      el,
      clientX,
      clientY,
      mode === 'rect' ? SPEC_VIEW_WIDTH : AXIS_WIDTH,
      SPEC_VIEW_HEIGHT,
    );
    const next: DragState = { mode, startX: x, startY: y, curX: x, curY: y, width, height };
    dragRef.current = next;
    setDrag(next);
  };

  const moveDrag = (clientX: number, clientY: number) => {
    const cur = dragRef.current;
    if (!cur) return;
    const el = cur.mode === 'rect' ? specBoxRef.current : axisRef.current;
    const { x, y, width, height } = getLocalCoords(
      el,
      clientX,
      clientY,
      cur.width,
      cur.height,
    );
    const next: DragState = { ...cur, curX: x, curY: y, width, height };
    dragRef.current = next;
    setDrag(next);
  };

  const finishDrag = (clientX?: number, clientY?: number) => {
    const cur = dragRef.current;
    if (!cur) return;
    let finalState = cur;
    if (clientX !== undefined && clientY !== undefined) {
      const el = cur.mode === 'rect' ? specBoxRef.current : axisRef.current;
      const { x, y, width, height } = getLocalCoords(el, clientX, clientY, cur.width, cur.height);
      finalState = { ...cur, curX: x, curY: y, width, height };
    }
    dragRef.current = null;
    setDrag(null);
    commitDrag(finalState);
  };

  const analysisId = analysis?.analysisId;
  const isHighlighted = Boolean(
    (analysisId && changedIds.has(analysisId)) || (activeSample && changedIds.has(activeSample.id)),
  );

  // Active region overlay rectangle (from live drag or committed spectrogram_region selection)
  const overlayStyle = useMemo(() => {
    if (drag) {
      const top = Math.min(drag.startY, drag.curY);
      const h = Math.abs(drag.curY - drag.startY);
      if (drag.mode === 'band') {
        return { left: '0%', width: '100%', top: `${(top / drag.height) * 100}%`, height: `${(h / drag.height) * 100}%` };
      }
      const left = Math.min(drag.startX, drag.curX);
      const w = Math.abs(drag.curX - drag.startX);
      return {
        left: `${(left / drag.width) * 100}%`,
        width: `${(w / drag.width) * 100}%`,
        top: `${(top / drag.height) * 100}%`,
        height: `${(h / drag.height) * 100}%`,
      };
    }
    if (
      selection &&
      selection.kind === 'spectrogram_region' &&
      activeSample &&
      selection.sampleId === activeSample.id &&
      durationSec > 0
    ) {
      const x1 = timeToX(selection.startSec, durationSec, SPEC_VIEW_WIDTH);
      const x2 = timeToX(selection.endSec, durationSec, SPEC_VIEW_WIDTH);
      const yTop = freqToY(selection.highHz, SPEC_VIEW_HEIGHT, minHz, maxHz);
      const yBot = freqToY(selection.lowHz, SPEC_VIEW_HEIGHT, minHz, maxHz);
      return {
        left: `${(x1 / SPEC_VIEW_WIDTH) * 100}%`,
        width: `${Math.max(1, ((x2 - x1) / SPEC_VIEW_WIDTH) * 100)}%`,
        top: `${(yTop / SPEC_VIEW_HEIGHT) * 100}%`,
        height: `${Math.max(1, ((yBot - yTop) / SPEC_VIEW_HEIGHT) * 100)}%`,
      };
    }
    return null;
  }, [drag, selection, activeSample, durationSec, minHz, maxHz]);

  const specImgUrl = activeSample
    ? api.url(
        `projects/${encodeURIComponent(slug)}/samples/${encodeURIComponent(activeSample.id)}/spectrogram.png?w=${SPEC_IMG_FETCH_WIDTH}&h=${SPEC_VIEW_HEIGHT}`,
      )
    : null;

  // Remap the server-rendered spectrogram onto a light-anchored sequential palette in Light mode.
  // Dark and Emerald keep the Inferno PNG untouched.
  useEffect(() => {
    const canvas = specCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return;

    if (!isLightTheme || !specImgUrl) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      setLightRemapReady(false);
      return;
    }

    const img = specImgRef.current;
    if (!img || !img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      setLightRemapReady(false);
      return;
    }

    try {
      const srcX = Math.round(img.naturalWidth * 0.016);
      const srcW = Math.max(1, img.naturalWidth - srcX);
      const targetW = SPEC_IMG_FETCH_WIDTH;
      const targetH = SPEC_VIEW_HEIGHT;
      canvas.width = targetW;
      canvas.height = targetH;
      ctx.drawImage(img, srcX, 0, srcW, img.naturalHeight, 0, 0, targetW, targetH);

      const raw = ctx.getImageData(0, 0, targetW, targetH);
      const bgRgb = parseCssRgb(readCssColor(canvas, '--ct-bg', '#f4f6fa'), [244, 246, 250]);
      const accentVar = laneHueIdx !== null ? `--aus-hue-${laneHueIdx}` : '--ct-accent';
      const accentRgb = parseCssRgb(readCssColor(canvas, accentVar, '#2563eb'), [37, 99, 235]);
      const remapped = remapSpectrogramToLightRgba(
        { width: targetW, height: targetH, data: raw.data },
        bgRgb,
        accentRgb,
      );
      if (typeof ImageData !== 'undefined') {
        ctx.putImageData(
          new ImageData(new Uint8ClampedArray(remapped.data), remapped.width, remapped.height),
          0,
          0,
        );
        setLightRemapReady(true);
      }
    } catch {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      setLightRemapReady(false);
    }
  }, [isLightTheme, themeTick, laneHueIdx, specImgUrl, specImgVersion]);

  // Readout values via src/app/format.ts
  const fundamentalDisplay = analysis
    ? analysis.f0.medianHz !== null
      ? `${analysis.f0.note ? `${analysis.f0.note} · ` : ''}${formatHz(analysis.f0.medianHz)}`
      : 'Unpitched'
    : '—';
  const partialsDisplay = analysis ? plural(analysis.partials.length, 'partial') : '—';
  const lufsRaw = analysis
    ? ((analysis.sound as { loudnessLufs?: number }).loudnessLufs ?? analysis.sound.rmsDbfs - 0.691)
    : null;
  const lufsDisplay = lufsRaw !== null && Number.isFinite(lufsRaw) ? formatLufs(lufsRaw) : '—';
  const peakDisplay =
    analysis && Number.isFinite(analysis.sound.peakDbfs) ? formatDb(analysis.sound.peakDbfs) : '—';
  const envelopeParts = analysis
    ? formatEnvelopeSummaryParts(analysis.envelope.attackMs, analysis.envelope.decay20dBMs)
    : null;

  const sansStyle: React.CSSProperties = {
    fontFamily: 'var(--ct-font-ui, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif)',
  };
  const monoStyle: React.CSSProperties = {
    fontFamily: 'var(--ct-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontVariantNumeric: 'tabular-nums',
  };

  return (
    <section
      aria-label="Analysis"
      data-agent-id="editor:analysis"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        height: '100%',
        overflowY: 'auto',
        padding: '10px 12px',
        color: 'var(--ct-fg)',
        background: 'var(--ct-surface)',
        borderTop: isHighlighted ? '1px solid var(--ct-accent)' : 'none',
        fontSize: '12px',
      }}
    >
      <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <h2 style={{ margin: 0, fontSize: '12px', fontWeight: 600, color: 'var(--ct-fg)' }}>Analysis</h2>
          {doc.samples.length > 0 && (
            <div
              role="tablist"
              aria-label="Samples"
              style={{
                display: 'inline-flex',
                gap: '2px',
                flexWrap: 'wrap',
                padding: '2px',
                borderRadius: '4px',
                background: 'var(--ct-bg)',
                border: '1px solid var(--ct-border)',
              }}
            >
              {doc.samples.map((s) => {
                const selected = activeSample?.id === s.id;
                return (
                  <button
                    key={s.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    aria-label={`Sample ${s.name}`}
                    data-agent-id={`sample:${s.id}`}
                    onClick={() => {
                      setManualSampleId(s.id);
                      setSelection({ kind: 'item', targetId: s.id });
                    }}
                    style={{
                      padding: '2px 8px',
                      borderRadius: '3px',
                      border: selected ? '1px solid var(--ct-border)' : '1px solid transparent',
                      background: selected ? 'var(--ct-bg-active, var(--ct-surface))' : 'transparent',
                      color: selected ? 'var(--ct-fg)' : 'var(--ct-muted-fg)',
                      fontWeight: selected ? 500 : 400,
                      cursor: 'pointer',
                      fontSize: '11px',
                    }}
                  >
                    {s.name}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {activeSample && (
          <div style={{ ...monoStyle, fontSize: '11px', color: 'var(--ct-muted-fg)' }}>
            {formatSeconds(durationSec)} · {formatSampleRate(analysis?.sound.sampleRate ?? activeSample.sampleRate)} ·{' '}
            {formatChannels(analysis?.sound.channels ?? activeSample.channels)}
          </div>
        )}
      </header>

      {!activeSample && (
        <p style={{ margin: 0, color: 'var(--ct-muted-fg)' }}>
          No samples in this project yet.
        </p>
      )}

      {activeSample && (
        <div
          data-agent-id={activeSample.id}
          aria-label={`Analysis for ${activeSample.name}`}
          style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}
        >
          {/* Readout row: fundamental (note + Hz), partials count, loudness (LUFS), peak (dB) — no doubled units */}
          <div
            role="group"
            aria-label="Analysis readout"
            data-testid="analysis-readout"
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: '6px 18px',
              padding: '6px 10px',
              borderRadius: '4px',
              background: 'var(--ct-bg)',
              border: '1px solid var(--ct-border)',
              fontSize: '11px',
            }}
          >
            <div style={{ display: 'inline-flex', alignItems: 'baseline', gap: '6px' }}>
              <span style={{ ...sansStyle, color: 'var(--ct-muted-fg)' }}>Fundamental</span>
              <span data-testid="readout-fundamental" style={{ ...monoStyle, color: 'var(--ct-fg)', fontWeight: 500 }}>
                {fundamentalDisplay}
              </span>
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'baseline', gap: '6px' }}>
              {!analysis && <span style={{ ...sansStyle, color: 'var(--ct-muted-fg)' }}>Partials</span>}
              <span data-testid="readout-partials" style={{ ...monoStyle, color: 'var(--ct-fg)', fontWeight: 500 }}>
                {partialsDisplay}
              </span>
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'baseline', gap: '6px' }}>
              <span style={{ ...sansStyle, color: 'var(--ct-muted-fg)' }}>Loudness</span>
              <span data-testid="readout-lufs" style={{ ...monoStyle, color: 'var(--ct-fg)', fontWeight: 500 }}>
                {lufsDisplay}
              </span>
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'baseline', gap: '6px' }}>
              <span style={{ ...sansStyle, color: 'var(--ct-muted-fg)' }}>Peak</span>
              <span data-testid="readout-peak" style={{ ...monoStyle, color: 'var(--ct-fg)', fontWeight: 500 }}>
                {peakDisplay}
              </span>
            </div>
          </div>

          {/* Spectrogram + single DOM Frequency axis (no doubled y labels) */}
          <div style={{ display: 'flex', alignItems: 'stretch', gap: `${AXIS_GAP}px` }}>
            <div
              ref={axisRef}
              role="slider"
              tabIndex={0}
              aria-label="Frequency axis"
              aria-valuemin={minHz}
              aria-valuemax={Math.round(maxHz)}
              aria-valuenow={Math.round(analysis?.summary.centroidHz ?? 1000)}
              data-testid="analysis-freq-axis"
              onMouseDown={(e) => startDrag('band', e.clientX, e.clientY)}
              onMouseMove={(e) => moveDrag(e.clientX, e.clientY)}
              onMouseUp={(e) => finishDrag(e.clientX, e.clientY)}
              onPointerDown={(e) => {
                if (!dragRef.current) startDrag('band', e.clientX, e.clientY);
              }}
              onPointerMove={(e) => moveDrag(e.clientX, e.clientY)}
              onPointerUp={(e) => finishDrag(e.clientX, e.clientY)}
              style={{
                position: 'relative',
                width: `${AXIS_WIDTH}px`,
                height: `${SPEC_VIEW_HEIGHT}px`,
                background: 'var(--ct-bg)',
                border: '1px solid var(--ct-border)',
                borderRadius: '4px',
                cursor: 'ns-resize',
                userSelect: 'none',
                flexShrink: 0,
              }}
            >
              {FREQ_AXIS_TICKS.filter((hz) => hz > minHz && hz < maxHz).map((hz) => {
                const topPct = (freqToY(hz, SPEC_VIEW_HEIGHT, minHz, maxHz) / SPEC_VIEW_HEIGHT) * 100;
                return (
                  <span
                    key={hz}
                    data-freq-tick={hz}
                    style={{
                      ...monoStyle,
                      position: 'absolute',
                      right: '4px',
                      top: `${topPct}%`,
                      transform: 'translateY(-50%)',
                      fontSize: '10px',
                      fontStyle: 'normal',
                      color: 'var(--ct-muted-fg)',
                      pointerEvents: 'none',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {formatHz(hz)}
                  </span>
                );
              })}
            </div>

            <div
              ref={specBoxRef}
              role="img"
              aria-label={`Spectrogram of ${activeSample.name}`}
              data-testid="analysis-spectrogram-frame"
              data-spectrogram-theme={isLightTheme ? 'light' : 'dark'}
              onMouseDown={(e) => startDrag('rect', e.clientX, e.clientY)}
              onMouseMove={(e) => moveDrag(e.clientX, e.clientY)}
              onMouseUp={(e) => finishDrag(e.clientX, e.clientY)}
              onPointerDown={(e) => {
                if (!dragRef.current) startDrag('rect', e.clientX, e.clientY);
              }}
              onPointerMove={(e) => moveDrag(e.clientX, e.clientY)}
              onPointerUp={(e) => finishDrag(e.clientX, e.clientY)}
              style={{
                position: 'relative',
                flex: 1,
                height: `${SPEC_VIEW_HEIGHT}px`,
                background: 'var(--ct-bg)',
                border: '1px solid var(--ct-border)',
                borderRadius: '4px',
                overflow: 'hidden',
                cursor: 'crosshair',
                userSelect: 'none',
              }}
            >
              {specImgUrl && (
                <img
                  ref={specImgRef}
                  src={specImgUrl}
                  alt={`Spectrogram image for ${activeSample.name}`}
                  draggable={false}
                  onLoad={() => setSpecImgVersion((v) => v + 1)}
                  style={{
                    // Clip the left 1.6% (~20px of 1280px) where the PNG bakes in tiny bitmap ticks
                    // so only the single crisp DOM frequency axis is shown.
                    width: '101.6%',
                    maxWidth: 'none',
                    marginLeft: '-1.6%',
                    height: '100%',
                    display: 'block',
                    opacity: isLightTheme ? 0 : 1,
                    pointerEvents: 'none',
                  }}
                />
              )}
              <canvas
                ref={specCanvasRef}
                data-testid="analysis-spectrogram-canvas"
                data-light-remapped={isLightTheme && lightRemapReady ? 'true' : 'false'}
                aria-label={`Spectrogram canvas for ${activeSample.name}`}
                width={SPEC_VIEW_WIDTH}
                height={SPEC_VIEW_HEIGHT}
                style={{
                  position: 'absolute',
                  inset: 0,
                  width: '100%',
                  height: '100%',
                  pointerEvents: 'none',
                }}
              />
              {overlayStyle && (
                <div
                  aria-label="Selected spectrogram region"
                  style={{
                    position: 'absolute',
                    ...overlayStyle,
                    border: '1px solid var(--ct-accent)',
                    background: 'color-mix(in srgb, var(--ct-accent) 20%, transparent)',
                    pointerEvents: 'none',
                  }}
                />
              )}
              {playheadSec !== null && durationSec > 0 && (
                <div
                  aria-hidden="true"
                  style={{
                    position: 'absolute',
                    top: 0,
                    bottom: 0,
                    left: `${Math.min(100, Math.max(0, (playheadSec / durationSec) * 100))}%`,
                    width: '1px',
                    background: 'var(--ct-accent)',
                    pointerEvents: 'none',
                  }}
                />
              )}
            </div>
          </div>

          {/* Token-styled waveform canvas drawn in lane hue (or --ct-fg at 70%) + crisp >=11px non-italic time axis */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', marginLeft: `${AXIS_WIDTH + AXIS_GAP}px` }}>
            <div
              style={{
                position: 'relative',
                height: `${WAVE_VIEW_HEIGHT}px`,
                background: 'var(--ct-bg)',
                border: '1px solid var(--ct-border)',
                borderRadius: '4px',
                overflow: 'hidden',
              }}
            >
              <canvas
                ref={waveCanvasRef}
                width={SPEC_VIEW_WIDTH}
                height={WAVE_VIEW_HEIGHT}
                aria-label={`Waveform of ${activeSample.name}`}
                data-testid="analysis-waveform-canvas"
                data-lane-hue={laneHueIdx !== null ? String(laneHueIdx) : 'none'}
                data-wave-color={laneHue ? laneHue.hue : 'var(--ct-fg)'}
                data-wave-alpha={laneHue ? '1' : '0.7'}
                style={{
                  width: '100%',
                  height: '100%',
                  display: 'block',
                  backgroundColor: 'var(--ct-bg)',
                }}
              />
              {playheadSec !== null && durationSec > 0 && (
                <div
                  aria-hidden="true"
                  style={{
                    position: 'absolute',
                    top: 0,
                    bottom: 0,
                    left: `${Math.min(100, Math.max(0, (playheadSec / durationSec) * 100))}%`,
                    width: '1px',
                    background: 'var(--ct-accent)',
                    pointerEvents: 'none',
                  }}
                />
              )}
            </div>

            {timeTicks.length > 0 && (
              <div
                data-testid="analysis-time-axis"
                aria-label="Time axis"
                style={{
                  position: 'relative',
                  height: '16px',
                  userSelect: 'none',
                }}
              >
                {timeTicks.map((tk) => (
                  <span
                    key={tk.sec}
                    data-time-tick={tk.sec}
                    style={{
                      ...monoStyle,
                      position: 'absolute',
                      top: 0,
                      ...(tk.align === 'left'
                        ? { left: 0 }
                        : tk.align === 'right'
                          ? { right: 0 }
                          : { left: `${tk.pct}%`, transform: 'translateX(-50%)' }),
                      fontSize: '11px',
                      fontStyle: 'normal',
                      lineHeight: '16px',
                      color: 'var(--ct-muted-fg)',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {formatSeconds(tk.sec)}
                  </span>
                ))}
              </div>
            )}
          </div>

          {loading && (
            <p style={{ margin: 0, color: 'var(--ct-muted-fg)' }}>Loading analysis…</p>
          )}
          {error && (
            <p role="alert" style={{ margin: 0, color: 'var(--ct-err)' }}>
              {error}
            </p>
          )}

          {/* Summary definition list */}
          {analysis && (
            <>
              <dl
                aria-label="Spectral summary"
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(min(185px, 100%), 1fr))',
                  gap: '6px 12px',
                  margin: 0,
                  padding: '8px 10px',
                  background: 'var(--ct-bg)',
                  border: '1px solid var(--ct-border)',
                  borderRadius: '4px',
                }}
              >
                <div>
                  <dt style={{ color: 'var(--ct-muted-fg)', fontSize: '11px' }}>Class</dt>
                  <dd style={{ margin: 0, color: 'var(--ct-fg)' }}>
                    {formatSoundClass(analysis.summary.soundClass)}
                  </dd>
                </div>
                <div>
                  <dt style={{ color: 'var(--ct-muted-fg)', fontSize: '11px' }}>Fundamental</dt>
                  <dd style={{ ...monoStyle, margin: 0, color: 'var(--ct-fg)' }}>
                    {fundamentalDisplay}
                  </dd>
                </div>
                <div>
                  <dt style={{ color: 'var(--ct-muted-fg)', fontSize: '11px' }}>Centroid</dt>
                  <dd style={{ ...monoStyle, margin: 0, color: 'var(--ct-fg)' }}>
                    {formatHz(analysis.summary.centroidHz)}
                  </dd>
                </div>
                <div>
                  <dt style={{ color: 'var(--ct-muted-fg)', fontSize: '11px' }}>Rolloff 85%</dt>
                  <dd style={{ ...monoStyle, margin: 0, color: 'var(--ct-fg)' }}>
                    {formatHz(analysis.summary.rolloff85Hz)}
                  </dd>
                </div>
                <div>
                  <dt style={{ color: 'var(--ct-muted-fg)', fontSize: '11px' }}>Noise ratio</dt>
                  <dd
                    data-testid="summary-noise-ratio"
                    style={{ ...monoStyle, margin: 0, color: 'var(--ct-fg)' }}
                  >
                    {analysis.noise.ratio.toFixed(2)}
                  </dd>
                </div>
                {envelopeParts && (
                  <div>
                    <dt style={{ color: 'var(--ct-muted-fg)', fontSize: '11px' }}>Envelope</dt>
                    <dd
                      data-testid="summary-envelope"
                      style={{ ...sansStyle, margin: 0, color: 'var(--ct-fg)', whiteSpace: 'nowrap' }}
                    >
                      <span data-testid="summary-envelope-attack" style={monoStyle}>
                        {envelopeParts.attackValue}
                      </span>
                      {` ${envelopeParts.attackLabel} · `}
                      <span data-testid="summary-envelope-decay" style={monoStyle}>
                        {envelopeParts.decayValue}
                      </span>
                      {` ${envelopeParts.decayLabel}`}
                    </dd>
                  </div>
                )}
                <div>
                  <dt style={{ color: 'var(--ct-muted-fg)', fontSize: '11px' }}>Suggested engine</dt>
                  <dd style={{ margin: 0, color: 'var(--ct-fg)' }}>
                    {formatEngineLabel(analysis.suggest.engine)}
                  </dd>
                </div>
                {analysis.onsets.tempo && (
                  <div>
                    <dt style={{ color: 'var(--ct-muted-fg)', fontSize: '11px' }}>Tempo</dt>
                    <dd style={{ ...monoStyle, margin: 0, color: 'var(--ct-fg)' }}>
                      {formatBpm(analysis.onsets.tempo.bpm)}
                    </dd>
                  </div>
                )}
              </dl>

              {/* Partials table */}
              {analysis.partials.length > 0 && (
                <table
                  aria-label="Partials"
                  style={{
                    width: '100%',
                    borderCollapse: 'collapse',
                    fontSize: '11px',
                    color: 'var(--ct-fg)',
                  }}
                >
                  <thead>
                    <tr style={{ textAlign: 'left', borderBottom: '1px solid var(--ct-border)', color: 'var(--ct-muted-fg)' }}>
                      <th style={{ padding: '4px 6px', fontWeight: 500 }}>Partial</th>
                      <th style={{ padding: '4px 6px', fontWeight: 500 }}>Frequency</th>
                      <th style={{ padding: '4px 6px', fontWeight: 500 }}>Ratio</th>
                      <th style={{ padding: '4px 6px', fontWeight: 500 }}>Level</th>
                      <th style={{ padding: '4px 6px', fontWeight: 500 }}>Decay (t60)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {analysis.partials.slice(0, 16).map((p) => (
                      <tr
                        key={p.index}
                        style={{ borderBottom: '1px solid var(--ct-border-subtle, var(--ct-border))' }}
                      >
                        <td style={{ ...monoStyle, padding: '3px 6px' }}>p{p.index}</td>
                        <td style={{ ...monoStyle, padding: '3px 6px' }}>{formatHz(p.freqHz)}</td>
                        <td style={{ ...monoStyle, padding: '3px 6px' }}>{p.ratio.toFixed(3)}</td>
                        <td style={{ ...monoStyle, padding: '3px 6px' }}>{formatDb(p.levelDb)}</td>
                        <td style={{ ...monoStyle, padding: '3px 6px' }}>
                          {p.t60Sec !== null ? formatSeconds(p.t60Sec) : 'Sustained'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}

const analysisUiModule: UiModule = {
  panels: [
    {
      id: 'analysis',
      title: 'Analysis',
      region: 'centre-bottom',
      order: 40,
      component: AnalysisPanel,
    },
  ],
};

export default analysisUiModule;

import type { Ask, AutoParam, Pattern, Pcm, ProjectDoc } from '../../../shared/contract';
import { drawSpectrogramRgba, type RgbaImage } from '../../analysis/core/draw-spectrogram';
import { drawWaveformRgba } from '../../analysis/core/draw-waveform';
import { encodeRgbaToPng } from '../../analysis/core/png';
import { computeStft, downmixToMono } from '../../analysis/core/stft';
import { evalAutomationAtBeat } from '../../render/core/fx/automation';
import {
  blitCanvas,
  createCanvas,
  drawHLine,
  drawRect,
  drawText5x7,
  drawVLine,
  fillRect,
  setPixel,
  type Rgb,
} from './canvas';
import { midiToNoteName } from './music';

export const LOOK_ARRANGEMENT_DEFAULT_W = 960;
export const LOOK_ARRANGEMENT_DEFAULT_H = 360;
export const LOOK_PATTERN_DEFAULT_W = 800;
export const LOOK_PATTERN_DEFAULT_H = 320;
export const LOOK_MIX_DEFAULT_W = 960;
export const LOOK_MIX_DEFAULT_H = 420;
export const LOOK_SAMPLE_SPEC_W = 800;
export const LOOK_SAMPLE_SPEC_H = 256;
export const LOOK_SAMPLE_WAVE_W = 800;
export const LOOK_SAMPLE_WAVE_H = 128;

// Studio dark palette (deterministic)
const BG_DARK: Rgb = [15, 17, 23];
const HEADER_BG: Rgb = [24, 28, 38];
const SIDEBAR_BG: Rgb = [20, 23, 32];
const ROW_EVEN: Rgb = [18, 21, 29];
const ROW_ODD: Rgb = [22, 26, 36];
const GRID_BAR: Rgb = [68, 76, 96];
const GRID_BEAT: Rgb = [36, 41, 54];
const BORDER_COLOR: Rgb = [52, 58, 74];
const TEXT_BRIGHT: Rgb = [228, 234, 246];
const TEXT_MUTED: Rgb = [148, 158, 178];
const SECTION_BG: Rgb = [42, 62, 92];
const SECTION_BORDER: Rgb = [92, 138, 198];
const COMMENT_AMBER: Rgb = [245, 178, 52];

const LANE_PALETTE: readonly Rgb[] = [
  [76, 154, 238],
  [82, 196, 146],
  [226, 146, 76],
  [176, 120, 236],
  [228, 108, 140],
  [92, 192, 212],
];

const BLACK_KEY_PCS = new Set([1, 3, 6, 8, 10]);

function normalizeAutoValueForPlot(param: AutoParam, value: number): number {
  switch (param) {
    case 'filter.cutoff': {
      const clamped = Math.max(20, Math.min(20000, value));
      return Math.log(clamped / 20) / Math.log(20000 / 20);
    }
    case 'filter.res':
    case 'drive.amount':
      return Math.max(0, Math.min(1, value));
    case 'gain':
    case 'master.gain':
      return Math.max(0, Math.min(1, (value + 60) / 72));
    case 'pan':
    case 'master.punch.attack':
      return Math.max(0, Math.min(1, (value + 1) * 0.5));
    case 'master.pump.depth': return Math.max(0, Math.min(1, value));
    case 'master.glue.threshold':
    case 'master.mb.low.threshold': return Math.max(0, Math.min(1, (value + 60) / 60));
    case 'master.width': return Math.max(0, Math.min(1, value / 2));
    default: return Math.max(0, Math.min(1, value));
  }
}

function drawAutomationCurveOverlay(
  img: RgbaImage,
  curve: NonNullable<ProjectDoc['automation']>[number],
  timelineX: number,
  timelineW: number,
  yTop: number,
  yBottom: number,
  fromBeat: number,
  spanBeats: number,
  color: Rgb,
  alpha = 0.92,
): void {
  if (!curve.points || curve.points.length === 0 || timelineW < 2 || yBottom <= yTop) return;
  const xStart = Math.max(0, Math.round(timelineX));
  const xEnd = Math.min(img.width - 1, Math.round(timelineX + timelineW));
  let prevY: number | null = null;

  for (let px = xStart; px <= xEnd; px++) {
    const beat = fromBeat + ((px - timelineX) / timelineW) * spanBeats;
    const val = evalAutomationAtBeat(curve.points, beat);
    const norm = normalizeAutoValueForPlot(curve.param, val);
    const py = Math.round(yBottom - norm * (yBottom - yTop));
    if (prevY !== null) {
      const lo = Math.min(prevY, py);
      const hi = Math.max(prevY, py);
      for (let y = lo; y <= hi; y++) {
        setPixel(img, px, y, color, alpha);
      }
    } else {
      setPixel(img, px, py, color, alpha);
    }
    prevY = py;
  }

  // Breakpoint markers (3x3 dots)
  const toBeat = fromBeat + spanBeats;
  for (const pt of curve.points) {
    if (pt.beat < fromBeat - 1e-9 || pt.beat > toBeat + 1e-9) continue;
    const bx = Math.round(timelineX + ((pt.beat - fromBeat) / spanBeats) * timelineW);
    const norm = normalizeAutoValueForPlot(curve.param, pt.value);
    const by = Math.round(yBottom - norm * (yBottom - yTop));
    fillRect(img, bx - 1, by - 1, 3, 3, color, 1);
  }
}

export interface LookArrangementOptions {
  asks?: Ask[];
  width?: number;
  height?: number;
  /** 1-based inclusive bar range [startBar, endBar]. */
  bars?: [number, number];
}

export function drawArrangementRgba(
  doc: ProjectDoc,
  opts: LookArrangementOptions = {},
): RgbaImage {
  const width = Math.max(160, Math.min(4096, Math.round(opts.width ?? LOOK_ARRANGEMENT_DEFAULT_W)));
  const height = Math.max(80, Math.min(2048, Math.round(opts.height ?? LOOK_ARRANGEMENT_DEFAULT_H)));
  const img = createCanvas(width, height, BG_DARK);

  const bpb = doc.tempo.sig[0] > 0 ? doc.tempo.sig[0] : 4;
  const totalBars = Math.max(1, doc.bars);
  const startBar = opts.bars ? Math.max(1, Math.min(totalBars, opts.bars[0])) : 1;
  const endBar = opts.bars ? Math.max(startBar, Math.min(totalBars, opts.bars[1])) : totalBars;
  const fromBeat = (startBar - 1) * bpb;
  const toBeat = endBar * bpb;
  const spanBeats = Math.max(1, toBeat - fromBeat);

  const headerH = 22;
  const sectionH = 18;
  const rulerH = 16;
  const topOffset = headerH + sectionH + rulerH;
  const sidebarW = Math.min(130, Math.max(64, Math.floor(width * 0.16)));
  const timelineX = sidebarW;
  const timelineW = Math.max(1, width - sidebarW - 6);

  const beatToX = (beat: number): number =>
    timelineX + ((beat - fromBeat) / spanBeats) * timelineW;

  // Header
  fillRect(img, 0, 0, width, headerH, HEADER_BG);
  drawHLine(img, 0, width - 1, headerH - 1, BORDER_COLOR);
  const titleText = `${doc.slug}  rev ${doc.revision}  ${doc.tempo.bpm}bpm  ${doc.tempo.sig[0]}/${doc.tempo.sig[1]}  bars ${startBar}..${endBar + 1}`;
  drawText5x7(img, 8, 7, titleText, TEXT_BRIGHT, { maxWidth: width - 16 });

  // Section ribbon
  fillRect(img, 0, headerH, width, sectionH, SIDEBAR_BG);
  drawHLine(img, 0, width - 1, headerH + sectionH - 1, BORDER_COLOR);
  drawText5x7(img, 6, headerH + 5, 'Sections', TEXT_MUTED, { maxWidth: sidebarW - 10 });
  for (const sec of doc.sections) {
    if (sec.endBeat <= fromBeat || sec.startBeat >= toBeat) continue;
    const x0 = Math.max(timelineX, Math.round(beatToX(sec.startBeat)));
    const x1 = Math.min(timelineX + timelineW, Math.round(beatToX(sec.endBeat)));
    const w = Math.max(2, x1 - x0);
    fillRect(img, x0 + 1, headerH + 2, w - 2, sectionH - 4, SECTION_BG);
    drawRect(img, x0 + 1, headerH + 2, w - 2, sectionH - 4, SECTION_BORDER);
    if (w >= 14) {
      drawText5x7(img, x0 + 5, headerH + 5, sec.name, TEXT_BRIGHT, { maxWidth: w - 8 });
    }
  }

  // Bar ruler
  const rulerY = headerH + sectionH;
  fillRect(img, 0, rulerY, width, rulerH, HEADER_BG);
  drawHLine(img, 0, width - 1, topOffset - 1, BORDER_COLOR);
  drawText5x7(img, 6, rulerY + 4, 'Bar', TEXT_MUTED, { maxWidth: sidebarW - 10 });

  // Lanes area
  const lanesAreaH = Math.max(1, height - topOffset);
  const laneCount = Math.max(1, doc.lanes.length);
  const laneH = Math.max(18, Math.floor(lanesAreaH / laneCount));

  // Sidebar background
  fillRect(img, 0, topOffset, sidebarW, lanesAreaH, SIDEBAR_BG);
  drawVLine(img, sidebarW - 1, headerH, height - 1, BORDER_COLOR);

  // Lane row backgrounds
  for (let li = 0; li < doc.lanes.length; li++) {
    const y0 = topOffset + li * laneH;
    if (y0 >= height) break;
    const rh = Math.min(laneH, height - y0);
    fillRect(img, timelineX, y0, width - timelineX, rh, li % 2 === 0 ? ROW_EVEN : ROW_ODD);
    drawHLine(img, 0, width - 1, y0 + rh - 1, BORDER_COLOR, 0.7);
  }

  // Bar and beat grid lines + bar numbers
  const numBarsShown = endBar - startBar + 1;
  const barStep = numBarsShown > 48 ? 4 : numBarsShown > 24 ? 2 : 1;

  for (let bar = startBar; bar <= endBar; bar++) {
    const barBeat = (bar - 1) * bpb;
    const bx = Math.round(beatToX(barBeat));
    drawVLine(img, bx, rulerY, height - 1, GRID_BAR, 0.75);
    if ((bar - startBar) % barStep === 0) {
      drawText5x7(img, bx + 3, rulerY + 4, String(bar), TEXT_BRIGHT, { maxWidth: 36 });
    }
    if (numBarsShown <= 16) {
      for (let bt = 1; bt < bpb; bt++) {
        const subX = Math.round(beatToX(barBeat + bt));
        drawVLine(img, subX, topOffset, height - 1, GRID_BEAT, 0.6);
      }
    }
  }
  drawVLine(img, timelineX + timelineW, rulerY, height - 1, GRID_BAR, 0.75);

  // Lane labels and clips
  const patById = new Map(doc.patterns.map((p) => [p.id, p]));
  const smpById = new Map(doc.samples.map((s) => [s.id, s]));

  for (let li = 0; li < doc.lanes.length; li++) {
    const lane = doc.lanes[li];
    const y0 = topOffset + li * laneH;
    if (y0 >= height) break;
    const rh = Math.min(laneH, height - y0);
    const laneColor = LANE_PALETTE[li % LANE_PALETTE.length];

    // Accent strip in sidebar
    fillRect(img, 0, y0 + 1, 3, Math.max(1, rh - 2), laneColor);
    const laneLabel = `${lane.id} ${lane.name}`;
    drawText5x7(img, 7, y0 + Math.max(2, Math.floor((rh - 7) / 2) - (rh >= 28 ? 4 : 0)), laneLabel, TEXT_BRIGHT, {
      maxWidth: sidebarW - 12,
    });
    if (rh >= 28) {
      const subLabel = `${lane.kind === 'instrument' ? 'inst' : 'aud'}${lane.mute ? ' M' : ''}${lane.solo ? ' S' : ''}`;
      drawText5x7(img, 7, y0 + Math.floor((rh - 7) / 2) + 6, subLabel, TEXT_MUTED, {
        maxWidth: sidebarW - 12,
      });
    }

    const laneClips = doc.clips.filter((c) => c.laneId === lane.id);
    for (const clip of laneClips) {
      const cs = clip.startBeat;
      const ce = clip.startBeat + clip.lengthBeats;
      if (ce <= fromBeat || cs >= toBeat) continue;

      const cx0 = Math.max(timelineX, Math.round(beatToX(cs)));
      const cx1 = Math.min(timelineX + timelineW, Math.round(beatToX(ce)));
      const cw = Math.max(3, cx1 - cx0);
      const cy = y0 + 3;
      const ch = Math.max(6, rh - 6);

      const clipBg: Rgb = [
        Math.round(laneColor[0] * 0.42),
        Math.round(laneColor[1] * 0.42),
        Math.round(laneColor[2] * 0.42),
      ];
      fillRect(img, cx0, cy, cw, ch, clipBg);
      fillRect(img, cx0, cy, cw, Math.min(3, ch), laneColor);
      drawRect(img, cx0, cy, cw, ch, laneColor);

      const srcLabel =
        clip.source.kind === 'pattern'
          ? patById.get(clip.source.patternId)?.name ?? clip.source.patternId
          : smpById.get(clip.source.sampleId)?.name ?? clip.source.sampleId;
      if (cw >= 16 && ch >= 10) {
        drawText5x7(img, cx0 + 4, cy + Math.max(4, Math.floor((ch - 7) / 2)), srcLabel, TEXT_BRIGHT, {
          maxWidth: cw - 8,
        });
      }
    }

    // Automation curves for this lane, drawn as thin curves over the lane in its hue
    const laneAutos = (doc.automation ?? []).filter((a) => a.target === lane.id);
    if (laneAutos.length > 0 && rh >= 12) {
      const curveColor: Rgb = [
        Math.min(255, Math.round(laneColor[0] * 0.65 + 95)),
        Math.min(255, Math.round(laneColor[1] * 0.65 + 95)),
        Math.min(255, Math.round(laneColor[2] * 0.65 + 95)),
      ];
      const yTop = y0 + 5;
      const yBottom = y0 + rh - 5;
      for (let ai = 0; ai < laneAutos.length; ai++) {
        // Slightly vary alpha when multiple curves share one lane so each remains legible
        const alpha = ai === 0 ? 0.94 : 0.72;
        drawAutomationCurveOverlay(
          img,
          laneAutos[ai],
          timelineX,
          timelineW,
          yTop,
          yBottom,
          fromBeat,
          spanBeats,
          curveColor,
          alpha,
        );
      }
    }
  }

  // Master automation curve (if any) subtly drawn across the bar ruler
  const masterAutos = (doc.automation ?? []).filter((a) => a.target === 'master');
  for (const ma of masterAutos) {
    drawAutomationCurveOverlay(
      img,
      ma,
      timelineX,
      timelineW,
      rulerY + 2,
      topOffset - 2,
      fromBeat,
      spanBeats,
      [212, 224, 244],
      0.8,
    );
  }

  // Open comment pins
  for (const cmt of opts.asks ?? []) {
    if (cmt.status === 'resolved') continue;
    let beatPos: number | null = null;
    if (cmt.selection.kind === 'time_range') {
      beatPos = cmt.selection.startBeat;
    } else if (cmt.selection.kind === 'clip') {
      const targetClipId = cmt.selection.clipId;
      const clip = doc.clips.find((c) => c.id === targetClipId);
      if (clip) beatPos = clip.startBeat;
    }
    if (beatPos === null || beatPos < fromBeat || beatPos > toBeat) continue;
    const px = Math.round(beatToX(beatPos));
    drawVLine(img, px, rulerY, height - 1, COMMENT_AMBER, 0.85, true);
    fillRect(img, px - 3, rulerY + 1, 7, 6, COMMENT_AMBER);
    drawText5x7(img, px + 5, rulerY + 4, cmt.id, COMMENT_AMBER, { maxWidth: 42 });
  }

  return img;
}

export function renderArrangementPng(doc: ProjectDoc, opts: LookArrangementOptions = {}): Uint8Array {
  return encodeRgbaToPng(drawArrangementRgba(doc, opts));
}

export interface LookPatternOptions {
  width?: number;
  height?: number;
}

export function drawPatternRgba(
  doc: ProjectDoc,
  pattern: Pattern,
  opts: LookPatternOptions = {},
): RgbaImage {
  const width = Math.max(160, Math.min(4096, Math.round(opts.width ?? LOOK_PATTERN_DEFAULT_W)));
  const height = Math.max(80, Math.min(2048, Math.round(opts.height ?? LOOK_PATTERN_DEFAULT_H)));
  const img = createCanvas(width, height, BG_DARK);

  const bpb = doc.tempo.sig[0] > 0 ? doc.tempo.sig[0] : 4;
  const totalBeats = Math.max(1, pattern.lengthBeats);
  const headerH = 22;
  const rulerH = 16;
  const topOffset = headerH + rulerH;
  const pianoW = 46;
  const gridX = pianoW;
  const gridW = Math.max(1, width - pianoW - 6);
  const gridH = Math.max(1, height - topOffset);

  // Pitch window: cover all notes with 2 semitone padding, minimum 12 semitones
  let minPitch = 60;
  let maxPitch = 72;
  if (pattern.notes.length > 0) {
    minPitch = 127;
    maxPitch = 0;
    for (const n of pattern.notes) {
      if (n.pitch < minPitch) minPitch = n.pitch;
      if (n.pitch > maxPitch) maxPitch = n.pitch;
    }
    minPitch = Math.max(0, minPitch - 2);
    maxPitch = Math.min(127, maxPitch + 2);
    while (maxPitch - minPitch < 11) {
      if (maxPitch < 127) maxPitch++;
      if (minPitch > 0 && maxPitch - minPitch < 11) minPitch--;
    }
  }
  const pitchRows = maxPitch - minPitch + 1;
  const rowH = gridH / pitchRows;

  // Header
  fillRect(img, 0, 0, width, headerH, HEADER_BG);
  drawHLine(img, 0, width - 1, headerH - 1, BORDER_COLOR);
  const hdr = `${pattern.id} "${pattern.name}"  rev ${doc.revision}  len=${totalBeats}b  notes=${pattern.notes.length}`;
  drawText5x7(img, 8, 7, hdr, TEXT_BRIGHT, { maxWidth: width - 16 });

  // Ruler
  fillRect(img, 0, headerH, width, rulerH, SIDEBAR_BG);
  drawHLine(img, 0, width - 1, topOffset - 1, BORDER_COLOR);
  drawText5x7(img, 6, headerH + 4, 'Note', TEXT_MUTED, { maxWidth: pianoW - 8 });

  // Piano key rows & note labels on left
  const labelEvery = rowH >= 9 ? 1 : rowH >= 5 ? 2 : 3;
  for (let p = minPitch; p <= maxPitch; p++) {
    const rowIdx = maxPitch - p;
    const y0 = Math.round(topOffset + rowIdx * rowH);
    const y1 = Math.round(topOffset + (rowIdx + 1) * rowH);
    const rh = Math.max(1, y1 - y0);
    const pc = ((p % 12) + 12) % 12;
    const isBlack = BLACK_KEY_PCS.has(pc);

    // Grid row shading
    fillRect(img, gridX, y0, width - gridX, rh, isBlack ? ROW_EVEN : ROW_ODD);
    // Highlight octave C lines
    if (pc === 0) {
      drawHLine(img, gridX, width - 1, y1 - 1, GRID_BAR, 0.7);
    } else {
      drawHLine(img, gridX, width - 1, y1 - 1, GRID_BEAT, 0.45);
    }

    // Piano key strip on left
    fillRect(img, 0, y0, pianoW - 1, rh, isBlack ? [24, 27, 36] : [42, 47, 60]);
    drawHLine(img, 0, pianoW - 1, y1 - 1, BORDER_COLOR, 0.6);

    // Draw note name label (always draw C notes and evenly spaced notes)
    if (pc === 0 || (p - minPitch) % labelEvery === 0) {
      const label = midiToNoteName(p);
      const ty = y0 + Math.max(0, Math.floor((rh - 7) / 2));
      drawText5x7(img, 4, ty, label, pc === 0 ? TEXT_BRIGHT : TEXT_MUTED, { maxWidth: pianoW - 6 });
    }
  }
  drawVLine(img, pianoW - 1, headerH, height - 1, BORDER_COLOR);

  // Beat / bar vertical lines
  const beatToX = (beat: number): number => gridX + (beat / totalBeats) * gridW;
  const totalIntBeats = Math.ceil(totalBeats);
  for (let b = 0; b <= totalIntBeats; b++) {
    const x = Math.round(beatToX(Math.min(b, totalBeats)));
    const isBar = b % bpb === 0;
    drawVLine(img, x, isBar ? headerH : topOffset, height - 1, isBar ? GRID_BAR : GRID_BEAT, isBar ? 0.85 : 0.6);
    if (isBar && b < totalBeats) {
      const barNum = Math.floor(b / bpb) + 1;
      drawText5x7(img, x + 3, headerH + 4, `${barNum}:1`, TEXT_BRIGHT, { maxWidth: 32 });
    }
  }

  // Notes (velocity as brightness)
  for (const note of pattern.notes) {
    if (note.pitch < minPitch || note.pitch > maxPitch) continue;
    const rowIdx = maxPitch - note.pitch;
    const y0 = Math.round(topOffset + rowIdx * rowH) + 1;
    const y1 = Math.round(topOffset + (rowIdx + 1) * rowH) - 1;
    const nh = Math.max(2, y1 - y0);
    const x0 = Math.round(beatToX(note.startBeat));
    const x1 = Math.round(beatToX(note.startBeat + note.durBeats));
    const nw = Math.max(3, x1 - x0);

    const vel = Math.max(0.15, Math.min(1, note.velocity));
    const fillCol: Rgb = [
      Math.round(52 + vel * 195),
      Math.round(118 + vel * 118),
      Math.round(215 + vel * 38),
    ];
    const borderCol: Rgb = [
      Math.min(255, fillCol[0] + 24),
      Math.min(255, fillCol[1] + 20),
      Math.min(255, fillCol[2] + 10),
    ];
    fillRect(img, x0, y0, nw, nh, fillCol);
    if (nh >= 4 && nw >= 4) {
      drawRect(img, x0, y0, nw, nh, borderCol);
    }
  }

  return img;
}

export function renderPatternPng(doc: ProjectDoc, pattern: Pattern, opts: LookPatternOptions = {}): Uint8Array {
  return encodeRgbaToPng(drawPatternRgba(doc, pattern, opts));
}

export interface LookMixOptions {
  width?: number;
  height?: number;
  renderRevision: number;
  stemName?: string;
  /** 1-based inclusive bar range [startBar, endBar]. */
  bars?: [number, number];
}

/**
 * Render combined spectrogram (top) + waveform (bottom) of a rendered mix or stem,
 * with bar grid, bar numbers, and section names overlaid.
 */
export function drawMixRgba(
  doc: ProjectDoc,
  pcm: Pcm,
  opts: LookMixOptions,
): RgbaImage {
  const width = Math.max(160, Math.min(4096, Math.round(opts.width ?? LOOK_MIX_DEFAULT_W)));
  const height = Math.max(120, Math.min(2048, Math.round(opts.height ?? LOOK_MIX_DEFAULT_H)));
  const img = createCanvas(width, height, BG_DARK);

  const bpb = doc.tempo.sig[0] > 0 ? doc.tempo.sig[0] : 4;
  const bpm = doc.tempo.bpm > 0 ? doc.tempo.bpm : 120;
  const totalBars = Math.max(1, doc.bars);
  const startBar = opts.bars ? Math.max(1, Math.min(totalBars, opts.bars[0])) : 1;
  const endBar = opts.bars ? Math.max(startBar, Math.min(totalBars, opts.bars[1])) : totalBars;
  const fromBeat = (startBar - 1) * bpb;
  const toBeat = endBar * bpb;
  const secPerBeat = 60 / bpm;
  const fromSec = fromBeat * secPerBeat;
  const toSec = toBeat * secPerBeat;

  const headerH = 22;
  const sectionH = 18;
  const rulerH = 16;
  const topOffset = headerH + sectionH + rulerH;
  const bodyH = Math.max(40, height - topOffset);
  const specH = Math.max(24, Math.floor(bodyH * 0.65));
  const waveY = topOffset + specH + 2;
  const waveH = Math.max(16, height - waveY);

  // Slice PCM to requested bar window
  const fullMono = downmixToMono(pcm);
  const sFrame = Math.max(0, Math.min(fullMono.length, Math.round(fromSec * pcm.sampleRate)));
  const eFrame = Math.max(sFrame, Math.min(fullMono.length, Math.round(toSec * pcm.sampleRate)));
  const monoSlice = fullMono.subarray(sFrame, eFrame);

  // Header
  fillRect(img, 0, 0, width, headerH, HEADER_BG);
  drawHLine(img, 0, width - 1, headerH - 1, BORDER_COLOR);
  const targetLabel = opts.stemName ? `stem=${opts.stemName}` : 'mix';
  const hdr = `${doc.slug}  ${targetLabel}  render rev ${opts.renderRevision}  bars ${startBar}..${endBar + 1}  ${bpm}bpm`;
  drawText5x7(img, 8, 7, hdr, TEXT_BRIGHT, { maxWidth: width - 16 });

  const spanBeats = Math.max(1, toBeat - fromBeat);
  const beatToX = (beat: number): number => ((beat - fromBeat) / spanBeats) * (width - 1);

  // Section ribbon
  fillRect(img, 0, headerH, width, sectionH, SIDEBAR_BG);
  drawHLine(img, 0, width - 1, headerH + sectionH - 1, BORDER_COLOR);
  for (const sec of doc.sections) {
    if (sec.endBeat <= fromBeat || sec.startBeat >= toBeat) continue;
    const x0 = Math.max(0, Math.round(beatToX(sec.startBeat)));
    const x1 = Math.min(width - 1, Math.round(beatToX(sec.endBeat)));
    const w = Math.max(2, x1 - x0);
    fillRect(img, x0 + 1, headerH + 2, w - 2, sectionH - 4, SECTION_BG);
    drawRect(img, x0 + 1, headerH + 2, w - 2, sectionH - 4, SECTION_BORDER);
    if (w >= 14) {
      drawText5x7(img, x0 + 5, headerH + 5, sec.name, TEXT_BRIGHT, { maxWidth: w - 8 });
    }
  }

  // Bar ruler
  const rulerY = headerH + sectionH;
  fillRect(img, 0, rulerY, width, rulerH, HEADER_BG);
  drawHLine(img, 0, width - 1, topOffset - 1, BORDER_COLOR);

  // Spectrogram (top) + Waveform (bottom) using D's exact RGBA renderers
  const stft = computeStft(monoSlice, pcm.sampleRate);
  const specImg = drawSpectrogramRgba(stft, { width, height: specH, showTicks: true });
  blitCanvas(img, specImg, 0, topOffset);

  drawHLine(img, 0, width - 1, topOffset + specH, BORDER_COLOR);
  drawHLine(img, 0, width - 1, topOffset + specH + 1, BORDER_COLOR);

  const waveImg = drawWaveformRgba(monoSlice, {
    width,
    height: waveH,
    sampleRate: pcm.sampleRate,
    showTicks: false,
  });
  blitCanvas(img, waveImg, 0, waveY);

  // Overlay bar grid lines & bar numbers across spectrogram and waveform
  const numBarsShown = endBar - startBar + 1;
  const barStep = numBarsShown > 48 ? 4 : numBarsShown > 24 ? 2 : 1;
  for (let bar = startBar; bar <= endBar; bar++) {
    const barBeat = (bar - 1) * bpb;
    const bx = Math.round(beatToX(barBeat));
    drawVLine(img, bx, rulerY, height - 1, [205, 218, 240], 0.32, true);
    if ((bar - startBar) % barStep === 0) {
      drawText5x7(img, bx + 3, rulerY + 4, String(bar), TEXT_BRIGHT, { maxWidth: 32 });
    }
  }

  return img;
}

export function renderMixPng(doc: ProjectDoc, pcm: Pcm, opts: LookMixOptions): Uint8Array {
  return encodeRgbaToPng(drawMixRgba(doc, pcm, opts));
}

export function renderSamplePngs(
  pcm: Pcm,
  opts: { specWidth?: number; specHeight?: number; waveWidth?: number; waveHeight?: number } = {},
): { spectrogram: Uint8Array; waveform: Uint8Array; specWidth: number; specHeight: number; waveWidth: number; waveHeight: number } {
  const specWidth = Math.max(32, Math.min(4096, Math.round(opts.specWidth ?? LOOK_SAMPLE_SPEC_W)));
  const specHeight = Math.max(32, Math.min(2048, Math.round(opts.specHeight ?? LOOK_SAMPLE_SPEC_H)));
  const waveWidth = Math.max(32, Math.min(4096, Math.round(opts.waveWidth ?? LOOK_SAMPLE_WAVE_W)));
  const waveHeight = Math.max(32, Math.min(2048, Math.round(opts.waveHeight ?? LOOK_SAMPLE_WAVE_H)));

  const mono = downmixToMono(pcm);
  const stft = computeStft(mono, pcm.sampleRate);
  const specRgba = drawSpectrogramRgba(stft, { width: specWidth, height: specHeight, showTicks: true });
  const waveRgba = drawWaveformRgba(mono, {
    width: waveWidth,
    height: waveHeight,
    sampleRate: pcm.sampleRate,
    showTicks: true,
  });
  return {
    spectrogram: encodeRgbaToPng(specRgba),
    waveform: encodeRgbaToPng(waveRgba),
    specWidth,
    specHeight,
    waveWidth,
    waveHeight,
  };
}

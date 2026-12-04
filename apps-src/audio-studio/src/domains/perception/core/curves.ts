import type { AutoPoint, ProjectDoc } from '../../../shared/contract';
import { encodeRgbaToPng } from '../../analysis/core/png';
import { createPitchSampler } from '../../render/core/pitch-curve';
import { scheduleProject } from '../../render/core/schedule';
import { createCanvas, drawHLine, drawText5x7, drawVLine, setPixel, type Rgb } from './canvas';

export interface PitchTrace { laneId: string; noteId: string; pitch: number; samples: Array<{ x: number; value: number }> }

/** Sample the same note-local and lane offsets as the offline voice renderer. */
export function pitchTraces(doc: ProjectDoc, fromBeat: number, toBeat: number, columns: number, lanes?: readonly string[]): PitchTrace[] {
  const schedule = scheduleProject(doc, { fromBeat, toBeat });
  const selected = lanes ? new Set(lanes) : undefined;
  const nativeIds = new Set(doc.instruments.filter(instrument => instrument.engine !== 'wam').map(instrument => instrument.id));
  const result: PitchTrace[] = [];
  const boundaries = new Map<string, number[]>();
  for (const note of schedule.notes) {
    if (!nativeIds.has(note.instrumentId) || (selected && !selected.has(note.laneId))) continue;
    const items = boundaries.get(note.laneId) ?? [];
    items.push(note.startFrame, note.endFrame);
    boundaries.set(note.laneId, items);
  }
  for (const items of boundaries.values()) items.sort((a, b) => a - b);
  const laneCurves = new Map<string, readonly AutoPoint[]>((schedule.automation ?? []).filter(curve => curve.param === 'pitch').map(curve => [curve.target, curve.points]));
  for (const note of schedule.notes) {
    if (!nativeIds.has(note.instrumentId) || (selected && !selected.has(note.laneId))) continue;
    const sample = createPitchSampler(schedule, note, laneCurves.get(note.laneId));
    const events = boundaries.get(note.laneId)!;
    const samples: PitchTrace['samples'] = [];
    const start = Math.max(0, Math.ceil(note.startFrame * (columns - 1) / schedule.rangeFrames));
    const end = Math.min(columns - 1, Math.ceil(note.endFrame * (columns - 1) / schedule.rangeFrames) - 1);
    for (let x = start; x <= end; x++) {
      const frame = Math.floor(x * schedule.rangeFrames / (columns - 1));
      let lo = 0, hi = events.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (events[mid] <= frame) lo = mid + 1; else hi = mid; }
      const control = Math.max(Math.floor(frame / 32) * 32, lo ? events[lo - 1] : 0);
      samples.push({ x, value: note.pitch + (sample?.(control) ?? 0) });
    }
    result.push({ laneId: note.laneId, noteId: note.noteId, pitch: note.pitch, samples });
  }
  return result;
}

const COLORS: Rgb[] = [[76,154,238], [82,196,146], [226,146,76], [176,120,236], [228,108,140], [92,192,212]];
export function renderPitchCurvesPng(doc: ProjectDoc, fromBeat: number, toBeat: number, width: number, height: number, lanes?: readonly string[]): Uint8Array {
  const left = 64, right = 12, top = 32, bottom = 25;
  const plotWidth = Math.max(2, width - left - right), plotHeight = Math.max(1, height - top - bottom);
  const img = createCanvas(width, height, [15,17,23]);
  const traces = pitchTraces(doc, fromBeat, toBeat, plotWidth, lanes);
  let min = Infinity, max = -Infinity;
  for (const trace of traces) for (const point of trace.samples) { min = Math.min(min, point.value); max = Math.max(max, point.value); }
  if (!Number.isFinite(min)) { min = 48; max = 72; }
  min = Math.floor(min - 1); max = Math.ceil(max + 1);
  if (max - min < 4) { min -= 2; max += 2; }
  drawText5x7(img, 8, 8, 'PITCH CURVES (MIDI SEMITONES)', [228,234,246]);
  drawText5x7(img, 4, top, String(max), [148,158,178]);
  drawText5x7(img, 4, top + plotHeight - 7, String(min), [148,158,178]);
  drawHLine(img, left, left + plotWidth - 1, top, [52,58,74]);
  drawHLine(img, left, left + plotWidth - 1, top + plotHeight, [52,58,74]);
  const beatsPerBar = doc.tempo.sig[0];
  for (let beat = Math.ceil(fromBeat / beatsPerBar) * beatsPerBar; beat < toBeat; beat += beatsPerBar) {
    const x = left + Math.round((beat - fromBeat) / (toBeat - fromBeat) * (plotWidth - 1));
    drawVLine(img, x, top, top + plotHeight, [36,41,54]);
    drawText5x7(img, x + 2, top + plotHeight + 6, String(Math.floor(beat / beatsPerBar) + 1), [148,158,178]);
  }
  for (const [index, trace] of traces.entries()) {
    const color = COLORS[index % COLORS.length];
    let lastY: number | undefined;
    for (const point of trace.samples) {
      const y = top + Math.round((max - point.value) / (max - min) * plotHeight);
      if (lastY !== undefined) drawVLine(img, left + point.x, Math.min(lastY, y), Math.max(lastY, y), color);
      else setPixel(img, left + point.x, y, color);
      lastY = y;
    }
  }
  let legendX = 8;
  for (const [index, trace] of traces.entries()) {
    const label = `${trace.laneId}/${trace.noteId}`;
    if (legendX + label.length * 6 > width - 8) break;
    drawText5x7(img, legendX, 20, label, COLORS[index % COLORS.length]);
    legendX += label.length * 6 + 10;
  }
  return encodeRgbaToPng(img);
}

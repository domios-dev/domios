import type { AnalysisDetail, AnalysisResult, TimeRange } from './types';

export interface AnalysisTextOptions {
  detail?: AnalysisDetail;
  range?: TimeRange;
  maxLines?: number;
  maxChars?: number;
  headerNotes?: string[];
}

export interface ReadonlyRefusal {
  line: number;
  col: number;
  rule: 'readonly_form';
  message: string;
}

export const READONLY_FORM_MESSAGE =
  'Analysis text is read-only; use "aus analysis fit" to build an instrument from it.';

/**
 * Returns true if `text` is a sound analysis form (`@aus-analysis ...`).
 * Exported so B/C apply routes can refuse it with `readonly_form` (HTTP 400).
 */
export function isAnalysisText(text: string): boolean {
  const lines = text.split(/\r?\n/);
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    return /^@aus-analysis(?:\s|$)/.test(trimmed);
  }
  return false;
}

export function readonlyFormRefusal(): ReadonlyRefusal {
  return {
    line: 1,
    col: 1,
    rule: 'readonly_form',
    message: READONLY_FORM_MESSAGE,
  };
}

export function formatReadonlyRefusalHuman(): string {
  return `line 1, col 1: readonly_form — ${READONLY_FORM_MESSAGE}`;
}

/**
 * Parse a `--range` string like `0.2..0.9`, `0.200s..0.900s`, or `200ms..900ms`.
 */
export function parseTimeRange(input: string): TimeRange | null {
  const parts = input.trim().split('..');
  if (parts.length !== 2) return null;
  const startSec = parseSecondsToken(parts[0]);
  const endSec = parseSecondsToken(parts[1]);
  if (startSec === null || endSec === null || endSec <= startSec || startSec < 0) return null;
  return { startSec, endSec };
}

function parseSecondsToken(tok: string): number | null {
  const m = tok.trim().match(/^(\d+(?:\.\d+)?)(ms|s)?$/);
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isFinite(v)) return null;
  return m[2] === 'ms' ? v / 1000 : v;
}

function escapeQuotes(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function fmtSignedCents(cents: number): string {
  const r = Math.round(cents);
  return `${r >= 0 ? '+' : ''}${r}c`;
}

function decimate<T>(items: T[], maxPoints: number): { items: T[]; decimated: boolean } {
  if (items.length <= maxPoints || maxPoints <= 0) {
    return { items, decimated: false };
  }
  if (maxPoints === 1) {
    return { items: [items[0]], decimated: true };
  }
  const out: T[] = new Array(maxPoints);
  const last = items.length - 1;
  for (let i = 0; i < maxPoints; i++) {
    const idx = Math.round((i * last) / (maxPoints - 1));
    out[i] = items[idx];
  }
  return { items: out, decimated: true };
}

function stepMsOf<T extends { t: number }>(pts: T[]): number {
  if (pts.length < 2) return 0;
  const span = pts[pts.length - 1].t - pts[0].t;
  return Math.max(1, Math.round((span / (pts.length - 1)) * 1000));
}

function formatBandsLine(result: AnalysisResult): string {
  const parts = result.bands.map((b, i) => {
    const dbInt = Math.round(b.db);
    return i === 0 ? `${b.label}:${dbInt}dB` : `${b.label}:${dbInt}`;
  });
  return `bands: ${parts.join(' ')}`;
}

function formatF0Line(result: AnalysisResult): string {
  const { f0 } = result;
  if (f0.medianHz === null || f0.note === null || f0.cents === null) {
    return `f0: median=none confidence=${f0.confidence.toFixed(2)} voiced=${f0.voiced.toFixed(2)}`;
  }
  const tokens = [
    `median=${f0.medianHz.toFixed(1)}Hz (${f0.note} ${fmtSignedCents(f0.cents)})`,
    `confidence=${f0.confidence.toFixed(2)}`,
    `voiced=${f0.voiced.toFixed(2)}`,
  ];
  if (f0.driftCents !== null) {
    tokens.push(`drift=${Math.abs(Math.round(f0.driftCents))}c`);
  }
  if (f0.vibrato !== null) {
    tokens.push(`vibrato=${f0.vibrato.rateHz.toFixed(1)}Hz/${Math.round(f0.vibrato.depthCents)}c`);
  }
  return `f0: ${tokens.join(' ')}`;
}

function formatEnvelopeLine(result: AnalysisResult): string {
  const e = result.envelope;
  return (
    `envelope: attack=${Math.round(e.attackMs)}ms peak@${Math.round(e.peakAtMs)}ms ` +
    `decay_-20dB=${Math.round(e.decay20dBMs)}ms sustain=${Math.round(e.sustainDb)}dB ` +
    `release_tail=${e.releaseTailSec.toFixed(2)}s`
  );
}

function formatImagesLine(result: AnalysisResult): string | null {
  const parts: string[] = [];
  if (result.images.spectrogram) parts.push(`spectrogram=${result.images.spectrogram}`);
  if (result.images.waveform) parts.push(`waveform=${result.images.waveform}`);
  if (parts.length === 0) return null;
  return `images: ${parts.join(' ')}`;
}

interface RenderParams {
  detail: AnalysisDetail;
  range?: TimeRange;
  trackCap: number;
  maxPartials: number;
  maxOnsets: number;
  headerNotes: string[];
  degradationNotes: string[];
}

function renderLines(result: AnalysisResult, p: RenderParams): string[] {
  const lines: string[] = [];
  const { sound, params, summary, f0, partials, envelope, noise, onsets, suggest } = result;
  const alreadyWindowed = Boolean(params.range);
  const activeRange = p.range ?? params.range;
  const sourceDurSec = sound.sourceDurationSec ?? sound.durationSec;

  const soundRef = sound.sliceId ? `${sound.sampleId}:${sound.sliceId}` : sound.sampleId;
  lines.push('@aus-analysis 1');
  lines.push(
    `@sound ${soundRef} "${escapeQuotes(sound.name)}" dur=${sound.durationSec.toFixed(3)}s ` +
      `sr=${sound.sampleRate} ch=${sound.channels} ` +
      `peak=${sound.peakDbfs.toFixed(1)}dBFS rms=${sound.rmsDbfs.toFixed(1)}dBFS`,
  );

  const rangeSuffix = activeRange
    ? ` range=${activeRange.startSec.toFixed(3)}s..${activeRange.endSec.toFixed(3)}s`
    : '';
  lines.push(
    `@analysis ${result.analysisId} frame=${params.frameSize} hop=${params.hopSize} window=${params.window}${rangeSuffix}`,
  );

  for (const note of p.headerNotes) {
    lines.push(note);
  }
  if (activeRange) {
    lines.push(
      `# range ${activeRange.startSec.toFixed(3)}s..${activeRange.endSec.toFixed(3)}s (of ${sourceDurSec.toFixed(3)}s)`,
    );
  }
  for (const note of p.degradationNotes) {
    lines.push(note);
  }

  lines.push(
    `summary: centroid=${Math.round(summary.centroidHz)}Hz rolloff85=${Math.round(summary.rolloff85Hz)}Hz ` +
      `flatness=${summary.flatness.toFixed(2)} noise_ratio=${summary.noiseRatio.toFixed(2)} ` +
      `zcr=${summary.zcr.toFixed(3)} class=${summary.soundClass}`,
  );
  lines.push(formatF0Line(result));

  // When params.range is set, analysePcm already sliced the audio to the window so track
  // timestamps start at 0s relative to the window; only filter when formatting an un-windowed result.
  const filterRange = !alreadyWindowed ? p.range : undefined;
  const inRange = (t: number) =>
    !filterRange || (t >= filterRange.startSec - 1e-6 && t <= filterRange.endSec + 1e-6);

  if (p.detail === 'standard' || p.detail === 'full') {
    // f0.track
    const f0Filtered = f0.track.filter((pt) => inRange(pt.t));
    if (f0Filtered.length > 0) {
      const dec = decimate(f0Filtered, p.trackCap);
      if (dec.decimated) {
        lines.push(`# f0.track decimated to ${dec.items.length} points (every ${stepMsOf(dec.items)}ms)`);
      }
      const tokens = dec.items.map((pt) =>
        pt.voiced && pt.hz !== null ? `${pt.t.toFixed(2)}s:${pt.hz.toFixed(1)}` : `${pt.t.toFixed(2)}s:-`,
      );
      lines.push(`f0.track: ${tokens.join(' ')}`);
    }

    // partials
    const shownPartials = partials.slice(0, p.maxPartials);
    if (shownPartials.length === 0) {
      lines.push('partials: none');
    } else {
      if (partials.length > shownPartials.length) {
        lines.push(`# partials limited to ${shownPartials.length} of ${partials.length}`);
      }
      lines.push('partials: (ratio to f0, level dB re p1, t60)');
      let partialTrackDecNoteAdded = false;
      for (const part of shownPartials) {
        const t60Part = part.t60Sec !== null ? ` t60=${part.t60Sec.toFixed(2)}s` : '';
        lines.push(
          `  p${part.index} ${part.ratio.toFixed(3)} ${part.levelDb.toFixed(1)}dB${t60Part}`,
        );
        if (p.detail === 'full') {
          const ptFiltered = part.track.filter((pt) => inRange(pt.t));
          if (ptFiltered.length > 0) {
            const dec = decimate(ptFiltered, p.trackCap);
            if (dec.decimated && !partialTrackDecNoteAdded) {
              lines.push(
                `# partial.track decimated to ${dec.items.length} points (every ${stepMsOf(dec.items)}ms)`,
              );
              partialTrackDecNoteAdded = true;
            }
            const ptTokens = dec.items.map((pt) => `${pt.t.toFixed(2)}s:${Math.round(pt.db)}`);
            lines.push(`  p${part.index}.track: ${ptTokens.join(' ')}`);
          }
        }
      }
    }
  }

  lines.push(formatEnvelopeLine(result));

  if (p.detail === 'standard' || p.detail === 'full') {
    const rmsFiltered = envelope.rmsTrack.filter((pt) => inRange(pt.t));
    if (rmsFiltered.length > 0) {
      const dec = decimate(rmsFiltered, p.trackCap);
      if (dec.decimated) {
        lines.push(`# envelope.rms decimated to ${dec.items.length} points (every ${stepMsOf(dec.items)}ms)`);
      }
      const tokens = dec.items.map((pt) => `${pt.t.toFixed(2)}s:${Math.round(pt.db)}`);
      lines.push(`envelope.rms: ${tokens.join(' ')}`);
    }

    lines.push(
      `noise: ratio=${noise.ratio.toFixed(2)} band=${Math.round(noise.bandLoHz)}Hz..${Math.round(noise.bandHiHz)}Hz color=${noise.color}`,
    );
    lines.push(formatBandsLine(result));

    const onsetsFiltered = onsets.timesSec.filter((t) => inRange(t));
    if (onsetsFiltered.length === 0) {
      lines.push('onsets: none');
    } else {
      const limited = onsetsFiltered.slice(0, p.maxOnsets);
      if (onsetsFiltered.length > limited.length) {
        lines.push(`# onsets limited to ${limited.length} of ${onsetsFiltered.length}`);
      }
      lines.push(`onsets: ${limited.map((t) => `${t.toFixed(3)}s`).join(' ')}`);
    }
    if (onsets.tempo !== null) {
      lines.push(`tempo: ${onsets.tempo.bpm.toFixed(1)} confidence=${onsets.tempo.confidence.toFixed(2)}`);
    }
  }

  const imgLine = formatImagesLine(result);
  if (imgLine) lines.push(imgLine);

  lines.push(`suggest: engine=${suggest.engine} because ${suggest.reason}`);

  return lines;
}

/**
 * Format an AnalysisResult JSON into the deterministic `@aus-analysis 1` text form.
 * Reads strictly from the JSON (no recomputation). Enforces `--max-lines` and `--max-chars`
 * via explicit declared degradation/decimation in `#` lines; never silently truncates or cuts a line.
 */
export function formatAnalysisText(
  result: AnalysisResult,
  opts: AnalysisTextOptions = {},
): string {
  const requestedDetail: AnalysisDetail = opts.detail ?? 'standard';
  const maxLines = opts.maxLines;
  const maxChars = opts.maxChars;
  const range = opts.range;

  const defaultsFor = (d: AnalysisDetail) => ({
    trackCap: d === 'full' ? 120 : 24,
    maxPartials: d === 'full' ? 64 : 16,
    maxOnsets: d === 'full' ? 120 : 16,
  });

  let detail: AnalysisDetail = requestedDetail;
  let { trackCap, maxPartials, maxOnsets } = defaultsFor(detail);
  const headerNotes = opts.headerNotes ? [...opts.headerNotes] : [];
  const degradationNotes: string[] = [];

  const fits = (lines: string[]): boolean => {
    if (maxLines !== undefined && lines.length > maxLines) return false;
    if (maxChars !== undefined && lines.join('\n').length > maxChars) return false;
    return true;
  };

  let lines = renderLines(result, {
    detail,
    range,
    trackCap,
    maxPartials,
    maxOnsets,
    headerNotes,
    degradationNotes,
  });

  if (!fits(lines)) {
    // Ladder step 1: if full, degrade to standard
    if (detail === 'full') {
      detail = 'standard';
      ({ trackCap, maxPartials, maxOnsets } = defaultsFor(detail));
      degradationNotes.length = 0;
      degradationNotes.push(formatDegradeNote(requestedDetail, detail, maxLines, maxChars));
      lines = renderLines(result, { detail, range, trackCap, maxPartials, maxOnsets, headerNotes, degradationNotes });
    }
  }

  if (!fits(lines) && detail === 'standard') {
    // Ladder step 2: try reducing trackCap when only maxChars is tight
    if (maxChars !== undefined && (maxLines === undefined || lines.length <= maxLines)) {
      for (const cap of [12, 8, 4]) {
        trackCap = cap;
        lines = renderLines(result, { detail, range, trackCap, maxPartials, maxOnsets, headerNotes, degradationNotes });
        if (fits(lines)) break;
      }
    }
  }

  if (!fits(lines) && detail !== 'summary') {
    // Ladder step 3: degrade to summary
    detail = 'summary';
    ({ trackCap, maxPartials, maxOnsets } = defaultsFor(detail));
    degradationNotes.length = 0;
    degradationNotes.push(formatDegradeNote(requestedDetail, 'summary', maxLines, maxChars));
    lines = renderLines(result, { detail, range, trackCap, maxPartials, maxOnsets, headerNotes, degradationNotes });
  }

  // Ladder step 4: if summary STILL exceeds a very small maxLines, drop lowest-priority summary lines
  // and declare every elided element in a `# elided=...` line (never cutting mid-line).
  if (maxLines !== undefined && lines.length > maxLines && maxLines >= 4) {
    const droppablePrefixes = ['images:', 'envelope:', 'f0:', 'suggest:'];
    const elidedNames: string[] = [];
    let working = [...lines];

    const rebuildWithElided = (): string[] => {
      const base = working.filter((l) => !l.startsWith('# elided='));
      if (elidedNames.length === 0) return base;
      const insertAt = Math.min(3, base.length);
      return [
        ...base.slice(0, insertAt),
        `# elided=${elidedNames.join(',')} (budget ${maxLines} lines)`,
        ...base.slice(insertAt),
      ];
    };

    for (const prefix of droppablePrefixes) {
      const candidate = rebuildWithElided();
      if (candidate.length <= maxLines) {
        working = candidate;
        break;
      }
      const idx = working.findIndex((l) => l.startsWith(prefix));
      if (idx !== -1) {
        working.splice(idx, 1);
        elidedNames.push(prefix.replace(':', ''));
      }
    }
    lines = rebuildWithElided();
  }

  return lines.join('\n') + '\n';
}

function formatDegradeNote(
  from: AnalysisDetail,
  to: AnalysisDetail,
  maxLines?: number,
  maxChars?: number,
): string {
  const reasons: string[] = [];
  if (maxLines !== undefined) reasons.push(`${maxLines} lines`);
  if (maxChars !== undefined) reasons.push(`${maxChars} chars`);
  const budgetText = reasons.length > 0 ? ` (budget ${reasons.join(', ')})` : '';
  return `# degraded=${from}->${to}${budgetText}`;
}

import type {
  AutomationLane,
  AutoPoint,
  Clip,
  Lane,
  MasterBus,
  Note,
  Op,
  Pattern,
  ProjectDoc,
  Refusal,
  Section,
} from '../../../shared/contract';
import { clipsOverlap } from '../ops';
import type { ParsedArrangement, ParsedClip, ParsedLane, ParsedNote, ParsedPattern } from './parse';
import { buildLegend, computeGridBarsPerChar, renderLaneBarGrid } from './print';
import {
  beatsPerBar,
  EPS,
  formatAutoLine,
  formatBarBeat,
  formatComp,
  formatDb,
  formatDecimal,
  formatDrive,
  formatDuration,
  formatEq,
  formatFilter,
  formatGlue,
  formatPos,
  formatVelocity,
  isZeroEq,
  LANE_COMP_DEFAULT_ATTACK_MS,
  LANE_COMP_DEFAULT_RELEASE_MS,
  midiToPitch,
} from './units';

export interface DiffOptions {
  expectedRevision?: number;
  allowOutside?: boolean;
}

export interface OpWithMeta {
  op: Op;
  description: string;
  line: number;
  col: number;
  id?: string;
}

export type DiffResult =
  | {
      ok: true;
      expectedRevision: number;
      ops: Op[];
      descriptions: string[];
      opMeta: OpWithMeta[];
    }
  | {
      ok: false;
      status: number;
      refusals: Refusal[];
    };

export function refusalHttpStatus(rule: string): number {
  switch (rule) {
    case 'revision_conflict':
    case 'overlap':
    case 'in_use':
    case 'window_boundary_conflict':
      return 409;
    case 'unknown_id':
    case 'unknown_ref':
      return 404;
    case 'owner_read_only':
      return 403;
    default:
      return 400;
  }
}

function sameSource(a: Clip['source'], b: Clip['source']): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'pattern' && b.kind === 'pattern') return a.patternId === b.patternId;
  if (a.kind === 'sample' && b.kind === 'sample') {
    return a.sampleId === b.sampleId && (a.sliceId ?? undefined) === (b.sliceId ?? undefined);
  }
  return false;
}

function sameEq(a: Lane['eq'] | undefined, b: Lane['eq'] | null | undefined): boolean {
  const normA = a && !isZeroEq(a) ? a : undefined;
  const normB = b && !isZeroEq(b) ? b : undefined;
  if (!normA && !normB) return true;
  if (!normA || !normB) return false;
  return (
    Math.abs(normA.lowDb - normB.lowDb) <= EPS &&
    Math.abs(normA.midDb - normB.midDb) <= EPS &&
    Math.abs(normA.highDb - normB.highDb) <= EPS
  );
}

function sameOptNum(a: number | undefined, b: number | null | undefined): boolean {
  const normA = a ?? undefined;
  const normB = b ?? undefined;
  if (normA === undefined && normB === undefined) return true;
  if (normA === undefined || normB === undefined) return false;
  return Math.abs(normA - normB) <= EPS;
}

function sameComp(a: Lane['comp'] | undefined, b: Lane['comp'] | null | undefined): boolean {
  const normA = a ?? undefined;
  const normB = b ?? undefined;
  if (!normA && !normB) return true;
  if (!normA || !normB) return false;
  return (
    Math.abs(normA.thresholdDb - normB.thresholdDb) <= EPS &&
    Math.abs(normA.ratio - normB.ratio) <= EPS &&
    Math.abs((normA.attackMs ?? LANE_COMP_DEFAULT_ATTACK_MS) - (normB.attackMs ?? LANE_COMP_DEFAULT_ATTACK_MS)) <= EPS &&
    Math.abs((normA.releaseMs ?? LANE_COMP_DEFAULT_RELEASE_MS) - (normB.releaseMs ?? LANE_COMP_DEFAULT_RELEASE_MS)) <= EPS
  );
}

function canonicalObject(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((key) => `${JSON.stringify(key)}:${canonicalObject(obj[key])}`).join(',')}}`;
}

function sameGlue(a: MasterBus['glue'] | undefined, b: MasterBus['glue'] | null | undefined): boolean {
  const normA = a ?? undefined;
  const normB = b ?? undefined;
  if (!normA && !normB) return true;
  if (!normA || !normB) return false;
  return Math.abs(normA.thresholdDb - normB.thresholdDb) <= EPS && Math.abs(normA.ratio - normB.ratio) <= EPS;
}

function sameLimit(a: MasterBus['limit'] | undefined, b: MasterBus['limit'] | null | undefined): boolean {
  const normA = a ?? undefined;
  const normB = b ?? undefined;
  if (!normA && !normB) return true;
  if (!normA || !normB) return false;
  return Math.abs(normA.ceilingDb - normB.ceilingDb) <= EPS;
}

function sameDrive(a: Lane['drive'] | undefined, b: Lane['drive'] | null | undefined): boolean {
  const normA = a ?? undefined;
  const normB = b ?? undefined;
  if (!normA && !normB) return true;
  if (!normA || !normB) return false;
  return (
    normA.mode === normB.mode &&
    Math.abs(normA.amount - normB.amount) <= EPS &&
    sameOptNum(normA.toneHz, normB.toneHz) &&
    Math.abs((normA.downsample ?? 1) - (normB.downsample ?? 1)) <= EPS
  );
}

function sameFilter(a: Lane['filter'] | undefined, b: Lane['filter'] | null | undefined): boolean {
  const normA = a ?? undefined;
  const normB = b ?? undefined;
  if (!normA && !normB) return true;
  if (!normA || !normB) return false;
  return (
    normA.mode === normB.mode &&
    Math.abs(normA.cutoffHz - normB.cutoffHz) <= EPS &&
    Math.abs(normA.res - normB.res) <= EPS
  );
}

function sameChorus(a: Lane['chorus'] | undefined, b: Lane['chorus'] | null | undefined): boolean {
  const x = a ?? undefined, y = b ?? undefined;
  return (!x && !y) || Boolean(x && y && Math.abs(x.rateHz - y.rateHz) <= EPS && Math.abs(x.depthMs - y.depthMs) <= EPS && Math.abs(x.mix - y.mix) <= EPS);
}

function sameAutoPoints(a: ReadonlyArray<AutoPoint>, b: ReadonlyArray<AutoPoint>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i].beat - b[i].beat) > EPS) return false;
    if (Math.abs(a[i].value - b[i].value) > EPS) return false;
    if (i > 0 && (a[i].curve ?? 'lin') !== (b[i].curve ?? 'lin')) return false;
    if (i > 0 && a[i].expression !== b[i].expression) return false;
  }
  return true;
}

function formatSourceShort(src: Clip['source']): string {
  if (src.kind === 'pattern') return `pat=${src.patternId}`;
  return src.sliceId ? `smp=${src.sampleId}:${src.sliceId}` : `smp=${src.sampleId}`;
}

function expectedPatternRange(pat: Pattern): string | undefined {
  if (pat.notes.length === 0) return undefined;
  let minP = pat.notes[0].pitch;
  let maxP = pat.notes[0].pitch;
  for (const n of pat.notes) {
    if (n.pitch < minP) minP = n.pitch;
    if (n.pitch > maxP) maxP = n.pitch;
  }
  return `${midiToPitch(minP)}..${midiToPitch(maxP)}`;
}

function describeClipSet(oldClip: Clip, nextClip: ParsedClip, sig: readonly [number, number]): string {
  const parts: string[] = [];
  if (oldClip.laneId !== nextClip.laneId) {
    parts.push(`lane ${oldClip.laneId}→${nextClip.laneId}`);
  }
  if (!sameSource(oldClip.source, nextClip.source)) {
    parts.push(`${formatSourceShort(oldClip.source)}→${formatSourceShort(nextClip.source)}`);
  }
  if (Math.abs(oldClip.startBeat - nextClip.startBeat) > EPS) {
    parts.push(`${formatPos(oldClip.startBeat, sig)}→${formatPos(nextClip.startBeat, sig)}`);
  }
  if (Math.abs(oldClip.lengthBeats - nextClip.lengthBeats) > EPS) {
    parts.push(`len ${formatDuration(oldClip.lengthBeats, sig)}→${formatDuration(nextClip.lengthBeats, sig)}`);
  }
  if (Math.abs(oldClip.offsetBeats - nextClip.offsetBeats) > EPS) {
    parts.push(`offset ${formatDuration(oldClip.offsetBeats, sig)}→${formatDuration(nextClip.offsetBeats, sig)}`);
  }
  if (oldClip.loop !== nextClip.loop) {
    parts.push(`loop ${oldClip.loop}→${nextClip.loop}`);
  }
  if (Math.abs(oldClip.gainDb - nextClip.gainDb) > EPS) {
    parts.push(`gain ${formatDb(oldClip.gainDb)}→${formatDb(nextClip.gainDb)}`);
  }
  return `clip.set ${oldClip.id} ${parts.join(' ')}`.trim();
}

export function diffArrangement(
  doc: ProjectDoc,
  parsed: ParsedArrangement,
  opts: DiffOptions = {},
): DiffResult {
  const refusals: Refusal[] = [...parsed.errors];
  const pushRefusal = (line: number, col: number, rule: string, message: string, id?: string) => {
    refusals.push({ line, col, ...(id ? { id } : {}), rule, message });
  };

  if (!parsed.header) {
    if (refusals.length === 0) {
      pushRefusal(1, 1, 'syntax_error', 'Missing @project header line.');
    }
    return { ok: false, status: refusalHttpStatus(refusals[0].rule), refusals };
  }

  const hdr = parsed.header;

  // Revision conflict check
  const effectiveExpectedRev = opts.expectedRevision ?? hdr.revision;
  if (effectiveExpectedRev !== doc.revision) {
    pushRefusal(
      hdr.line,
      hdr.revCol,
      'revision_conflict',
      `Expected revision ${effectiveExpectedRev}, but live revision is ${doc.revision}.`,
    );
    return { ok: false, status: 409, refusals };
  }

  if (refusals.length > 0) {
    return { ok: false, status: refusalHttpStatus(refusals[0].rule), refusals };
  }

  // Read-only header fields
  if (hdr.slug !== doc.slug) {
    pushRefusal(hdr.line, hdr.slugCol, 'readonly_field', `Project slug "${doc.slug}" is read-only (got "${hdr.slug}").`);
  }
  if (hdr.sampleRate !== doc.sampleRate) {
    pushRefusal(
      hdr.line,
      hdr.srCol,
      'readonly_field',
      `Project sample rate ${doc.sampleRate} is read-only (got ${hdr.sampleRate}).`,
    );
  }

  const nextSig: [number, number] = hdr.sig;
  const nextBpb = beatsPerBar(nextSig);
  const nextMaxBeats = hdr.bars * nextBpb;
  const curBpb = beatsPerBar(doc.tempo.sig);

  // Determine detail mode
  const hasAnyBarGrid = parsed.lanes.some((l) => l.barGrid !== undefined);
  const hasAnyClips = parsed.lanes.some((l) => l.clips.length > 0);
  const hasAnyNotesOrElided = parsed.patterns.some((p) => p.notes.length > 0 || p.elided !== undefined);

  const detail =
    parsed.detailHint ??
    (hasAnyBarGrid && !hasAnyClips ? 'overview' : hasAnyNotesOrElided ? 'full' : 'arrangement');

  // Determine window scope
  const isPatternFocusOnly = parsed.focusPatternId !== null;
  const isClipFocusOnly = parsed.focusClipId !== null;
  const isWindowed = parsed.windowHint !== null;
  const windowStartBar = parsed.windowHint?.startBar ?? 1;
  const windowEndBar = parsed.windowHint?.endBar ?? doc.bars + 1;
  const windowStartBeat = (windowStartBar - 1) * curBpb;
  const windowEndBeat = (windowEndBar - 1) * curBpb;
  const isLaneSliced =
    isPatternFocusOnly ||
    isClipFocusOnly ||
    (parsed.windowHint?.lanesShown !== undefined &&
      parsed.windowHint?.lanesTotal !== undefined &&
      parsed.windowHint.lanesShown < parsed.windowHint.lanesTotal);

  // Maps of existing doc objects
  const existingSections = new Map(doc.sections.map((s) => [s.id, s]));
  const existingLanes = new Map(doc.lanes.map((l) => [l.id, l]));
  const existingClips = new Map(doc.clips.map((c) => [c.id, c]));
  const existingPatterns = new Map(doc.patterns.map((p) => [p.id, p]));
  const existingInstruments = new Set(doc.instruments.map((i) => i.id));
  const existingSamples = new Map(doc.samples.map((s) => [s.id, s]));

  // Which existing lanes are in scope?
  const submittedLaneIds = new Set(parsed.lanes.filter((l) => l.id !== '+').map((l) => l.id));
  const inScopeLaneIds = isLaneSliced
    ? new Set([...submittedLaneIds].filter((id) => existingLanes.has(id)))
    : new Set(doc.lanes.map((l) => l.id));

  // Predict ids for '+' lanes/patterns if needed
  let nextLaneSeq = doc.nextId.lane ?? 1;
  let nextPatSeq = doc.nextId.pat ?? 1;
  const laneTempIdMap = new Map<ParsedLane, string>();
  const patTempIdMap = new Map<ParsedPattern, string>();
  for (const l of parsed.lanes) {
    if (l.id === '+') laneTempIdMap.set(l, `lane${nextLaneSeq++}`);
  }
  for (const p of parsed.patterns) {
    if (p.id === '+') patTempIdMap.set(p, `pat${nextPatSeq++}`);
  }

  // ---------- 1. Validate & build resulting Lanes ----------
  const resultingLanesMap = new Map<string, Lane>();
  for (const lane of doc.lanes) {
    if (!inScopeLaneIds.has(lane.id)) {
      resultingLanesMap.set(lane.id, { ...lane });
    }
  }

  // Overview bar-grid readonly check
  const overviewLegend = detail === 'overview' ? buildLegend(doc.clips) : null;
  const overviewBarsPerChar =
    detail === 'overview'
      ? parsed.gridBarsPerChar ?? computeGridBarsPerChar(windowEndBar - windowStartBar)
      : 1;

  for (const pl of parsed.lanes) {
    if (pl.id !== '+') {
      const existing = existingLanes.get(pl.id);
      if (!existing) {
        pushRefusal(pl.line, pl.col, 'unknown_id', `Unknown lane "${pl.id}".`, pl.id);
        continue;
      }
      if (pl.kind !== existing.kind) {
        pushRefusal(
          pl.line,
          pl.kindCol,
          'readonly_field',
          `Lane "${pl.id}" kind (${existing.kind}) is read-only after creation.`,
          pl.id,
        );
      }
      if (pl.instrumentId !== undefined) {
        if (pl.kind !== 'instrument') {
          pushRefusal(
            pl.line,
            pl.instCol ?? pl.col,
            'lane_kind_mismatch',
            `Audio lane "${pl.id}" cannot reference an instrument.`,
            pl.id,
          );
        } else if (!existingInstruments.has(pl.instrumentId)) {
          pushRefusal(
            pl.line,
            pl.instCol ?? pl.col,
            'unknown_ref',
            `Unknown instrument "${pl.instrumentId}".`,
            pl.id,
          );
        }
      }
      if (detail === 'overview' && overviewLegend) {
        const expectedGrid = renderLaneBarGrid(
          existing.id,
          doc.clips,
          windowStartBar,
          windowEndBar,
          doc.tempo.sig,
          overviewLegend.charForKey,
          overviewBarsPerChar,
        ).trim();
        if (!pl.barGrid) {
          pushRefusal(
            pl.line,
            pl.col,
            'overview_readonly',
            `Overview bar grid line for lane "${pl.id}" cannot be removed; use --detail arrangement to edit clips.`,
            pl.id,
          );
        } else if (pl.barGrid.raw !== expectedGrid) {
          pushRefusal(
            pl.barGrid.line,
            pl.barGrid.col,
            'overview_readonly',
            `Overview bar grid for lane "${pl.id}" is read-only; use --detail arrangement to edit clips.`,
            pl.id,
          );
        }
      }
      const nextLane: Lane = {
        ...existing,
        name: pl.name,
        instrumentId: pl.instrumentId,
        gainDb: pl.gainDb,
        pan: pl.pan,
        mute: pl.mute,
        solo: pl.solo,
      };
      if (pl.eq === null) delete nextLane.eq;
      else if (pl.eq !== undefined) nextLane.eq = pl.eq;
      if (pl.hpfHz === null) delete nextLane.hpfHz;
      else if (pl.hpfHz !== undefined) nextLane.hpfHz = pl.hpfHz;
      if (pl.drive === null) delete nextLane.drive;
      else if (pl.drive !== undefined) nextLane.drive = pl.drive;
      if (pl.filter === null) delete nextLane.filter;
      else if (pl.filter !== undefined) nextLane.filter = pl.filter;
      if (pl.chorus === null) delete nextLane.chorus;
      else if (pl.chorus !== undefined) nextLane.chorus = pl.chorus;
      if (pl.comp === null) delete nextLane.comp;
      else if (pl.comp !== undefined) nextLane.comp = pl.comp;
      resultingLanesMap.set(pl.id, nextLane);
    } else {
      if (pl.instrumentId !== undefined) {
        if (pl.kind !== 'instrument') {
          pushRefusal(
            pl.line,
            pl.instCol ?? pl.col,
            'lane_kind_mismatch',
            'Audio lane cannot reference an instrument.',
            '+',
          );
        } else if (!existingInstruments.has(pl.instrumentId)) {
          pushRefusal(
            pl.line,
            pl.instCol ?? pl.col,
            'unknown_ref',
            `Unknown instrument "${pl.instrumentId}".`,
            '+',
          );
        }
      }
      if (pl.barGrid) {
        pushRefusal(
          pl.barGrid.line,
          pl.barGrid.col,
          'overview_readonly',
          'Overview bar grid lines are read-only and cannot be added manually.',
          '+',
        );
      }
      const predId = laneTempIdMap.get(pl)!;
      resultingLanesMap.set(predId, {
        id: predId,
        name: pl.name,
        kind: pl.kind,
        instrumentId: pl.instrumentId,
        gainDb: pl.gainDb,
        pan: pl.pan,
        mute: pl.mute,
        solo: pl.solo,
        stem: predId,
        ...(pl.eq ? { eq: pl.eq } : {}),
        ...(pl.hpfHz !== undefined && pl.hpfHz !== null ? { hpfHz: pl.hpfHz } : {}),
        ...(pl.drive ? { drive: pl.drive } : {}),
        ...(pl.filter ? { filter: pl.filter } : {}),
        ...(pl.chorus ? { chorus: pl.chorus } : {}),
        ...(pl.comp ? { comp: pl.comp } : {}),
      });
    }
  }

  // ---------- 2. Validate & build resulting Patterns + Notes ----------
  const inScopeClipIds = new Set<string>();
  if (detail !== 'overview' && !isPatternFocusOnly) {
    for (const c of doc.clips) {
      if (isClipFocusOnly) {
        if (c.id === parsed.focusClipId) inScopeClipIds.add(c.id);
        continue;
      }
      if (!inScopeLaneIds.has(c.laneId)) continue;
      if (!isWindowed || (c.startBeat >= windowStartBeat - EPS && c.startBeat < windowEndBeat - EPS)) {
        inScopeClipIds.add(c.id);
      }
    }
  }

  // Which existing patterns are in scope for deletion?
  const inScopePatternIds = new Set<string>();
  if (isPatternFocusOnly) {
    if (parsed.focusPatternId && existingPatterns.has(parsed.focusPatternId)) {
      inScopePatternIds.add(parsed.focusPatternId);
    }
  } else if (isClipFocusOnly || isWindowed || isLaneSliced) {
    // Only patterns referenced by in-scope clips (or explicitly submitted)
    for (const cid of inScopeClipIds) {
      const c = existingClips.get(cid);
      if (c && c.source.kind === 'pattern') inScopePatternIds.add(c.source.patternId);
    }
    for (const pp of parsed.patterns) {
      if (pp.id !== '+' && existingPatterns.has(pp.id)) inScopePatternIds.add(pp.id);
    }
  } else {
    for (const p of doc.patterns) inScopePatternIds.add(p.id);
  }

  const resultingPatternsMap = new Map<string, Pattern>();
  for (const p of doc.patterns) {
    if (!inScopePatternIds.has(p.id)) {
      resultingPatternsMap.set(p.id, p);
    }
  }

  const patternNoteDiffs = new Map<
    string,
    {
      removed: Note[];
      updated: Array<{ oldNote: Note; nextNote: ParsedNote }>;
      added: ParsedNote[];
    }
  >();

  for (const pp of parsed.patterns) {
    if (pp.instrumentId !== undefined && !existingInstruments.has(pp.instrumentId)) {
      pushRefusal(
        pp.line,
        pp.instCol ?? pp.col,
        'unknown_ref',
        `Unknown instrument "${pp.instrumentId}".`,
        pp.id,
      );
    }

    if (pp.id !== '+') {
      const existing = existingPatterns.get(pp.id);
      if (!existing) {
        pushRefusal(pp.line, pp.col, 'unknown_id', `Unknown pattern "${pp.id}".`, pp.id);
        continue;
      }

      // Check read-only summary attrs (`notes=` and `range=`)
      if (pp.notesSummary !== undefined && pp.notesSummary.count !== existing.notes.length) {
        pushRefusal(
          pp.line,
          pp.notesSummary.col,
          'readonly_field',
          `Pattern "${pp.id}" field "notes=${existing.notes.length}" is a read-only summary (got ${pp.notesSummary.count}).`,
          pp.id,
        );
      }
      const expRange = expectedPatternRange(existing);
      if (pp.rangeSummary !== undefined && pp.rangeSummary.raw !== expRange) {
        pushRefusal(
          pp.line,
          pp.rangeSummary.col,
          'readonly_field',
          `Pattern "${pp.id}" field "range=${expRange ?? 'none'}" is a read-only summary (got ${pp.rangeSummary.raw}).`,
          pp.id,
        );
      }

      // Elided notes placeholder checks
      if (pp.elided) {
        if (pp.elided.patternId !== existing.id || pp.elided.count !== existing.notes.length || pp.notes.length > 0) {
          pushRefusal(
            pp.elided.line,
            pp.elided.col,
            'elided_readonly',
            `Elided notes placeholder for "${pp.id}" is read-only; run "aus arrange --pattern ${pp.id}" to edit notes.`,
            pp.id,
          );
        }
        // Notes untouched; check pattern length against existing notes
        for (const n of existing.notes) {
          if (n.startBeat + n.durBeats > pp.lengthBeats + EPS) {
            pushRefusal(
              pp.line,
              pp.lenCol,
              'out_of_bounds',
              `Pattern "${pp.id}" length (${formatDuration(pp.lengthBeats, nextSig)}) is shorter than existing note "${n.id}".`,
              pp.id,
            );
            break;
          }
        }
        resultingPatternsMap.set(pp.id, {
          ...existing,
          name: pp.name,
          instrumentId: pp.instrumentId,
          lengthBeats: pp.lengthBeats,
        });
        continue;
      }

      // If degraded=full+elide and an existing pattern with notes had its ~notes placeholder removed:
      if (parsed.degradedHint === 'full+elide' && existing.notes.length > 0 && pp.notes.length === 0) {
        pushRefusal(
          pp.line,
          pp.col,
          'elided_readonly',
          `Elided notes placeholder for "${pp.id}" was removed; run "aus arrange --pattern ${pp.id}" to edit notes.`,
          pp.id,
        );
        continue;
      }

      // Diff notes when in full detail or --pattern focus or note lines present
      const notesInScope = detail === 'full' || parsed.focusPatternId === pp.id || pp.notes.length > 0;
      if (notesInScope) {
        const existingNotes = new Map(existing.notes.map((n) => [n.id, n]));
        const seenNoteIds = new Set<string>();
        const updated: Array<{ oldNote: Note; nextNote: ParsedNote }> = [];
        const added: ParsedNote[] = [];
        const nextNotes: Note[] = [];

        for (const pn of pp.notes) {
          if (pn.startBeat < -EPS || pn.startBeat + pn.durBeats > pp.lengthBeats + EPS) {
            pushRefusal(
              pn.line,
              pn.col,
              'out_of_bounds',
              `Note "${pn.id}" exceeds pattern "${pp.id}" length (${formatDuration(pp.lengthBeats, nextSig)}).`,
              pn.id,
            );
          }
          if (pn.id === '+') {
            added.push(pn);
            nextNotes.push({
              id: '+',
              pitch: pn.pitch,
              startBeat: pn.startBeat,
              durBeats: pn.durBeats,
              velocity: pn.velocity,
              ...(pn.pitchExpression !== undefined ? { pitchExpression: pn.pitchExpression } : {}),
            });
          } else {
            const old = existingNotes.get(pn.id);
            if (!old) {
              pushRefusal(pn.line, pn.col, 'unknown_id', `Unknown note "${pn.id}" in pattern "${pp.id}".`, pn.id);
              continue;
            }
            seenNoteIds.add(pn.id);
            if (
              old.pitch !== pn.pitch ||
              Math.abs(old.startBeat - pn.startBeat) > EPS ||
              Math.abs(old.durBeats - pn.durBeats) > EPS ||
              Math.abs(old.velocity - pn.velocity) > EPS ||
              old.pitchExpression !== pn.pitchExpression
            ) {
              updated.push({ oldNote: old, nextNote: pn });
            }
            nextNotes.push({
              id: pn.id,
              pitch: pn.pitch,
              startBeat: pn.startBeat,
              durBeats: pn.durBeats,
              velocity: pn.velocity,
              ...(pn.pitchExpression !== undefined ? { pitchExpression: pn.pitchExpression } : {}),
            });
          }
        }

        const removed = existing.notes.filter((n) => !seenNoteIds.has(n.id));
        if (removed.length > 0 || updated.length > 0 || added.length > 0) {
          patternNoteDiffs.set(pp.id, { removed, updated, added });
        }
        resultingPatternsMap.set(pp.id, {
          ...existing,
          name: pp.name,
          instrumentId: pp.instrumentId,
          lengthBeats: pp.lengthBeats,
          notes: nextNotes,
        });
      } else {
        // Notes not printed in arrangement/overview -> untouched, check pattern len against existing notes
        for (const n of existing.notes) {
          if (n.startBeat + n.durBeats > pp.lengthBeats + EPS) {
            pushRefusal(
              pp.line,
              pp.lenCol,
              'out_of_bounds',
              `Pattern "${pp.id}" length (${formatDuration(pp.lengthBeats, nextSig)}) is shorter than existing note "${n.id}".`,
              pp.id,
            );
            break;
          }
        }
        resultingPatternsMap.set(pp.id, {
          ...existing,
          name: pp.name,
          instrumentId: pp.instrumentId,
          lengthBeats: pp.lengthBeats,
        });
      }
    } else {
      // New '+' pattern
      if (pp.elided) {
        pushRefusal(pp.elided.line, pp.elided.col, 'elided_readonly', 'Cannot use ~notes placeholder on a new pattern.', '+');
      }
      const predId = patTempIdMap.get(pp)!;
      const addedNotes: ParsedNote[] = [];
      for (const pn of pp.notes) {
        if (pn.id !== '+') {
          pushRefusal(pn.line, pn.col, 'unknown_id', `New pattern cannot reference existing note id "${pn.id}".`, pn.id);
        }
        if (pn.startBeat < -EPS || pn.startBeat + pn.durBeats > pp.lengthBeats + EPS) {
          pushRefusal(pn.line, pn.col, 'out_of_bounds', `Note exceeds new pattern length.`, pn.id);
        }
        addedNotes.push(pn);
      }
      if (addedNotes.length > 0) {
        patternNoteDiffs.set(predId, { removed: [], updated: [], added: addedNotes });
      }
      resultingPatternsMap.set(predId, {
        id: predId,
        name: pp.name,
        instrumentId: pp.instrumentId,
        lengthBeats: pp.lengthBeats,
        notes: [],
      });
    }
  }

  // ---------- 3. Validate & build resulting Clips ----------
  interface ResolvedClip {
    clip: Clip;
    parsed?: ParsedClip;
    fromWindow: boolean;
  }

  const resultingClips: ResolvedClip[] = [];
  // Keep clips outside the printed window untouched
  for (const c of doc.clips) {
    if (!inScopeClipIds.has(c.id)) {
      resultingClips.push({ clip: { ...c }, fromWindow: false });
    }
  }

  const submittedClipIds = new Set<string>();
  const modifiedClips: Array<{ oldClip: Clip; parsed: ParsedClip; targetLaneId: string }> = [];
  const addedClips: Array<{ parsed: ParsedClip; targetLaneId: string }> = [];

  if (detail !== 'overview') {
    for (const pl of parsed.lanes) {
      const targetLaneId = pl.id === '+' ? laneTempIdMap.get(pl)! : pl.id;
      for (const pc of pl.clips) {
        const resolvedPc: ParsedClip = { ...pc, laneId: targetLaneId };

        // Window boundary check
        if (isWindowed && !opts.allowOutside) {
          if (pc.startBeat < windowStartBeat - EPS || pc.startBeat >= windowEndBeat - EPS) {
            pushRefusal(
              pc.line,
              pc.startCol,
              'window_boundary_conflict',
              `Clip "${pc.id}" starts at ${formatPos(pc.startBeat, nextSig)}, outside printed window bars ${windowStartBar}..${windowEndBar}; pass --allow-outside to move across window bounds.`,
              pc.id,
            );
          }
        }

        if (pc.id !== '+') {
          const old = existingClips.get(pc.id);
          if (!old) {
            pushRefusal(pc.line, pc.col, 'unknown_id', `Unknown clip "${pc.id}".`, pc.id);
            continue;
          }
          submittedClipIds.add(pc.id);
          // If clip existed outside window and was explicitly moved into submission, avoid duplicating it
          const outIdx = resultingClips.findIndex((rc) => !rc.fromWindow && rc.clip.id === pc.id);
          if (outIdx !== -1) resultingClips.splice(outIdx, 1);

          const nextClip: Clip = {
            id: pc.id,
            laneId: targetLaneId,
            startBeat: pc.startBeat,
            lengthBeats: pc.lengthBeats,
            source: pc.source,
            offsetBeats: pc.offsetBeats,
            loop: pc.loop,
            gainDb: pc.gainDb,
          };
          resultingClips.push({ clip: nextClip, parsed: resolvedPc, fromWindow: true });

          const changed =
            old.laneId !== targetLaneId ||
            !sameSource(old.source, pc.source) ||
            Math.abs(old.startBeat - pc.startBeat) > EPS ||
            Math.abs(old.lengthBeats - pc.lengthBeats) > EPS ||
            Math.abs(old.offsetBeats - pc.offsetBeats) > EPS ||
            old.loop !== pc.loop ||
            Math.abs(old.gainDb - pc.gainDb) > EPS;
          if (changed) {
            modifiedClips.push({ oldClip: old, parsed: resolvedPc, targetLaneId });
          }
        } else {
          const nextClip: Clip = {
            id: `+(line ${pc.line})`,
            laneId: targetLaneId,
            startBeat: pc.startBeat,
            lengthBeats: pc.lengthBeats,
            source: pc.source,
            offsetBeats: pc.offsetBeats,
            loop: pc.loop,
            gainDb: pc.gainDb,
          };
          resultingClips.push({ clip: nextClip, parsed: resolvedPc, fromWindow: true });
          addedClips.push({ parsed: resolvedPc, targetLaneId });
        }
      }
    }
  }

  const deletedClipIds = [...inScopeClipIds].filter((id) => !submittedClipIds.has(id));

  // ---------- 4. Validate resulting state: lane/pattern in_use, clip refs/kind/bounds/overlap ----------
  // Deleted lanes in_use check
  const deletedLaneIds = [...inScopeLaneIds].filter((id) => !submittedLaneIds.has(id));
  for (const laneId of deletedLaneIds) {
    const remaining = resultingClips.filter((rc) => rc.clip.laneId === laneId);
    if (remaining.length > 0) {
      const refLoc = remaining[0].parsed
        ? { line: remaining[0].parsed.line, col: remaining[0].parsed.col }
        : { line: hdr.line, col: 1 };
      pushRefusal(
        refLoc.line,
        refLoc.col,
        'in_use',
        `Cannot delete lane "${laneId}" while clip "${remaining[0].clip.id}" still belongs to it.`,
        laneId,
      );
    }
  }

  // Deleted patterns in_use check
  const submittedPatternIds = new Set(parsed.patterns.filter((p) => p.id !== '+').map((p) => p.id));
  const deletedPatternIds = [...inScopePatternIds].filter((id) => !submittedPatternIds.has(id));
  for (const patId of deletedPatternIds) {
    const refClip = resultingClips.find(
      (rc) => rc.clip.source.kind === 'pattern' && rc.clip.source.patternId === patId,
    );
    if (refClip) {
      const loc = refClip.parsed
        ? { line: refClip.parsed.line, col: refClip.parsed.sourceCol }
        : { line: hdr.line, col: 1 };
      pushRefusal(
        loc.line,
        loc.col,
        'in_use',
        `Cannot delete pattern "${patId}" while clip "${refClip.clip.id}" still references it.`,
        patId,
      );
    }
  }

  // Validate each clip in resulting state
  for (const rc of resultingClips) {
    const c = rc.clip;
    const loc = rc.parsed ? { line: rc.parsed.line, col: rc.parsed.col } : { line: hdr.line, col: hdr.barsCol };
    const lane = resultingLanesMap.get(c.laneId);
    if (!lane) {
      // Already reported as in_use if lane was deleted; report unknown_ref otherwise
      if (!deletedLaneIds.includes(c.laneId)) {
        pushRefusal(loc.line, loc.col, 'unknown_ref', `Unknown lane "${c.laneId}".`, c.id);
      }
      continue;
    }

    if (lane.kind === 'instrument' && c.source.kind !== 'pattern') {
      pushRefusal(
        loc.line,
        rc.parsed?.sourceCol ?? loc.col,
        'lane_kind_mismatch',
        `Instrument lane "${lane.id}" only accepts pattern clips (got ${formatSourceShort(c.source)}).`,
        c.id,
      );
    } else if (lane.kind === 'audio' && c.source.kind !== 'sample') {
      pushRefusal(
        loc.line,
        rc.parsed?.sourceCol ?? loc.col,
        'lane_kind_mismatch',
        `Audio lane "${lane.id}" only accepts sample clips (got ${formatSourceShort(c.source)}).`,
        c.id,
      );
    }

    if (c.source.kind === 'pattern') {
      if (!resultingPatternsMap.has(c.source.patternId) && !deletedPatternIds.includes(c.source.patternId)) {
        pushRefusal(
          loc.line,
          rc.parsed?.sourceCol ?? loc.col,
          'unknown_ref',
          `Unknown pattern "${c.source.patternId}".`,
          c.id,
        );
      }
    } else {
      const sampleId = c.source.sampleId;
      const sliceId = c.source.sliceId;
      const smp = existingSamples.get(sampleId);
      if (!smp) {
        pushRefusal(
          loc.line,
          rc.parsed?.sourceCol ?? loc.col,
          'unknown_ref',
          `Unknown sample "${sampleId}".`,
          c.id,
        );
      } else if (sliceId && !smp.slices.some((sl) => sl.id === sliceId)) {
        pushRefusal(
          loc.line,
          rc.parsed?.sourceCol ?? loc.col,
          'unknown_ref',
          `Unknown slice "${sliceId}" on sample "${smp.id}".`,
          c.id,
        );
      }
    }

    if (c.startBeat < -EPS || c.startBeat + c.lengthBeats > nextMaxBeats + EPS) {
      const boundsLoc =
        hdr.bars < doc.bars && !rc.parsed
          ? { line: hdr.line, col: hdr.barsCol }
          : { line: loc.line, col: rc.parsed?.lenCol ?? loc.col };
      pushRefusal(
        boundsLoc.line,
        boundsLoc.col,
        'out_of_bounds',
        `Clip "${c.id}" (${formatBarBeat(c.startBeat, nextSig)}..${formatBarBeat(c.startBeat + c.lengthBeats, nextSig)}) exceeds project length (${hdr.bars} bars).`,
        c.id,
      );
    }
  }

  // Overlap validation on resulting state (per lane)
  const clipsByLane = new Map<string, ResolvedClip[]>();
  for (const rc of resultingClips) {
    let arr = clipsByLane.get(rc.clip.laneId);
    if (!arr) {
      arr = [];
      clipsByLane.set(rc.clip.laneId, arr);
    }
    arr.push(rc);
  }
  for (const [laneId, arr] of clipsByLane.entries()) {
    const sorted = [...arr].sort((a, b) => a.clip.startBeat - b.clip.startBeat);
    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i];
      const b = sorted[i + 1];
      if (clipsOverlap(a.clip, b.clip)) {
        // Report on the clip that was submitted (prefer the second or edited one)
        const offender = b.parsed ?? a.parsed;
        const other = offender === b.parsed ? a.clip : b.clip;
        const offClip = offender === b.parsed ? b.clip : a.clip;
        const aRange = `${formatBarBeat(offClip.startBeat, nextSig)}..${formatBarBeat(offClip.startBeat + offClip.lengthBeats, nextSig)}`;
        const bRange = `${formatBarBeat(other.startBeat, nextSig)}..${formatBarBeat(other.startBeat + other.lengthBeats, nextSig)}`;
        pushRefusal(
          offender?.line ?? hdr.line,
          offender?.col ?? 1,
          'overlap',
          `${offClip.id} (${aRange}) overlaps ${other.id} (${bRange}) on ${laneId}.`,
          offClip.id,
        );
      }
    }
  }

  // ---------- 5. Validate Sections ----------
  const sectionsInScope =
    isPatternFocusOnly || isClipFocusOnly || (isLaneSliced && parsed.sections.length === 0)
      ? new Set<string>()
      : new Set(
          doc.sections
            .filter(
              (s) =>
                !isWindowed || (s.startBeat < windowEndBeat - EPS && windowStartBeat < s.endBeat - EPS),
            )
            .map((s) => s.id),
        );

  const submittedSectionIds = new Set<string>();
  const addedSections: typeof parsed.sections = [];
  const modifiedSections: Array<{ oldSec: Section; nextSec: (typeof parsed.sections)[number] }> = [];

  for (const ps of parsed.sections) {
    if (ps.startBeat < -EPS || ps.endBeat > nextMaxBeats + EPS) {
      pushRefusal(
        ps.line,
        ps.col,
        'out_of_bounds',
        `Section "${ps.id}" (${formatBarBeat(ps.startBeat, nextSig)}..${formatBarBeat(ps.endBeat, nextSig)}) exceeds project length (${hdr.bars} bars).`,
        ps.id,
      );
    }
    if (ps.id === '+') {
      addedSections.push(ps);
    } else {
      const old = existingSections.get(ps.id);
      if (!old) {
        pushRefusal(ps.line, ps.col, 'unknown_id', `Unknown section "${ps.id}".`, ps.id);
        continue;
      }
      submittedSectionIds.add(ps.id);
      if (
        old.name !== ps.name ||
        Math.abs(old.startBeat - ps.startBeat) > EPS ||
        Math.abs(old.endBeat - ps.endBeat) > EPS
      ) {
        modifiedSections.push({ oldSec: old, nextSec: ps });
      }
    }
  }
  const deletedSectionIds = [...sectionsInScope].filter((id) => !submittedSectionIds.has(id));

  // Check untouched sections outside window if bars shrunk
  if (hdr.bars < doc.bars) {
    for (const s of doc.sections) {
      if (sectionsInScope.has(s.id)) continue;
      if (s.endBeat > nextMaxBeats + EPS) {
        pushRefusal(
          hdr.line,
          hdr.barsCol,
          'out_of_bounds',
          `Section "${s.id}" exceeds new project length (${hdr.bars} bars).`,
          s.id,
        );
      }
    }
  }

  // ---------- 5b. Validate Automation (A20) ----------
  const existingAutoMap = new Map<string, AutomationLane>();
  for (const a of doc.automation ?? []) {
    existingAutoMap.set(`${a.target}::${a.param}`, a);
  }

  const autoInScopeKeys = new Set<string>();
  if (detail !== 'overview' && !isPatternFocusOnly && !isClipFocusOnly) {
    for (const a of doc.automation ?? []) {
      if (a.target === 'master') {
        if (!isLaneSliced) autoInScopeKeys.add(`${a.target}::${a.param}`);
      } else if (inScopeLaneIds.has(a.target)) {
        autoInScopeKeys.add(`${a.target}::${a.param}`);
      }
    }
  }

  const submittedAutoKeys = new Set<string>();
  const autoUpdates: typeof parsed.automation = [];

  for (const pa of parsed.automation) {
    if (!pa.param.startsWith('master.') && !resultingLanesMap.has(pa.target)) {
      pushRefusal(
        pa.line,
        pa.targetCol,
        'unknown_ref',
        `Unknown lane "${pa.target}" in automation line.`,
        pa.target,
      );
      continue;
    }
    for (const pt of pa.points) {
      if (pt.beat < -EPS || pt.beat > nextMaxBeats + EPS) {
        pushRefusal(
          pa.line,
          pa.col,
          'out_of_bounds',
          `Automation point ${formatBarBeat(pt.beat, nextSig)} on ${pa.target} ${pa.param} exceeds project length (${hdr.bars} bars).`,
          pa.target,
        );
        break;
      }
    }
    const key = `${pa.target}::${pa.param}`;
    submittedAutoKeys.add(key);
    const oldAuto = existingAutoMap.get(key);
    if (!oldAuto || !sameAutoPoints(oldAuto.points, pa.points)) {
      autoUpdates.push(pa);
    }
  }

  const deletedAuto: AutomationLane[] = [];
  for (const key of autoInScopeKeys) {
    if (submittedAutoKeys.has(key)) continue;
    const oldAuto = existingAutoMap.get(key);
    if (!oldAuto) continue;
    // If the lane itself is being removed, lane.rm will clean up its automation
    if (oldAuto.target !== 'master' && deletedLaneIds.includes(oldAuto.target)) continue;
    deletedAuto.push(oldAuto);
  }

  if (hdr.bars < doc.bars) {
    for (const a of doc.automation ?? []) {
      const key = `${a.target}::${a.param}`;
      if (autoInScopeKeys.has(key) || submittedAutoKeys.has(key)) continue;
      if (a.points.some((pt) => pt.beat > nextMaxBeats + EPS)) {
        pushRefusal(
          hdr.line,
          hdr.barsCol,
          'out_of_bounds',
          `Automation on ${a.target} ${a.param} exceeds new project length (${hdr.bars} bars).`,
          a.target,
        );
      }
    }
  }

  if (refusals.length > 0) {
    return { ok: false, status: refusalHttpStatus(refusals[0].rule), refusals };
  }

  // ---------- 6. Build ordered ops batch ----------
  const opMeta: OpWithMeta[] = [];
  const addOp = (op: Op, description: string, line: number, col: number, id?: string) => {
    opMeta.push({ op, description, line, col, id });
  };

  // Header project.set
  const headerPatch: Record<string, unknown> = {};
  const headerChanges: string[] = [];
  if (Math.abs(hdr.bpm - doc.tempo.bpm) > EPS) {
    headerPatch.bpm = hdr.bpm;
    headerChanges.push(`bpm ${doc.tempo.bpm}→${hdr.bpm}`);
  }
  if (hdr.sig[0] !== doc.tempo.sig[0] || hdr.sig[1] !== doc.tempo.sig[1]) {
    headerPatch.sig = hdr.sig;
    headerChanges.push(`sig ${doc.tempo.sig[0]}/${doc.tempo.sig[1]}→${hdr.sig[0]}/${hdr.sig[1]}`);
  }
  if (hdr.bars !== doc.bars) {
    headerPatch.bars = hdr.bars;
    headerChanges.push(`bars ${doc.bars}→${hdr.bars}`);
  }
  const barsShrunk = hdr.bars < doc.bars;
  if (headerChanges.length > 0 && !barsShrunk) {
    addOp(
      { op: 'project.set', ...headerPatch },
      `project.set ${headerChanges.join(' ')}`,
      hdr.line,
      1,
    );
  }

  // Master bus diff (A16): omitted fields on master line stay unchanged
  if (parsed.master !== null) {
    const pm = parsed.master;
    const oldM = doc.master ?? {};
    const mPatch: Record<string, unknown> = {};
    const mParts: string[] = [];

    if (pm.gainDb !== undefined) {
      const oldGain = oldM.gainDb !== undefined && Math.abs(oldM.gainDb) > EPS ? oldM.gainDb : undefined;
      if (!sameOptNum(oldGain, pm.gainDb)) {
        mPatch.gainDb = pm.gainDb;
        mParts.push(`gain ${oldGain !== undefined ? formatDb(oldGain) : 'off'}→${pm.gainDb !== null ? formatDb(pm.gainDb) : 'off'}`);
      }
    }
    if (pm.eq !== undefined && !sameEq(oldM.eq, pm.eq)) {
      mPatch.eq = pm.eq;
      mParts.push(`eq ${oldM.eq ? formatEq(oldM.eq) : 'off'}→${pm.eq ? formatEq(pm.eq) : 'off'}`);
    }
    for (const key of ['pump', 'punch', 'parallel', 'mb', 'clip'] as const) {
      if (pm[key] !== undefined && canonicalObject(oldM[key] ?? null) !== canonicalObject(pm[key])) {
        mPatch[key] = pm[key];
        mParts.push(`${key} changed`);
      }
    }
    if (pm.glue !== undefined && !sameGlue(oldM.glue, pm.glue)) {
      mPatch.glue = pm.glue;
      mParts.push(`glue ${oldM.glue ? formatGlue(oldM.glue) : 'off'}→${pm.glue ? formatGlue(pm.glue) : 'off'}`);
    }
    if (pm.limit !== undefined && !sameLimit(oldM.limit, pm.limit)) {
      mPatch.limit = pm.limit;
      mParts.push(
        `limit ${oldM.limit ? formatDecimal(oldM.limit.ceilingDb, 2) : 'off'}→${pm.limit ? formatDecimal(pm.limit.ceilingDb, 2) : 'off'}`,
      );
    }
    if (pm.targetLufs !== undefined && !sameOptNum(oldM.targetLufs, pm.targetLufs)) {
      mPatch.targetLufs = pm.targetLufs;
      mParts.push(
        `target ${oldM.targetLufs !== undefined ? formatDecimal(oldM.targetLufs, 2) : 'off'}→${pm.targetLufs !== null ? formatDecimal(pm.targetLufs, 2) : 'off'}`,
      );
    }
    for (const key of ['width','tape','noiseDb'] as const) {
      if (pm[key] !== undefined && !sameOptNum(oldM[key], pm[key])) {
        mPatch[key] = pm[key];
        mParts.push(`${key} ${oldM[key] ?? 'off'}→${pm[key] ?? 'off'}`);
      }
    }

    if (mParts.length > 0) {
      addOp(
        { op: 'master.set', ...mPatch },
        `master.set ${mParts.join(' ')}`,
        pm.line,
        pm.col,
        'master',
      );
    }
  }

  if (parsed.buses !== null) {
    const oldB=doc.buses??{}, patch:Record<string,unknown>={}, parts:string[]=[];
    for(const key of ['reverb','delay'] as const){
      const next=parsed.buses[key];
      if(next!==undefined && JSON.stringify(oldB[key]??null)!==JSON.stringify(next)){
        patch[key]=next; parts.push(`${key} ${next===null?'off':JSON.stringify(next)}`);
      }
    }
    if(parts.length>0) addOp({op:'bus.set',...patch},`bus.set ${parts.join(' ')}`,parsed.buses.line,parsed.buses.col,'bus');
  }

  // New lanes
  for (let i = 0; i < parsed.lanes.length; i++) {
    const pl = parsed.lanes[i];
    if (pl.id !== '+') continue;
    const op: Op = {
      op: 'lane.add',
      name: pl.name,
      kind: pl.kind,
      ...(pl.instrumentId !== undefined ? { instrumentId: pl.instrumentId } : {}),
      ...(Math.abs(pl.gainDb) > EPS ? { gainDb: pl.gainDb } : {}),
      ...(Math.abs(pl.pan) > EPS ? { pan: pl.pan } : {}),
      ...(pl.mute ? { mute: true } : {}),
      ...(pl.solo ? { solo: true } : {}),
      ...(pl.eq ? { eq: pl.eq } : {}),
      ...(pl.hpfHz !== undefined && pl.hpfHz !== null ? { hpfHz: pl.hpfHz } : {}),
      ...(pl.drive ? { drive: pl.drive } : {}),
      ...(pl.filter ? { filter: pl.filter } : {}),
        ...(pl.chorus ? { chorus: pl.chorus } : {}),
      ...(pl.comp ? { comp: pl.comp } : {}),
      ...(!isLaneSliced ? { index: i } : {}),
    };
    addOp(op, `lane.add + "${pl.name}" ${pl.kind}`, pl.line, pl.col, '+');
  }

  // New patterns & pattern length growth
  for (const pp of parsed.patterns) {
    if (pp.id === '+') {
      const cleanLyrics = pp.lyrics?.trim();
      const op: Op = {
        op: 'pattern.add',
        name: pp.name,
        ...(pp.instrumentId !== undefined ? { instrumentId: pp.instrumentId } : {}),
        lengthBeats: pp.lengthBeats,
        ...(cleanLyrics ? { lyrics: cleanLyrics } : {}),
      };
      addOp(op, `pattern.add + "${pp.name}" len=${formatDuration(pp.lengthBeats, nextSig)}`, pp.line, pp.col, '+');
    } else {
      const old = existingPatterns.get(pp.id)!;
      const patch: Record<string, unknown> = {};
      const descParts: string[] = [];
      if (old.name !== pp.name) {
        patch.name = pp.name;
        descParts.push(`"${old.name}"→"${pp.name}"`);
      }
      if ((old.instrumentId ?? undefined) !== (pp.instrumentId ?? undefined)) {
        patch.instrumentId = pp.instrumentId ?? null;
        descParts.push(`inst=${old.instrumentId ?? 'none'}→${pp.instrumentId ?? 'none'}`);
      }
      if (pp.lengthBeats > old.lengthBeats + EPS) {
        patch.lengthBeats = pp.lengthBeats;
        descParts.push(`len ${formatDuration(old.lengthBeats, nextSig)}→${formatDuration(pp.lengthBeats, nextSig)}`);
      }
      // Lyrics are printed in arrangement/full/pattern-focus (not overview)
      const lyricsInScope = detail !== 'overview' || parsed.focusPatternId === pp.id;
      if (lyricsInScope) {
        const oldLyrics = old.lyrics?.trim() || undefined;
        const nextLyrics = pp.lyrics?.trim() || undefined;
        if (oldLyrics !== nextLyrics) {
          patch.lyrics = nextLyrics ?? null;
          descParts.push(`lyrics ${oldLyrics ? `"${oldLyrics}"` : 'none'}→${nextLyrics ? `"${nextLyrics}"` : 'none'}`);
        }
      }
      if (descParts.length > 0) {
        addOp(
          { op: 'pattern.set', id: pp.id, ...patch },
          `pattern.set ${pp.id} ${descParts.join(' ')}`,
          pp.line,
          pp.col,
          pp.id,
        );
      }
    }
  }

  // Note ops (rm -> set -> add)
  for (const [patId, nd] of patternNoteDiffs.entries()) {
    const pp = parsed.patterns.find((p) => (p.id === '+' ? patTempIdMap.get(p) === patId : p.id === patId));
    const patLine = pp?.line ?? hdr.line;
    for (const r of nd.removed) {
      addOp(
        { op: 'note.rm', patternId: patId, id: r.id },
        `note.rm ${patId} ${r.id}`,
        patLine,
        1,
        r.id,
      );
    }
    for (const { oldNote, nextNote } of nd.updated) {
      const patch: Record<string, unknown> = {};
      const parts: string[] = [];
      if (oldNote.pitch !== nextNote.pitch) {
        patch.pitch = nextNote.pitch;
        parts.push(`${midiToPitch(oldNote.pitch)}→${midiToPitch(nextNote.pitch)}`);
      }
      if (Math.abs(oldNote.startBeat - nextNote.startBeat) > EPS) {
        patch.startBeat = nextNote.startBeat;
        parts.push(`${formatPos(oldNote.startBeat, nextSig)}→${formatPos(nextNote.startBeat, nextSig)}`);
      }
      if (Math.abs(oldNote.durBeats - nextNote.durBeats) > EPS) {
        patch.durBeats = nextNote.durBeats;
        parts.push(`${formatDuration(oldNote.durBeats, nextSig)}→${formatDuration(nextNote.durBeats, nextSig)}`);
      }
      if (Math.abs(oldNote.velocity - nextNote.velocity) > EPS) {
        patch.velocity = nextNote.velocity;
        parts.push(`v${formatVelocity(oldNote.velocity)}→v${formatVelocity(nextNote.velocity)}`);
      }
      if (oldNote.pitchExpression !== nextNote.pitchExpression) {
        patch.pitchExpression = nextNote.pitchExpression ?? null;
        parts.push('pitch expression changed');
      }
      addOp(
        { op: 'note.set', patternId: patId, id: nextNote.id, ...patch },
        `note.set ${patId} ${nextNote.id} ${parts.join(' ')}`,
        nextNote.line,
        nextNote.col,
        nextNote.id,
      );
    }
    for (const a of nd.added) {
      addOp(
        {
          op: 'note.add',
          patternId: patId,
          pitch: a.pitch,
          startBeat: a.startBeat,
          durBeats: a.durBeats,
          velocity: a.velocity,
          ...(a.pitchExpression !== undefined ? { pitchExpression: a.pitchExpression } : {}),
        },
        `note.add ${patId} + ${midiToPitch(a.pitch)} ${formatPos(a.startBeat, nextSig)} ${formatDuration(a.durBeats, nextSig)} v${formatVelocity(a.velocity)}`,
        a.line,
        a.col,
        '+',
      );
    }
  }

  // Pattern length shrink (after notes removed/shortened)
  for (const pp of parsed.patterns) {
    if (pp.id === '+') continue;
    const old = existingPatterns.get(pp.id)!;
    if (pp.lengthBeats < old.lengthBeats - EPS) {
      addOp(
        { op: 'pattern.set', id: pp.id, lengthBeats: pp.lengthBeats },
        `pattern.set ${pp.id} len ${formatDuration(old.lengthBeats, nextSig)}→${formatDuration(pp.lengthBeats, nextSig)}`,
        pp.line,
        pp.lenCol,
        pp.id,
      );
    }
  }

  // Section ops
  for (const id of deletedSectionIds) {
    addOp({ op: 'section.rm', id }, `section.rm ${id}`, hdr.line, 1, id);
  }
  for (const { oldSec, nextSec } of modifiedSections) {
    const patch: Record<string, unknown> = {};
    const parts: string[] = [];
    if (oldSec.name !== nextSec.name) {
      patch.name = nextSec.name;
      parts.push(`"${oldSec.name}"→"${nextSec.name}"`);
    }
    if (Math.abs(oldSec.startBeat - nextSec.startBeat) > EPS) {
      patch.startBeat = nextSec.startBeat;
      parts.push(`start ${formatPos(oldSec.startBeat, nextSig)}→${formatPos(nextSec.startBeat, nextSig)}`);
    }
    if (Math.abs(oldSec.endBeat - nextSec.endBeat) > EPS) {
      patch.endBeat = nextSec.endBeat;
      parts.push(`end ${formatPos(oldSec.endBeat, nextSig)}→${formatPos(nextSec.endBeat, nextSig)}`);
    }
    addOp(
      { op: 'section.set', id: nextSec.id, ...patch },
      `section.set ${nextSec.id} ${parts.join(' ')}`,
      nextSec.line,
      nextSec.col,
      nextSec.id,
    );
  }
  for (const ps of addedSections) {
    addOp(
      { op: 'section.add', name: ps.name, startBeat: ps.startBeat, endBeat: ps.endBeat },
      `section.add + "${ps.name}" ${formatPos(ps.startBeat, nextSig)}..${formatPos(ps.endBeat, nextSig)}`,
      ps.line,
      ps.col,
      '+',
    );
  }

  // Deleted clips first (frees space on lanes)
  for (const id of deletedClipIds) {
    addOp({ op: 'clip.rm', id }, `clip.rm ${id}`, hdr.line, 1, id);
  }

  // Modified clips: topologically order non-cyclic updates; batch any dependency cycle (e.g. swaps)
  if (modifiedClips.length > 0) {
    const remaining = new Map(modifiedClips.map((m) => [m.oldClip.id, m]));
    const makePatch = (m: (typeof modifiedClips)[number]) => {
      const { oldClip, parsed: pc, targetLaneId } = m;
      const patch: Record<string, unknown> = { id: oldClip.id };
      if (oldClip.laneId !== targetLaneId) patch.laneId = targetLaneId;
      if (!sameSource(oldClip.source, pc.source)) patch.source = pc.source;
      if (Math.abs(oldClip.startBeat - pc.startBeat) > EPS) patch.startBeat = pc.startBeat;
      if (Math.abs(oldClip.lengthBeats - pc.lengthBeats) > EPS) patch.lengthBeats = pc.lengthBeats;
      if (Math.abs(oldClip.offsetBeats - pc.offsetBeats) > EPS) patch.offsetBeats = pc.offsetBeats;
      if (oldClip.loop !== pc.loop) patch.loop = pc.loop;
      if (Math.abs(oldClip.gainDb - pc.gainDb) > EPS) patch.gainDb = pc.gainDb;
      return patch;
    };

    let progress = true;
    while (progress && remaining.size > 0) {
      progress = false;
      for (const [id, m] of [...remaining.entries()]) {
        // Check if m's NEW range overlaps any OTHER remaining clip's OLD range on m's target lane
        let blocked = false;
        for (const [otherId, other] of remaining.entries()) {
          if (otherId === id) continue;
          if (other.oldClip.laneId === m.targetLaneId && clipsOverlap(m.parsed, other.oldClip)) {
            blocked = true;
            break;
          }
        }
        if (!blocked) {
          addOp(
            { op: 'clip.set', ...makePatch(m) },
            describeClipSet(m.oldClip, m.parsed, nextSig),
            m.parsed.line,
            m.parsed.col,
            id,
          );
          remaining.delete(id);
          progress = true;
        }
      }
    }

    // Any remaining clips form a swap/cycle -> emit one atomic clip.set { items: [...] }
    if (remaining.size > 0) {
      const cycleList = [...remaining.values()];
      const items = cycleList.map(makePatch);
      const desc = cycleList.map((m) => describeClipSet(m.oldClip, m.parsed, nextSig)).join('; ');
      addOp(
        { op: 'clip.set', items },
        desc,
        cycleList[0].parsed.line,
        cycleList[0].parsed.col,
        cycleList[0].oldClip.id,
      );
    }
  }

  // Added clips
  for (const { parsed: pc, targetLaneId } of addedClips) {
    const op: Op = {
      op: 'clip.add',
      laneId: targetLaneId,
      startBeat: pc.startBeat,
      lengthBeats: pc.lengthBeats,
      source: pc.source,
      ...(Math.abs(pc.offsetBeats) > EPS ? { offsetBeats: pc.offsetBeats } : {}),
      ...(pc.loop ? { loop: true } : {}),
      ...(Math.abs(pc.gainDb) > EPS ? { gainDb: pc.gainDb } : {}),
    };
    addOp(
      op,
      `clip.add + ${targetLaneId} ${formatSourceShort(pc.source)} ${formatPos(pc.startBeat, nextSig)} len=${formatDuration(pc.lengthBeats, nextSig)}`,
      pc.line,
      pc.col,
      '+',
    );
  }

  // Lane attribute updates & reordering
  const currentExistingOrder = doc.lanes
    .filter((l) => submittedLaneIds.has(l.id))
    .map((l) => l.id);
  const submittedExistingLanes = parsed.lanes.filter((l) => l.id !== '+');
  const orderChanged =
    !isLaneSliced &&
    submittedExistingLanes.length === currentExistingOrder.length &&
    submittedExistingLanes.some((l, idx) => l.id !== currentExistingOrder[idx]);

  for (let i = 0; i < parsed.lanes.length; i++) {
    const pl = parsed.lanes[i];
    if (pl.id === '+') continue;
    const old = existingLanes.get(pl.id)!;
    const patch: Record<string, unknown> = {};
    const parts: string[] = [];
    if (old.name !== pl.name) {
      patch.name = pl.name;
      parts.push(`"${old.name}"→"${pl.name}"`);
    }
    if ((old.instrumentId ?? undefined) !== (pl.instrumentId ?? undefined)) {
      patch.instrumentId = pl.instrumentId ?? null;
      parts.push(`inst=${old.instrumentId ?? 'none'}→${pl.instrumentId ?? 'none'}`);
    }
    if (Math.abs(old.gainDb - pl.gainDb) > EPS) {
      patch.gainDb = pl.gainDb;
      parts.push(`gain ${formatDb(old.gainDb)}→${formatDb(pl.gainDb)}`);
    }
    if (Math.abs(old.pan - pl.pan) > EPS) {
      patch.pan = pl.pan;
      parts.push(`pan ${formatDecimal(old.pan, 2)}→${formatDecimal(pl.pan, 2)}`);
    }
    if (old.mute !== pl.mute) {
      patch.mute = pl.mute;
      parts.push(`mute ${old.mute}→${pl.mute}`);
    }
    if (old.solo !== pl.solo) {
      patch.solo = pl.solo;
      parts.push(`solo ${old.solo}→${pl.solo}`);
    }
    if (pl.eq !== undefined && !sameEq(old.eq, pl.eq)) {
      patch.eq = pl.eq;
      parts.push(`eq ${old.eq ? formatEq(old.eq) : 'off'}→${pl.eq ? formatEq(pl.eq) : 'off'}`);
    }
    if (pl.hpfHz !== undefined && !sameOptNum(old.hpfHz, pl.hpfHz)) {
      patch.hpfHz = pl.hpfHz;
      parts.push(
        `hpf ${old.hpfHz !== undefined ? formatDecimal(old.hpfHz, 2) : 'off'}→${pl.hpfHz !== null ? formatDecimal(pl.hpfHz, 2) : 'off'}`,
      );
    }
    if (pl.drive !== undefined && !sameDrive(old.drive, pl.drive)) {
      patch.drive = pl.drive;
      parts.push(`drive ${old.drive ? formatDrive(old.drive) : 'off'}→${pl.drive ? formatDrive(pl.drive) : 'off'}`);
    }
    if (pl.filter !== undefined && !sameFilter(old.filter, pl.filter)) {
      patch.filter = pl.filter;
      parts.push(`filter ${old.filter ? formatFilter(old.filter) : 'off'}→${pl.filter ? formatFilter(pl.filter) : 'off'}`);
    }
    if (pl.chorus !== undefined && !sameChorus(old.chorus, pl.chorus)) {
      patch.chorus = pl.chorus;
      parts.push(`chorus ${old.chorus ? `${old.chorus.rateHz}:${old.chorus.depthMs}:${old.chorus.mix}` : 'off'}→${pl.chorus ? `${pl.chorus.rateHz}:${pl.chorus.depthMs}:${pl.chorus.mix}` : 'off'}`);
    }
    if (pl.comp !== undefined && !sameComp(old.comp, pl.comp)) {
      patch.comp = pl.comp;
      parts.push(`comp ${old.comp ? formatComp(old.comp) : 'off'}→${pl.comp ? formatComp(pl.comp) : 'off'}`);
    }
    if (pl.sends !== undefined && JSON.stringify(old.sends ?? null) !== JSON.stringify(pl.sends)) {
      patch.sends = pl.sends;
      parts.push(`sends ${pl.sends ? JSON.stringify(pl.sends) : 'off'}`);
    }
    if (pl.duck !== undefined && JSON.stringify(old.duck ?? null) !== JSON.stringify(pl.duck)) {
      patch.duck = pl.duck;
      parts.push(`duck ${pl.duck ? `${pl.duck.sourceLaneId}:${pl.duck.depth}:${pl.duck.releaseMs}` : 'off'}`);
    }
    if (orderChanged) {
      patch.index = i;
      parts.push(`order→${i}`);
    }
    if (parts.length > 0) {
      addOp(
        { op: 'lane.set', id: pl.id, ...patch },
        `lane.set ${pl.id} ${parts.join(' ')}`,
        pl.line,
        pl.col,
        pl.id,
      );
    }
  }

  // Automation ops (A20: clear omitted in-scope curves, set added/modified curves)
  for (const a of deletedAuto) {
    addOp(
      { op: 'auto.clear', target: a.target, param: a.param },
      `auto.clear ${a.target} ${a.param}`,
      hdr.line,
      1,
      a.target,
    );
  }
  for (const pa of autoUpdates) {
    addOp(
      { op: 'auto.set', target: pa.target, param: pa.param, points: pa.points },
      `auto.set ${formatAutoLine({ target: pa.target, param: pa.param, points: pa.points }, nextSig).slice(5)}`,
      pa.line,
      pa.col,
      pa.target,
    );
  }

  // Deleted lanes (after clips moved/removed)
  for (const id of deletedLaneIds) {
    addOp({ op: 'lane.rm', id }, `lane.rm ${id}`, hdr.line, 1, id);
  }

  // Deleted patterns (after clips removed)
  for (const id of deletedPatternIds) {
    addOp({ op: 'pattern.rm', id }, `pattern.rm ${id}`, hdr.line, 1, id);
  }

  // Shrinking project bars LAST
  if (headerChanges.length > 0 && barsShrunk) {
    addOp(
      { op: 'project.set', ...headerPatch },
      `project.set ${headerChanges.join(' ')}`,
      hdr.line,
      hdr.barsCol,
    );
  }

  return {
    ok: true,
    expectedRevision: effectiveExpectedRev,
    ops: opMeta.map((m) => m.op),
    descriptions: opMeta.map((m) => m.description),
    opMeta,
  };
}

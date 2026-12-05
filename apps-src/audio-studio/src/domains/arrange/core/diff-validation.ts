import type { AutomationLane, Lane, ProjectDoc, Section } from '../../../shared/contract';
import type { ParsedArrangement, ParsedHeader, ParsedLane } from './parse';
import type { DetailLevel } from './print';
import { buildLegend, computeGridBarsPerChar, renderLaneBarGrid } from './print';
import { EPS, formatBarBeat } from './units';
import { sameAutoPoints } from './diff-helpers';

type PushRefusal = (line: number, col: number, rule: string, message: string, id?: string) => void;

interface LaneValidationInput {
  doc: ProjectDoc;
  parsed: ParsedArrangement;
  inScopeLaneIds: Set<string>;
  detail: DetailLevel;
  windowStartBar: number;
  windowEndBar: number;
  existingLanes: Map<string, Lane>;
  existingInstruments: Set<string>;
  laneTempIdMap: Map<ParsedLane, string>;
  pushRefusal: PushRefusal;
}

export function validateLanes({ doc, parsed, inScopeLaneIds, detail, windowStartBar, windowEndBar, existingLanes, existingInstruments, laneTempIdMap, pushRefusal }: LaneValidationInput): Map<string, Lane> {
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

  return resultingLanesMap;
}

interface SectionAutomationInput {
  doc: ProjectDoc;
  parsed: ParsedArrangement;
  hdr: ParsedHeader;
  isPatternFocusOnly: boolean;
  isClipFocusOnly: boolean;
  isLaneSliced: boolean;
  isWindowed: boolean;
  windowEndBeat: number;
  windowStartBeat: number;
  nextMaxBeats: number;
  nextSig: [number, number];
  existingSections: Map<string, Section>;
  detail: DetailLevel;
  inScopeLaneIds: Set<string>;
  resultingLanesMap: Map<string, Lane>;
  deletedLaneIds: string[];
  pushRefusal: PushRefusal;
}

export function validateSectionsAndAutomation({ doc, parsed, hdr, isPatternFocusOnly, isClipFocusOnly, isLaneSliced, isWindowed, windowEndBeat, windowStartBeat, nextMaxBeats, nextSig, existingSections, detail, inScopeLaneIds, resultingLanesMap, deletedLaneIds, pushRefusal }: SectionAutomationInput) {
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

  return { addedSections, modifiedSections, deletedSectionIds, autoUpdates, deletedAuto };
}

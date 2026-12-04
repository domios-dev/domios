import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  formatLength,
  laneHueIndex,
  laneHueVars,
  laneName,
  plural,
} from '../../app/format';
import { useSelection } from '../../app/selection';
import {
  dispatchTransportCommand,
  type PlayheadEventDetail,
} from '../../app/transport/transport-state';
import type { Clip, Instrument, Note, PanelProps, Pattern, ProjectDoc, UiModule } from '../../shared/contract';
import { formatDurationAccessible, formatPitch, parsePitch } from './core/tokens';

const ROW_HEIGHT = 20;
const BEAT_WIDTH = 64;
const AXIS_WIDTH = 96;
const HEADER_HEIGHT = 24;

interface MarqueeRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function cleanDecimal(n: number): string {
  const r = Math.round(n * 1000) / 1000;
  return Number.isInteger(r) ? String(r) : String(r);
}

export function formatNoteAriaLabel(
  note: Note,
  beatsPerBar: number,
  sliceName?: string,
): string {
  const bar = Math.floor(note.startBeat / beatsPerBar) + 1;
  const beatInBar = note.startBeat - (bar - 1) * beatsPerBar + 1;
  const pitchText = sliceName ? `${formatPitch(note.pitch)} (${sliceName})` : formatPitch(note.pitch);
  const durText = formatDurationAccessible(note.durBeats);
  const velText = cleanDecimal(Math.round(note.velocity * 100) / 100);
  return `Note ${note.id}, ${pitchText}, bar ${bar} beat ${cleanDecimal(beatInBar)}, ${durText}, velocity ${velText}`;
}

/** Resolve the lane id associated with a pattern (active clip -> any pattern clip -> instrument lane). */
export function resolvePatternLaneId(
  doc: ProjectDoc,
  pattern: Pattern,
  activeClip: Clip | undefined,
): string | null {
  if (activeClip) return activeClip.laneId;
  const clip = doc.clips.find((c) => c.source.kind === 'pattern' && c.source.patternId === pattern.id);
  if (clip) return clip.laneId;
  if (pattern.instrumentId) {
    const lane = doc.lanes.find((l) => l.instrumentId === pattern.instrumentId);
    if (lane) return lane.id;
  }
  return null;
}

function resolveKitSliceNames(
  doc: ProjectDoc,
  pattern: Pattern,
  activeClip: Clip | undefined,
): Map<number, string> {
  const result = new Map<number, string>();

  let instrumentId: string | undefined;
  if (activeClip) {
    const lane = doc.lanes.find((l) => l.id === activeClip.laneId);
    instrumentId = lane?.instrumentId;
  }
  if (!instrumentId) {
    const clip = doc.clips.find((c) => c.source.kind === 'pattern' && c.source.patternId === pattern.id);
    if (clip) {
      const lane = doc.lanes.find((l) => l.id === clip.laneId);
      instrumentId = lane?.instrumentId;
    }
  }
  if (!instrumentId) {
    instrumentId = pattern.instrumentId;
  }
  if (!instrumentId) return result;

  const instrument: Instrument | undefined = doc.instruments.find((i) => i.id === instrumentId);
  if (!instrument) return result;

  const sliceNameById = new Map<string, string>();
  for (const sample of doc.samples) {
    for (const slice of sample.slices) {
      sliceNameById.set(slice.id, slice.name ?? slice.id);
    }
  }

  const registerKey = (keyTok: string, sliceId: string) => {
    let midi: number | null = null;
    if (/^\d+$/.test(keyTok)) {
      const n = Number(keyTok);
      if (n >= 0 && n <= 127) midi = n;
    } else {
      try {
        midi = parsePitch(keyTok);
      } catch {
        midi = null;
      }
    }
    if (midi !== null) {
      result.set(midi, sliceNameById.get(sliceId) ?? sliceId);
    }
  };

  for (const [key, val] of Object.entries(instrument.params)) {
    if (key === 'map' && val && typeof val === 'object' && !Array.isArray(val)) {
      for (const [noteKey, entry] of Object.entries(val as Record<string, unknown>)) {
        if (entry && typeof entry === 'object' && 'slice' in entry && typeof (entry as { slice: unknown }).slice === 'string') {
          registerKey(noteKey, (entry as { slice: string }).slice);
        }
      }
    } else if (key.startsWith('map.')) {
      const noteKey = key.slice(4);
      if (typeof val === 'string') {
        registerKey(noteKey, val);
      } else if (val && typeof val === 'object' && !Array.isArray(val) && 'slice' in val) {
        const sliceVal = (val as unknown as { slice: unknown }).slice;
        if (typeof sliceVal === 'string') {
          registerKey(noteKey, sliceVal);
        }
      }
    }
  }

  return result;
}

/** Compute vertical scrollTop (px) to fit/center a pattern's notes in the viewport. */
export function computeNotesFitScrollTop(
  noteRowIndices: number[],
  totalRows: number,
  viewportHeight: number,
): number {
  if (noteRowIndices.length === 0 || totalRows === 0 || viewportHeight <= 0) return 0;
  const gridHeight = totalRows * ROW_HEIGHT;
  const visibleGridHeight = Math.max(ROW_HEIGHT, viewportHeight - HEADER_HEIGHT);
  const maxScroll = Math.max(0, gridHeight - visibleGridHeight);
  if (maxScroll === 0) return 0;

  const minRow = Math.min(...noteRowIndices);
  const maxRow = Math.max(...noteRowIndices);
  const notesTopPx = minRow * ROW_HEIGHT;
  const notesBottomPx = (maxRow + 1) * ROW_HEIGHT;
  const notesSpanPx = notesBottomPx - notesTopPx;

  let target: number;
  if (notesSpanPx <= visibleGridHeight) {
    const notesCenterPx = (notesTopPx + notesBottomPx) / 2;
    target = Math.round(notesCenterPx - visibleGridHeight / 2);
  } else {
    target = Math.max(0, notesTopPx - ROW_HEIGHT);
  }
  return Math.max(0, Math.min(maxScroll, target));
}

export function PianoRollPanel({ doc, changedIds }: PanelProps): React.ReactElement {
  const selection = useSelection((s) => s.selection);
  const setSelection = useSelection((s) => s.set);

  const [selectedPatternId, setSelectedPatternId] = useState<string | null>(
    () => doc.patterns[0]?.id ?? null,
  );
  const [activeClipId, setActiveClipId] = useState<string | undefined>(undefined);
  const [playhead, setPlayhead] = useState<PlayheadEventDetail | null>(null);
  const [marquee, setMarquee] = useState<MarqueeRect | null>(null);

  const svgRef = useRef<SVGSVGElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const dragOriginRef = useRef<{ x: number; y: number } | null>(null);
  const marqueeRef = useRef<MarqueeRect | null>(null);

  // Sync active pattern/clip when selection opens a clip, pattern item, or notes
  useEffect(() => {
    if (!selection) return;
    if (selection.kind === 'clip') {
      const clip = doc.clips.find((c) => c.id === selection.clipId);
      if (clip && clip.source.kind === 'pattern') {
        setSelectedPatternId(clip.source.patternId);
        setActiveClipId(clip.id);
      }
    } else if (selection.kind === 'notes') {
      setSelectedPatternId(selection.patternId);
      setActiveClipId(selection.clipId);
    } else if (selection.kind === 'item') {
      const pat = doc.patterns.find((p) => p.id === selection.targetId);
      if (pat) {
        setSelectedPatternId(pat.id);
        setActiveClipId(undefined);
      }
    }
  }, [selection, doc.clips, doc.patterns]);

  const activePattern: Pattern | undefined = useMemo(() => {
    if (selectedPatternId) {
      const found = doc.patterns.find((p) => p.id === selectedPatternId);
      if (found) return found;
    }
    return doc.patterns[0];
  }, [doc.patterns, selectedPatternId]);

  const activeClip: Clip | undefined = useMemo(() => {
    if (!activeClipId) return undefined;
    return doc.clips.find((c) => c.id === activeClipId);
  }, [doc.clips, activeClipId]);

  const activeLaneId = useMemo(
    () => (activePattern ? resolvePatternLaneId(doc, activePattern, activeClip) : null),
    [doc, activePattern, activeClip],
  );
  const laneHueIdx = activeLaneId ? laneHueIndex(doc, activeLaneId) : null;
  const laneHue = laneHueIdx !== null ? laneHueVars(laneHueIdx) : null;

  // Listen for transport playhead custom event (CONTRACT §9, §14.2)
  useEffect(() => {
    const onPlayhead = (ev: Event) => {
      const detail = (ev as CustomEvent<PlayheadEventDetail>).detail;
      if (detail && typeof detail.beat === 'number') {
        setPlayhead((prev) => ({
          beat: detail.beat,
          sec: detail.sec,
          playing: detail.playing,
          loop: detail.loop !== undefined ? detail.loop : (prev?.loop ?? null),
          source: detail.source ?? 'project',
        }));
      }
    };
    window.addEventListener('aus:playhead', onPlayhead);
    return () => window.removeEventListener('aus:playhead', onPlayhead);
  }, []);

  const beatsPerBar = doc.tempo.sig[0] > 0 ? doc.tempo.sig[0] : 4;

  const kitSliceNames = useMemo(
    () => (activePattern ? resolveKitSliceNames(doc, activePattern, activeClip) : new Map<number, string>()),
    [doc, activePattern, activeClip],
  );

  // Determine pitch rows (high pitch at top, low pitch at bottom)
  const pitchRows = useMemo(() => {
    if (!activePattern) return [] as number[];
    const pitches: number[] = [];
    for (const n of activePattern.notes) pitches.push(n.pitch);
    for (const p of kitSliceNames.keys()) pitches.push(p);

    if (pitches.length === 0) {
      const rows: number[] = [];
      for (let p = 72; p >= 48; p--) rows.push(p);
      return rows;
    }

    const minPitch = Math.max(0, Math.min(...pitches) - 2);
    const maxPitch = Math.min(127, Math.max(...pitches) + 2);
    const rows: number[] = [];
    for (let p = maxPitch; p >= minPitch; p--) {
      rows.push(p);
    }
    return rows;
  }, [activePattern, kitSliceNames]);

  const selectedNoteIds = useMemo(() => {
    if (selection?.kind === 'notes' && activePattern && selection.patternId === activePattern.id) {
      return new Set(selection.noteIds);
    }
    return new Set<string>();
  }, [selection, activePattern]);

  const gridWidth = activePattern ? Math.max(BEAT_WIDTH, Math.ceil(activePattern.lengthBeats * BEAT_WIDTH)) : BEAT_WIDTH;
  const gridHeight = Math.max(ROW_HEIGHT, pitchRows.length * ROW_HEIGHT);

  const pitchToRowIndex = useMemo(() => {
    const map = new Map<number, number>();
    pitchRows.forEach((p, idx) => map.set(p, idx));
    return map;
  }, [pitchRows]);

  const noteGeometries = useMemo(() => {
    if (!activePattern) return [];
    return activePattern.notes
      .map((note) => {
        const row = pitchToRowIndex.get(note.pitch);
        if (row === undefined) return null;
        return {
          note,
          row,
          x: note.startBeat * BEAT_WIDTH,
          y: row * ROW_HEIGHT + 2,
          width: Math.max(6, note.durBeats * BEAT_WIDTH - 2),
          height: ROW_HEIGHT - 4,
          sliceName: kitSliceNames.get(note.pitch),
        };
      })
      .filter((g): g is NonNullable<typeof g> => g !== null);
  }, [activePattern, pitchToRowIndex, kitSliceNames]);

  // Open scrolled to fit the active pattern's notes
  const lastFittedPatternRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const scrollEl = scrollContainerRef.current;
    if (!scrollEl || !activePattern) return;

    const applyFit = () => {
      const vpHeight = scrollEl.clientHeight;
      if (vpHeight <= 0) return false;
      const noteRows = noteGeometries.map((g) => g.row);
      scrollEl.scrollTop = computeNotesFitScrollTop(noteRows, pitchRows.length, vpHeight);

      if (activePattern.notes.length > 0) {
        const minBeat = Math.min(...activePattern.notes.map((n) => n.startBeat));
        scrollEl.scrollLeft = minBeat > 0 ? Math.max(0, Math.floor((minBeat - 0.5) * BEAT_WIDTH)) : 0;
      }
      lastFittedPatternRef.current = activePattern.id;
      return true;
    };

    if (lastFittedPatternRef.current !== activePattern.id) {
      const fitted = applyFit();
      if (!fitted && typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(() => {
          if (applyFit()) ro.disconnect();
        });
        ro.observe(scrollEl);
        return () => ro.disconnect();
      }
    }
  }, [activePattern?.id, noteGeometries, pitchRows.length]);

  // Compute local playhead X position in pattern coordinates
  const playheadX = useMemo(() => {
    if (!playhead || !activePattern || activePattern.lengthBeats <= 0) return null;
    if (!playhead.playing && playhead.beat <= 0) return null;

    if (activeClip) {
      const rel = playhead.beat - activeClip.startBeat;
      if (rel < 0 || rel > activeClip.lengthBeats) return null;
      const patBeat = activeClip.loop
        ? ((activeClip.offsetBeats + rel) % activePattern.lengthBeats + activePattern.lengthBeats) %
          activePattern.lengthBeats
        : activeClip.offsetBeats + rel;
      if (patBeat < 0 || patBeat > activePattern.lengthBeats) return null;
      return patBeat * BEAT_WIDTH;
    }

    const localBeat =
      ((playhead.beat % activePattern.lengthBeats) + activePattern.lengthBeats) %
      activePattern.lengthBeats;
    return localBeat * BEAT_WIDTH;
  }, [playhead, activePattern, activeClip]);

  const toGridCoords = (clientX: number, clientY: number): { x: number; y: number } => {
    const svg = svgRef.current;
    if (!svg) return { x: clientX, y: clientY };
    const rect = svg.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      return {
        x: ((clientX - rect.left) / rect.width) * gridWidth,
        y: ((clientY - rect.top) / rect.height) * gridHeight,
      };
    }
    return {
      x: clientX - rect.left,
      y: clientY - rect.top,
    };
  };

  const commitNoteSelection = (noteIds: string[]) => {
    if (!activePattern) return;
    if (noteIds.length === 0) {
      setSelection(null);
      return;
    }
    setSelection({
      kind: 'notes',
      patternId: activePattern.id,
      noteIds,
      ...(activeClipId ? { clipId: activeClipId } : {}),
    });
  };

  const handleNoteClick = (noteId: string, shiftKey: boolean) => {
    if (!activePattern) return;
    if (shiftKey) {
      const next = new Set(selectedNoteIds);
      if (next.has(noteId)) next.delete(noteId);
      else next.add(noteId);
      const ordered = activePattern.notes.filter((n) => next.has(n.id)).map((n) => n.id);
      commitNoteSelection(ordered);
    } else {
      commitNoteSelection([noteId]);
    }
  };

  const beginMarquee = (clientX: number, clientY: number) => {
    const pt = toGridCoords(clientX, clientY);
    dragOriginRef.current = pt;
    const rect: MarqueeRect = { x0: pt.x, y0: pt.y, x1: pt.x, y1: pt.y };
    marqueeRef.current = rect;
    setMarquee(rect);
  };

  const moveMarquee = (clientX: number, clientY: number) => {
    if (!dragOriginRef.current) return;
    const pt = toGridCoords(clientX, clientY);
    const rect: MarqueeRect = {
      x0: dragOriginRef.current.x,
      y0: dragOriginRef.current.y,
      x1: pt.x,
      y1: pt.y,
    };
    marqueeRef.current = rect;
    setMarquee(rect);
  };

  const finishMarquee = () => {
    const origin = dragOriginRef.current;
    const current = marqueeRef.current;
    dragOriginRef.current = null;
    marqueeRef.current = null;
    setMarquee(null);

    if (!origin || !current || !activePattern) return;
    const minX = Math.min(current.x0, current.x1);
    const maxX = Math.max(current.x0, current.x1);
    const minY = Math.min(current.y0, current.y1);
    const maxY = Math.max(current.y0, current.y1);

    if (maxX - minX < 3 && maxY - minY < 3) {
      return;
    }

    const hitIds = noteGeometries
      .filter(
        (g) =>
          g.x + g.width >= minX &&
          g.x <= maxX &&
          g.y + g.height >= minY &&
          g.y <= maxY,
      )
      .sort(
        (a, b) =>
          a.note.startBeat - b.note.startBeat ||
          a.note.pitch - b.note.pitch ||
          a.note.id.localeCompare(b.note.id),
      )
      .map((g) => g.note.id);

    commitNoteSelection(hitIds);
  };

  const beatLines = useMemo(() => {
    if (!activePattern) return [] as Array<{ beat: number; isBar: boolean }>;
    const count = Math.ceil(activePattern.lengthBeats);
    const lines: Array<{ beat: number; isBar: boolean }> = [];
    for (let b = 0; b <= count; b++) {
      lines.push({ beat: b, isBar: b % beatsPerBar === 0 });
    }
    return lines;
  }, [activePattern, beatsPerBar]);

  // Loop overlay mapped into pattern coordinates
  const loopOverlayPx = useMemo(() => {
    if (!playhead?.loop?.on || !activePattern || activePattern.lengthBeats <= 0) return null;
    const baseBeat = activeClip ? activeClip.startBeat : 0;
    const localStart = Math.max(0, playhead.loop.startBeat - baseBeat);
    const localEnd = Math.min(activePattern.lengthBeats, playhead.loop.endBeat - baseBeat);
    if (localEnd <= localStart) return null;
    return {
      left: localStart * BEAT_WIDTH,
      width: (localEnd - localStart) * BEAT_WIDTH,
    };
  }, [playhead?.loop, activePattern, activeClip]);

  const handleRulerClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!activePattern || activePattern.lengthBeats <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const width = rect.width > 0 ? rect.width : gridWidth;
    if (width <= 0) return;
    const relX = Math.max(0, Math.min(width, e.clientX - rect.left));
    const localBeat = Math.round(((relX / width) * activePattern.lengthBeats) * 4) / 4;
    const targetBeat = activeClip ? activeClip.startBeat + localBeat : localBeat;
    dispatchTransportCommand({ cmd: 'seek', beat: targetBeat });
  };

  const noteBaseFill = laneHue ? laneHue.hue : 'var(--ct-fg)';
  const noteBaseStroke = laneHue ? laneHue.border : 'var(--aus-grid-hairline)';

  return (
    <section
      aria-label="Piano roll" data-agent-id="editor:piano-roll"
      className="flex h-full w-full flex-col overflow-hidden"
      style={{
        backgroundColor: 'var(--ct-bg)',
        color: 'var(--ct-fg)',
      }}
    >
      {/* Header & neutral segmented pattern picker (no duplicate inner "Piano roll" label) */}
      {(doc.patterns.length > 0 || activePattern) && (
        <header
          className="flex items-center justify-between gap-2 px-3 py-1.5"
          style={{
            borderBottom: '1px solid var(--aus-grid-hairline)',
            backgroundColor: 'var(--ct-surface)',
          }}
        >
          <div className="flex items-center gap-2 overflow-x-auto">
            {doc.patterns.length > 0 && (
              <nav
                aria-label="Patterns"
                data-testid="piano-roll-pattern-segments"
                className="inline-flex items-center gap-0.5 rounded p-0.5"
                style={{
                  backgroundColor: 'var(--ct-bg)',
                  border: '1px solid var(--aus-grid-hairline)',
                }}
              >
                {doc.patterns.map((pat) => {
                  const isActive = activePattern?.id === pat.id;
                  const isChanged = changedIds.has(pat.id);
                  const patMeta = `${formatLength(doc, pat.lengthBeats)} · ${plural(pat.notes.length, 'note')}`;
                  return (
                    <button
                      key={pat.id}
                      type="button"
                      data-agent-id={`pattern:${pat.id}`}
                      data-aus-changed={isChanged ? 'true' : undefined}
                      data-selected={isActive ? 'true' : undefined}
                      aria-pressed={isActive}
                      aria-label={`${pat.name} (${patMeta})`}
                      onClick={() => {
                        setSelectedPatternId(pat.id);
                        setActiveClipId(undefined);
                      }}
                      className="rounded px-2 py-0.5 text-xs transition-colors hover:bg-[var(--ct-bg-hover)] focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)]"
                      style={{
                        backgroundColor: isActive ? 'var(--ct-bg-active, var(--ct-surface))' : 'transparent',
                        color: isActive ? 'var(--ct-fg)' : 'var(--ct-muted-fg)',
                        fontWeight: isActive ? 500 : 400,
                        border: isActive ? '1px solid var(--aus-grid-hairline)' : '1px solid transparent',
                      }}
                    >
                      {pat.name}
                    </button>
                  );
                })}
              </nav>
            )}
          </div>

          {activePattern && (
            <div
              className="flex shrink-0 items-center gap-2 font-mono text-xs tabular-nums"
              style={{ color: 'var(--ct-muted-fg)' }}
            >
              <span>
                {formatLength(doc, activePattern.lengthBeats)} · {plural(activePattern.notes.length, 'note')}
              </span>
              {activeClip && (
                <span className="font-sans" style={{ color: 'var(--ct-muted-fg)' }}>
                  · {laneName(doc, activeClip.laneId)}
                </span>
              )}
            </div>
          )}
        </header>
      )}

      {/* Body */}
      {!activePattern ? (
        <div
          className="flex flex-1 items-center justify-center text-xs"
          style={{ color: 'var(--ct-muted-fg)' }}
        >
          No patterns in this project.
        </div>
      ) : (
        <div ref={scrollContainerRef} data-testid="piano-roll-scroll" className="relative flex-1 overflow-auto">
          <div style={{ width: `${AXIS_WIDTH + gridWidth}px`, minHeight: '100%' }}>
            {/* Sticky top header row: corner + beat ruler */}
            <div className="sticky top-0 z-20 flex" style={{ height: `${HEADER_HEIGHT}px` }}>
              <div
                aria-hidden="true"
                className="sticky left-0 z-30 shrink-0"
                style={{
                  width: `${AXIS_WIDTH}px`,
                  height: `${HEADER_HEIGHT}px`,
                  backgroundColor: 'var(--ct-surface)',
                  borderRight: '1px solid var(--aus-grid-hairline)',
                  borderBottom: '1px solid var(--aus-grid-hairline)',
                }}
              />
              {/* Beat ruler — click seeks playhead pattern-relatively (CONTRACT §14.4) */}
              <div
                role="region"
                aria-label="Beat ruler"
                data-testid="piano-roll-ruler"
                onClick={handleRulerClick}
                className="relative shrink-0 cursor-pointer select-none"
                style={{
                  width: `${gridWidth}px`,
                  height: `${HEADER_HEIGHT}px`,
                  borderBottom: '1px solid var(--aus-grid-hairline)',
                  backgroundColor: 'var(--ct-surface)',
                }}
              >
                {loopOverlayPx && (
                  <div
                    aria-hidden="true"
                    data-testid="piano-roll-loop-range"
                    className="pointer-events-none absolute top-0 bottom-0"
                    style={{
                      left: `${loopOverlayPx.left}px`,
                      width: `${loopOverlayPx.width}px`,
                      background: 'var(--aus-loop-band)',
                      borderLeft: '1px solid var(--aus-loop-edge)',
                      borderRight: '1px solid var(--aus-loop-edge)',
                    }}
                  />
                )}
                {beatLines.map(({ beat, isBar }) => (
                  <span
                    key={beat}
                    className="pointer-events-none absolute top-1 whitespace-nowrap font-mono text-[10px] tabular-nums"
                    style={{
                      left: `${Math.min(beat * BEAT_WIDTH, gridWidth) + (beat * BEAT_WIDTH >= gridWidth ? -4 : 4)}px`,
                      transform: beat * BEAT_WIDTH >= gridWidth ? 'translateX(-100%)' : undefined,
                      color: isBar ? 'var(--ct-fg)' : 'var(--ct-muted-fg)',
                      fontWeight: isBar ? 500 : 400,
                    }}
                  >
                    {isBar ? `Bar ${Math.floor(beat / beatsPerBar) + 1}` : `${(beat % beatsPerBar) + 1}`}
                  </span>
                ))}
              </div>
            </div>

            {/* Body row: sticky pitch axis + SVG note grid */}
            <div className="flex">
              {/* Pitch axis */}
              <div
                aria-label="Pitch axis"
                className="sticky left-0 z-10 shrink-0 select-none"
                style={{
                  width: `${AXIS_WIDTH}px`,
                  borderRight: '1px solid var(--aus-grid-hairline)',
                  backgroundColor: 'var(--ct-surface)',
                }}
              >
                {pitchRows.map((midi) => {
                  const name = formatPitch(midi);
                  const sliceName = kitSliceNames.get(midi);
                  const isSharp = name.includes('#');
                  return (
                    <div
                      key={midi}
                      data-pitch={midi}
                      className="flex items-center justify-between truncate px-2 text-[11px]"
                      style={{
                        height: `${ROW_HEIGHT}px`,
                        borderBottom: '1px solid var(--aus-grid-hairline)',
                        backgroundColor: isSharp ? 'var(--ct-bg)' : 'var(--ct-surface)',
                        color: sliceName ? 'var(--ct-fg)' : 'var(--ct-muted-fg)',
                      }}
                      title={sliceName ? `${name} — ${sliceName}` : name}
                    >
                      <span className="font-mono tabular-nums">{name}</span>
                      {sliceName && (
                        <span
                          className="ml-1 truncate text-[10px] font-medium"
                          style={{ color: laneHue ? laneHue.hue : 'var(--ct-fg)' }}
                        >
                          {sliceName}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Interactive read-only selection grid */}
              <svg
              ref={svgRef}
              role="region"
              aria-label={`Notes grid for ${activePattern.name}`}
              data-lane-hue={laneHueIdx !== null ? String(laneHueIdx) : 'none'}
              width={gridWidth}
              height={gridHeight}
              viewBox={`0 0 ${gridWidth} ${gridHeight}`}
              className="block select-none"
              style={{ backgroundColor: 'var(--ct-bg)' }}
              onMouseDown={(e) => {
                if ((e.target as Element)?.hasAttribute('data-agent-id')) return;
                beginMarquee(e.clientX, e.clientY);
              }}
              onMouseMove={(e) => moveMarquee(e.clientX, e.clientY)}
              onMouseUp={() => finishMarquee()}
              onPointerDown={(e) => {
                if ((e.target as Element)?.hasAttribute('data-agent-id')) return;
                beginMarquee(e.clientX, e.clientY);
              }}
              onPointerMove={(e) => moveMarquee(e.clientX, e.clientY)}
              onPointerUp={() => finishMarquee()}
            >
              {/* Horizontal pitch rows (token grid: --ct-bg for sharps, --ct-surface for naturals) */}
              {pitchRows.map((midi, rowIdx) => {
                const isSharp = formatPitch(midi).includes('#');
                return (
                  <rect
                    key={`row-${midi}`}
                    x={0}
                    y={rowIdx * ROW_HEIGHT}
                    width={gridWidth}
                    height={ROW_HEIGHT}
                    fill={isSharp ? 'var(--ct-bg)' : 'var(--ct-surface)'}
                    stroke="var(--aus-grid-hairline)"
                    strokeWidth={0.5}
                  />
                );
              })}

              {/* Vertical beat / bar lines */}
              {beatLines.map(({ beat, isBar }) => (
                <line
                  key={`beat-${beat}`}
                  x1={beat * BEAT_WIDTH}
                  y1={0}
                  x2={beat * BEAT_WIDTH}
                  y2={gridHeight}
                  stroke="var(--aus-grid-hairline)"
                  strokeWidth={isBar ? 1 : 0.5}
                />
              ))}

              {/* Notes drawn in lane hue; selection & focus use accent */}
              {noteGeometries.map(({ note, x, y, width, height, sliceName }) => {
                const isSelected = selectedNoteIds.has(note.id);
                const isChanged = changedIds.has(note.id);
                const label = formatNoteAriaLabel(note, beatsPerBar, sliceName);
                const velOpacity = 0.55 + 0.45 * Math.max(0, Math.min(1, note.velocity));
                const fillOpacity = isSelected ? 1 : laneHue ? velOpacity : velOpacity * 0.7;
                return (
                  <rect
                    key={note.id}
                    role="button"
                    tabIndex={0}
                    data-agent-id={note.id}
                    data-pitch={note.pitch}
                    data-lane-hue={laneHueIdx !== null ? String(laneHueIdx) : 'none'}
                    data-changed={isChanged ? 'true' : undefined}
                    aria-label={label}
                    aria-selected={isSelected}
                    x={x}
                    y={y}
                    width={width}
                    height={height}
                    rx={2}
                    fill={noteBaseFill}
                    fillOpacity={fillOpacity}
                    stroke={isSelected || isChanged ? 'var(--ct-accent)' : noteBaseStroke}
                    strokeWidth={isSelected ? 2 : isChanged ? 1.5 : 0.75}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleNoteClick(note.id, e.shiftKey);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleNoteClick(note.id, e.shiftKey);
                      }
                    }}
                  />
                );
              })}

              {/* Rubber-band selection marquee in accent */}
              {marquee && (
                <rect
                  data-testid="piano-roll-marquee"
                  x={Math.min(marquee.x0, marquee.x1)}
                  y={Math.min(marquee.y0, marquee.y1)}
                  width={Math.abs(marquee.x1 - marquee.x0)}
                  height={Math.abs(marquee.y1 - marquee.y0)}
                  fill="var(--ct-accent)"
                  fillOpacity={0.18}
                  stroke="var(--ct-accent)"
                  strokeWidth={1}
                  strokeDasharray="4 2"
                  pointerEvents="none"
                />
              )}

              {/* Playhead from aus:playhead in accent */}
              {playheadX !== null && (
                <line
                  data-testid="piano-roll-playhead"
                  x1={playheadX}
                  y1={0}
                  x2={playheadX}
                  y2={gridHeight}
                  stroke="var(--ct-accent)"
                  strokeWidth={1.5}
                  pointerEvents="none"
                />
              )}
            </svg>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

const sequencerUiModule: UiModule = {
  panels: [
    {
      id: 'piano-roll',
      title: 'Piano roll',
      region: 'centre-bottom',
      order: 20,
      component: PianoRollPanel,
    },
  ],
};

export default sequencerUiModule;

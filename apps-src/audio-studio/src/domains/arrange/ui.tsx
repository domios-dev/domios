import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  Clip,
  PanelProps,
  Pattern,
  ProjectDoc,
  Sample,
  Selection,
  UiModule,
} from '../../shared/contract';
import {
  clipName,
  formatBarRange,
  formatBpm,
  formatDb,
  laneHueIndex,
  laneHueVars,
  laneKindLabel,
  plural,
} from '../../app/format';
import { useSelection } from '../../app/selection';
import { useListeningStore } from '../../app/transport/listening-store';
import {
  dispatchTransportCommand,
  type PlayheadEventDetail,
} from '../../app/transport/transport-state';
import {
  beatsPerBar,
  beatsToBarBeat,
  beatsToSec,
  cleanNumber,
  totalProjectBeats,
} from './core/units';

const DEFAULT_PX_PER_BAR = 80;
const MIN_PX_PER_BAR = 24;
const MAX_PX_PER_BAR = 320;

const LANE_ROW_HEIGHT_PX = 56;
const ARRANGER_HEADER_HEIGHT_PX = 30;
const SECTIONS_ROW_HEIGHT_PX = 26;
const RULER_ROW_HEIGHT_PX = 28;
const ARRANGER_MIN_HEIGHT_PX = 160;

const CLIP_PEAKS_PX = 120;
const WAVEFORM_COLS = 96;
const MAX_PREVIEW_NOTES = 400;

const FOCUS_RING_CLASS =
  'aus-focus-ring focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--ct-accent)]';

/**
 * Default arranger height inside its panel:
 * header + optional sections ribbon + bar ruler + (lanes + 1 empty lane), min 160px.
 */
export function getArrangerDefaultHeightPx(doc: Pick<ProjectDoc, 'lanes' | 'sections'>): number {
  const sectionsH = doc.sections.length > 0 ? SECTIONS_ROW_HEIGHT_PX : 0;
  const contentH =
    ARRANGER_HEADER_HEIGHT_PX +
    sectionsH +
    RULER_ROW_HEIGHT_PX +
    (doc.lanes.length + 1) * LANE_ROW_HEIGHT_PX;
  return Math.max(ARRANGER_MIN_HEIGHT_PX, contentH);
}

interface PeaksResponse {
  peaks: Array<[number, number]>;
}

const clipPeaksCache = new Map<string, Array<[number, number]>>();
const clipPeaksInFlight = new Map<string, Promise<Array<[number, number]> | null>>();

export function clearClipPeaksCache(): void {
  clipPeaksCache.clear();
  clipPeaksInFlight.clear();
}

function getClipPeaksKey(slug: string, sample: Sample): string {
  return `${slug}:${sample.id}:${sample.sha256}`;
}

function getClipDisplayInfo(doc: ProjectDoc, clip: Clip): { label: string; ariaSource: string } {
  const src = clip.source;
  if (src.kind === 'pattern') {
    const pat = doc.patterns.find((p) => p.id === src.patternId);
    const name = pat?.name ?? 'Missing pattern';
    return { label: clipName(doc, clip), ariaSource: `pattern ${name}` };
  }
  const smp = doc.samples.find((s) => s.id === src.sampleId);
  const smpName = smp?.name ?? 'Missing sample';
  if (src.sliceId) {
    const sliceId = src.sliceId;
    const slc = smp?.slices.find((sl) => sl.id === sliceId);
    const slcLabel = slc?.name ?? (slc && smp ? `slice ${smp.slices.indexOf(slc) + 1}` : 'slice');
    return {
      label: `${smpName} · ${slcLabel}`,
      ariaSource: `sample ${smpName}, slice ${slcLabel}`,
    };
  }
  return { label: clipName(doc, clip), ariaSource: `sample ${smpName}` };
}

function getClipBarRange(clip: Clip, sig: readonly [number, number]): { startBar: number; endBar: number } {
  const bpb = beatsPerBar(sig);
  const startBar = beatsToBarBeat(clip.startBeat, sig).bar;
  const endBar = Math.max(startBar, Math.ceil((clip.startBeat + clip.lengthBeats) / bpb));
  return { startBar, endBar };
}

function clientXToBeat(
  clientX: number,
  el: HTMLElement,
  totalBeats: number,
  fallbackWidthPx: number,
): number {
  const rect = el.getBoundingClientRect();
  const width = rect.width > 0 ? rect.width : fallbackWidthPx;
  if (width <= 0) return 0;
  const relX = Math.max(0, Math.min(width, clientX - rect.left));
  const rawBeat = (relX / width) * totalBeats;
  return Math.max(0, Math.min(totalBeats, Math.round(rawBeat)));
}

function ClipNotesPreview({
  pattern,
  clip,
  hue,
  selected,
}: {
  pattern: Pattern;
  clip: Clip;
  hue: string;
  selected: boolean;
}): React.ReactElement | null {
  const rects = useMemo(() => {
    if (pattern.notes.length === 0 || pattern.lengthBeats <= 0 || clip.lengthBeats <= 0) {
      return [];
    }
    let minPitch = Infinity;
    let maxPitch = -Infinity;
    for (const n of pattern.notes) {
      if (n.pitch < minPitch) minPitch = n.pitch;
      if (n.pitch > maxPitch) maxPitch = n.pitch;
    }
    const span = maxPitch - minPitch;
    const barH = span === 0 ? 16 : Math.max(7, Math.min(18, 76 / (span + 1)));

    const out: Array<{ key: string; x: number; y: number; w: number; h: number }> = [];
    const patLen = pattern.lengthBeats;
    const startOffset = clip.loop
      ? ((clip.offsetBeats % patLen) + patLen) % patLen
      : clip.offsetBeats;

    for (let cycle = 0; ; cycle += 1) {
      const cycleStart = -startOffset + cycle * patLen;
      if (cycleStart >= clip.lengthBeats) break;
      for (const n of pattern.notes) {
        if (out.length >= MAX_PREVIEW_NOTES) break;
        const s = Math.max(0, cycleStart + n.startBeat);
        const e = Math.min(clip.lengthBeats, cycleStart + n.startBeat + n.durBeats);
        if (e <= s) continue;
        const x = (s / clip.lengthBeats) * 100;
        const w = Math.max(0.8, ((e - s) / clip.lengthBeats) * 100);
        const y = span === 0 ? 42 : 8 + ((maxPitch - n.pitch) / span) * (84 - barH);
        out.push({ key: `${cycle}-${n.id}`, x, y, w, h: barH });
      }
      if (!clip.loop || out.length >= MAX_PREVIEW_NOTES) break;
    }
    return out;
  }, [pattern, clip.lengthBeats, clip.loop, clip.offsetBeats]);

  if (rects.length === 0) return null;

  return (
    <svg
      data-testid="clip-notes-preview"
      aria-hidden="true"
      viewBox="0 0 100 100"
      preserveAspectRatio="none"
      className="pointer-events-none h-full w-full"
    >
      {rects.map((r) => (
        <rect
          key={r.key}
          x={r.x.toFixed(2)}
          y={r.y.toFixed(2)}
          width={r.w.toFixed(2)}
          height={r.h.toFixed(2)}
          rx="1"
          fill={hue}
          fillOpacity={selected ? 0.9 : 0.72}
        />
      ))}
    </svg>
  );
}

function ClipWaveformPreview({
  peaks,
  sample,
  clip,
  tempo,
  hue,
  selected,
}: {
  peaks: Array<[number, number]>;
  sample: Sample;
  clip: Clip;
  tempo: ProjectDoc['tempo'];
  hue: string;
  selected: boolean;
}): React.ReactElement | null {
  const pathD = useMemo(() => {
    if (peaks.length === 0 || clip.lengthBeats <= 0) return '';
    const dur = Math.max(sample.durationSec, 1e-4);
    let segStart = 0;
    let segEnd = dur;
    if (clip.source.kind === 'sample' && clip.source.sliceId) {
      const sliceId = clip.source.sliceId;
      const slc = sample.slices.find((s) => s.id === sliceId);
      if (slc && slc.endSec > slc.startSec) {
        segStart = slc.startSec;
        segEnd = slc.endSec;
      }
    } else if (sample.trim && sample.trim.endSec > sample.trim.startSec) {
      segStart = sample.trim.startSec;
      segEnd = sample.trim.endSec;
    }

    const i0 = Math.max(0, Math.min(peaks.length - 1, Math.floor((segStart / dur) * peaks.length)));
    const i1 = Math.max(i0 + 1, Math.min(peaks.length, Math.ceil((segEnd / dur) * peaks.length)));
    const segPeaks = peaks.slice(i0, i1);
    if (segPeaks.length === 0) return '';

    const segDurSec = Math.max(1e-4, segEnd - segStart);
    const clipDurSec = Math.max(1e-4, beatsToSec(clip.lengthBeats, tempo));
    const offsetSec = beatsToSec(clip.offsetBeats, tempo);

    const parts: string[] = [];
    for (let c = 0; c < WAVEFORM_COLS; c += 1) {
      const tClip = ((c + 0.5) / WAVEFORM_COLS) * clipDurSec;
      const tSrc = offsetSec + tClip;
      if (!clip.loop && tSrc > segDurSec) continue;
      const tInSeg = clip.loop ? ((tSrc % segDurSec) + segDurSec) % segDurSec : tSrc;
      const idx = Math.min(segPeaks.length - 1, Math.floor((tInSeg / segDurSec) * segPeaks.length));
      const [rawMin, rawMax] = segPeaks[idx];
      const minV = Math.max(-1, Math.min(0, rawMin));
      const maxV = Math.max(0, Math.min(1, rawMax));
      const yTop = 50 - maxV * 44;
      const yBot = 50 - minV * 44;
      const h = Math.max(2, yBot - yTop);
      const y = (yTop + yBot) / 2 - h / 2;
      parts.push(`M${c} ${y.toFixed(1)}h0.85v${h.toFixed(1)}h-0.85Z`);
    }
    return parts.join('');
  }, [peaks, sample, clip, tempo]);

  if (!pathD) return null;

  return (
    <svg
      data-testid="clip-waveform-preview"
      aria-hidden="true"
      viewBox={`0 0 ${WAVEFORM_COLS} 100`}
      preserveAspectRatio="none"
      className="pointer-events-none h-full w-full"
    >
      <line
        x1="0"
        y1="50"
        x2={WAVEFORM_COLS}
        y2="50"
        stroke={hue}
        strokeOpacity="0.22"
        strokeWidth="1"
      />
      <path d={pathD} fill={hue} fillOpacity={selected ? 0.85 : 0.65} />
    </svg>
  );
}

export function ArrangerPanel({ slug, doc, changedIds, api }: PanelProps): React.ReactElement {
  const selection = useSelection((s) => s.selection);
  const setSelection = useSelection((s) => s.set);
  const monitor = useListeningStore((s) => s.monitor);
  const focusedLaneId = useListeningStore((s) => s.focusedLaneId);

  const [playhead, setPlayhead] = useState<PlayheadEventDetail>({
    beat: 0,
    sec: 0,
    playing: false,
    loop: null,
    source: 'project',
  });
  const [pxPerBar, setPxPerBar] = useState<number>(DEFAULT_PX_PER_BAR);
  const [, setPeaksTick] = useState<number>(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    el: HTMLElement;
    startBeat: number;
    startClientX: number;
    laneId?: string;
    moved: boolean;
  } | null>(null);

  const bpb = beatsPerBar(doc.tempo.sig);
  const totalBeats = Math.max(bpb, totalProjectBeats(doc));
  const fallbackWidthPx = doc.bars * pxPerBar;
  const defaultHeightPx = getArrangerDefaultHeightPx(doc);

  const patternsById = useMemo(() => {
    const map = new Map<string, Pattern>();
    for (const pat of doc.patterns) map.set(pat.id, pat);
    return map;
  }, [doc.patterns]);

  const samplesById = useMemo(() => {
    const map = new Map<string, Sample>();
    for (const smp of doc.samples) map.set(smp.id, smp);
    return map;
  }, [doc.samples]);

  const referencedSamples = useMemo(() => {
    const seen = new Set<string>();
    const list: Sample[] = [];
    for (const clip of doc.clips) {
      if (clip.source.kind !== 'sample') continue;
      if (seen.has(clip.source.sampleId)) continue;
      const smp = samplesById.get(clip.source.sampleId);
      if (smp) {
        seen.add(smp.id);
        list.push(smp);
      }
    }
    return list;
  }, [doc.clips, samplesById]);

  // Fetch & cache waveform peaks per sample for audio clip previews
  useEffect(() => {
    if (referencedSamples.length === 0) return;
    let cancelled = false;
    for (const sample of referencedSamples) {
      const key = getClipPeaksKey(slug, sample);
      if (clipPeaksCache.has(key)) continue;

      let req = clipPeaksInFlight.get(key);
      if (!req) {
        req = Promise.resolve(
          api.get<PeaksResponse>(
            `projects/${encodeURIComponent(slug)}/samples/${encodeURIComponent(sample.id)}/peaks?px=${CLIP_PEAKS_PX}`,
          ),
        )
          .then((res) => {
            if (Array.isArray(res?.peaks)) {
              clipPeaksCache.set(key, res.peaks);
              return res.peaks;
            }
            return null;
          })
          .catch(() => null)
          .finally(() => {
            clipPeaksInFlight.delete(key);
          });
        clipPeaksInFlight.set(key, req);
      }

      void req.then((peaks) => {
        if (!cancelled && peaks) {
          setPeaksTick((n) => n + 1);
        }
      });
    }
    return () => {
      cancelled = true;
    };
  }, [slug, referencedSamples, api]);

  useEffect(() => {
    const onPlayhead = (event: Event) => {
      const custom = event as CustomEvent<PlayheadEventDetail>;
      if (custom.detail && typeof custom.detail.beat === 'number') {
        setPlayhead((prev) => ({
          beat: custom.detail.beat,
          sec: custom.detail.sec,
          playing: custom.detail.playing,
          loop: custom.detail.loop !== undefined ? custom.detail.loop : prev.loop,
          source: custom.detail.source ?? 'project',
        }));
      }
    };
    window.addEventListener('aus:playhead', onPlayhead);
    return () => window.removeEventListener('aus:playhead', onPlayhead);
  }, []);

  const commitDragSelection = useCallback(
    (startBeat: number, endBeat: number, laneId?: string) => {
      let lo = Math.min(startBeat, endBeat);
      let hi = Math.max(startBeat, endBeat);
      if (hi <= lo) {
        hi = Math.min(totalBeats, lo + bpb);
        if (hi <= lo) {
          lo = Math.max(0, hi - 1);
        }
      }
      const next: Selection = {
        kind: 'time_range',
        startBeat: lo,
        endBeat: hi,
        startSec: cleanNumber(beatsToSec(lo, doc.tempo)),
        endSec: cleanNumber(beatsToSec(hi, doc.tempo)),
        ...(laneId ? { laneIds: [laneId] } : {}),
      };
      setSelection(next);
    },
    [bpb, doc.tempo, setSelection, totalBeats],
  );

  const beginDrag = useCallback(
    (e: React.MouseEvent<HTMLElement>, laneId?: string) => {
      if (e.button !== 0) return;
      if (laneId) {
        dispatchTransportCommand({ cmd: 'focus-lane', laneId });
      }
      const el = e.currentTarget;
      const startBeat = clientXToBeat(e.clientX, el, totalBeats, fallbackWidthPx);
      dragRef.current = { el, startBeat, startClientX: e.clientX, laneId, moved: false };

      const handleMove = (ev: MouseEvent) => {
        const drag = dragRef.current;
        if (!drag) return;
        if (Math.abs(ev.clientX - drag.startClientX) >= 3) {
          drag.moved = true;
        }
        if (drag.moved) {
          const curBeat = clientXToBeat(ev.clientX, drag.el, totalBeats, fallbackWidthPx);
          commitDragSelection(drag.startBeat, curBeat, drag.laneId);
        }
      };

      const handleUp = (ev: MouseEvent) => {
        const drag = dragRef.current;
        dragRef.current = null;
        window.removeEventListener('mousemove', handleMove);
        window.removeEventListener('mouseup', handleUp);
        if (!drag) return;
        const endBeat = clientXToBeat(ev.clientX, drag.el, totalBeats, fallbackWidthPx);
        if (drag.moved || endBeat !== drag.startBeat) {
          commitDragSelection(drag.startBeat, endBeat, drag.laneId);
        } else if (!drag.laneId) {
          // Ruler click without drag -> seek playhead (CONTRACT §14.4)
          dispatchTransportCommand({ cmd: 'seek', beat: drag.startBeat });
        }
      };

      window.addEventListener('mousemove', handleMove);
      window.addEventListener('mouseup', handleUp);
    },
    [commitDragSelection, fallbackWidthPx, totalBeats],
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        setPxPerBar((prev) => {
          const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
          return Math.round(Math.max(MIN_PX_PER_BAR, Math.min(MAX_PX_PER_BAR, prev * factor)));
        });
      } else if (e.shiftKey && Math.abs(e.deltaY) > 0) {
        el.scrollLeft += e.deltaY;
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const clipsByLane = useMemo(() => {
    const map = new Map<string, Clip[]>();
    for (const lane of doc.lanes) map.set(lane.id, []);
    for (const clip of doc.clips) {
      const list = map.get(clip.laneId);
      if (list) list.push(clip);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.startBeat - b.startBeat);
    }
    return map;
  }, [doc.clips, doc.lanes]);

  const barNumbers = useMemo(() => Array.from({ length: doc.bars }, (_, i) => i + 1), [doc.bars]);
  const playheadPct = Math.max(0, Math.min(100, (playhead.beat / totalBeats) * 100));
  const isProjectPlaying = playhead.playing && playhead.source !== 'audition';
  const playheadColor = 'var(--ct-accent)';
  const playheadWidth = isProjectPlaying ? '2px' : '1px';

  const loopOverlay =
    playhead.loop?.on && playhead.loop.endBeat > playhead.loop.startBeat
      ? {
          leftPct: (playhead.loop.startBeat / totalBeats) * 100,
          widthPct: ((playhead.loop.endBeat - playhead.loop.startBeat) / totalBeats) * 100,
        }
      : null;

  const timeRangeOverlay =
    selection?.kind === 'time_range'
      ? {
          leftPct: (selection.startBeat / totalBeats) * 100,
          widthPct: ((selection.endBeat - selection.startBeat) / totalBeats) * 100,
          laneIds: selection.laneIds,
        }
      : null;

  return (
    <section
      aria-label="Arranger"
      data-agent-id="timeline"
      data-default-height={defaultHeightPx}
      className="flex h-full flex-col overflow-hidden"
      style={{
        backgroundColor: 'var(--ct-surface)',
        color: 'var(--ct-fg)',
        minHeight: `${ARRANGER_MIN_HEIGHT_PX}px`,
      }}
    >
      <header
        className="flex shrink-0 items-center justify-between border-b px-3 py-1.5 text-xs"
        style={{
          height: `${ARRANGER_HEADER_HEIGHT_PX}px`,
          borderColor: 'var(--aus-grid-hairline)',
          color: 'var(--ct-muted-fg)',
        }}
      >
        <h2 className="font-medium" style={{ color: 'var(--ct-fg)' }}>
          Arranger
        </h2>
        <span className="font-mono text-[11px]">
          {formatBpm(doc.tempo.bpm)} · {doc.tempo.sig[0]}/{doc.tempo.sig[1]} · {plural(doc.bars, 'bar')} ·{' '}
          Zoom {Math.round((pxPerBar / DEFAULT_PX_PER_BAR) * 100)}%
        </span>
      </header>

      <div
        ref={scrollRef}
        data-testid="arranger-scroll"
        data-zoom={pxPerBar}
        className="relative flex-1 overflow-auto"
      >
        <div style={{ minWidth: '100%', width: `calc(${doc.bars * pxPerBar}px + var(--aus-track-header-w))` }}>
          {/* Sections ribbon */}
          {doc.sections.length > 0 && (
            <div
              data-testid="sections-row"
              className="sticky top-0 z-30 flex border-b text-xs"
              style={{
                height: `${SECTIONS_ROW_HEIGHT_PX}px`,
                borderColor: 'var(--aus-grid-hairline)',
                backgroundColor: 'var(--ct-bg)',
              }}
            >
              <div
                data-testid="sections-sticky-header"
                className="sticky left-0 z-50 isolate flex w-[var(--aus-track-header-w)] shrink-0 items-center border-r px-2"
                style={{
                  borderColor: 'var(--aus-grid-hairline)',
                  backgroundColor: 'var(--ct-bg)',
                  color: 'var(--ct-muted-fg)',
                }}
              >
                Sections
              </div>
              <div className="relative z-0 flex-1" aria-label="Sections ribbon">
                {doc.sections.map((sec) => {
                  const leftPct = (sec.startBeat / totalBeats) * 100;
                  const widthPct = ((sec.endBeat - sec.startBeat) / totalBeats) * 100;
                  const rangeLabel = formatBarRange(doc, sec.startBeat, sec.endBeat);
                  const isSelected = selection?.kind === 'item' && selection.targetId === sec.id;
                  const isChanged = changedIds.has(sec.id);
                  return (
                    <button
                      key={sec.id}
                      type="button"
                      data-agent-id={`section:${sec.id}`}
                      data-aus-changed={isChanged ? 'true' : undefined}
                      data-selected={isSelected ? 'true' : undefined}
                      aria-label={`Section ${sec.name}, ${rangeLabel}`}
                      title="Click to seek; double-click to loop"
                      onClick={() => {
                        setSelection({ kind: 'item', targetId: sec.id });
                        dispatchTransportCommand({ cmd: 'seek', beat: sec.startBeat });
                      }}
                      onDoubleClick={() => {
                        dispatchTransportCommand({
                          cmd: 'loop',
                          range: { startBeat: sec.startBeat, endBeat: sec.endBeat },
                        });
                      }}
                      className={`absolute top-0.5 bottom-0.5 overflow-clip rounded border text-left text-xs ${FOCUS_RING_CLASS}`}
                      style={{
                        left: `${leftPct}%`,
                        width: `${widthPct}%`,
                        backgroundColor: isSelected ? 'var(--ct-bg-selected)' : 'var(--ct-bg-hover)',
                        borderColor: isSelected ? 'var(--ct-accent)' : 'var(--aus-grid-hairline)',
                        outlineWidth: isSelected ? '2px' : undefined,
                        outlineStyle: isSelected ? 'solid' : undefined,
                        outlineColor: isSelected ? 'var(--aus-selection-ring)' : undefined,
                        outlineOffset: isSelected ? '2px' : undefined,
                        boxShadow: isSelected ? '0 0 0 2px var(--aus-selection-gap)' : undefined,
                        zIndex: isSelected ? 10 : undefined,
                        color: 'var(--ct-fg)',
                      }}
                    >
                      <span className="aus-arranger-name">{sec.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Bar ruler */}
          <div
            data-testid="bar-ruler-row"
            className="sticky z-30 flex border-b text-xs select-none"
            style={{
              top: doc.sections.length > 0 ? `${SECTIONS_ROW_HEIGHT_PX}px` : '0px',
              height: `${RULER_ROW_HEIGHT_PX}px`,
              borderColor: 'var(--aus-grid-hairline)',
              backgroundColor: 'var(--ct-bg)',
            }}
          >
            <div
              data-testid="bars-sticky-header"
              className="sticky left-0 z-50 isolate flex w-[var(--aus-track-header-w)] shrink-0 items-center border-r px-2"
              style={{
                borderColor: 'var(--aus-grid-hairline)',
                backgroundColor: 'var(--ct-bg)',
                color: 'var(--ct-muted-fg)',
              }}
            >
              Bars
            </div>
            <div
              role="region"
              aria-label="Bar ruler"
              data-testid="bar-ruler"
              onMouseDown={(e) => beginDrag(e)}
              className="relative z-0 flex-1 cursor-crosshair"
            >
              {loopOverlay && (
                <div
                  aria-hidden="true"
                  data-testid="arranger-loop-range"
                  className="pointer-events-none absolute top-0 bottom-0"
                  style={{
                    left: `${loopOverlay.leftPct}%`,
                    width: `${loopOverlay.widthPct}%`,
                    backgroundColor: 'var(--aus-loop-band)',
                    borderLeft: '1px solid var(--aus-loop-edge)',
                    borderRight: '1px solid var(--aus-loop-edge)',
                  }}
                />
              )}
              {barNumbers.map((bar) => {
                const leftPct = (((bar - 1) * bpb) / totalBeats) * 100;
                const widthPct = (bpb / totalBeats) * 100;
                return (
                  <div
                    key={bar}
                    className="pointer-events-none absolute top-0 bottom-0 border-l pl-1 font-mono text-[11px] leading-7"
                    style={{
                      left: `${leftPct}%`,
                      width: `${widthPct}%`,
                      borderColor: 'var(--aus-grid-hairline)',
                      color: 'var(--ct-muted-fg)',
                    }}
                  >
                    {bar}
                  </div>
                );
              })}
              {timeRangeOverlay && !timeRangeOverlay.laneIds && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute top-0 bottom-0 opacity-30"
                  style={{
                    left: `${timeRangeOverlay.leftPct}%`,
                    width: `${timeRangeOverlay.widthPct}%`,
                    backgroundColor: 'var(--ct-accent)',
                  }}
                />
              )}
              <div
                aria-hidden="true"
                data-testid="playhead-ruler"
                data-playing={isProjectPlaying ? 'true' : 'false'}
                className="pointer-events-none absolute top-0 bottom-0"
                style={{
                  left: `${playheadPct}%`,
                  width: playheadWidth,
                  backgroundColor: playheadColor,
                  zIndex: 15,
                }}
              >
                <span
                  aria-hidden="true"
                  data-testid="playhead-ruler-cap"
                  className="pointer-events-none absolute top-0"
                  style={{
                    left: isProjectPlaying ? '-3px' : '-3.5px',
                    width: '8px',
                    height: '5px',
                    backgroundColor: playheadColor,
                    clipPath: 'polygon(0 0, 100% 0, 50% 100%)',
                  }}
                />
              </div>
            </div>
          </div>

          {/* Lanes */}
          {doc.lanes.length === 0 ? (
            <div
              data-agent-id="lanes"
              aria-label="Arrangement tracks"
              className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-4 text-xs"
              style={{
                color: 'var(--ct-muted-fg)',
              }}
            >
              <span className="text-[13px]">Add a sample to start.</span>
              <button type="button" className="aus-btn aus-btn-primary" onClick={() => window.dispatchEvent(new Event('aus:import-sample'))}>Add sample</button>
            </div>
          ) : (
            <ol aria-label="Arrangement tracks" data-agent-id="lanes">
              {doc.lanes.map((lane) => {
                const laneClips = clipsByLane.get(lane.id) ?? [];
                const hueIdx = laneHueIndex(doc, lane.id);
                const hueVars = laneHueVars(hueIdx);
                const isLaneSelected = selection?.kind === 'item' && selection.targetId === lane.id;
                const isLaneFocused = focusedLaneId === lane.id;
                const isLaneChanged = changedIds.has(lane.id);
                const isMonitorSolo = monitor.solo.includes(lane.id);
                const isMonitorMute = monitor.mute.includes(lane.id);
                const showRangeOnLane =
                  timeRangeOverlay !== null &&
                  (!timeRangeOverlay.laneIds || timeRangeOverlay.laneIds.includes(lane.id));

                return (
                  <li
                    key={lane.id}
                    data-agent-id={`track:${lane.id}`}
                    data-aus-changed={isLaneChanged ? 'true' : undefined}
                    data-lane-hue={hueIdx}
                    aria-label={`Track ${lane.name}, ${lane.kind}`}
                    className="flex border-b"
                    style={{
                      minHeight: `${LANE_ROW_HEIGHT_PX}px`,
                      borderColor: 'var(--aus-grid-hairline)',
                    }}
                  >
                    {/* Sticky read-only lane header + local monitor S/M toggles (never edits doc) */}
                    <div
                      data-testid={`lane-header-${lane.id}`}
                      className="sticky left-0 z-50 isolate flex w-[var(--aus-track-header-w)] shrink-0 flex-col justify-center gap-1 border-r px-2 py-1.5"
                      style={{
                        borderColor: 'var(--aus-grid-hairline)',
                        backgroundColor: isLaneSelected ? 'var(--ct-bg-selected)' : 'var(--ct-bg)',
                        boxShadow: isLaneFocused ? 'inset 2px 0 0 var(--ct-accent)' : undefined,
                      }}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                          <span
                            aria-hidden="true"
                            data-testid={`lane-hue-swatch-${lane.id}`}
                            className="h-2.5 w-2.5 shrink-0 rounded-[3px]"
                            style={{ backgroundColor: hueVars.hue }}
                          />
                          <button
                            type="button"
                            onClick={() => {
                              setSelection({ kind: 'item', targetId: lane.id });
                              dispatchTransportCommand({ cmd: 'focus-lane', laneId: lane.id });
                            }}
                            className={`min-w-0 flex-1 truncate rounded-sm text-left text-xs font-medium ${FOCUS_RING_CLASS}`}
                            style={{ color: 'var(--ct-fg)' }}
                            aria-label={`Select track ${lane.name}`}
                          >
                            {lane.name}
                          </button>
                        </div>
                        <div className="flex shrink-0 items-center gap-1" role="group" aria-label={`Monitor ${lane.name}`}>
                          <button
                            type="button"
                            aria-label={`Solo ${lane.name}`}
                            aria-pressed={isMonitorSolo}
                            title="Monitor solo (local only, does not edit project)"
                            onClick={() => dispatchTransportCommand({ cmd: 'monitor-solo', laneId: lane.id })}
                            className={`flex h-5 w-5 items-center justify-center rounded border text-[10px] font-semibold leading-none ${
                              isMonitorSolo
                                ? 'bg-[color-mix(in_srgb,var(--ct-warn)_22%,transparent)]'
                                : 'bg-transparent'
                            } ${FOCUS_RING_CLASS}`}
                            style={{
                              borderColor: isMonitorSolo ? 'var(--ct-warn)' : 'var(--aus-grid-hairline)',
                              color: isMonitorSolo ? 'var(--ct-warn)' : 'var(--ct-muted-fg)',
                            }}
                          >
                            S
                          </button>
                          <button
                            type="button"
                            aria-label={`Mute ${lane.name}`}
                            aria-pressed={isMonitorMute}
                            title="Monitor mute (local only, does not edit project)"
                            onClick={() => dispatchTransportCommand({ cmd: 'monitor-mute', laneId: lane.id })}
                            className={`flex h-5 w-5 items-center justify-center rounded border text-[10px] font-semibold leading-none ${
                              isMonitorMute
                                ? 'bg-[color-mix(in_srgb,var(--ct-err)_22%,transparent)]'
                                : 'bg-transparent'
                            } ${FOCUS_RING_CLASS}`}
                            style={{
                              borderColor: isMonitorMute ? 'var(--ct-err)' : 'var(--aus-grid-hairline)',
                              color: isMonitorMute ? 'var(--ct-err)' : 'var(--ct-muted-fg)',
                            }}
                          >
                            M
                          </button>
                        </div>
                      </div>
                      <div
                        className="flex flex-wrap items-center gap-1.5 text-[11px]"
                        style={{ color: 'var(--ct-muted-fg)' }}
                      >
                        <span>{laneKindLabel(lane)}</span>
                        {lane.gainDb !== 0 && (
                          <span className="aus-mono">{formatDb(lane.gainDb)}</span>
                        )}
                        {lane.mute && (
                          <span
                            className="rounded border px-1 text-[10px]"
                            style={{ borderColor: 'var(--ct-err)', color: 'var(--ct-err)' }}
                            title="Document mute (mix state)"
                          >
                            ● Muted
                          </span>
                        )}
                        {lane.solo && (
                          <span
                            className="rounded border px-1 text-[10px]"
                            style={{ borderColor: 'var(--ct-warn)', color: 'var(--ct-warn)' }}
                            title="Document solo (mix state)"
                          >
                            Solo
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Lane timeline area */}
                    <div
                      data-testid={`lane-track-${lane.id}`}
                      onMouseDown={(e) => beginDrag(e, lane.id)}
                      className="relative z-0 flex-1 cursor-crosshair"
                      style={{ backgroundColor: 'var(--ct-surface)' }}
                    >
                      {/* Subtle bar gridlines */}
                      {barNumbers.map((bar) => {
                        const leftPct = (((bar - 1) * bpb) / totalBeats) * 100;
                        return (
                          <div
                            key={bar}
                            aria-hidden="true"
                            className="pointer-events-none absolute top-0 bottom-0 border-l"
                            style={{
                              left: `${leftPct}%`,
                              borderColor: 'var(--aus-grid-hairline)',
                            }}
                          />
                        );
                      })}

                      {loopOverlay && (
                        <div
                          aria-hidden="true"
                          data-testid={`lane-loop-range-${lane.id}`}
                          className="pointer-events-none absolute top-0 bottom-0"
                          style={{
                            left: `${loopOverlay.leftPct}%`,
                            width: `${loopOverlay.widthPct}%`,
                            backgroundColor: 'var(--aus-loop-band)',
                            borderLeft: '1px solid var(--aus-loop-edge)',
                            borderRight: '1px solid var(--aus-loop-edge)',
                          }}
                        />
                      )}
                      {showRangeOnLane && timeRangeOverlay && (
                        <div
                          aria-hidden="true"
                          className="pointer-events-none absolute top-0 bottom-0 opacity-20"
                          style={{
                            left: `${timeRangeOverlay.leftPct}%`,
                            width: `${timeRangeOverlay.widthPct}%`,
                            backgroundColor: 'var(--ct-accent)',
                          }}
                        />
                      )}

                      {laneClips.map((clip) => {
                        const leftPct = (clip.startBeat / totalBeats) * 100;
                        const widthPct = (clip.lengthBeats / totalBeats) * 100;
                        const { label, ariaSource } = getClipDisplayInfo(doc, clip);
                        const { startBar, endBar } = getClipBarRange(clip, doc.tempo.sig);
                        const isClipSelected = selection?.kind === 'clip' && selection.clipId === clip.id;
                        const isClipChanged = changedIds.has(clip.id);

                        const clipPattern =
                          clip.source.kind === 'pattern'
                            ? patternsById.get(clip.source.patternId)
                            : undefined;
                        const clipSample =
                          clip.source.kind === 'sample'
                            ? samplesById.get(clip.source.sampleId)
                            : undefined;
                        const clipPeaks = clipSample
                          ? clipPeaksCache.get(getClipPeaksKey(slug, clipSample))
                          : undefined;

                        return (
                          <button
                            key={clip.id}
                            type="button"
                            data-agent-id={`clip:${clip.id}`}
                            data-aus-changed={isClipChanged ? 'true' : undefined}
                            data-lane-hue={hueIdx}
                            data-selected={isClipSelected ? 'true' : undefined}
                            aria-label={`${label}, ${isClipSelected ? 'selected' : 'unselected'}, bar ${startBar}`}
                            onMouseDown={(e) => e.stopPropagation()}
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelection({ kind: 'clip', clipId: clip.id });
                            }}
                            className={`absolute top-1 bottom-1 flex flex-col overflow-clip rounded border text-left ${FOCUS_RING_CLASS}`}
                            style={{
                              left: `${leftPct}%`,
                              width: `${widthPct}%`,
                              backgroundColor: isClipSelected ? hueVars.fillSelected : hueVars.fill,
                              borderColor: isClipSelected ? 'var(--ct-accent)' : 'var(--aus-grid-hairline)',
                              outlineWidth: isClipSelected ? '2px' : undefined,
                              outlineStyle: isClipSelected ? 'solid' : undefined,
                              outlineColor: isClipSelected ? 'var(--aus-selection-ring)' : undefined,
                              outlineOffset: isClipSelected ? '2px' : undefined,
                              boxShadow: isClipSelected
                                ? '0 0 0 2px var(--aus-selection-gap)'
                                : undefined,
                              zIndex: isClipSelected ? 10 : undefined,
                              color: 'var(--ct-fg)',
                            }}
                          >
                            <span className="aus-arranger-name shrink-0 pt-0.5 text-[11px] font-medium leading-tight">
                              {label}
                            </span>
                            <div className="min-h-0 w-full flex-1 px-0.5 pb-0.5">
                              {clipPattern ? (
                                <ClipNotesPreview
                                  pattern={clipPattern}
                                  clip={clip}
                                  hue={hueVars.hue}
                                  selected={isClipSelected}
                                />
                              ) : clipSample && clipPeaks ? (
                                <ClipWaveformPreview
                                  peaks={clipPeaks}
                                  sample={clipSample}
                                  clip={clip}
                                  tempo={doc.tempo}
                                  hue={hueVars.hue}
                                  selected={isClipSelected}
                                />
                              ) : null}
                            </div>
                          </button>
                        );
                      })}

                      <div
                        aria-hidden="true"
                        data-testid={`playhead-lane-${lane.id}`}
                        data-playing={isProjectPlaying ? 'true' : 'false'}
                        className="pointer-events-none absolute top-0 bottom-0"
                        style={{
                          left: `${playheadPct}%`,
                          width: playheadWidth,
                          backgroundColor: playheadColor,
                          zIndex: 15,
                        }}
                      />
                    </div>
                  </li>
                );
              })}
            </ol>
          )}

          {/* One empty lane row for default height breathing room */}
          {doc.lanes.length > 0 && (
            <div
              data-testid="arranger-empty-lane"
              aria-hidden="true"
              className="flex border-b"
              style={{
                height: `${LANE_ROW_HEIGHT_PX}px`,
                borderColor: 'var(--aus-grid-hairline)',
              }}
            >
              <div
                className="sticky left-0 z-20 w-[var(--aus-track-header-w)] shrink-0 border-r"
                style={{
                  borderColor: 'var(--aus-grid-hairline)',
                  backgroundColor: 'var(--ct-bg)',
                }}
              />
              <div
                className="relative z-0 flex-1"
                style={{ backgroundColor: 'var(--ct-surface)' }}
              >
                {barNumbers.map((bar) => {
                  const leftPct = (((bar - 1) * bpb) / totalBeats) * 100;
                  return (
                    <div
                      key={bar}
                      className="pointer-events-none absolute top-0 bottom-0 border-l"
                      style={{
                        left: `${leftPct}%`,
                        borderColor: 'var(--aus-grid-hairline)',
                      }}
                    />
                  );
                })}
                {loopOverlay && (
                  <div
                    className="pointer-events-none absolute top-0 bottom-0"
                    style={{
                      left: `${loopOverlay.leftPct}%`,
                      width: `${loopOverlay.widthPct}%`,
                      backgroundColor: 'var(--aus-loop-band)',
                      borderLeft: '1px solid var(--aus-loop-edge)',
                      borderRight: '1px solid var(--aus-loop-edge)',
                    }}
                  />
                )}
                <div
                  aria-hidden="true"
                  data-testid="playhead-empty-lane"
                  data-playing={isProjectPlaying ? 'true' : 'false'}
                  className="pointer-events-none absolute top-0 bottom-0"
                  style={{
                    left: `${playheadPct}%`,
                    width: playheadWidth,
                    backgroundColor: playheadColor,
                    zIndex: 15,
                  }}
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

const uiModule: UiModule = {
  panels: [
    {
      id: 'arrange.arranger',
      title: 'Arranger',
      region: 'centre-top',
      order: 10,
      component: ArrangerPanel,
    },
  ],
};

export default uiModule;

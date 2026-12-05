import React, { useEffect, useMemo, useRef, useState } from 'react';
import { IconPlayerPlay, IconPlayerStop, IconRepeat } from '@tabler/icons-react';
import { formatChannels, formatSampleRate, formatSeconds, laneHueIndex, laneHueVars, plural } from '../../app/format';
import { useSelection } from '../../app/selection';
import { dispatchTransportCommand, type PlayheadEventDetail } from '../../app/transport/transport-state';
import type { PanelProps, ProjectDoc, Sample } from '../../shared/contract';
import { useLibraryView } from './view-state';

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

function formatMidiNote(midi: number): string {
  const name = NOTE_NAMES[((midi % 12) + 12) % 12];
  const octave = Math.floor(midi / 12) - 1;
  return `${name}${octave}`;
}

function readCssColor(el: HTMLElement | null, varName: string, fallback: string): string {
  if (typeof window === 'undefined' || typeof getComputedStyle !== 'function') return fallback;
  const fromEl = el ? getComputedStyle(el).getPropertyValue(varName).trim() : '';
  if (fromEl) return fromEl;
  const fromRoot = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
  return fromRoot || fallback;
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

/** Resolve the lane hue index (0..7) of the lane that uses this sample, or null if unused. */
export function resolveSampleLaneHueIndex(doc: ProjectDoc, sample: Sample): number | null {
  const directClip = doc.clips.find(
    (c) => c.source.kind === 'sample' && c.source.sampleId === sample.id,
  );
  if (directClip) {
    return laneHueIndex(doc, directClip.laneId);
  }

  const sliceIds = new Set(sample.slices.map((s) => s.id));
  for (const ins of doc.instruments) {
    let matchesSample = ins.source?.sampleId === sample.id || ins.params.sample === sample.id;
    if (!matchesSample && sliceIds.size > 0) {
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
              matchesSample = true;
              break;
            }
          }
        } else if (k.startsWith('map.')) {
          if (typeof val === 'string' && sliceIds.has(val)) {
            matchesSample = true;
          } else if (
            val &&
            typeof val === 'object' &&
            !Array.isArray(val) &&
            'slice' in val &&
            typeof (val as unknown as { slice: unknown }).slice === 'string' &&
            sliceIds.has((val as unknown as { slice: string }).slice)
          ) {
            matchesSample = true;
          }
        }
        if (matchesSample) break;
      }
    }
    if (matchesSample) {
      const lane = doc.lanes.find((l) => l.instrumentId === ins.id);
      if (lane) return laneHueIndex(doc, lane.id);
    }
  }

  return null;
}

interface PeaksResponse {
  peaks: Array<[number, number]>;
}

interface TransientsResponse {
  onsets: number[];
}

export function SamplePanel({ slug, doc, changedIds, api }: PanelProps) {
  const selectedSampleId = useLibraryView((s) => s.selectedSampleId);
  const selectSample = useLibraryView((s) => s.selectSample);
  const selection = useSelection((s) => s.selection);
  const setSelection = useSelection((s) => s.set);
  const themeTick = useThemeTick();

  const sample: Sample | undefined = useMemo(() => {
    if (selectedSampleId) {
      const found = doc.samples.find((s) => s.id === selectedSampleId);
      if (found) return found;
    }
    if (selection?.kind === 'sample_range') {
      const found = doc.samples.find((s) => s.id === selection.sampleId);
      if (found) return found;
    }
    if (selection?.kind === 'item') {
      const bySample = doc.samples.find((s) => s.id === selection.targetId);
      if (bySample) return bySample;
      const bySlice = doc.samples.find((s) => s.slices.some((sl) => sl.id === selection.targetId));
      if (bySlice) return bySlice;
    }
    return doc.samples[0];
  }, [doc.samples, selectedSampleId, selection]);

  const laneHueIdx = useMemo(
    () => (sample ? resolveSampleLaneHueIndex(doc, sample) : null),
    [doc, sample],
  );
  const laneHue = laneHueIdx !== null ? laneHueVars(laneHueIdx) : null;

  const [peaks, setPeaks] = useState<Array<[number, number]>>([]);
  const [transients, setTransients] = useState<number[]>([]);
  const [playing, setPlaying] = useState(false);
  const [auditionSec, setAuditionSec] = useState<number | null>(null);
  const [zoom, setZoom] = useState<number>(1);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const dragStartSecRef = useRef<number | null>(null);
  const dragStartXRef = useRef<number | null>(null);
  const dragMovedRef = useRef<boolean>(false);

  useEffect(() => {
    if (sample && sample.id !== selectedSampleId && !selectedSampleId) {
      selectSample(sample.id);
    }
  }, [sample, selectedSampleId, selectSample]);

  useEffect(() => {
    if (!sample) {
      setPeaks([]);
      setTransients([]);
      return;
    }
    let cancelled = false;
    api
      .get<PeaksResponse>(`projects/${encodeURIComponent(slug)}/samples/${encodeURIComponent(sample.id)}/peaks?px=600`)
      .then((res) => {
        if (!cancelled && Array.isArray(res?.peaks)) setPeaks(res.peaks);
      })
      .catch(() => {
        if (!cancelled) setPeaks([]);
      });
    api
      .get<TransientsResponse>(`projects/${encodeURIComponent(slug)}/samples/${encodeURIComponent(sample.id)}/transients`)
      .then((res) => {
        if (!cancelled && Array.isArray(res?.onsets)) setTransients(res.onsets);
      })
      .catch(() => {
        if (!cancelled) setTransients([]);
      });
    return () => {
      cancelled = true;
    };
  }, [slug, sample?.id, sample?.sha256, api]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !sample) return;
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return;

    const width = canvas.width;
    const height = canvas.height;
    const dur = Math.max(sample.durationSec, 1e-6);

    ctx.clearRect(0, 0, width, height);

    // Center zero line using token border color
    ctx.strokeStyle = readCssColor(canvas, '--ct-border', 'rgba(128, 128, 128, 0.25)');
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, height / 2);
    ctx.lineTo(width, height / 2);
    ctx.stroke();

    // Waveform peaks in lane hue (or --ct-fg at 70% when no lane uses the sample)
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
        const yTop = mid - maxV * (height * 0.45);
        const yBot = mid - minV * (height * 0.45);
        const barH = Math.max(1, yBot - yTop);
        ctx.fillRect(i * step, yTop, Math.max(1, step - 0.5), barH);
      }
      ctx.globalAlpha = 1;
    }

    // Subtle transient ticks in muted foreground token
    if (transients.length > 0) {
      ctx.strokeStyle = readCssColor(canvas, '--ct-muted-fg', '#89919a');
      ctx.globalAlpha = 0.45;
      ctx.lineWidth = 1;
      for (const t of transients) {
        const x = (t / dur) * width;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, 10);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }
  }, [sample, peaks, transients, laneHueIdx, themeTick]);

  // Sync audition state from shell transport (CONTRACT §14.1–§14.2)
  useEffect(() => {
    const onPlayhead = (ev: Event) => {
      const detail = (ev as CustomEvent<PlayheadEventDetail>).detail;
      if (!detail || !sample) return;
      if (detail.source === 'audition' && detail.auditionSampleId === sample.id && detail.playing) {
        setPlaying(true);
        setAuditionSec(detail.sec);
      } else {
        setPlaying(false);
        setAuditionSec(null);
      }
    };
    window.addEventListener('aus:playhead', onPlayhead);
    return () => window.removeEventListener('aus:playhead', onPlayhead);
  }, [sample]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        setZoom((prev) => {
          const factor = e.deltaY < 0 ? 1.25 : 1 / 1.25;
          return Math.round(Math.max(1, Math.min(16, prev * factor)) * 100) / 100;
        });
      } else if (e.shiftKey && Math.abs(e.deltaY) > 0) {
        el.scrollLeft += e.deltaY;
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [sample?.id]);

  const togglePlay = () => {
    if (!sample) return;
    if (playing) {
      dispatchTransportCommand({ cmd: 'audition-stop' });
      setPlaying(false);
      return;
    }
    dispatchTransportCommand({
      cmd: 'audition',
      sampleId: sample.id,
      startSec: sample.trim?.startSec ?? 0,
      endSec: sample.trim?.endSec ?? sample.durationSec,
      loop: false,
    });
  };

  const handleLoopRegion = () => {
    if (!sample) return;
    const region =
      sample.loop ??
      (selection?.kind === 'sample_range' && selection.sampleId === sample.id
        ? { startSec: selection.startSec, endSec: selection.endSec }
        : { startSec: 0, endSec: sample.durationSec });
    dispatchTransportCommand({
      cmd: 'audition',
      sampleId: sample.id,
      startSec: region.startSec,
      endSec: region.endSec,
      loop: true,
    });
  };

  if (!sample) {
    return (
      <section
        aria-label="Sample view" data-agent-id="editor:sample"
        className="flex h-full flex-col items-center justify-center p-4 text-center"
        style={{ background: 'var(--ct-surface)', color: 'var(--ct-fg)' }}
      >
        <p className="text-sm font-medium">No sample selected</p>
        <p className="mt-1 text-xs" style={{ color: 'var(--ct-muted-fg)' }}>
          Add a sample to see its waveform and slices.
        </p>
      </section>
    );
  }

  const dur = Math.max(sample.durationSec, 1e-6);

  const clientXToSec = (clientX: number): number => {
    const target = innerRef.current ?? viewportRef.current;
    const rect = target?.getBoundingClientRect();
    const fallbackWidth = 900 * zoom;
    const width = rect && rect.width > 0 ? rect.width : fallbackWidth;
    const left = rect ? rect.left : 0;
    const ratio = Math.max(0, Math.min(1, (clientX - left) / width));
    return Math.round(ratio * dur * 10000) / 10000;
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // Ignore clicks on slice marker buttons
    if ((e.target as HTMLElement).closest('button')) return;
    const startSec = clientXToSec(e.clientX);
    dragStartSecRef.current = startSec;
    dragStartXRef.current = e.clientX;
    dragMovedRef.current = false;
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStartSecRef.current === null) return;
    if (dragStartXRef.current !== null && Math.abs(e.clientX - dragStartXRef.current) >= 3) {
      dragMovedRef.current = true;
    }
    const current = clientXToSec(e.clientX);
    const startSec = Math.min(dragStartSecRef.current, current);
    const endSec = Math.max(dragStartSecRef.current, current);
    if (endSec > startSec + 0.001) {
      setSelection({ kind: 'sample_range', sampleId: sample.id, startSec, endSec });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStartSecRef.current === null) return;
    const startOrigin = dragStartSecRef.current;
    const end = clientXToSec(e.clientX);
    const startSec = Math.min(startOrigin, end);
    const endSec = Math.max(startOrigin, end);
    const moved = dragMovedRef.current;
    dragStartSecRef.current = null;
    dragStartXRef.current = null;
    dragMovedRef.current = false;
    if (moved && endSec > startSec + 0.001) {
      setSelection({ kind: 'sample_range', sampleId: sample.id, startSec, endSec });
    } else {
      // Waveform click without drag -> audition from clicked position (CONTRACT §14.4)
      dispatchTransportCommand({
        cmd: 'audition',
        sampleId: sample.id,
        startSec: startOrigin,
        endSec: sample.trim?.endSec ?? sample.durationSec,
        loop: false,
      });
    }
  };

  const activeRange =
    selection?.kind === 'sample_range' && selection.sampleId === sample.id ? selection : null;
  const selectedSlice = (() => {
    if (selection?.kind === 'item') {
      return sample.slices.find((sl) => sl.id === selection.targetId) ?? null;
    }
    if (activeRange) {
      return (
        sample.slices.find(
          (sl) =>
            Math.abs(sl.startSec - activeRange.startSec) < 1e-4 &&
            Math.abs(sl.endSec - activeRange.endSec) < 1e-4,
        ) ?? null
      );
    }
    return null;
  })();
  const highlightedRange =
    activeRange ??
    (selectedSlice ? { startSec: selectedSlice.startSec, endSec: selectedSlice.endSec } : null);
  const sliceLineColor = 'var(--ct-border)';

  return (
    <section
      aria-label={`Sample ${sample.name}`} data-agent-id="editor:sample"
      className="flex h-full flex-col gap-2 overflow-hidden p-3 text-xs"
      style={{ background: 'var(--ct-surface)', color: 'var(--ct-fg)' }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="aus-btn-quiet inline-flex items-center gap-1 rounded px-2 py-1 text-xs focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)]"
            onClick={togglePlay}
            aria-label={playing ? `Stop ${sample.name}` : `Play ${sample.name}`}
          >
            {playing ? <IconPlayerStop size={13} aria-hidden="true" /> : <IconPlayerPlay size={13} aria-hidden="true" />}
            <span>{playing ? 'Stop' : 'Play'}</span>
          </button>
          <button
            type="button"
            className="aus-btn-quiet inline-flex items-center gap-1 rounded px-2 py-1 text-xs focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)]"
            onClick={handleLoopRegion}
            aria-label="Loop region"
            title="Audition loop region"
          >
            <IconRepeat size={13} aria-hidden="true" />
            <span>Loop region</span>
          </button>
          <span className="font-medium" style={{ color: 'var(--ct-fg)' }}>
            {sample.name}
          </span>
          <span className="font-mono tabular-nums" style={{ color: 'var(--ct-muted-fg)' }}>
            {formatSeconds(sample.durationSec)} · {formatSampleRate(sample.sampleRate)} · {formatChannels(sample.channels)}
            {sample.rootNote !== undefined ? ` · Root ${formatMidiNote(sample.rootNote)}` : ''}
            {zoom > 1 ? ` · ${Math.round(zoom * 100)}%` : ''}
          </span>
        </div>

        <div className="flex items-center gap-3 font-mono tabular-nums" style={{ color: 'var(--ct-muted-fg)' }}>
          {sample.trim && (
            <span>
              Trim {formatSeconds(sample.trim.startSec)}–{formatSeconds(sample.trim.endSec)}
            </span>
          )}
          {sample.loop && (
            <span>
              Loop {formatSeconds(sample.loop.startSec)}–{formatSeconds(sample.loop.endSec)}
            </span>
          )}
          {activeRange && (
            <span style={{ color: 'var(--ct-accent)' }}>
              Selected {formatSeconds(activeRange.startSec)}–{formatSeconds(activeRange.endSec)}
            </span>
          )}
        </div>
      </div>

      <div
        ref={viewportRef}
        data-testid="waveform-viewport"
        data-zoom={zoom}
        className="relative flex-1 min-h-[110px] select-none overflow-x-auto overflow-y-hidden rounded border"
        style={{
          background: 'var(--ct-bg)',
          borderColor: 'var(--ct-border)',
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
      >
        <div
          ref={innerRef}
          className="relative h-full"
          style={{ width: `${zoom * 100}%`, background: 'var(--ct-bg)' }}
        >
          <canvas
            ref={canvasRef}
            width={900}
            height={160}
            aria-label={`Waveform for ${sample.name}`}
            data-testid="sample-waveform-canvas"
            data-lane-hue={laneHueIdx !== null ? String(laneHueIdx) : 'none'}
            data-wave-color={laneHue ? laneHue.hue : 'var(--ct-fg)'}
            data-wave-alpha={laneHue ? '1' : '0.7'}
            className="block h-full w-full"
            style={{ backgroundColor: 'var(--ct-bg)' }}
          />

          {/* Trim shading outside [trim.startSec, trim.endSec] */}
          {sample.trim && sample.trim.startSec > 0 && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute top-0 bottom-0 left-0"
              style={{
                width: `${(sample.trim.startSec / dur) * 100}%`,
                background: 'color-mix(in srgb, var(--ct-muted) 22%, transparent)',
              }}
            />
          )}
          {sample.trim && sample.trim.endSec < dur && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute top-0 bottom-0 right-0"
              style={{
                left: `${(sample.trim.endSec / dur) * 100}%`,
                background: 'color-mix(in srgb, var(--ct-muted) 22%, transparent)',
              }}
            />
          )}

          {/* Loop band: neutral band with 1px accent edges */}
          {sample.loop && (
            <div
              role="region"
              data-testid="sample-loop-band"
              data-agent-id={`${sample.id}:loop`}
              data-aus-changed={changedIds.has(sample.id) ? 'true' : undefined}
              aria-label={`Loop region for ${sample.name} (${formatSeconds(sample.loop.startSec)} to ${formatSeconds(sample.loop.endSec)})`}
              className="pointer-events-none absolute top-0 bottom-0"
              style={{
                left: `${(sample.loop.startSec / dur) * 100}%`,
                width: `${((sample.loop.endSec - sample.loop.startSec) / dur) * 100}%`,
                background: 'var(--aus-loop-band)',
                borderLeft: '1px solid var(--aus-loop-edge)',
                borderRight: '1px solid var(--aus-loop-edge)',
              }}
            />
          )}

          {/* Active slice / sample_range selection: 2px accent ring with 2px --ct-bg gap (inset so overflow-y-hidden never clips it) */}
          {highlightedRange && (
            <div
              aria-hidden="true"
              data-testid="sample-selection-range"
              data-selected="true"
              data-selected-slice-id={selectedSlice?.id}
              className="pointer-events-none absolute top-0 bottom-0 rounded-sm"
              style={{
                left: `${(highlightedRange.startSec / dur) * 100}%`,
                width: `${((highlightedRange.endSec - highlightedRange.startSec) / dur) * 100}%`,
                background: 'transparent',
                boxShadow:
                  'inset 0 0 0 2px var(--aus-selection-ring), inset 0 0 0 4px var(--aus-selection-gap)',
              }}
            />
          )}

          {/* Audition playhead in accent */}
          {auditionSec !== null && (
            <div
              aria-hidden="true"
              data-testid="waveform-playhead"
              className="pointer-events-none absolute top-0 bottom-0 w-px"
              style={{
                left: `${Math.max(0, Math.min(100, (auditionSec / dur) * 100))}%`,
                background: 'var(--ct-accent)',
              }}
            />
          )}

          {/* Slices: 1px hairlines in --ct-border, never zebra shaded; only loop band shades */}
          {sample.slices.map((slice, idx) => {
            const leftPct = (slice.startSec / dur) * 100;
            const label = slice.name || `Slice ${idx + 1}`;
            const isSliceSelected = selectedSlice?.id === slice.id;
            return (
              <button
                key={slice.id}
                type="button"
                data-agent-id={slice.id}
                data-aus-changed={changedIds.has(slice.id) ? 'true' : undefined}
                data-slice-color={sliceLineColor}
                data-selected={isSliceSelected ? 'true' : undefined}
                aria-pressed={isSliceSelected}
                aria-label={`Slice ${label} (${formatSeconds(slice.startSec)} to ${formatSeconds(slice.endSec)})`}
                className="absolute top-0 bottom-0 w-px cursor-pointer border-0 p-0 focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)]"
                style={{
                  left: `${leftPct}%`,
                  background: sliceLineColor,
                  zIndex: isSliceSelected ? 10 : undefined,
                }}
                onClick={() => {
                  setSelection({
                    kind: 'sample_range',
                    sampleId: sample.id,
                    startSec: slice.startSec,
                    endSec: slice.endSec,
                  });
                  dispatchTransportCommand({
                    cmd: 'audition',
                    sampleId: sample.id,
                    sliceId: slice.id,
                    startSec: slice.startSec,
                    endSec: slice.endSec,
                    loop: false,
                  });
                }}
              >
                <span
                  data-testid={`slice-label-${slice.id}`}
                  className="absolute top-1 left-1 whitespace-nowrap rounded border px-1 py-0.5 text-[10px] font-medium"
                  style={{
                    backgroundColor: 'var(--ct-surface)',
                    color: 'var(--ct-fg)',
                    borderColor: isSliceSelected ? 'var(--ct-accent)' : 'var(--ct-border)',
                    outlineWidth: isSliceSelected ? '2px' : undefined,
                    outlineStyle: isSliceSelected ? 'solid' : undefined,
                    outlineColor: isSliceSelected ? 'var(--aus-selection-ring)' : undefined,
                    outlineOffset: isSliceSelected ? '2px' : undefined,
                    boxShadow: isSliceSelected
                      ? '0 0 0 2px var(--aus-selection-gap)'
                      : undefined,
                  }}
                >
                  {label}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}

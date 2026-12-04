import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  IconMessagePlus,
  IconPlayerPause,
  IconPlayerPlay,
  IconRepeat,
  IconX,
} from '@tabler/icons-react';
import {
  type BeatGrid,
  type ClipTake,
  type MediaAsset,
  type ProjectState,
  type TimelineClip,
} from '../../shared/schema';
import { clamp, extractBeatTimesSec } from '../../shared/timeline-ops';
import { getMediaStreamUrl, useStudioStore } from '../../state/studio-store';
import {
  getFirstSlotKey,
  resolveSlotAssetPlaybackUrl,
  resolveSlotAssetThumbUrl,
} from '../slots/SlotInspectorSection';
import './blends.css';

export interface TakesCompareModalProps {
  open: boolean;
  project: ProjectState | null;
  clip: TimelineClip | null;
  onClose: () => void;
}

type CompareViewMode = 'takes' | 'overlay50' | 'vs-f000';

function formatTimecode(sec: number, fps = 30): string {
  const safe = Math.max(0, sec);
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const frames = Math.floor((safe - Math.floor(safe)) * fps);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}:${String(frames).padStart(2, '0')}`;
}

export function computeEightBeatLoopWindow(
  playheadSec: number,
  clip: TimelineClip,
  beatGrid: BeatGrid | null | undefined,
): { startSec: number; endSec: number; label: string } {
  const clipStart = clip.startSec;
  const clipEnd = clip.startSec + clip.durationSec;
  const beats = extractBeatTimesSec(beatGrid);

  if (beats.length >= 2) {
    let nearestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < beats.length; i++) {
      const dist = Math.abs(beats[i] - playheadSec);
      if (dist < bestDist) {
        bestDist = dist;
        nearestIdx = i;
      }
    }
    const startIdx = Math.max(0, Math.min(nearestIdx, Math.max(0, beats.length - 2)));
    const endIdx = Math.min(beats.length - 1, startIdx + 8);
    const startSec = clamp(beats[startIdx], clipStart, clipEnd);
    let endSec = beats[endIdx];
    if (endIdx - startIdx < 8 && beatGrid?.bpm && beatGrid.bpm > 0) {
      endSec = startSec + (8 * 60) / beatGrid.bpm;
    }
    endSec = clamp(Math.max(startSec + 0.5, endSec), clipStart + 0.5, clipEnd);
    return {
      startSec,
      endSec,
      label: `8 beats (${(endSec - startSec).toFixed(1)}s)`,
    };
  }

  if (beatGrid?.bpm && beatGrid.bpm > 0) {
    const span = (8 * 60) / beatGrid.bpm;
    const startSec = clamp(playheadSec, clipStart, Math.max(clipStart, clipEnd - Math.min(span, clip.durationSec)));
    const endSec = clamp(startSec + span, startSec + 0.5, clipEnd);
    return {
      startSec,
      endSec,
      label: `8 beats (${(endSec - startSec).toFixed(1)}s)`,
    };
  }

  // Fallback: 4s loop around playhead when no beatGrid exists
  const span = Math.min(4, clip.durationSec);
  const half = span / 2;
  let startSec = clamp(playheadSec - half, clipStart, Math.max(clipStart, clipEnd - span));
  let endSec = clamp(startSec + span, startSec + 0.5, clipEnd);
  if (endSec > clipEnd) {
    endSec = clipEnd;
    startSec = Math.max(clipStart, endSec - span);
  }
  return {
    startSec,
    endSec,
    label: `4.0s loop`,
  };
}

interface SyncedTakeMediaProps {
  projectSlug: string;
  asset: MediaAsset | null;
  mediaBin: readonly MediaAsset[];
  take: ClipTake;
  localOffsetSec: number;
  isPlaying: boolean;
  opacity?: number;
}

const TAKE_VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|mkv)$/i;
const TAKE_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;

function isTakeAssetVideo(asset: MediaAsset | null, take: ClipTake): boolean {
  if (!asset) return false;
  if (asset.kind === 'video') return true;
  if (asset.kind === 'generated') {
    if (asset.mimeType?.startsWith('video/')) return true;
    if (asset.mimeType?.startsWith('image/')) return false;
    const candidatePath = asset.relPath || asset.name || take.mediaPath || '';
    if (TAKE_VIDEO_EXT_RE.test(candidatePath)) return true;
    if (TAKE_IMAGE_EXT_RE.test(candidatePath)) return false;
  }
  return false;
}

function isTakeAssetImage(asset: MediaAsset | null, take: ClipTake): boolean {
  if (!asset) return false;
  if (asset.kind === 'image') return true;
  if (asset.kind === 'generated') {
    if (isTakeAssetVideo(asset, take)) return false;
    if (asset.mimeType?.startsWith('image/')) return true;
    const candidatePath = asset.relPath || asset.name || take.mediaPath || '';
    return TAKE_IMAGE_EXT_RE.test(candidatePath) || !TAKE_VIDEO_EXT_RE.test(candidatePath);
  }
  return false;
}

function humanizeTakeToken(raw: string, stripPrefix = false): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/\s/.test(trimmed) && /[A-Z]/.test(trimmed)) return trimmed;
  const base = stripPrefix
    ? trimmed.replace(/^(?:i2v|t2v|v2v|t2i|i2i|rec|recipe)[-_]+/i, '') || trimmed
    : trimmed;
  return base
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => (/^(?:2d|3d|4k|hd|ai|fx|v\d+)$/i.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
    .join(' ');
}

function formatTakeEngineRecipeLine(
  take: ClipTake,
  engineDisplayNames: Map<string, string>,
): string {
  const engineName = take.engineId
    ? engineDisplayNames.get(take.engineId) || humanizeTakeToken(take.engineId)
    : '';
  let recipeName = '';
  if (typeof take.recipe === 'string') {
    recipeName = humanizeTakeToken(take.recipe, true);
  } else if (take.recipe && typeof take.recipe === 'object') {
    const rec = take.recipe as Record<string, unknown>;
    const raw = rec.label ?? rec.name ?? rec.id ?? rec.recipe;
    if (typeof raw === 'string') recipeName = humanizeTakeToken(raw, true);
  }
  const parts = [engineName, recipeName].filter(Boolean);
  if (parts.length > 0) return parts.join(' · ');
  return take.nodeName?.trim() || '';
}

const SyncedTakeMedia: React.FC<SyncedTakeMediaProps> = ({
  projectSlug,
  asset,
  mediaBin,
  take,
  localOffsetSec,
  isPlaying,
  opacity = 1,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const fallbackPlayback = useMemo(() => {
    if (asset) return null;
    return resolveSlotAssetPlaybackUrl(projectSlug, take.mediaPath, mediaBin);
  }, [asset, projectSlug, take.mediaPath, mediaBin]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    el.muted = true;
    if (isPlaying) {
      if (Math.abs(el.currentTime - localOffsetSec) > 0.22) {
        try {
          el.currentTime = Math.max(0, localOffsetSec);
        } catch {
          // ignore before metadata
        }
      }
      if (el.paused) {
        void el.play().catch(() => {});
      }
    } else {
      if (!el.paused) el.pause();
      if (Math.abs(el.currentTime - localOffsetSec) > 0.04) {
        try {
          el.currentTime = Math.max(0, localOffsetSec);
        } catch {
          // ignore before metadata
        }
      }
    }
  }, [localOffsetSec, isPlaying]);

  if (asset && isTakeAssetVideo(asset, take)) {
    return (
      <video
        ref={videoRef}
        src={getMediaStreamUrl(projectSlug, asset)}
        playsInline
        muted
        preload="auto"
        style={{ opacity }}
      />
    );
  }

  if (asset && isTakeAssetImage(asset, take)) {
    return (
      <img
        src={getMediaStreamUrl(projectSlug, asset)}
        alt={take.label || asset.name}
        style={{ opacity }}
      />
    );
  }

  if (fallbackPlayback) {
    if (fallbackPlayback.isVideo) {
      return (
        <video
          ref={videoRef}
          src={fallbackPlayback.url}
          playsInline
          muted
          preload="auto"
          style={{ opacity }}
        />
      );
    }
    return (
      <img
        src={fallbackPlayback.url}
        alt={take.label || take.id}
        style={{ opacity }}
      />
    );
  }

  return (
    <div
      className="flex h-full w-full flex-col items-center justify-center gap-1 p-4 text-center"
      style={{ opacity }}
    >
      <span className="text-[12px] font-medium" style={{ color: 'var(--ct-fg, var(--vs-fg))' }}>
        {take.label || take.id}
      </span>
      <span className="vs-muted vs-mono text-[11px]">
        {take.mediaPath || asset?.relPath || 'No media stream'}
      </span>
    </div>
  );
};

export const TakesCompareModal: React.FC<TakesCompareModalProps> = ({
  open,
  project,
  clip,
  onClose,
}) => {
  const playheadSec = useStudioStore((s) => s.playheadSec);
  const isPlaying = useStudioStore((s) => s.isPlaying);
  const setPlayheadSec = useStudioStore((s) => s.setPlayheadSec);
  const togglePlay = useStudioStore((s) => s.togglePlay);
  const askToUseTake = useStudioStore((s) => s.askToUseTake);
  const studioEngines = useStudioStore((s) => s.engines);

  const engineDisplayNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const eng of studioEngines) {
      if (eng.id) map.set(eng.id, eng.name || eng.id);
    }
    return map;
  }, [studioEngines]);

  const [loop8Beats, setLoop8Beats] = useState(false);
  const [selectedSlotIds, setSelectedSlotIds] = useState<string[]>([]);
  const [compareMode, setCompareMode] = useState<CompareViewMode>('takes');
  const [keyCompareSplit, setKeyCompareSplit] = useState<number>(0.5);

  const isShotSlot = Boolean(clip?.slot);

  const takes = useMemo<ClipTake[]>(() => {
    if (!clip) return [];
    if (clip.slot && Array.isArray(clip.slot.takes) && clip.slot.takes.length > 0) {
      return clip.slot.takes.map((st, idx) => {
        const verdictSummary = st.gateVerdicts
          ? Object.values(st.gateVerdicts)[0]
          : undefined;
        return {
          id: st.id,
          label: st.label || `Take ${idx + 1}`,
          mediaPath: st.path,
          engineId: st.engineId,
          recipe: st.recipeId,
          gateVerdict: verdictSummary,
          createdAt: st.createdAt,
        };
      });
    }
    if (Array.isArray(clip.takes) && clip.takes.length > 0) {
      return clip.takes;
    }
    return [];
  }, [clip]);

  useEffect(() => {
    if (!open) return;
    setSelectedSlotIds(takes.slice(0, 3).map((t) => t.id));
    setCompareMode('takes');
  }, [open, takes]);

  const visibleTakes = useMemo(() => {
    if (takes.length <= 3) return takes;
    const chosen = takes.filter((t) => selectedSlotIds.includes(t.id));
    return chosen.length > 0 ? chosen.slice(0, 3) : takes.slice(0, 3);
  }, [takes, selectedSlotIds]);

  const loopWindow = useMemo(() => {
    if (!clip) return null;
    return computeEightBeatLoopWindow(playheadSec, clip, project?.beatGrid);
  }, [clip, project?.beatGrid, loop8Beats]);

  // Enforce 8-beat loop bounds while playing
  useEffect(() => {
    if (!open || !loop8Beats || !isPlaying || !loopWindow) return;
    if (playheadSec >= loopWindow.endSec - 0.02 || playheadSec < loopWindow.startSec - 0.05) {
      setPlayheadSec(loopWindow.startSec);
    }
  }, [open, loop8Beats, isPlaying, loopWindow, playheadSec, setPlayheadSec]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose]);

  if (!open || !project || !clip) return null;

  const fps = project.metadata.fps || 30;
  const projectSlug = project.metadata.slug;
  const localOffsetSec = clamp(playheadSec - clip.startSec, 0, clip.durationSec);
  const activeTakeId =
    (clip.slot ? clip.slot.selectedTakeId : clip.activeTakeId) ??
    takes[takes.length - 1]?.id ??
    null;

  const activeTakeObj =
    takes.find((t) => t.id === activeTakeId) ?? takes[0] ?? null;

  const assetById = new Map(project.mediaBin.map((a) => [a.id, a]));
  const firstGuide = clip.slot?.guidePasses?.find((g) => Boolean(g?.path)) ?? null;
  const firstKey = clip.slot ? getFirstSlotKey(clip.slot) : null;
  const guideThumbUrl = firstGuide
    ? resolveSlotAssetThumbUrl(projectSlug, firstGuide.path, project.mediaBin)
    : null;
  const keyThumbUrl = firstKey
    ? resolveSlotAssetThumbUrl(projectSlug, firstKey.path, project.mediaBin)
    : null;

  const handleAskToUseTake = (takeId: string, takeLabel: string) => {
    askToUseTake(clip.id, takeId, takeLabel);
    onClose();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Compare takes for ${clip.name}`}
      data-testid="takes-compare-modal"
      data-agent-id="takes-compare"
      className="vs-takes-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="vs-takes-modal">
        <header className="vs-takes-header">
          <div className="vs-takes-title-group">
            <h2 className="vs-takes-title">
              Compare ·{' '}
              {clip.slot
                ? clip.name.toLowerCase().startsWith(clip.slot.shotId.toLowerCase())
                  ? clip.name
                  : `${clip.slot.shotId} · ${clip.name}`
                : clip.name}
            </h2>
            <span className="vs-muted text-[12px]">
              {takes.length} {takes.length === 1 ? 'take' : 'takes'}
            </span>
          </div>

          <div className="vs-takes-toolbar">
            {isShotSlot && (
              <div
                className="vs-segmented"
                role="tablist"
                aria-label="Slot compare mode"
                style={{ height: '26px', padding: '1px' }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={compareMode === 'takes'}
                  data-testid="takes-mode-grid"
                  className={`vs-segmented-btn ${compareMode === 'takes' ? 'is-selected' : ''}`}
                  style={{ height: '22px', padding: '0 8px', fontSize: '11px' }}
                  onClick={() => setCompareMode('takes')}
                >
                  Takes
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={compareMode === 'overlay50'}
                  data-testid="takes-mode-overlay50"
                  className={`vs-segmented-btn ${compareMode === 'overlay50' ? 'is-selected' : ''}`}
                  style={{ height: '22px', padding: '0 8px', fontSize: '11px' }}
                  onClick={() => setCompareMode('overlay50')}
                >
                  50% overlay
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={compareMode === 'vs-f000'}
                  data-testid="takes-mode-vs-f000"
                  className={`vs-segmented-btn ${compareMode === 'vs-f000' ? 'is-selected' : ''}`}
                  style={{ height: '22px', padding: '0 8px', fontSize: '11px' }}
                  onClick={() => setCompareMode('vs-f000')}
                >
                  vs Key 1
                </button>
              </div>
            )}

            <button
              type="button"
              className="vs-btn vs-btn-ghost"
              data-testid="takes-play-toggle"
              aria-label={isPlaying ? 'Pause' : 'Play'}
              onClick={togglePlay}
            >
              {isPlaying ? (
                <IconPlayerPause size={14} stroke={1.75} />
              ) : (
                <IconPlayerPlay size={14} stroke={1.75} />
              )}
              <span className="vs-mono text-[12px]">{formatTimecode(playheadSec, fps)}</span>
            </button>

            <button
              type="button"
              className={`vs-btn ${loop8Beats ? 'vs-btn-active' : ''}`}
              data-testid="takes-loop-8-beats-btn"
              aria-pressed={loop8Beats}
              onClick={() => {
                const next = !loop8Beats;
                setLoop8Beats(next);
                if (next && loopWindow) {
                  setPlayheadSec(loopWindow.startSec);
                }
              }}
            >
              <IconRepeat size={14} stroke={1.75} />
              <span>Loop 8 beats</span>
            </button>

            <button
              type="button"
              className="vs-btn vs-btn-ghost vs-btn-icon"
              aria-label="Close compare takes"
              onClick={onClose}
            >
              <IconX size={15} stroke={1.75} />
            </button>
          </div>
        </header>

        {compareMode === 'overlay50' && (
          <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-4" data-testid="takes-overlay50-view">
            <div className="flex items-center justify-between text-[12px]">
              <span className="font-medium">
                Camera lock · Selected take at 50% over {firstGuide?.label || 'Guide pass'}
              </span>
              <span className="vs-mono vs-muted text-[11px]">
                {formatTimecode(playheadSec, fps)}
              </span>
            </div>
            <div className="vs-take-viewport" style={{ maxHeight: '520px' }}>
              {guideThumbUrl ? (
                <img
                  src={guideThumbUrl}
                  alt="Guide pass"
                  style={{
                    position: 'absolute',
                    inset: 0,
                    width: '100%',
                    height: '100%',
                    objectFit: 'contain',
                    filter: 'grayscale(1)',
                  }}
                />
              ) : (
                <span className="vs-muted text-[12px]">No guide pass attached to this slot.</span>
              )}
              {activeTakeObj && (
                <div
                  style={{
                    position: 'absolute',
                    inset: 0,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <SyncedTakeMedia
                    projectSlug={projectSlug}
                    asset={activeTakeObj.mediaId ? assetById.get(activeTakeObj.mediaId) ?? null : null}
                    mediaBin={project.mediaBin}
                    take={activeTakeObj}
                    localOffsetSec={localOffsetSec}
                    isPlaying={isPlaying}
                    opacity={0.5}
                  />
                </div>
              )}
            </div>
          </div>
        )}

        {compareMode === 'vs-f000' && (
          <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-4" data-testid="takes-vs-f000-view">
            <div className="flex items-center justify-between gap-3 text-[12px]">
              <span className="font-medium">
                {activeTakeObj?.label || 'Selected take'} vs Key {firstKey?.id || 'kf-f000'}
              </span>
              <label className="flex items-center gap-2 text-[11px]">
                <span className="vs-muted">Split</span>
                <input
                  type="range"
                  min={0.05}
                  max={0.95}
                  step={0.01}
                  value={keyCompareSplit}
                  aria-label="Compare split position"
                  onChange={(e) => setKeyCompareSplit(Number(e.target.value))}
                />
              </label>
            </div>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div className="vs-take-pane">
                <span className="vs-take-label">Key {firstKey?.id || 'kf-f000'}</span>
                <div className="vs-take-viewport">
                  {keyThumbUrl ? (
                    <img src={keyThumbUrl} alt="Key f000" />
                  ) : (
                    <span className="vs-muted text-[12px]">No keyframe f000 attached.</span>
                  )}
                </div>
              </div>
              <div className="vs-take-pane">
                <span className="vs-take-label">
                  {activeTakeObj?.label || 'Selected take'} (Split)
                </span>
                <div className="vs-take-viewport" style={{ position: 'relative' }}>
                  {keyThumbUrl && (
                    <img
                      src={keyThumbUrl}
                      alt="Key f000 base"
                      style={{ position: 'absolute', inset: 0 }}
                    />
                  )}
                  {activeTakeObj && (
                    <div
                      style={{
                        position: 'absolute',
                        inset: 0,
                        clipPath: `inset(0 ${((1 - keyCompareSplit) * 100).toFixed(1)}% 0 0)`,
                      }}
                    >
                      <SyncedTakeMedia
                        projectSlug={projectSlug}
                        asset={activeTakeObj.mediaId ? assetById.get(activeTakeObj.mediaId) ?? null : null}
                        mediaBin={project.mediaBin}
                        take={activeTakeObj}
                        localOffsetSec={localOffsetSec}
                        isPlaying={isPlaying}
                      />
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {compareMode === 'takes' && (
          <>
            {takes.length > 3 && (
              <div
                className="flex flex-wrap items-center gap-2 px-3.5 py-2 text-[11px]"
                style={{ borderBottom: '1px solid var(--ct-border-subtle, var(--vs-border-subtle))' }}
              >
                <span className="vs-muted">Showing up to 3:</span>
                {takes.map((t, idx) => {
                  const checked = selectedSlotIds.includes(t.id);
                  return (
                    <label key={t.id} className="flex cursor-pointer items-center gap-1">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!checked && selectedSlotIds.length >= 3}
                        onChange={(e) => {
                          if (e.target.checked) {
                            setSelectedSlotIds((prev) => [...prev, t.id].slice(0, 3));
                          } else if (selectedSlotIds.length > 1) {
                            setSelectedSlotIds((prev) => prev.filter((id) => id !== t.id));
                          }
                        }}
                      />
                      <span>{t.label || `Take ${idx + 1}`}</span>
                    </label>
                  );
                })}
              </div>
            )}

            <div className="vs-takes-grid">
              {visibleTakes.length === 0 ? (
                <div className="vs-muted p-6 text-center text-[12px]">
                  No takes recorded on this clip yet.
                </div>
              ) : (
                visibleTakes.map((take, idx) => {
                  const isActive = take.id === activeTakeId;
                  const asset = take.mediaId ? assetById.get(take.mediaId) ?? null : null;
                  const engineRecipeLine = formatTakeEngineRecipeLine(take, engineDisplayNames);
                  const verdictLower = (take.gateVerdict || '').toLowerCase();
                  const verdictDot =
                    verdictLower.startsWith('pass') || verdictLower === 'approved'
                      ? 'vs-status-dot-ok'
                      : verdictLower.startsWith('fail') || verdictLower.startsWith('reject')
                        ? 'vs-status-dot-err'
                        : verdictLower
                          ? 'vs-status-dot-warn'
                          : null;

                  return (
                    <div
                      key={take.id}
                      data-testid={`take-pane-${take.id}`}
                      data-agent-id={`take:${take.id}`}
                      data-active={isActive ? 'true' : 'false'}
                      className={`vs-take-pane${isActive ? ' is-active' : ''}`}
                    >
                      <div className="vs-take-viewport">
                        <SyncedTakeMedia
                          projectSlug={projectSlug}
                          asset={asset}
                          mediaBin={project.mediaBin}
                          take={take}
                          localOffsetSec={localOffsetSec}
                          isPlaying={isPlaying}
                        />
                      </div>

                      <div className="vs-take-meta">
                        <div className="flex min-w-0 flex-col gap-0.5">
                          <span className="vs-take-label">
                            {take.label || `Take ${idx + 1}`}
                            {take.version !== undefined ? ` · v${take.version}` : ''}
                          </span>
                          {engineRecipeLine && (
                            <span className="vs-take-subline" data-testid={`take-source-${take.id}`}>
                              {engineRecipeLine}
                            </span>
                          )}
                        </div>

                        {isActive ? (
                          <span className="vs-status shrink-0" data-testid={`take-active-${take.id}`}>
                            <span className="vs-status-dot vs-status-dot-ok" aria-hidden="true" />
                            <span>Active</span>
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="vs-btn shrink-0"
                            data-testid={`take-ask-use-btn-${take.id}`}
                            onClick={() =>
                              handleAskToUseTake(take.id, take.label || `Take ${idx + 1}`)
                            }
                          >
                            <IconMessagePlus size={13} stroke={1.75} />
                            <span>Ask to use</span>
                          </button>
                        )}
                      </div>

                      {take.gateVerdict && verdictDot && (
                        <div className="vs-status text-[11px]">
                          <span className={`vs-status-dot ${verdictDot}`} aria-hidden="true" />
                          <span>
                            {take.gateVerdict.charAt(0).toUpperCase() +
                              take.gateVerdict.slice(1).toLowerCase()}
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
};

export default TakesCompareModal;

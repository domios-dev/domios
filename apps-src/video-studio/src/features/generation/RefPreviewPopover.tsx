import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  IconCheck,
  IconCopy,
  IconFile,
  IconMovie,
  IconMusic,
  IconPhoto,
  IconPin,
  IconX,
} from '@tabler/icons-react';
import type { CameraPathPoint } from '../../shared/schema';
import {
  normalizeCameraPathToSvg,
  type ResolvedClipRefItem,
} from './generation-adapter';
import './generation.css';

export interface RefPreviewPopoverProps {
  item: ResolvedClipRefItem;
  onClose: () => void;
}

const FALLBACK_CAMERA_POINTS: CameraPathPoint[] = [
  { x: -2.4, z: 4.5, fov: 35, t: 0 },
  { x: -1.2, z: 3.1, fov: 37, t: 1 },
  { x: 0.4, z: 2.2, fov: 39, t: 2 },
  { x: 1.9, z: 2.6, fov: 41, t: 3 },
  { x: 3.1, z: 4.0, fov: 42, t: 4 },
];

export const RefPreviewPopover: React.FC<RefPreviewPopoverProps> = ({
  item,
  onClose,
}) => {
  const [copied, setCopied] = useState(false);
  const [fetchedPoints, setFetchedPoints] = useState<CameraPathPoint[] | null>(null);
  const [scrubIdx, setScrubIdx] = useState(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  // If camera ref has a fetchable JSON URL and no inline points, load points best-effort
  useEffect(() => {
    if (item.kind !== 'camera' || item.cameraPoints.length > 0 || !item.previewUrl) {
      return;
    }
    if (!item.previewUrl.endsWith('.json') && !item.previewUrl.includes('/stream')) {
      return;
    }
    let cancelled = false;
    void fetch(item.previewUrl)
      .then((res) => (res.ok ? res.json() : null))
      .then((json: unknown) => {
        if (cancelled || !json || typeof json !== 'object') return;
        const raw = json as {
          frames?: Array<{
            t?: number;
            fov?: number;
            fovDeg?: number;
            pos?: [number, number, number] | { x: number; y?: number; z?: number };
            position?: [number, number, number] | { x: number; y?: number; z?: number };
          }>;
          points?: CameraPathPoint[];
        };
        if (Array.isArray(raw.points) && raw.points.length > 0) {
          setFetchedPoints(raw.points);
          return;
        }
        if (Array.isArray(raw.frames) && raw.frames.length > 0) {
          const pts: CameraPathPoint[] = [];
          for (const fr of raw.frames) {
            const p = fr.position ?? fr.pos;
            if (Array.isArray(p) && p.length >= 2) {
              pts.push({
                x: Number(p[0]) || 0,
                y: Number(p[1]) || 0,
                z: p.length >= 3 ? Number(p[2]) || 0 : undefined,
                t: fr.t,
                fov: fr.fovDeg ?? fr.fov,
              });
            } else if (p && typeof p === 'object' && 'x' in p) {
              pts.push({
                x: Number(p.x) || 0,
                y: typeof p.y === 'number' ? p.y : undefined,
                z: typeof p.z === 'number' ? p.z : undefined,
                t: fr.t,
                fov: fr.fovDeg ?? fr.fov,
              });
            }
          }
          if (pts.length > 0) setFetchedPoints(pts);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [item.kind, item.cameraPoints.length, item.previewUrl]);

  const effectiveCameraPoints = useMemo(() => {
    if (item.cameraPoints.length > 0) return item.cameraPoints;
    if (fetchedPoints && fetchedPoints.length > 0) return fetchedPoints;
    return item.kind === 'camera' ? FALLBACK_CAMERA_POINTS : [];
  }, [item.cameraPoints, item.kind, fetchedPoints]);

  const svgPath = useMemo(
    () => normalizeCameraPathToSvg(effectiveCameraPoints, 460, 200, 26),
    [effectiveCameraPoints],
  );

  const activePoint =
    svgPath.mappedPoints.length > 0
      ? svgPath.mappedPoints[Math.min(scrubIdx, svgPath.mappedPoints.length - 1)]
      : null;

  const handleCopyPath = async () => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(item.ref.path);
      }
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1600);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Reference preview: ${item.displayName}`}
      data-testid="ref-preview-popover"
      className="vs-ref-popover-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="vs-ref-popover">
        <div className="vs-gen-queue-head">
          <div className="flex min-w-0 items-center gap-2">
            <span className="vs-gen-queue-title truncate">{item.displayName}</span>
            <span className="vs-muted shrink-0 text-[11px]">
              {item.isPinnedOriginal ? `${item.roleLabel} · pinned` : item.roleLabel}
            </span>
            {item.isPinnedOriginal && (
              <IconPin
                size={13}
                stroke={1.75}
                style={{ color: 'var(--vs-accent)' }}
                aria-hidden="true"
              />
            )}
          </div>
          <button
            type="button"
            className="vs-btn vs-btn-ghost vs-btn-icon"
            style={{ width: '22px', height: '22px', minWidth: '22px' }}
            aria-label="Close reference preview"
            onClick={onClose}
          >
            <IconX size={13} stroke={1.75} />
          </button>
        </div>

        <div className="vs-ref-popover-media">
          {item.kind === 'camera' ? (
            <div className="vs-camera-svg-wrap" data-testid="ref-camera-polyline">
              <svg
                className="vs-camera-svg"
                viewBox="0 0 460 200"
                role="img"
                aria-label={`Top-view camera path${item.cameraSummary ? ` (${item.cameraSummary})` : ''}`}
              >
                {/* Subtle gridlines */}
                <line
                  x1="20"
                  y1="100"
                  x2="440"
                  y2="100"
                  stroke="var(--vs-border-subtle)"
                  strokeDasharray="3 3"
                  strokeWidth="1"
                />
                <line
                  x1="230"
                  y1="16"
                  x2="230"
                  y2="184"
                  stroke="var(--vs-border-subtle)"
                  strokeDasharray="3 3"
                  strokeWidth="1"
                />
                {/* Top-view polyline */}
                {svgPath.polylinePoints && (
                  <polyline
                    points={svgPath.polylinePoints}
                    fill="none"
                    stroke="var(--vs-accent)"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                )}
                {/* Start & End markers */}
                {svgPath.mappedPoints.length > 0 && (
                  <circle
                    cx={svgPath.mappedPoints[0].sx}
                    cy={svgPath.mappedPoints[0].sy}
                    r="4"
                    fill="var(--vs-ok)"
                  />
                )}
                {svgPath.mappedPoints.length > 1 && (
                  <circle
                    cx={svgPath.mappedPoints[svgPath.mappedPoints.length - 1].sx}
                    cy={svgPath.mappedPoints[svgPath.mappedPoints.length - 1].sy}
                    r="4"
                    fill="var(--vs-warn)"
                  />
                )}
                {/* Active scrubbed point */}
                {activePoint && (
                  <circle
                    cx={activePoint.sx}
                    cy={activePoint.sy}
                    r="5.5"
                    fill="var(--vs-accent)"
                    stroke="var(--vs-bg)"
                    strokeWidth="1.5"
                  />
                )}
                <text
                  x="12"
                  y="18"
                  fill="var(--vs-muted-fg)"
                  fontSize="10"
                  fontFamily="var(--vs-font-mono)"
                >
                  Top view (X/Z)
                </text>
              </svg>

              {svgPath.mappedPoints.length > 1 && (
                <div className="flex w-full max-w-[460px] items-center gap-2">
                  <span className="vs-mono vs-muted text-[11px]">
                    Frame {scrubIdx + 1}/{svgPath.mappedPoints.length}
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={svgPath.mappedPoints.length - 1}
                    value={Math.min(scrubIdx, svgPath.mappedPoints.length - 1)}
                    aria-label="Scrub camera path frame"
                    className="flex-1 cursor-pointer"
                    onChange={(e) => setScrubIdx(Number(e.target.value))}
                  />
                  {activePoint?.fov !== undefined && (
                    <span className="vs-mono vs-muted text-[11px]">
                      FOV {Math.round(activePoint.fov)}°
                    </span>
                  )}
                </div>
              )}
            </div>
          ) : item.kind === 'video' && item.previewUrl ? (
            <video
              src={item.previewUrl}
              controls
              playsInline
              preload="metadata"
              data-testid="ref-preview-video"
            />
          ) : item.kind === 'audio' && item.previewUrl ? (
            <div className="flex w-full flex-col items-center gap-3 p-4">
              <IconMusic size={28} stroke={1.5} className="vs-muted" />
              <audio src={item.previewUrl} controls preload="metadata" className="w-full" />
            </div>
          ) : item.previewUrl || item.thumbUrl ? (
            <img
              src={item.previewUrl || item.thumbUrl || ''}
              alt={item.displayName}
              data-testid="ref-preview-image"
            />
          ) : (
            <div className="flex flex-col items-center gap-2 p-6 text-center">
              {item.kind === 'video' ? (
                <IconMovie size={28} stroke={1.5} className="vs-muted" />
              ) : item.kind === 'image' ? (
                <IconPhoto size={28} stroke={1.5} className="vs-muted" />
              ) : (
                <IconFile size={28} stroke={1.5} className="vs-muted" />
              )}
              <span className="vs-muted text-[12px]">
                Preview unavailable for local path reference.
              </span>
            </div>
          )}
        </div>

        <div className="flex flex-col gap-2 p-3 text-[12px]">
          {item.cameraSummary && (
            <div className="vs-ro-kv-row">
              <span className="vs-ro-kv-key">Camera path</span>
              <span className="vs-ro-kv-val vs-mono">{item.cameraSummary}</span>
            </div>
          )}
          {item.sourceFrameMapping && (
            <div className="vs-ro-kv-row">
              <span className="vs-ro-kv-key">Source frame</span>
              <span className="vs-ro-kv-val vs-mono">{item.sourceFrameMapping}</span>
            </div>
          )}
          {item.ref.sha256 && (
            <div className="vs-ro-kv-row">
              <span className="vs-ro-kv-key">SHA-256</span>
              <span className="vs-ro-kv-val vs-mono">{item.ref.sha256}</span>
            </div>
          )}
          {item.offByOneWarning && (
            <div className="vs-gen-warn-line" role="alert">
              <span className="vs-status-dot vs-status-dot-warn" aria-hidden="true" />
              <span>{item.offByOneWarning}</span>
            </div>
          )}
          <div className="vs-ro-path-row">
            <span className="vs-ro-path-text" title={item.ref.path}>
              {item.ref.path}
            </span>
            <button
              type="button"
              className="vs-btn vs-btn-ghost vs-btn-icon shrink-0"
              style={{ width: '22px', height: '22px', minWidth: '22px' }}
              aria-label="Copy reference path"
              title={copied ? 'Copied' : 'Copy path'}
              onClick={() => void handleCopyPath()}
            >
              {copied ? (
                <IconCheck size={13} stroke={1.75} />
              ) : (
                <IconCopy size={13} stroke={1.75} />
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default RefPreviewPopover;

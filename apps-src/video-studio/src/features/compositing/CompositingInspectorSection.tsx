import React, { useMemo } from 'react';
import { IconMessagePlus } from '@tabler/icons-react';
import {
  evaluateClipCompositingAt,
  parseMaskPropertyPath,
  type CompositingKeyframe,
  type LayerBlendMode,
  type LayerMask,
  type LayerMaskMode,
  type LayerMaskShape,
} from '../../shared/compositing';
import type { TimelineClip } from '../../shared/schema';
import { clamp } from '../../shared/timeline-ops';
import './compositing.css';

export interface CompositingInspectorSectionProps {
  clip: TimelineClip;
  playheadSec?: number;
  canvasWidth?: number;
  canvasHeight?: number;
  beatsPerBar?: number;
  showTitle?: boolean;
  onCommentCompositing?: (clip: TimelineClip) => void;
  onJumpToTime?: (absTimeSec: number) => void;
}

function formatPct(value: number | undefined): string {
  const n = Number(value ?? 0) * 100;
  if (!Number.isFinite(n)) return '0%';
  const rounded = Math.round(n * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

function formatDeg(value: number | undefined): string {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return '0°';
  const rounded = Math.round(n * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}°` : `${rounded.toFixed(1)}°`;
}

function formatPx(value: number | undefined): string {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return '0px';
  const rounded = Math.round(n * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}px` : `${rounded.toFixed(1)}px`;
}

function formatBlendModeLabel(mode: LayerBlendMode): string {
  switch (mode) {
    case 'screen':
      return 'Screen';
    case 'multiply':
      return 'Multiply';
    case 'overlay':
      return 'Overlay';
    case 'add':
      return 'Add';
    case 'difference':
      return 'Difference';
    case 'normal':
    default:
      return 'Normal';
  }
}

function formatMaskShapeLabel(shape: LayerMaskShape): string {
  switch (shape) {
    case 'linear_wipe':
      return 'Linear wipe';
    case 'radial_wipe':
      return 'Radial wipe';
    case 'rect':
      return 'Rectangle';
    case 'ellipse':
      return 'Ellipse';
    case 'polygon':
      return 'Polygon';
    case 'bezier':
      return 'Bezier';
    default:
      return shape;
  }
}

function formatMaskModeLabel(mode: LayerMaskMode): string {
  switch (mode) {
    case 'subtract':
      return 'Subtract';
    case 'intersect':
      return 'Intersect';
    case 'add':
    default:
      return 'Add';
  }
}

function formatEasingLabel(kf: CompositingKeyframe): string {
  switch (kf.easing) {
    case 'in':
      return 'Ease in';
    case 'out':
      return 'Ease out';
    case 'inout':
      return 'Ease in and out';
    case 'ease':
      return 'Ease';
    case 'bezier':
      return 'Custom curve';
    case 'linear':
    default:
      return 'Linear';
  }
}

function formatBeatRefLabel(beatRef: string, beatsPerBar = 4): string {
  const trimmed = beatRef.trim();
  const beatMatch = trimmed.match(/^@beat(\d+)$/i);
  if (beatMatch) {
    const n = parseInt(beatMatch[1], 10);
    const bpb = Math.max(1, Math.round(beatsPerBar || 4));
    if (Number.isFinite(n) && n >= 1) {
      const bar = Math.floor((n - 1) / bpb) + 1;
      const beat = ((n - 1) % bpb) + 1;
      return `Bar ${bar} · beat ${beat}`;
    }
  }
  const barMatch = trimmed.match(/^@bar(\d+)$/i);
  if (barMatch) {
    const bar = parseInt(barMatch[1], 10);
    if (Number.isFinite(bar) && bar >= 1) {
      return `Bar ${bar}`;
    }
  }
  return trimmed;
}

function formatPropertyLabel(property: string): string {
  switch (property) {
    case 'xf.pos.x':
      return 'Position X';
    case 'xf.pos.y':
      return 'Position Y';
    case 'xf.scale':
      return 'Scale';
    case 'xf.scale.x':
      return 'Scale X';
    case 'xf.scale.y':
      return 'Scale Y';
    case 'xf.rot':
      return 'Rotation';
    case 'xf.anchor.x':
      return 'Anchor X';
    case 'xf.anchor.y':
      return 'Anchor Y';
    case 'xf.crop.top':
      return 'Crop top';
    case 'xf.crop.right':
      return 'Crop right';
    case 'xf.crop.bottom':
      return 'Crop bottom';
    case 'xf.crop.left':
      return 'Crop left';
    case 'xf.opacity':
      return 'Opacity';
    default: {
      const parsed = parseMaskPropertyPath(property);
      if (parsed) {
        const fieldLabel = parsed.field.charAt(0).toUpperCase() + parsed.field.slice(1);
        return `Mask ${parsed.index + 1} · ${fieldLabel}`;
      }
      return property;
    }
  }
}

function formatKeyframeValue(property: string, value: number): string {
  if (
    property === 'xf.rot' ||
    property.endsWith('.angle') ||
    property.endsWith('.rotation')
  ) {
    return formatDeg(value);
  }
  if (property.endsWith('.feather') || property.endsWith('.expansion')) {
    return formatPx(value);
  }
  if (
    property.startsWith('xf.pos.') ||
    property.startsWith('xf.scale') ||
    property.startsWith('xf.anchor.') ||
    property.startsWith('xf.crop.') ||
    property === 'xf.opacity' ||
    property.endsWith('.progress') ||
    property.endsWith('.x') ||
    property.endsWith('.y') ||
    property.endsWith('.width') ||
    property.endsWith('.height')
  ) {
    return formatPct(value);
  }
  const rounded = Math.round(value * 100) / 100;
  return String(rounded);
}

function buildMaskDetails(
  mask: LayerMask,
): Array<{ key: string; val: string; isText?: boolean }> {
  const items: Array<{ key: string; val: string; isText?: boolean }> = [
    { key: 'Combine', val: formatMaskModeLabel(mask.mode), isText: true },
  ];

  if (mask.invert) {
    items.push({ key: 'Invert', val: 'Yes', isText: true });
  }

  if (mask.shape === 'linear_wipe') {
    items.push({ key: 'Angle', val: formatDeg(mask.angle ?? 45) });
    items.push({ key: 'Progress', val: formatPct(mask.progress ?? 0.5) });
  } else if (mask.shape === 'radial_wipe') {
    items.push({
      key: 'Center',
      val: `${formatPct(mask.centerX ?? 0.5)}, ${formatPct(mask.centerY ?? 0.5)}`,
    });
    items.push({ key: 'Start', val: formatDeg(mask.startAngle ?? 0) });
    items.push({ key: 'Progress', val: formatPct(mask.progress ?? 0.5) });
  } else if (mask.shape === 'rect' || mask.shape === 'ellipse') {
    items.push({
      key: 'Center',
      val: `${formatPct(mask.x ?? 0.5)}, ${formatPct(mask.y ?? 0.5)}`,
    });
    items.push({
      key: 'Size',
      val: `${formatPct(mask.width ?? 0.5)} × ${formatPct(mask.height ?? 0.5)}`,
    });
    if (Math.abs(mask.rotation ?? 0) > 1e-4) {
      items.push({ key: 'Rotation', val: formatDeg(mask.rotation) });
    }
  } else if (mask.shape === 'polygon' || mask.shape === 'bezier') {
    items.push({ key: 'Points', val: String(mask.points?.length ?? 0) });
  }

  items.push({ key: 'Feather', val: formatPx(mask.feather) });
  items.push({ key: 'Expansion', val: formatPx(mask.expansion) });
  return items;
}

/**
 * Strictly read-only Owner Compositing Inspector section.
 * Displays evaluated Transform, Masks, and grouped Keyframes at the current playhead,
 * plus a Comment CTA to request compositing edits (zero direct mutation controls).
 */
export const CompositingInspectorSection: React.FC<CompositingInspectorSectionProps> = ({
  clip,
  playheadSec,
  canvasWidth = 1920,
  canvasHeight = 1080,
  beatsPerBar = 4,
  showTitle = false,
  onCommentCompositing,
  onJumpToTime,
}) => {
  const hasPlayhead = typeof playheadSec === 'number' && Number.isFinite(playheadSec) && playheadSec >= 0;
  const isPlayheadInsideClip =
    hasPlayhead &&
    playheadSec >= clip.startSec - 1e-4 &&
    playheadSec <= clip.startSec + clip.durationSec + 1e-4;
  const localTimeSec = hasPlayhead
    ? clamp(playheadSec - clip.startSec, 0, clip.durationSec)
    : 0;

  const evaluated = useMemo(
    () =>
      evaluateClipCompositingAt(clip, localTimeSec, {
        canvasWidth,
        canvasHeight,
      }),
    [clip, localTimeSec, canvasWidth, canvasHeight],
  );

  const keyframeGroups = useMemo(() => {
    const raw = Array.isArray(clip.compositingKeyframes) ? clip.compositingKeyframes : [];
    if (raw.length === 0) return [];
    const byProp = new Map<string, CompositingKeyframe[]>();
    for (const kf of raw) {
      if (!kf || typeof kf.property !== 'string') continue;
      const list = byProp.get(kf.property) ?? [];
      list.push(kf);
      byProp.set(kf.property, list);
    }
    return Array.from(byProp.entries()).map(([property, items]) => {
      const sorted = [...items].sort((a, b) => a.timeSec - b.timeSec);
      const hasExactHit =
        isPlayheadInsideClip &&
        sorted.some((k) => Math.abs(localTimeSec - k.timeSec) <= 0.04);
      const isInterpolating =
        isPlayheadInsideClip &&
        !hasExactHit &&
        sorted.length >= 2 &&
        localTimeSec > sorted[0].timeSec &&
        localTimeSec < sorted[sorted.length - 1].timeSec;
      return {
        property,
        label: formatPropertyLabel(property),
        keyframes: sorted,
        isInterpolating,
      };
    });
  }, [clip.compositingKeyframes, isPlayheadInsideClip, localTimeSec]);

  const { transform, masks } = evaluated;
  const hasCrop =
    transform.crop.top > 1e-4 ||
    transform.crop.right > 1e-4 ||
    transform.crop.bottom > 1e-4 ||
    transform.crop.left > 1e-4;

  return (
    <div
      data-testid="inspector-compositing-section"
      data-agent-id={`compositing:${clip.id}`}
      className="vs-comp-inspector"
    >
      {/* Calm Read-Only Header + Comment CTA */}
      <div className="vs-comp-header">
        <div className="vs-comp-header-left">
          {showTitle && <span className="vs-comp-title">Compositing</span>}
          <span className="vs-comp-readonly-caption">Read-only</span>
        </div>
        {onCommentCompositing && (
          <button
            type="button"
            data-testid="compositing-comment-btn"
            className="vs-btn vs-comp-comment-btn"
            aria-label="Comment on compositing"
            onClick={() => onCommentCompositing(clip)}
          >
            <IconMessagePlus size={12} stroke={1.75} />
            <span>Comment</span>
          </button>
        )}
      </div>

      {/* Transform Summary (evaluated at playhead) */}
      <div className="vs-comp-block">
        <span className="vs-comp-sublabel">Transform</span>
        <div
          data-testid="inspector-compositing-transform"
          className="vs-comp-transform-grid"
        >
          <div className="vs-comp-kv-cell">
            <span className="vs-comp-kv-key">Position</span>
            <span
              className="vs-comp-kv-val"
              title={`${formatPct(transform.position.x)}, ${formatPct(transform.position.y)}`}
            >
              {formatPct(transform.position.x)}, {formatPct(transform.position.y)}
            </span>
          </div>
          <div className="vs-comp-kv-cell">
            <span className="vs-comp-kv-key">Scale</span>
            <span
              className="vs-comp-kv-val"
              title={`${formatPct(transform.scale.x)} × ${formatPct(transform.scale.y)}`}
            >
              {formatPct(transform.scale.x)} × {formatPct(transform.scale.y)}
            </span>
          </div>
          <div className="vs-comp-kv-cell">
            <span className="vs-comp-kv-key">Rotation</span>
            <span className="vs-comp-kv-val" title={formatDeg(transform.rotation)}>
              {formatDeg(transform.rotation)}
            </span>
          </div>
          <div className="vs-comp-kv-cell">
            <span className="vs-comp-kv-key">Anchor</span>
            <span
              className="vs-comp-kv-val"
              title={`${formatPct(transform.anchor.x)}, ${formatPct(transform.anchor.y)}`}
            >
              {formatPct(transform.anchor.x)}, {formatPct(transform.anchor.y)}
            </span>
          </div>
          {hasCrop && (
            <div className="vs-comp-kv-cell is-wide">
              <span className="vs-comp-kv-key">Crop</span>
              <span
                className="vs-comp-kv-val"
                title={`T ${formatPct(transform.crop.top)} · R ${formatPct(transform.crop.right)} · B ${formatPct(transform.crop.bottom)} · L ${formatPct(transform.crop.left)}`}
              >
                T {formatPct(transform.crop.top)} · R {formatPct(transform.crop.right)} · B{' '}
                {formatPct(transform.crop.bottom)} · L {formatPct(transform.crop.left)}
              </span>
            </div>
          )}
          <div className="vs-comp-kv-cell">
            <span className="vs-comp-kv-key">Opacity</span>
            <span className="vs-comp-kv-val" title={formatPct(transform.opacity)}>
              {formatPct(transform.opacity)}
            </span>
          </div>
          <div className="vs-comp-kv-cell">
            <span className="vs-comp-kv-key">Blend</span>
            <span
              className="vs-comp-kv-val is-text"
              title={formatBlendModeLabel(transform.blendMode)}
            >
              {formatBlendModeLabel(transform.blendMode)}
            </span>
          </div>
        </div>
      </div>

      {/* Masks List */}
      {masks.length > 0 && (
        <div className="vs-comp-block">
          <span className="vs-comp-sublabel">Masks ({masks.length})</span>
          <div data-testid="inspector-compositing-masks" className="vs-comp-mask-list">
            {masks.map((mask, idx) => {
              const details = buildMaskDetails(mask);
              return (
                <div key={mask.id} className="vs-comp-mask-card">
                  <div className="vs-comp-mask-head">
                    <span className="vs-comp-mask-name">
                      Mask {idx + 1} · {formatMaskShapeLabel(mask.shape)}
                    </span>
                  </div>
                  <div className="vs-comp-mask-meta">
                    {details.map((d) => (
                      <div key={d.key} className="vs-comp-mask-datum">
                        <span className="vs-comp-mask-datum-key">{d.key}</span>
                        <span
                          className={`vs-comp-mask-datum-val${d.isText ? ' is-text' : ''}`}
                        >
                          {d.val}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Keyframes List Grouped by Property */}
      {keyframeGroups.length > 0 && (
        <div className="vs-comp-block">
          <span className="vs-comp-sublabel">Keyframes</span>
          <div
            data-testid="inspector-compositing-keyframes"
            className="vs-comp-kf-groups"
          >
            {keyframeGroups.map((group) => (
              <div key={group.property} className="vs-comp-kf-group">
                <div className="vs-comp-kf-group-head">
                  <span className="vs-comp-kf-prop">{group.label}</span>
                  {group.isInterpolating && (
                    <span className="vs-comp-kf-interp">Interpolated</span>
                  )}
                </div>
                <div className="vs-comp-kf-rows">
                  {group.keyframes.map((kf) => {
                    const isActive =
                      isPlayheadInsideClip && Math.abs(localTimeSec - kf.timeSec) <= 0.04;
                    const absTimeSec = Number((clip.startSec + kf.timeSec).toFixed(4));
                    const rowContent = (
                      <>
                        <span className="vs-comp-kf-left">
                          <span
                            className={`vs-comp-kf-dot${isActive ? ' is-active' : ''}`}
                            aria-hidden="true"
                          />
                          <span className="vs-comp-kf-time">{kf.timeSec.toFixed(2)}s</span>
                          {kf.beatRef && (
                            <span className="vs-comp-kf-beat">
                              {formatBeatRefLabel(kf.beatRef, beatsPerBar)}
                            </span>
                          )}
                        </span>
                        <span className="vs-comp-kf-right">
                          <span className="vs-comp-kf-val">
                            {formatKeyframeValue(kf.property, kf.value)}
                          </span>
                          <span className="vs-comp-kf-ease">{formatEasingLabel(kf)}</span>
                        </span>
                      </>
                    );

                    if (onJumpToTime) {
                      return (
                        <button
                          key={kf.id}
                          type="button"
                          className={`vs-comp-kf-row is-clickable${isActive ? ' is-active' : ''}`}
                          onClick={() => onJumpToTime(absTimeSec)}
                          title={`Jump playhead to ${kf.timeSec.toFixed(2)}s`}
                        >
                          {rowContent}
                        </button>
                      );
                    }

                    return (
                      <div
                        key={kf.id}
                        className={`vs-comp-kf-row${isActive ? ' is-active' : ''}`}
                      >
                        {rowContent}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

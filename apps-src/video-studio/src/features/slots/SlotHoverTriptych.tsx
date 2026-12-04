import React from 'react';
import type { MediaAsset, ShotSlot, TimelineClip } from '../../shared/schema';
import {
  formatShotSlotStatus,
  formatSlotKeyOrdinalLabel,
  formatTriptychGateStatus,
  getFirstSlotKey,
  resolveSlotAssetThumbUrl,
} from './SlotInspectorSection';
import './slots.css';

export interface SlotHoverTriptychProps {
  projectSlug: string;
  clip: TimelineClip;
  slot: ShotSlot;
  mediaBin?: readonly MediaAsset[];
  clientX: number;
  clientY: number;
  containerRect?: { left: number; right: number; top: number; bottom: number } | null;
}

function formatTriptychTitle(shotId: string | undefined, clipName: string): string {
  const id = (shotId ?? '').trim();
  const rawName = (clipName ?? '').trim();
  if (!id) return rawName;
  if (!rawName || rawName.toLowerCase() === id.toLowerCase()) return id;
  const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`^${escapedId}(?:$|\\s|[:·\\-–—|_])`, 'i').test(rawName)) {
    return rawName;
  }
  return `${id} · ${rawName}`;
}

export const SlotHoverTriptych: React.FC<SlotHoverTriptychProps> = ({
  projectSlug,
  clip,
  slot,
  mediaBin = [],
  clientX,
  clientY,
  containerRect = null,
}) => {
  const statusInfo = formatShotSlotStatus(slot.status, clip.generation?.progress);
  const firstGuide = (slot.guidePasses ?? []).find((g) => Boolean(g?.path)) ?? null;
  const firstKey = getFirstSlotKey(slot);
  const selectedTake =
    slot.status !== 'hold' && slot.selectedTakeId
      ? (slot.takes ?? []).find((t) => t.id === slot.selectedTakeId) ?? null
      : null;

  const guideUrl = firstGuide
    ? resolveSlotAssetThumbUrl(projectSlug, firstGuide.path, mediaBin)
    : null;
  const keyUrl = firstKey
    ? resolveSlotAssetThumbUrl(projectSlug, firstKey.path, mediaBin)
    : null;
  const takeUrl = selectedTake
    ? resolveSlotAssetThumbUrl(projectSlug, selectedTake.path, mediaBin)
    : null;

  const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 900;
  const cardW = Math.min(440, Math.max(240, vw - 24));
  const cardH = 196;
  const top =
    clientY - cardH - 16 >= 12
      ? clientY - cardH - 16
      : Math.min(vh - cardH - 12, clientY + 18);

  const bounds =
    containerRect ??
    (typeof document !== 'undefined'
      ? (() => {
          const el = document.querySelector('[data-testid="timeline-stage-viewport"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return r.width > 0 ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom } : null;
        })()
      : null);

  let minLeft = Math.max(12, bounds ? bounds.left + 8 : 12);
  let maxRight = Math.min(vw - 12, bounds ? bounds.right - 8 : vw - 12);

  // Never overlap the right-hand Inspector panel when hovering right-edge shots
  if (typeof document !== 'undefined') {
    const inspectorEl = document.querySelector('aside[aria-label="Inspector"]');
    if (inspectorEl) {
      const inspRect = inspectorEl.getBoundingClientRect();
      const overlapsVertically =
        inspRect.width > 0 &&
        inspRect.height > 0 &&
        top < inspRect.bottom &&
        top + cardH > inspRect.top;
      if (overlapsVertically && inspRect.left - 12 >= cardW + 12) {
        maxRight = Math.min(maxRight, inspRect.left - 12);
      }
    }
  }

  const maxLeft = Math.max(12, maxRight - cardW);
  minLeft = Math.min(minLeft, maxLeft);
  const left = Math.max(minLeft, Math.min(maxLeft, clientX - cardW / 2));

  const titleText = formatTriptychTitle(slot.shotId, clip.name);
  const gateEntries = Object.entries(slot.gateVerdicts ?? {});

  return (
    <div
      role="tooltip"
      data-testid={`slot-hover-triptych-${clip.id}`}
      data-agent-id={`${slot.shotId}:triptych`}
      className="vs-slot-triptych"
      style={{ left: `${Math.round(left)}px`, top: `${Math.round(top)}px` }}
    >
      <div className="vs-slot-triptych-head">
        <span className="vs-slot-triptych-title" title={titleText}>
          {titleText}
        </span>
        <span className="vs-status shrink-0" style={{ fontSize: '11px' }}>
          <span className={`vs-status-dot ${statusInfo.dotClass}`} aria-hidden="true" />
          <span>{statusInfo.label}</span>
        </span>
      </div>

      <div className="vs-slot-triptych-grid">
        {/* 1. Guide pass */}
        <div className="vs-slot-triptych-panel">
          <div className="vs-slot-triptych-frame">
            {guideUrl ? (
              <img
                src={guideUrl}
                alt={`${slot.shotId} guide pass`}
                style={{ filter: 'grayscale(1)' }}
              />
            ) : (
              <span className="vs-slot-triptych-slate">No guide pass</span>
            )}
          </div>
          <span className="vs-slot-triptych-label">
            {firstGuide?.label || 'Guide'}
          </span>
        </div>

        {/* 2. First Keyframe */}
        <div className="vs-slot-triptych-panel">
          <div className="vs-slot-triptych-frame">
            {keyUrl ? (
              <img
                src={keyUrl}
                alt={`${slot.shotId} ${firstKey ? formatSlotKeyOrdinalLabel(slot, firstKey) : 'Key 1'}`}
              />
            ) : (
              <span className="vs-slot-triptych-slate">No key frame</span>
            )}
          </div>
          <span className="vs-slot-triptych-label">
            {firstKey ? formatSlotKeyOrdinalLabel(slot, firstKey) : 'Key'}
          </span>
        </div>

        {/* 3. Selected take (or slate placeholder) */}
        <div className="vs-slot-triptych-panel">
          <div className="vs-slot-triptych-frame">
            {takeUrl && selectedTake ? (
              <img src={takeUrl} alt={`${slot.shotId} selected take`} />
            ) : (
              <span className="vs-slot-triptych-slate">
                {slot.status === 'hold'
                  ? `Hold: ${slot.holdReason || 'held'}`
                  : 'Not rendered yet'}
              </span>
            )}
          </div>
          <span className="vs-slot-triptych-label">
            {selectedTake?.label || (slot.status === 'hold' ? 'Held' : 'Selected take')}
          </span>
        </div>
      </div>

      {gateEntries.length > 0 && (
        <div className="vs-slot-triptych-gates">
          {gateEntries.map(([gateName, verdict], idx) => {
            const gate = formatTriptychGateStatus(gateName, verdict);
            return (
              <React.Fragment key={gateName}>
                {idx > 0 && (
                  <span className="vs-slot-triptych-gate-sep" aria-hidden="true">
                    ·
                  </span>
                )}
                <span className="vs-slot-triptych-gate">
                  <span className={`vs-status-dot ${gate.dotClass}`} aria-hidden="true" />
                  <span>{gate.label}</span>
                </span>
              </React.Fragment>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default SlotHoverTriptych;

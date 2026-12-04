import React, { useMemo, useState } from 'react';
import {
  IconCheck,
  IconCopy,
  IconMessagePlus,
  IconPhoto,
  IconRoute,
  IconSparkles,
} from '@tabler/icons-react';
import { apiUrl } from '../../shared/api-contract';
import type {
  MediaAsset,
  ShotSlot,
  ShotSlotKey,
  ShotSlotStatus,
  TimelineClip,
} from '../../shared/schema';
import { getMediaStreamUrl, getMediaThumbUrl } from '../../state/studio-store';
import './slots.css';

const SLOT_VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|mkv)$/i;

const SLOT_REF_ROLE_LABELS: Record<string, string> = {
  original_reference: 'Original reference',
  start_frame: 'Start key',
  end_frame: 'End key',
  keyframe: 'Key frame',
  character: 'Character',
  style: 'Style',
  world: 'World',
  environment: 'World',
  lighting: 'Lighting',
  camera: 'Camera path',
  depth: 'Depth pass',
  normals: 'Normals pass',
  guide: 'Guide pass',
  mask: 'Mask',
  video: 'Video ref',
  audio: 'Audio ref',
  other: 'Reference',
};

export function formatSlotRefRoleLabel(role: string): string {
  const key = role.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (SLOT_REF_ROLE_LABELS[key]) return SLOT_REF_ROLE_LABELS[key];
  const spaced = role.trim().replace(/[_-]+/g, ' ');
  if (!spaced) return 'Reference';
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

export function formatShotSlotStatus(
  status: ShotSlotStatus,
  progressPct?: number | null,
): {
  label: string;
  dotClass: string;
  isHold: boolean;
  isSelected: boolean;
} {
  switch (status) {
    case 'planned':
    case 'guide_ok':
      return { label: 'Planned', dotClass: 'vs-status-dot-muted', isHold: false, isSelected: false };
    case 'keys_ok':
    case 'ready':
      return { label: 'Ready', dotClass: 'vs-status-dot-accent', isHold: false, isSelected: false };
    case 'rendering': {
      const pct =
        typeof progressPct === 'number' && Number.isFinite(progressPct) && progressPct > 0
          ? Math.max(0, Math.min(100, Math.round(progressPct)))
          : null;
      return {
        label: pct !== null ? `Generating ${pct}%` : 'Generating',
        dotClass: 'vs-status-dot-accent vs-status-dot-breathing',
        isHold: false,
        isSelected: false,
      };
    }
    case 'hold':
    case 'rejected':
      return {
        label: 'Hold',
        dotClass: 'vs-status-dot-warn',
        isHold: status === 'hold',
        isSelected: false,
      };
    case 'selected':
    case 'take_qa':
    case 'provisional':
      return {
        label: 'Done',
        dotClass: 'vs-status-dot-ok',
        isHold: false,
        isSelected: status === 'selected',
      };
  }
}

const SLOT_GATE_NAME_LABELS: Record<string, string> = {
  guide: 'Guide pass',
  guide_pass: 'Guide pass',
  keys: 'Keyframes',
  keyframe: 'Keyframes',
  keyframes: 'Keyframes',
  take: 'Take',
  takes: 'Takes',
  take_qa: 'Take',
  camera: 'Camera lock',
  camera_lock: 'Camera lock',
  audio: 'Audio sync',
  audio_sync: 'Audio sync',
  continuity: 'Continuity',
  identity: 'Identity',
};

export function humanizeSlotGateName(gateName: string): string {
  const key = gateName.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (SLOT_GATE_NAME_LABELS[key]) return SLOT_GATE_NAME_LABELS[key];
  const spaced = gateName.trim().replace(/[_-]+/g, ' ');
  if (!spaced) return 'Check';
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

export function formatTriptychGateStatus(
  gateName: string,
  verdict: string,
): { label: string; dotClass: string } {
  const name = humanizeSlotGateName(gateName);
  const lower = verdict.trim().toLowerCase();
  if (
    lower === 'pass' ||
    lower === 'passed' ||
    lower === 'ok' ||
    lower === 'approved' ||
    lower === 'yes' ||
    lower === 'ready'
  ) {
    return { label: `${name} ready`, dotClass: 'vs-status-dot-muted' };
  }
  if (lower === 'missing' || lower === 'none' || lower === 'absent') {
    return { label: `${name} missing`, dotClass: 'vs-status-dot-warn' };
  }
  if (lower === 'fail' || lower === 'failed' || lower === 'reject' || lower === 'rejected') {
    const normalizedKey = gateName.trim().toLowerCase().replace(/[\s-]+/g, '_');
    const isAssetGate =
      normalizedKey === 'keys' ||
      normalizedKey === 'keyframe' ||
      normalizedKey === 'keyframes' ||
      normalizedKey === 'guide' ||
      normalizedKey === 'guide_pass';
    return {
      label: `${name} ${isAssetGate ? 'missing' : 'failed'}`,
      dotClass: 'vs-status-dot-err',
    };
  }
  if (lower === 'hold') {
    return { label: `${name} on hold`, dotClass: 'vs-status-dot-warn' };
  }
  if (lower === 'warn' || lower === 'warning' || lower === 'review' || lower === 'provisional') {
    return { label: `${name} needs review`, dotClass: 'vs-status-dot-warn' };
  }
  if (lower === 'pending' || lower === 'todo' || lower === 'queued' || lower === 'unreviewed') {
    return { label: `${name} pending`, dotClass: 'vs-status-dot-muted' };
  }
  return { label: `${name} ${lower || 'pending'}`, dotClass: 'vs-status-dot-muted' };
}

export function normalizeGateVerdictLabel(verdict: string): string {
  const trimmed = verdict.trim();
  if (!trimmed) return 'Pending';
  const lower = trimmed.toLowerCase();
  if (lower === 'pass' || lower === 'passed' || lower === 'ok') return 'Pass';
  if (lower === 'fail' || lower === 'failed') return 'Fail';
  if (lower === 'pending' || lower === 'todo' || lower === 'queued' || lower === 'unreviewed') {
    return 'Pending';
  }
  if (lower === 'warn' || lower === 'warning') return 'Warn';
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1).toLowerCase();
}

function formatClockSec(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? Math.floor(sec) : 0);
  const mins = Math.floor(safe / 60);
  const rem = safe % 60;
  return `${mins}:${String(rem).padStart(2, '0')}`;
}

export function formatSlotKeyOrdinalLabel(
  slot: ShotSlot,
  key: ShotSlotKey,
  fps = 30,
): string {
  const idx = Array.isArray(slot.keys) ? slot.keys.indexOf(key) : -1;
  const ordinal = idx >= 0 ? idx + 1 : 1;
  const safeFps = fps > 0 ? fps : 30;
  const sec = Math.max(0, key.sourceGuideFrame / safeFps);
  return `Key ${ordinal} · ${formatClockSec(sec)}`;
}

export function formatGateVerdictChip(verdict: string): {
  symbol: string;
  tone: 'ok' | 'err' | 'warn' | 'muted';
} {
  const lower = verdict.trim().toLowerCase();
  if (lower === 'pass' || lower === 'passed' || lower === 'ok' || lower === 'approved' || lower === 'yes') {
    return { symbol: '✓', tone: 'ok' };
  }
  if (lower === 'fail' || lower === 'failed' || lower === 'reject' || lower === 'rejected' || lower === 'hold') {
    return { symbol: '×', tone: 'err' };
  }
  if (lower === 'warn' || lower === 'warning' || lower === 'review' || lower === 'provisional') {
    return { symbol: '·', tone: 'warn' };
  }
  return { symbol: '·', tone: 'muted' };
}

export function getFirstSlotKey(slot: ShotSlot): ShotSlotKey | null {
  if (!Array.isArray(slot.keys) || slot.keys.length === 0) return null;
  return (
    slot.keys.find((k) => k.id === 'kf-f000' || k.frameIndex === 0) ??
    slot.keys[0] ??
    null
  );
}

export function resolveSlotAssetThumbUrl(
  projectSlug: string,
  relOrAbsPath: string | null | undefined,
  mediaBin: readonly MediaAsset[] = [],
): string | null {
  if (!relOrAbsPath || typeof relOrAbsPath !== 'string') return null;
  const trimmed = relOrAbsPath.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('data:image/') || trimmed.startsWith('./api/')) {
    return trimmed;
  }
  const normalized = trimmed.replace(/\\/g, '/');
  const matched = mediaBin.find(
    (a) =>
      a.id === trimmed ||
      a.relPath.replace(/\\/g, '/') === normalized ||
      a.relPath.replace(/\\/g, '/').endsWith(`/${normalized}`),
  );
  if (matched) {
    return getMediaThumbUrl(projectSlug, matched) ?? getMediaStreamUrl(projectSlug, matched);
  }
  return apiUrl(
    `projects/${encodeURIComponent(projectSlug)}/library/thumb?path=${encodeURIComponent(trimmed)}`,
  );
}

export function resolveSlotAssetPlaybackUrl(
  projectSlug: string,
  relOrAbsPath: string | null | undefined,
  mediaBin: readonly MediaAsset[] = [],
): { url: string; isVideo: boolean } | null {
  if (!relOrAbsPath || typeof relOrAbsPath !== 'string') return null;
  const trimmed = relOrAbsPath.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('data:image/')) {
    return { url: trimmed, isVideo: false };
  }
  const normalized = trimmed.replace(/\\/g, '/');
  const matched = mediaBin.find(
    (a) =>
      a.id === trimmed ||
      a.relPath.replace(/\\/g, '/') === normalized ||
      a.relPath.replace(/\\/g, '/').endsWith(`/${normalized}`),
  );
  if (matched) {
    const isVideo =
      matched.kind === 'video' ||
      Boolean(matched.mimeType?.startsWith('video/')) ||
      SLOT_VIDEO_EXT_RE.test(matched.relPath);
    return { url: getMediaStreamUrl(projectSlug, matched), isVideo };
  }
  if (trimmed.startsWith('./api/')) {
    return { url: trimmed, isVideo: SLOT_VIDEO_EXT_RE.test(trimmed) };
  }
  // Contained library/thumb serves image directly or JPEG poster for video paths
  return {
    url: apiUrl(
      `projects/${encodeURIComponent(projectSlug)}/library/thumb?path=${encodeURIComponent(trimmed)}`,
    ),
    isVideo: false,
  };
}

function formatRangeSec(startSec: number, durationSec: number): string {
  return `${formatClockSec(startSec)}–${formatClockSec(startSec + durationSec)}`;
}

export interface SlotInspectorSectionProps {
  projectSlug: string;
  clip: TimelineClip;
  slot: ShotSlot;
  fps?: number;
  mediaBin?: readonly MediaAsset[];
  engineLabel?: string | null;
  recipeLabel?: string | null;
  onCommentSlot?: (clip: TimelineClip, shotId: string, anchor?: { x: number; y: number } | null) => void;
  onAskToHold: (clip: TimelineClip, shotId: string, anchor?: { x: number; y: number } | null) => void;
  onAskToReleaseHold?: (clip: TimelineClip, shotId: string, anchor?: { x: number; y: number } | null) => void;
  onAskToGenerate?: (clipId: string) => void;
  onAskToUseTake?: (clipId: string, takeId: string, takeLabel: string) => void;
  onSelectTake?: (clipId: string, takeId: string) => Promise<boolean>;
  onCompareTakes?: (clipId: string) => void;
}

interface GalleryRefItem {
  id: string;
  roleLabel: string;
  caption?: string;
  thumbUrl: string | null;
  isGrey?: boolean;
  isCamera?: boolean;
  pinned?: boolean;
}

function extractCameraSummary(clip: TimelineClip, slot: ShotSlot): string | null {
  // 1. Check clip.refs camera path metadata
  const clipCamRef = (clip.refs ?? []).find((r) => r.role === 'camera');
  if (clipCamRef) {
    const parts: string[] = [];
    if (clipCamRef.label) parts.push(clipCamRef.label);
    if (clipCamRef.cameraMeta?.frameCount) {
      parts.push(`${clipCamRef.cameraMeta.frameCount}f`);
    }
    if (
      clipCamRef.cameraMeta?.fovMin !== undefined &&
      clipCamRef.cameraMeta?.fovMax !== undefined
    ) {
      parts.push(
        clipCamRef.cameraMeta.fovMin === clipCamRef.cameraMeta.fovMax
          ? `${clipCamRef.cameraMeta.fovMin}° FOV`
          : `${clipCamRef.cameraMeta.fovMin}–${clipCamRef.cameraMeta.fovMax}° FOV`,
      );
    }
    if (parts.length > 0) return parts.join(' · ');
    return clipCamRef.path.split(/[\\/]/).pop() || 'Camera path';
  }
  // 2. Check slot.refs for camera role
  const slotCamRef = (slot.refs ?? []).find((r) => r.role.toLowerCase().includes('camera'));
  if (slotCamRef) {
    return slotCamRef.label || slotCamRef.path.split(/[\\/]/).pop() || 'Camera path';
  }
  // 3. Check slot.extraFields for camera / cameraMove / cameraPath
  const extra = slot.extraFields ?? {};
  for (const key of ['cameraMove', 'camera_move', 'cameraPath', 'camera_path', 'camera']) {
    const val = extra[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

export const SlotInspectorSection: React.FC<SlotInspectorSectionProps> = ({
  projectSlug,
  clip,
  slot,
  fps = 30,
  mediaBin = [],
  engineLabel = null,
  recipeLabel = null,
  onCommentSlot,
  onAskToHold,
  onAskToReleaseHold,
  onAskToGenerate,
  onAskToUseTake,
}) => {
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  React.useEffect(() => {
    setPromptExpanded(false);
    setCopiedPrompt(false);
  }, [clip.id]);

  const statusInfo = formatShotSlotStatus(slot.status, clip.generation?.progress);
  const gateEntries = useMemo(
    () => Object.entries(slot.gateVerdicts ?? {}),
    [slot.gateVerdicts],
  );
  const isHeld = slot.status === 'hold';

  const selectedTake = useMemo(
    () =>
      !isHeld && slot.selectedTakeId
        ? (slot.takes ?? []).find((t) => t.id === slot.selectedTakeId) ?? null
        : null,
    [isHeld, slot.selectedTakeId, slot.takes],
  );

  // Ordered Render-Content Refs Gallery: Keys -> Guide passes -> Slot refs (Original / Character / Style / World) -> Clip refs
  const galleryItems = useMemo<GalleryRefItem[]>(() => {
    const items: GalleryRefItem[] = [];
    const seenPaths = new Set<string>();
    const addPath = (p?: string | null) => {
      if (!p) return true;
      const norm = p.replace(/\\/g, '/').toLowerCase();
      if (seenPaths.has(norm)) return false;
      seenPaths.add(norm);
      return true;
    };

    // 1. Keys in ordinal order (Key 1 · 0:07, Key 2 · ...)
    for (const key of slot.keys ?? []) {
      if (!addPath(key.path)) continue;
      items.push({
        id: `key:${key.id}`,
        roleLabel: formatSlotKeyOrdinalLabel(slot, key, fps),
        caption: key.label && key.label !== key.id ? key.label : undefined,
        thumbUrl: resolveSlotAssetThumbUrl(projectSlug, key.path, mediaBin),
      });
    }

    // 2. Slot refs ordered: original_reference, start/end keys, character, style, world, others
    const rolePriority = (role: string): number => {
      const r = role.toLowerCase();
      if (r === 'original_reference') return 10;
      if (r === 'start_frame' || r === 'end_frame' || r === 'keyframe') return 20;
      if (r === 'character') return 30;
      if (r === 'style') return 40;
      if (r === 'world' || r === 'environment') return 50;
      if (r === 'camera') return 80;
      return 60;
    };
    const orderedSlotRefs = [...(slot.refs ?? [])].sort(
      (a, b) => rolePriority(a.role) - rolePriority(b.role),
    );
    for (let idx = 0; idx < orderedSlotRefs.length; idx += 1) {
      const ref = orderedSlotRefs[idx];
      if (!addPath(ref.path)) continue;
      const isCamera = ref.role.toLowerCase().includes('camera');
      items.push({
        id: `sref:${ref.role}:${idx}`,
        roleLabel: formatSlotRefRoleLabel(ref.role),
        caption: ref.label,
        thumbUrl: isCamera ? null : resolveSlotAssetThumbUrl(projectSlug, ref.path, mediaBin),
        isCamera,
        pinned: ref.pinned,
      });
    }

    // 3. Any additional clip.refs not already included
    for (const ref of clip.refs ?? []) {
      if (!addPath(ref.path)) continue;
      const isCamera = ref.role === 'camera';
      items.push({
        id: `cref:${ref.id}`,
        roleLabel: formatSlotRefRoleLabel(ref.role),
        caption: ref.label || ref.path.split(/[\\/]/).pop(),
        thumbUrl: isCamera
          ? null
          : resolveSlotAssetThumbUrl(projectSlug, ref.thumbPath || ref.path, mediaBin),
        isCamera,
        pinned: ref.pinned,
      });
    }

    // 4. Guide passes
    for (let idx = 0; idx < (slot.guidePasses ?? []).length; idx += 1) {
      const gp = slot.guidePasses[idx];
      if (!gp?.path || !addPath(gp.path)) continue;
      items.push({
        id: `guide:${gp.kind}:${idx}`,
        roleLabel: gp.label || `Guide (${gp.kind})`,
        thumbUrl: resolveSlotAssetThumbUrl(projectSlug, gp.path, mediaBin),
        isGrey: true,
      });
    }

    return items;
  }, [slot, clip.refs, projectSlug, mediaBin, fps]);

  // Engine · Recipe (strictly real metadata, zero "Engine: Engine" fallback)
  const resolvedEngine = useMemo(() => {
    const raw =
      engineLabel ||
      slot.recipe?.engineId ||
      selectedTake?.engineId ||
      clip.generation?.engineId ||
      clip.generation?.generator ||
      clip.generation?.model ||
      null;
    const trimmed = raw?.trim() || null;
    if (!trimmed || trimmed.toLowerCase() === 'engine') return null;
    return trimmed;
  }, [engineLabel, slot.recipe?.engineId, selectedTake?.engineId, clip.generation]);

  const resolvedRecipe = useMemo(() => {
    const raw =
      recipeLabel ||
      slot.recipe?.recipeId ||
      selectedTake?.recipeId ||
      (typeof clip.generation?.recipe === 'string' ? clip.generation.recipe : null) ||
      clip.generation?.workflow ||
      null;
    return raw?.trim() || null;
  }, [recipeLabel, slot.recipe?.recipeId, selectedTake?.recipeId, clip.generation]);

  const engineRecipeLine = [resolvedEngine, resolvedRecipe].filter(Boolean).join(' · ') || null;

  // Seeds from recipe, takes, and generation
  const seedsList = useMemo(() => {
    const set = new Set<number>();
    for (const s of slot.recipe?.seeds ?? []) {
      if (typeof s === 'number' && Number.isFinite(s)) set.add(s);
    }
    if (typeof selectedTake?.seed === 'number') set.add(selectedTake.seed);
    if (typeof clip.generation?.seed === 'number') set.add(clip.generation.seed);
    for (const t of slot.takes ?? []) {
      if (typeof t.seed === 'number') set.add(t.seed);
    }
    return Array.from(set);
  }, [slot.recipe?.seeds, selectedTake?.seed, clip.generation?.seed, slot.takes]);

  const cameraSummary = useMemo(() => extractCameraSummary(clip, slot), [clip, slot]);

  const handleCopyPrompt = () => {
    if (!slot.prompt) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(slot.prompt).catch(() => {});
    }
    setCopiedPrompt(true);
    setTimeout(() => setCopiedPrompt(false), 1500);
  };

  const isLongPrompt = slot.prompt.length > 180 || slot.prompt.split('\n').length > 4;
  const trimmedHoldReason = (slot.holdReason ?? '').trim();
  const trimmedOwnerNote = (slot.ownerNote ?? '').trim();
  const showOwnerNote =
    Boolean(trimmedOwnerNote) &&
    !(
      isHeld &&
      trimmedHoldReason.length > 0 &&
      trimmedOwnerNote.toLowerCase() === trimmedHoldReason.toLowerCase()
    );

  const isReadyToGenerate = slot.status === 'ready' || slot.status === 'keys_ok';
  const canAskToGenerate =
    slot.status === 'planned' ||
    slot.status === 'guide_ok' ||
    slot.status === 'ready' ||
    slot.status === 'keys_ok';

  return (
    <div
      data-testid="inspector-slot-section"
      data-agent-id={`shot:${slot.shotId}`}
      className="flex flex-col gap-3"
    >
      {/* Ready to generate note */}
      {isReadyToGenerate && (
        <div
          className="vs-slot-owner-note-line"
          data-testid="slot-ready-note"
          role="status"
        >
          Ready to generate. It starts when a render node is free.
        </div>
      )}
      {/* Active Hold status: ONE calm inline line (amber dot + plain text, zero red border/fill) */}
      {isHeld && (
        <div
          className="vs-slot-hold-line"
          data-testid="slot-hold-banner"
          role="status"
        >
          <span className="vs-status-dot vs-status-dot-warn" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            Hold: {slot.holdReason || 'Held by owner'}
          </span>
        </div>
      )}

      {/* Calm 1-line Owner Note (strictly read-only; suppressed when identical to active holdReason) */}
      {showOwnerNote && (
        <div className="vs-slot-owner-note-line" data-testid="slot-owner-note-display">
          <span className="vs-muted">Note:</span>{' '}
          <span>{slot.ownerNote}</span>
        </div>
      )}

      {/* Large Ordered Refs & Keys Gallery (Render Content Star) */}
      {galleryItems.length > 0 && (
        <div className="flex flex-col gap-1.5" data-testid="slot-refs-gallery">
          <span className="vs-field-label">
            Render references ({galleryItems.length})
          </span>
          <div
            className={`vs-slot-gallery${galleryItems.length === 1 ? ' is-single' : ''}`}
          >
            {galleryItems.map((item, idx) => {
              const isHero = idx === 0 && (galleryItems.length === 1 || galleryItems.length % 2 === 1);
              return (
                <figure
                  key={item.id}
                  className={`vs-slot-gallery-card${isHero ? ' is-hero' : ''}`}
                  data-testid={idx === 0 ? 'slot-first-key-card' : `slot-gallery-item-${idx}`}
                >
                  <div className="vs-slot-gallery-frame">
                    {item.thumbUrl ? (
                      <img
                        src={item.thumbUrl}
                        alt={`${slot.shotId} ${item.roleLabel}`}
                        style={item.isGrey ? { filter: 'grayscale(1)' } : undefined}
                      />
                    ) : item.isCamera ? (
                      <span className="vs-slot-gallery-placeholder">
                        <IconRoute size={18} stroke={1.6} aria-hidden="true" />
                      </span>
                    ) : (
                      <span className="vs-slot-gallery-placeholder">
                        <IconPhoto size={18} stroke={1.6} aria-hidden="true" />
                      </span>
                    )}
                  </div>
                  <figcaption className="vs-slot-gallery-meta">
                    <span
                      className="vs-slot-gallery-role"
                      data-testid={idx === 0 ? 'slot-first-key-label' : undefined}
                      title={item.roleLabel}
                    >
                      {item.pinned ? `${item.roleLabel} · pinned` : item.roleLabel}
                    </span>
                    {item.caption && (
                      <span className="vs-slot-gallery-caption" title={item.caption}>
                        {item.caption}
                      </span>
                    )}
                  </figcaption>
                </figure>
              );
            })}
          </div>
        </div>
      )}

      {/* Prompt (Render Content) */}
      {slot.prompt && (
        <div className="flex flex-col gap-1" data-testid="slot-prompt-block">
          <div className="flex items-center justify-between gap-2">
            <span className="vs-field-label">Prompt</span>
            <button
              type="button"
              className="vs-btn vs-btn-ghost vs-btn-icon"
              style={{ width: '22px', height: '22px', minWidth: '22px' }}
              aria-label="Copy prompt"
              title={copiedPrompt ? 'Copied' : 'Copy prompt'}
              onClick={handleCopyPrompt}
            >
              {copiedPrompt ? (
                <IconCheck size={12} stroke={1.75} />
              ) : (
                <IconCopy size={12} stroke={1.75} />
              )}
            </button>
          </div>
          <p
            className={`vs-slot-prompt-text m-0${promptExpanded ? '' : ' is-clamped'}`}
          >
            {slot.prompt}
          </p>
          {isLongPrompt && (
            <button
              type="button"
              className="vs-btn vs-btn-ghost self-start px-1 text-[11px]"
              style={{ height: '20px' }}
              onClick={() => setPromptExpanded((v) => !v)}
            >
              {promptExpanded ? 'Show less' : 'Show all'}
            </button>
          )}
        </div>
      )}

      {slot.dialogue && (
        <div className="flex flex-col gap-1">
          <span className="vs-field-label">Dialogue</span>
          <p className="m-0 text-[12px] leading-snug" style={{ color: 'var(--vs-fg)' }}>
            {slot.dialogue}
          </p>
        </div>
      )}

      {/* Read-only Shot Slot Fields & Render Specs */}
      <div
        className="vs-ro-kv-list pt-2"
        style={{ borderTop: '1px solid var(--vs-border-subtle)' }}
      >
        <div className="vs-ro-kv-row">
          <span className="vs-ro-kv-key">Shot ID</span>
          <span className="vs-ro-kv-val vs-mono" data-testid="slot-shot-id">
            {slot.shotId}
          </span>
        </div>
        {slot.act && (
          <div className="vs-ro-kv-row">
            <span className="vs-ro-kv-key">Act</span>
            <span className="vs-ro-kv-val">{slot.act}</span>
          </div>
        )}
        <div className="vs-ro-kv-row">
          <span className="vs-ro-kv-key">Status</span>
          <span className="vs-status" data-testid="slot-status-indicator">
            <span className={`vs-status-dot ${statusInfo.dotClass}`} aria-hidden="true" />
            <span>{statusInfo.label}</span>
          </span>
        </div>
        {engineRecipeLine && (
          <div className="vs-ro-kv-row" data-testid="slot-engine-recipe">
            <span className="vs-ro-kv-key">
              {resolvedEngine && resolvedRecipe ? 'Engine / recipe' : resolvedEngine ? 'Engine' : 'Recipe'}
            </span>
            <span className="vs-ro-kv-val" title={engineRecipeLine}>
              {engineRecipeLine}
            </span>
          </div>
        )}
        {seedsList.length > 0 && (
          <div className="vs-ro-kv-row" data-testid="slot-seeds">
            <span className="vs-ro-kv-key">{seedsList.length === 1 ? 'Seed' : 'Seeds'}</span>
            <span className="vs-ro-kv-val vs-mono">{seedsList.join(', ')}</span>
          </div>
        )}
        {cameraSummary && (
          <div className="vs-ro-kv-row" data-testid="slot-camera-move">
            <span className="vs-ro-kv-key">Camera</span>
            <span className="vs-ro-kv-val" title={cameraSummary}>
              {cameraSummary}
            </span>
          </div>
        )}
        <div className="vs-ro-kv-row">
          <span className="vs-ro-kv-key">Generation length</span>
          <span className="vs-ro-kv-val vs-mono">{slot.gridFrames} frames</span>
        </div>
        <div className="vs-ro-kv-row">
          <span className="vs-ro-kv-key">Source frames</span>
          <span className="vs-ro-kv-val vs-mono">
            f{String(slot.srcInFrame).padStart(3, '0')}–f{String(slot.srcOutFrame).padStart(3, '0')}
          </span>
        </div>
        <div className="vs-ro-kv-row">
          <span className="vs-ro-kv-key">Timeline range</span>
          <span className="vs-ro-kv-val vs-mono">
            {formatRangeSec(clip.startSec, clip.durationSec)}
          </span>
        </div>
        <div className="vs-ro-kv-row">
          <span className="vs-ro-kv-key">Speed</span>
          <span className="vs-ro-kv-val vs-mono">1.0× (locked)</span>
        </div>
        {(slot.beatSec !== undefined || slot.beatBar !== undefined) && (
          <div className="vs-ro-kv-row">
            <span className="vs-ro-kv-key">Beat</span>
            <span className="vs-ro-kv-val vs-mono">
              {slot.beatBar !== undefined
                ? `Bar ${slot.beatBar} · beat 1`
                : formatClockSec(slot.beatSec ?? 0)}
            </span>
          </div>
        )}
      </div>

      {/* Dynamic Gate Verdicts (zero hardcoded gate names, normalized Pass / Fail / Pending case) */}
      {gateEntries.length > 0 && (
        <div
          className="flex flex-col gap-1.5 pt-2"
          style={{ borderTop: '1px solid var(--vs-border-subtle)' }}
          data-testid="slot-gate-verdicts"
        >
          <span className="vs-field-label">Gate verdicts</span>
          <div className="vs-ro-kv-list">
            {gateEntries.map(([gateName, verdict]) => {
              const chip = formatGateVerdictChip(verdict);
              const dotClass =
                chip.tone === 'ok'
                  ? 'vs-status-dot-ok'
                  : chip.tone === 'err'
                    ? 'vs-status-dot-err'
                    : chip.tone === 'warn'
                      ? 'vs-status-dot-warn'
                      : 'vs-status-dot-muted';
              return (
                <div key={gateName} className="vs-ro-kv-row">
                  <span className="vs-ro-kv-key">{humanizeSlotGateName(gateName)}</span>
                  <span className="vs-status">
                    <span className={`vs-status-dot ${dotClass}`} aria-hidden="true" />
                    <span>{normalizeGateVerdictLabel(verdict)}</span>
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Append-only Takes List (sole Compare button lives in Inspector header; choosing takes routes through Ask) */}
      <div
        className="flex flex-col gap-1.5 pt-2"
        style={{ borderTop: '1px solid var(--vs-border-subtle)' }}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="vs-field-label">
            Takes ({slot.takes.length})
          </span>
        </div>

        {slot.takes.length === 0 ? (
          <span className="vs-muted text-[11px]">No takes rendered yet.</span>
        ) : (
          <div className="vs-slot-take-list">
            {slot.takes.map((take, idx) => {
              const isSelectedTake = !isHeld && slot.selectedTakeId === take.id;
              const takeLabel = take.label || `Take ${idx + 1}`;
              return (
                <div
                  key={take.id}
                  data-testid={`slot-take-row-${take.id}`}
                  data-agent-id={`take:${take.id}`}
                  className={`vs-slot-take-row${isSelectedTake ? ' is-selected' : ''}`}
                >
                  <div className="flex min-w-0 flex-col">
                    <span className="truncate text-[12px] font-medium">
                      {takeLabel}
                    </span>
                    <span className="vs-muted vs-mono truncate text-[11px]">
                      {[
                        take.engineId,
                        take.seed !== undefined ? `seed ${take.seed}` : null,
                      ]
                        .filter(Boolean)
                        .join(' · ') || take.id}
                    </span>
                  </div>
                  {isSelectedTake ? (
                    <span className="vs-status shrink-0" data-testid={`slot-take-active-${take.id}`}>
                      <span className="vs-status-dot vs-status-dot-ok" aria-hidden="true" />
                      <span>Active</span>
                    </span>
                  ) : onAskToUseTake ? (
                    <button
                      type="button"
                      className="vs-btn shrink-0"
                      style={{ height: '24px', padding: '0 8px', fontSize: '11px' }}
                      disabled={isHeld}
                      onClick={() => onAskToUseTake(clip.id, take.id, takeLabel)}
                    >
                      <span>Ask to use</span>
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Read-Only Owner Actions: Ask, Ask to generate & Ask to hold (NEVER mutates slot status directly) */}
      <div
        className="flex flex-wrap items-center gap-2 pt-2"
        style={{ borderTop: '1px solid var(--vs-border-subtle)' }}
      >
        {canAskToGenerate && onAskToGenerate && (
          <button
            type="button"
            className="vs-btn"
            data-testid="slot-ask-generate-btn"
            onClick={() => onAskToGenerate(clip.id)}
          >
            <IconSparkles size={13} stroke={1.75} />
            <span>Ask to generate</span>
          </button>
        )}

        {onCommentSlot && (
          <button
            type="button"
            className="vs-btn"
            data-testid="slot-comment-btn"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              onCommentSlot(clip, slot.shotId, { x: r.left, y: r.top });
            }}
          >
            <IconMessagePlus size={13} stroke={1.75} />
            <span>Ask</span>
          </button>
        )}

        {isHeld ? (
          <button
            type="button"
            className="vs-btn"
            data-testid="slot-release-hold-btn"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              const anchor = { x: r.left, y: r.top };
              if (onAskToReleaseHold) {
                onAskToReleaseHold(clip, slot.shotId, anchor);
              } else {
                onAskToHold(clip, slot.shotId, anchor);
              }
            }}
          >
            <span>Ask to release hold</span>
          </button>
        ) : (
          <button
            type="button"
            className="vs-btn"
            data-testid="slot-hold-btn"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              onAskToHold(clip, slot.shotId, { x: r.left, y: r.top });
            }}
          >
            <span>Ask to hold</span>
          </button>
        )}
      </div>
    </div>
  );
};

export default SlotInspectorSection;

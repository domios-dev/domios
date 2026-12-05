import React, { useState } from 'react';
import { IconChevronDown, IconChevronRight } from '@tabler/icons-react';
import { formatLinkedAppName } from '../bridge/domios-bridge';


import '../features/generation/generation.css';
import { type LibraryItemKind } from '../features/library/LibraryView';

import {
  type BlendAlign,
  type BlendMode,
  type ChangeLogEntry,
  type ClipStatus,
  type Generation,
  type KeyframeEasing,
  type MediaAsset,
  type ProjectState,
  type RenderNodeConfig,
  type SourceTransport,
  type TimelineClip,
} from '../shared/schema';


export interface InspectorPanelProps {
  onClose?: () => void;
}

export const KIND_DISPLAY: Record<LibraryItemKind, string> = {
  image: 'Image',
  video: 'Video',
  audio: 'Audio',
  scene: 'Scene',
  generated: 'Generated',
  reference: 'Reference',
  render: 'Render',
};

export function formatFileSize(bytes?: number): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatRelativeTime(iso?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(
    new Date(ts),
  );
}

export function formatDisplayLibraryPath(
  relPath: string | null | undefined,
  absPath: string | null | undefined,
  libraries: ReadonlyArray<{ name: string; root: string }> = [],
): string | null {
  const cleanRel = (relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const cleanAbs = (absPath || '').replace(/\\/g, '/');

  for (const lib of libraries) {
    const libRoot = (lib.root || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (libRoot && cleanAbs.toLowerCase().startsWith(`${libRoot.toLowerCase()}/`)) {
      const sub = cleanAbs.slice(libRoot.length + 1);
      return `${lib.name || 'Library'}/${sub}`;
    }
  }

  if (cleanRel) {
    return `Project library/${cleanRel}`;
  }
  if (cleanAbs) {
    const tail = cleanAbs.split('/').slice(-2).join('/');
    return `Project library/${tail}`;
  }
  return null;
}

export function formatChangeEntryPlainEnglish(
  entry: ChangeLogEntry,
  project: ProjectState | null,
  actorLabel: string,
): string {
  const clipById = new Map((project?.timeline.clips ?? []).map((c) => [c.id, c]));
  const resolveClipName = (id?: string | null): string | null => {
    if (!id) return null;
    const found = clipById.get(id);
    return found?.name || null;
  };
  const firstClipName =
    entry.changedClipIds.length > 0 ? resolveClipName(entry.changedClipIds[0]) : null;

  // Inspect structured ops if present for clearest plain English
  const ops = Array.isArray(entry.ops) ? entry.ops : [];
  if (ops.length === 1 && ops[0] && typeof ops[0] === 'object') {
    const op = ops[0] as Record<string, unknown>;
    const opName = typeof op.op === 'string' ? op.op : '';
    const targetName =
      (typeof op.name === 'string' && op.name) ||
      resolveClipName(typeof op.clipId === 'string' ? op.clipId : null) ||
      firstClipName;

    switch (opName) {
      case 'set_transition': {
        const trans = (op.transition && typeof op.transition === 'object'
          ? (op.transition as Record<string, unknown>)
          : null);
        const type = trans && typeof trans.type === 'string' ? trans.type : 'cut';
        const dur = trans && typeof trans.durationSec === 'number' ? trans.durationSec : 0;
        const typeLabel =
          type === 'crossfade'
            ? 'Crossfade'
            : type === 'fade_black'
              ? 'Fade to black'
              : type === 'slide'
                ? 'Slide'
                : type === 'wipe'
                  ? 'Wipe'
                  : 'Cut';
        if (type === 'cut' || dur <= 0) {
          return targetName ? `Cleared transition on ${targetName}` : 'Cleared transition';
        }
        return targetName
          ? `${typeLabel} ${dur.toFixed(1)}s on ${targetName}`
          : `${typeLabel} ${dur.toFixed(1)}s`;
      }
      case 'add_clip':
        return targetName ? `Added clip ${targetName}` : 'Added a clip to the timeline';
      case 'remove_clip':
        return targetName ? `Removed clip ${targetName}` : 'Removed a clip from the timeline';
      case 'move_clip':
        return targetName ? `Moved ${targetName}` : 'Moved a clip on the timeline';
      case 'trim_clip':
        return targetName ? `Trimmed ${targetName}` : 'Trimmed a clip';
      case 'split_clip':
        return targetName ? `Split ${targetName}` : 'Split a clip';
      case 'set_volume':
        return targetName ? `Adjusted audio level on ${targetName}` : 'Adjusted audio level';
      case 'set_duck':
        return targetName ? `Updated audio ducking on ${targetName}` : 'Updated audio ducking';
      case 'set_pip':
        return targetName ? `Updated picture-in-picture on ${targetName}` : 'Updated picture-in-picture';
      case 'set_reveal':
        return op.reveal ? 'Updated diagonal reveal' : 'Cleared diagonal reveal';
      case 'set_drop':
        return 'Updated music drop marker';
      case 'set_blend_region':
        return 'Updated cross-track blend';
      case 'set_blend_mode':
        return targetName ? `Changed blend mode on ${targetName}` : 'Changed blend mode';
      case 'set_active_take':
        return targetName ? `Switched active take on ${targetName}` : 'Switched active take';
      case 'set_music_lock':
        return 'Updated music lock';
      case 'set_overlay_param': {
        const key = typeof op.key === 'string' ? op.key : 'parameter';
        const cid = typeof op.clipId === 'string' ? op.clipId : null;
        const clip = cid ? clipById.get(cid) : null;
        const paramDef = clip?.overlay?.manifest.params.find((p) => p.key === key);
        const paramLabel = paramDef?.label || key;
        const unit = paramDef?.unit || '';
        const valStr =
          typeof op.value === 'boolean'
            ? op.value
              ? 'Yes'
              : 'No'
            : typeof op.value === 'object' && op.value !== null
              ? JSON.stringify(op.value)
              : `${String(op.value ?? '')}${unit}`;
        return targetName
          ? `Set ${paramLabel} to ${valStr} on ${targetName}`
          : `Set ${paramLabel} to ${valStr}`;
      }
      case 'set_effect_param': {
        const key = typeof op.key === 'string' ? op.key : 'parameter';
        const eid = typeof op.effectId === 'string' ? op.effectId : null;
        const region = eid
          ? (project?.timeline.effectRegions ?? []).find((r) => r.id === eid)
          : null;
        const paramDef = region?.declaredParams?.find((p) => p.key === key);
        const paramLabel = paramDef?.label || key;
        const unit = paramDef?.unit || '';
        const valStr =
          typeof op.value === 'boolean'
            ? op.value
              ? 'Yes'
              : 'No'
            : `${String(op.value ?? '')}${unit}`;
        return region
          ? `Set ${paramLabel} to ${valStr} on ${region.label}`
          : `Set ${paramLabel} to ${valStr}`;
      }
      case 'add_overlay':
        return targetName ? `Added overlay ${targetName}` : 'Added HTML overlay';
      case 'slot_hold': {
        const reason = typeof op.reason === 'string' ? op.reason : '';
        return targetName
          ? `Placed ${targetName} on HOLD${reason ? `: ${reason}` : ''}`
          : `Placed shot on HOLD${reason ? `: ${reason}` : ''}`;
      }
      case 'slot_release':
        return targetName ? `Released HOLD on ${targetName}` : 'Released HOLD on shot';
      case 'slot_set':
        return targetName ? `Updated slot details on ${targetName}` : 'Updated shot slot';
      case 'slot_take_select':
        return targetName ? `Selected take on ${targetName}` : 'Selected slot take';
      case 'add_effect_region':
        return typeof op.label === 'string' ? `Added effect ${op.label}` : 'Added between-tracks effect';
      case 'update_effect_region':
        return typeof op.label === 'string' ? `Updated effect ${op.label}` : 'Updated between-tracks effect';
      case 'remove_effect_region':
        return 'Removed between-tracks effect';
      case 'media_import': {
        const fname = typeof op.filename === 'string' ? op.filename : null;
        return fname ? `Added ${fname} to Library` : 'Added file to Library';
      }
      case 'add_generation':
        return targetName ? `Started generation for ${targetName}` : 'Started generation';
      case 'complete_generation':
        return targetName ? `Completed generation for ${targetName}` : 'Completed generation';
      case 'relink_audio': {
        const rawSummary = (entry.summary || '').trim();
        if (rawSummary && !/^(relink_audio|\d+\s+ops?\b)/i.test(rawSummary)) {
          const legacyMatch = /^Audio '([^']+)' updated to rev (\d+)$/i.exec(rawSummary);
          if (legacyMatch) {
            return `${legacyMatch[1]} audio updated to rev ${legacyMatch[2]}`;
          }
          return rawSummary;
        }
        const cid =
          typeof op.clipId === 'string'
            ? op.clipId
            : entry.changedClipIds[0] ?? null;
        const clip = cid ? clipById.get(cid) : null;
        if (clip?.appLink) {
          const title = clip.appLink.title || clip.name || clip.appLink.project;
          return `${title} audio updated to rev ${clip.appLink.revision}`;
        }
        return targetName ? `Updated linked audio ${targetName}` : 'Updated linked audio';
      }
      case 'link_audio': {
        const rawSummary = (entry.summary || '').trim();
        if (rawSummary && !/^(link_audio|\d+\s+ops?\b)/i.test(rawSummary)) {
          const legacyLink = /^Linked audio '([^']+)' \(([^,]+), rev (\d+)\)$/i.exec(rawSummary);
          if (legacyLink) {
            const targetFmt =
              legacyLink[2] === 'mix'
                ? 'Mix'
                : legacyLink[2].startsWith('stem:')
                  ? `${formatLinkedAppName(legacyLink[2].slice(5))} stem`
                  : legacyLink[2];
            return `Linked ${legacyLink[1]} audio (${targetFmt}, rev ${legacyLink[3]})`;
          }
          return rawSummary;
        }
        const title =
          (typeof op.title === 'string' && op.title) ||
          (typeof op.name === 'string' && op.name) ||
          (typeof op.project === 'string' && op.project) ||
          targetName;
        return title ? `Linked ${title} audio` : 'Linked audio';
      }
      case 'set_audio_follow': {
        const rawSummary = (entry.summary || '').trim();
        if (rawSummary && !/^(set_audio_follow|\d+\s+ops?\b)/i.test(rawSummary)) {
          return rawSummary.replace(/'([^']+)'/g, '$1');
        }
        const follow = typeof op.follow === 'string' ? op.follow : null;
        const title = targetName || 'audio';
        return follow === 'pinned'
          ? `Pinned ${title} audio`
          : `Set ${title} audio to follow latest`;
      }
      default:
        break;
    }
  }

  let text = (entry.summary || '').trim();
  if (!text) return 'Updated timeline';

  // Strip repeated leading actor name ("Director: ..." or "Owner ...")
  if (actorLabel) {
    const escapedActor = actorLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`^${escapedActor}\\s*[:·—–-]\\s*`, 'i'), '');
  }

  // Translate multi-op batch summaries like "13 ops (add_clip, set_transition, set_blend_mode, ...)"
  const batchMatch = text.match(/^(\d+)\s+ops?\s*\(([^)]+)\)/i);
  if (batchMatch) {
    const count = Number(batchMatch[1]);
    const rawOps = batchMatch[2]
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s && s !== '...');
    const friendlyMap: Record<string, string> = {
      add_clip: 'clips',
      remove_clip: 'clips',
      move_clip: 'clip timing',
      trim_clip: 'clip timing',
      split_clip: 'clips',
      set_transition: 'transitions',
      set_blend_mode: 'blend modes',
      set_blend_region: 'cross-track blends',
      set_active_take: 'active takes',
      set_reveal: 'diagonal reveal',
      set_drop: 'music drop',
      set_music_lock: 'music lock',
      set_volume: 'audio levels',
      set_duck: 'audio ducking',
      set_pip: 'picture-in-picture',
      set_beat_grid: 'beat grid',
      add_generation: 'generations',
      update_generation: 'generations',
      complete_generation: 'generations',
      link_audio: 'linked audio',
      relink_audio: 'linked audio',
      set_audio_follow: 'audio follow mode',
    };
    const labels = Array.from(
      new Set(
        rawOps.map((op) => friendlyMap[op] || op.replace(/_/g, ' ')),
      ),
    ).slice(0, 3);
    if (labels.length > 0) {
      const joined =
        labels.length === 1
          ? labels[0]
          : labels.length === 2
            ? `${labels[0]} and ${labels[1]}`
            : `${labels[0]}, ${labels[1]}, and ${labels[2]}`;
      return `Updated ${joined} (${count} edits)`;
    }
    return `Updated timeline (${count} edits)`;
  }

  // Translate raw op patterns in freeform summaries
  if (/^undo\s+/i.test(text)) {
    return 'Undid previous edit';
  }
  const transitionMatch = text.match(
    /^set_transition\s+(?:\S+\s+)?(crossfade|fade_black|slide|wipe|cut)(?:\s+([\d.]+)s?)?/i,
  );
  if (transitionMatch) {
    const tType = transitionMatch[1].toLowerCase();
    const tLabel =
      tType === 'crossfade'
        ? 'Crossfade'
        : tType === 'fade_black'
          ? 'Fade to black'
          : tType === 'slide'
            ? 'Slide'
            : tType === 'wipe'
              ? 'Wipe'
              : 'Cut';
    const dur = transitionMatch[2] ? ` ${transitionMatch[2]}s` : '';
    return firstClipName ? `${tLabel}${dur} on ${firstClipName}` : `${tLabel}${dur}`;
  }

  // Replace raw snake_case op prefixes with natural verbs
  const opPrefixMap: Array<[RegExp, string]> = [
    [/^add_clip\b/i, 'Added clip'],
    [/^remove_clip\b/i, 'Removed clip'],
    [/^move_clip\b/i, 'Moved clip'],
    [/^trim_clip\b/i, 'Trimmed clip'],
    [/^split_clip\b/i, 'Split clip'],
    [/^set_transition\b/i, 'Updated transition'],
    [/^set_blend_region\b/i, 'Updated cross-track blend'],
    [/^set_blend_mode\b/i, 'Updated blend mode'],
    [/^set_active_take\b/i, 'Switched active take'],
    [/^set_reveal\b/i, 'Updated diagonal reveal'],
    [/^set_drop\b/i, 'Updated music drop'],
    [/^set_duck\b/i, 'Updated audio ducking'],
    [/^set_pip\b/i, 'Updated picture-in-picture'],
    [/^set_volume\b/i, 'Updated audio volume'],
    [/^set_music_lock\b/i, 'Updated music lock'],
    [/^add_generation\b/i, 'Started generation'],
    [/^complete_generation\b/i, 'Completed generation'],
    [/^link_audio\b/i, 'Linked audio'],
    [/^relink_audio\b/i, 'Updated linked audio'],
    [/^set_audio_follow\b/i, 'Updated audio follow mode'],
  ];
  for (const [re, replacement] of opPrefixMap) {
    if (re.test(text)) {
      text = text.replace(re, replacement);
      break;
    }
  }

  // Replace any raw clip IDs with human clip names
  for (const [cid, c] of clipById.entries()) {
    if (text.includes(cid)) {
      text = text.split(cid).join(c.name);
    }
  }

  // Capitalize first letter cleanly
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function formatDateTime(iso?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function formatClipStatus(status?: ClipStatus | null): {
  label: string;
  dotClass: string;
} | null {
  if (!status) return null;
  switch (status) {
    case 'in_progress':
      return { label: 'In progress', dotClass: 'vs-status-dot-accent' };
    case 'in_review':
      return { label: 'In review', dotClass: 'vs-status-dot-warn' };
    case 'done':
      return { label: 'Done', dotClass: 'vs-status-dot-ok' };
  }
}

export function formatGenerationStatus(status?: Generation['status']): {
  label: string;
  dotClass: string;
  breathing: boolean;
} | null {
  if (!status) return null;
  switch (status) {
    case 'queued':
      return { label: 'Queued', dotClass: 'vs-status-dot-muted', breathing: false };
    case 'waiting_for_node':
      return { label: 'Waiting for node', dotClass: 'vs-status-dot-warn', breathing: true };
    case 'running':
      return { label: 'Generating', dotClass: 'vs-status-dot-accent', breathing: true };
    case 'done':
      return { label: 'Ready', dotClass: 'vs-status-dot-ok', breathing: false };
    case 'failed':
      return { label: 'Failed', dotClass: 'vs-status-dot-err', breathing: false };
  }
}

export function formatRecipeValue(recipe: Generation['recipe']): string | null {
  if (!recipe) return null;
  if (typeof recipe === 'string') return recipe;
  if (typeof recipe === 'object') {
    const rec = recipe as Record<string, unknown>;
    if (typeof rec.name === 'string' && rec.name) return rec.name;
    if (typeof rec.id === 'string' && rec.id) return rec.id;
    return JSON.stringify(recipe);
  }
  return null;
}

export function formatPresetName(preset?: string): string {
  if (!preset) return 'Custom export';
  switch (preset) {
    case 'hero_16x9_master':
      return '16:9 Master (1080p)';
    case 'youtube_16x9_4k':
      return '16:9 Master (4K)';
    case 'hero_16x9_share':
      return '16:9 Share';
    case 'short_9x16_cut':
      return '9:16 Vertical';
    case 'instagram_4x5_feed':
      return 'Instagram Feed (4:5)';
    case 'square_1x1':
      return 'Square (1:1)';
    case 'threads_9x16':
      return 'Threads (9:16)';
    case 'silent_gif_loop':
      return 'Silent GIF Loop';
    case 'poster_png':
      return 'Poster PNG';
    case 'contact_sheet_png':
      return 'Contact Sheet PNG';
    case 'preview_540p':
      return 'Preview 540p';
    default:
      return preset;
  }
}

export function inferRenderPresetFromFilename(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.includes('4x5') || lower.includes('instagram')) return 'Instagram Feed (4:5)';
  if (lower.includes('9x16') || lower.includes('vertical')) return '9:16 Vertical';
  if (lower.includes('1x1') || lower.includes('square')) return 'Square (1:1)';
  if (lower.includes('4k')) return '16:9 Master (4K)';
  if (lower.includes('share')) return '16:9 Share';
  if (lower.includes('preview')) return 'Preview 540p';
  if (lower.includes('master') || lower.includes('16x9')) return '16:9 Master (1080p)';
  return 'Render output';
}

export interface DisclosureSectionProps {
  title: string;
  right?: React.ReactNode;
  defaultOpen?: boolean;
  children: React.ReactNode;
}

export const DisclosureSection: React.FC<DisclosureSectionProps> = ({
  title,
  right,
  defaultOpen = true,
  children,
}) => {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section
      className="flex flex-col"
      style={{ borderBottom: '1px solid var(--vs-border-subtle)', paddingBottom: '8px' }}
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          className="vs-disclosure-btn"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="flex items-center gap-1.5">
            {open ? (
              <IconChevronDown size={14} stroke={1.75} className="vs-muted shrink-0" />
            ) : (
              <IconChevronRight size={14} stroke={1.75} className="vs-muted shrink-0" />
            )}
            <span>{title}</span>
          </span>
        </button>
        {right}
      </div>
      {open && <div className="mt-1.5 flex flex-col gap-1.5">{children}</div>}
    </section>
  );
};

export function formatBlendModeLabel(mode?: BlendMode | null): string {
  switch (mode) {
    case 'screen':
      return 'Screen';
    case 'multiply':
      return 'Multiply';
    case 'overlay':
      return 'Overlay';
    case 'add':
      return 'Add';
    case 'lighten':
      return 'Lighten';
    case 'darken':
      return 'Darken';
    case 'difference':
      return 'Difference';
    case 'normal':
    default:
      return 'Crossfade';
  }
}

export function formatCurveLabel(curve?: KeyframeEasing | null): string {
  switch (curve) {
    case 'linear':
      return 'Linear';
    case 'easeIn':
      return 'Ease in';
    case 'easeOut':
      return 'Ease out';
    case 'cubicBezier':
      return 'Cubic bezier';
    case 'easeInOut':
    default:
      return 'Ease in-out';
  }
}

export function formatAlignLabel(align?: BlendAlign | null): string {
  switch (align) {
    case 'end':
      return 'End';
    case 'center':
      return 'Center';
    case 'start':
    default:
      return 'Start';
  }
}

export function resolveSourceTransportForClip(
  clip: TimelineClip | null | undefined,
  asset: MediaAsset | null | undefined,
  renderNodes: readonly RenderNodeConfig[],
): SourceTransport | null {
  if (clip) {
    const activeTake = clip.activeTakeId
      ? clip.takes?.find((t) => t.id === clip.activeTakeId)
      : clip.takes?.[clip.takes.length - 1];
    if (activeTake?.sourceTransport) return activeTake.sourceTransport;
    if (clip.generation?.sourceTransport) return clip.generation.sourceTransport;
  }
  if (asset?.sourceTransport) return asset.sourceTransport;
  if (clip?.generation) {
    const matchedNode = renderNodes.find(
      (n) =>
        (clip.generation?.nodeId && n.id === clip.generation.nodeId) ||
        (clip.generation?.nodeName && n.name === clip.generation.nodeName),
    );
    const nodeLabel = matchedNode?.name || clip.generation.nodeName || clip.generation.machine;
    if (nodeLabel) {
      const kind = matchedNode?.transportKind ?? 'http';
      return {
        kind,
        label: nodeLabel,
        ...(kind === 'http' ? { nodeName: nodeLabel } : {}),
        ...(kind === 'mesh' ? { peer: nodeLabel } : {}),
        ...(kind === 'handle' ? { agentTab: nodeLabel } : {}),
      };
    }
  }
  return null;
}

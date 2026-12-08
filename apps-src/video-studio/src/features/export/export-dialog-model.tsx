/// <reference types="vite/client" />

import {
  IconDeviceMobile,
  IconFileExport,
  IconFrame,
  IconMovie,
  IconShare,
  IconStack2,
} from '@tabler/icons-react';
import { type CreateExportRequest, type LintIssue } from '../../shared/api-contract';
import type {
  ContainerTags,
  DestinationTemplateConfig,
  ExportJob,
  ExportPreset,
  StudioTheme,
} from '../../shared/schema';
import { type BatchExportRequest, type MusicLockMismatchInfo } from '../../state/studio-store';
import '../blends/blends.css';
import {
  buildRelativeExportEndpoint,
  formatEtaLeft,
  isExportJobActive,
  type EncodingStageInfo,
  type ExportSelectionId,
  type StudioConfigMetadataDefaults,
} from './export-helpers';
import './ExportDialog.css';


/**
 * Posts a validated export request strictly to the mesh-safe relative endpoint
 * `./api/projects/:slug/exports` (direct plural endpoint, no 404 probe).
 */
export async function submitRelativeExport(
  projectSlug: string,
  request: CreateExportRequest,
  containerTags?: ContainerTags,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const payload = containerTags ? { ...request, containerTags } : request;
  return fetchImpl(buildRelativeExportEndpoint(projectSlug), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function mapDestinationToPreset(dest: DestinationTemplateConfig): ExportPreset {
  if (dest.presetKey) return dest.presetKey;
  if (dest.aspect === '4:5') return 'instagram_4x5_feed';
  if (dest.aspect === '9:16') return 'short_9x16_cut';
  if (dest.aspect === '1:1') return 'square_1x1';
  if (dest.width >= 3840) return 'youtube_16x9_4k';
  return 'hero_16x9_master';
}

export interface MusicLockDiffRow {
  field: string;
  expected: string;
  actual: string;
}

export function extractMusicLockDiffRows(mismatch: MusicLockMismatchInfo): MusicLockDiffRow[] {
  const expObj =
    mismatch.expected && typeof mismatch.expected === 'object'
      ? (mismatch.expected as Record<string, unknown>)
      : null;
  const actObj =
    mismatch.actual && typeof mismatch.actual === 'object'
      ? (mismatch.actual as Record<string, unknown>)
      : null;

  const expTrack =
    (expObj && typeof expObj.track === 'string' && expObj.track) ||
    mismatch.expectedTrack ||
    (typeof mismatch.expected === 'string' ? mismatch.expected : null) ||
    '—';
  const actTrack =
    (actObj &&
      ((typeof actObj.track === 'string' && actObj.track) ||
        (typeof actObj.asset === 'string' && actObj.asset) ||
        (typeof actObj.name === 'string' && actObj.name))) ||
    mismatch.actualAsset ||
    (typeof mismatch.actual === 'string' ? mismatch.actual : null) ||
    'None';

  const expStartRaw = expObj?.startS ?? expObj?.startSec;
  const actStartRaw = actObj?.startS ?? actObj?.startSec;
  const formatStartVal = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(2)}s` : '—';

  const expDropRaw = expObj?.dropFrame;
  const actDropRaw = actObj?.dropFrame;
  const formatDropVal = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) ? `f${Math.round(v)}` : '—';

  const rows: MusicLockDiffRow[] = [
    { field: 'Track', expected: expTrack, actual: actTrack },
  ];
  if (expStartRaw !== undefined || actStartRaw !== undefined) {
    rows.push({
      field: 'Start',
      expected: formatStartVal(expStartRaw),
      actual: formatStartVal(actStartRaw),
    });
  }
  if (expDropRaw !== undefined || actDropRaw !== undefined) {
    rows.push({
      field: 'Drop frame',
      expected: formatDropVal(expDropRaw),
      actual: formatDropVal(actDropRaw),
    });
  }
  return rows;
}

export function replaceHyphenMinusInSummary(text: string): string {
  return text.replace(/(^|[\s·(])-(\d+(?:\.\d+)?)/g, '$1\u2212$2');
}

export interface ExportDialogProps {
  open: boolean;
  projectSlug: string;
  projectDurationSec: number;
  /** Render default theme for capture */
  defaultTheme?: StudioTheme;
  /** Host UI chrome theme (sheet always follows host theme, independent of render theme) */
  uiTheme?: StudioTheme;
  jobs: readonly ExportJob[];
  activeJobId?: string | null;
  onClose: () => void;
  onStartExport: (request: CreateExportRequest) => void | Promise<void>;
  onStartBatchExport?: (request: BatchExportRequest) => void | Promise<void>;
  onCancelExport?: (jobId: string) => void | Promise<void>;
  onDownloadArtifact?: (slug: string, filename: string) => void;
  className?: string;
  /** Optional project title used to prefill Master container metadata */
  projectTitle?: string;
  /** Optional default MP4 container metadata tags for 16:9 Master */
  defaultContainerTags?: Partial<ContainerTags>;
  /** Optional studioConfig metadata defaults (creator / copyright) */
  studioConfigDefaults?: StudioConfigMetadataDefaults | null;
  /** Optional callback to persist edited container metadata tags before Master export */
  onUpdateContainerTags?: (tags: ContainerTags) => void | Promise<unknown>;
  /** Number of pending/running generation boxes that will be skipped during export */
  pendingGenerationCount?: number;
  /** Live project lint issues (used to surface Music lock refusal without bypass) */
  lintIssues?: readonly LintIssue[];
  /** Structured 409 music_lock_mismatch payload returned by the export endpoint */
  musicLockMismatch?: MusicLockMismatchInfo | null;
  /** Held shot slots blocking standard export (rough cut proxy still allowed) */
  heldSlots?: ReadonlyArray<{ clipId: string; shotId: string; reason?: string }>;
  /** Optional callback to jump directly to a held shot clip and close Export sheet */
  onShowHeldShot?: (clipId: string, shotId: string) => void;
  /** Action triggered by the quiet outline "Export rough cut" proxy export button */
  onExportRoughCut?: () => void | Promise<unknown>;
  /** Action triggered by "Show in Library" after a rough cut is saved */
  onShowRoughCutInLibrary?: (libraryItemId?: string) => void;
  /** Canonical destination templates & custom destinations from GET ./api/config */
  destinations?: readonly DestinationTemplateConfig[];
  /** Action invoked by the refusal's "Ask to restore" outline button */
  onAskRestoreMusicLock?: (mismatch: MusicLockMismatchInfo) => void;
}

export function renderPresetIcon(id: ExportSelectionId) {
  switch (id) {
    case 'hero_16x9_master':
      return <IconMovie size={14} stroke={1.75} />;
    case 'hero_16x9_share':
      return <IconShare size={14} stroke={1.75} />;
    case 'short_9x16_cut':
      return <IconDeviceMobile size={14} stroke={1.75} />;
    case 'instagram_4x5_feed':
      return <IconFrame size={14} stroke={1.75} />;
    case 'all_delivery_batch':
      return <IconStack2 size={14} stroke={1.75} />;
    default:
      return <IconFileExport size={14} stroke={1.75} />;
  }
}

export function getStageDotClass(stageInfo: EncodingStageInfo): string {
  if (stageInfo.tone === 'success') return 'vs-exp-dot vs-exp-dot-ok';
  if (stageInfo.tone === 'danger') return 'vs-exp-dot vs-exp-dot-err';
  if (stageInfo.isActive) return 'vs-exp-dot vs-exp-dot-active';
  return 'vs-exp-dot';
}

export function formatProgressMetaLine(job: ExportJob, pct: number): string {
  const parts: string[] = [];
  if (job.frame !== undefined && job.totalFrames !== undefined) {
    parts.push(`${job.frame} / ${job.totalFrames} frames`);
  } else {
    parts.push(`${pct}%`);
  }
  const etaLeft = formatEtaLeft(job.etaSeconds);
  if (etaLeft && isExportJobActive(job.status)) {
    parts.push(etaLeft);
  }
  return parts.join(' · ');
}

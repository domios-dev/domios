/// <reference types="vite/client" />
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  IconDeviceMobile,
  IconDownload,
  IconFileExport,
  IconFrame,
  IconMovie,
  IconPlayerStop,
  IconShare,
  IconStack2,
  IconX,
} from '@tabler/icons-react';
import {
  API_ROUTES,
  ExportLogsResponseSchema,
  type CreateExportRequest,
  type LintIssue,
} from '../../shared/api-contract';
import type {
  ContainerTags,
  DestinationTemplateConfig,
  ExportJob,
  ExportPreset,
  FrameRate,
  StudioTheme,
} from '../../shared/schema';
import {
  useStudioStore,
  type BatchExportRequest,
  type MusicLockMismatchInfo,
} from '../../state/studio-store';
import '../blends/blends.css';
import {
  ALL_EXPORT_PRESET_SPECS,
  EXPORT_PRESET_CATALOG,
  PRIMARY_EXPORT_PRESET_SPECS,
  SECONDARY_EXPORT_PRESET_SPECS,
  SHARE_BUDGET_BYTES,
  SHARE_TARGET_BYTES,
  buildBatchExportRequests,
  buildRelativeExportEndpoint,
  evaluateSizeBudget,
  formatBytes,
  formatBytesMb,
  formatClockDuration,
  formatDurationSec,
  formatEta,
  formatEtaLeft,
  formatEtaSeconds,
  formatExportErrorSentence,
  formatRelativeExportAge,
  formatTypographicSigned,
  getEncodingStageInfo,
  getExportPresetLabel,
  getExportPresetShortTitle,
  isExportJobActive,
  isExportSelectionActive,
  isOverShareBudget,
  isPresetUnder25MbBudget,
  normalizePresetKey,
  resolveDefaultMasterContainerTags,
  resolveExportPresetMeta,
  validateExportPayload,
  validateMasterContainerTags,
  type EncodingStageInfo,
  type ExportFormInput,
  type ExportPresetSpec,
  type ExportSelectionId,
  type ExportValidationResult,
  type SizeBudgetCheck,
  type StudioConfigMetadataDefaults,
} from './export-helpers';
import './ExportDialog.css';

// Re-export pure helpers so consumers & tests can import directly from ExportDialog
export {
  ALL_EXPORT_PRESET_SPECS,
  EXPORT_PRESET_CATALOG,
  PRIMARY_EXPORT_PRESET_SPECS,
  SECONDARY_EXPORT_PRESET_SPECS,
  SHARE_BUDGET_BYTES,
  SHARE_TARGET_BYTES,
  buildBatchExportRequests,
  buildRelativeExportEndpoint,
  evaluateSizeBudget,
  formatBytes,
  formatBytesMb,
  formatEta,
  formatEtaLeft,
  formatEtaSeconds,
  formatExportErrorSentence,
  formatTypographicSigned,
  getEncodingStageInfo,
  getExportPresetLabel,
  isExportJobActive,
  isExportSelectionActive,
  isOverShareBudget,
  isPresetUnder25MbBudget,
  normalizePresetKey,
  resolveDefaultMasterContainerTags,
  resolveExportPresetMeta,
  validateExportPayload,
  validateMasterContainerTags,
  type EncodingStageInfo,
  type ExportFormInput,
  type ExportPresetSpec,
  type ExportSelectionId,
  type ExportValidationResult,
  type SizeBudgetCheck,
  type StudioConfigMetadataDefaults,
};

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

function mapDestinationToPreset(dest: DestinationTemplateConfig): ExportPreset {
  if (dest.presetKey) return dest.presetKey;
  if (dest.aspect === '4:5') return 'instagram_4x5_feed';
  if (dest.aspect === '9:16') return 'short_9x16_cut';
  if (dest.aspect === '1:1') return 'square_1x1';
  if (dest.width >= 3840) return 'youtube_16x9_4k';
  return 'hero_16x9_master';
}

interface MusicLockDiffRow {
  field: string;
  expected: string;
  actual: string;
}

function extractMusicLockDiffRows(mismatch: MusicLockMismatchInfo): MusicLockDiffRow[] {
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

function replaceHyphenMinusInSummary(text: string): string {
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

function renderPresetIcon(id: ExportSelectionId) {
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

function getStageDotClass(stageInfo: EncodingStageInfo): string {
  if (stageInfo.tone === 'success') return 'vs-exp-dot vs-exp-dot-ok';
  if (stageInfo.tone === 'danger') return 'vs-exp-dot vs-exp-dot-err';
  if (stageInfo.isActive) return 'vs-exp-dot vs-exp-dot-active';
  return 'vs-exp-dot';
}

function formatProgressMetaLine(job: ExportJob, pct: number): string {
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

export const ExportDialog: React.FC<ExportDialogProps> = ({
  open,
  projectSlug,
  projectDurationSec,
  defaultTheme = 'dark',
  uiTheme,
  jobs,
  activeJobId = null,
  onClose,
  onStartExport,
  onStartBatchExport,
  onCancelExport,
  onDownloadArtifact,
  className,
  projectTitle,
  defaultContainerTags,
  studioConfigDefaults = null,
  onUpdateContainerTags,
  pendingGenerationCount = 0,
  lintIssues = [],
  musicLockMismatch = null,
  heldSlots = [],
  onShowHeldShot,
  onExportRoughCut,
  onShowRoughCutInLibrary,
  destinations,
  onAskRestoreMusicLock,
}) => {
  const [roughCutBusy, setRoughCutBusy] = useState(false);
  const [roughCutFeedback, setRoughCutFeedback] = useState<{
    ok: boolean;
    message: string;
    libraryItemId?: string;
  } | null>(null);
  const currentYear = String(new Date().getFullYear());
  const [selection, setSelection] = useState<ExportSelectionId>('hero_16x9_share');
  const [selectedDestinationId, setSelectedDestinationId] = useState<string | null>(null);
  const [loadedDestinations, setLoadedDestinations] = useState<DestinationTemplateConfig[]>([]);
  const [loadedConfigDefaults, setLoadedConfigDefaults] =
    useState<StudioConfigMetadataDefaults | null>(null);

  // Encoding & range controls
  const [renderTheme, setRenderTheme] = useState<StudioTheme>(defaultTheme);
  const [fps, setFps] = useState<FrameRate>(30);
  const [concurrency, setConcurrency] = useState<number>(2);
  const [startSec, setStartSec] = useState<number>(0);
  const [endSec, setEndSec] = useState<number>(
    projectDurationSec > 0 ? Number(projectDurationSec.toFixed(1)) : 60,
  );
  const [includePoster, setIncludePoster] = useState<boolean>(false);
  const [includeContactSheet, setIncludeContactSheet] = useState<boolean>(false);

  const effectiveConfigDefaults = studioConfigDefaults ?? loadedConfigDefaults;
  const resolvedMetaDefaults = useMemo(
    () =>
      resolveDefaultMasterContainerTags({
        projectTitle,
        defaultContainerTags,
        studioConfigDefaults: effectiveConfigDefaults,
        currentYear,
      }),
    [projectTitle, defaultContainerTags, effectiveConfigDefaults, currentYear],
  );

  // Container metadata tags for 16:9 Master (and Batch All)
  const [metaTitle, setMetaTitle] = useState<string>(resolvedMetaDefaults.title);
  const [metaCreator, setMetaCreator] = useState<string>(resolvedMetaDefaults.creator);
  const [metaYear, setMetaYear] = useState<string>(resolvedMetaDefaults.year);
  const [metaCopyright, setMetaCopyright] = useState<string>(resolvedMetaDefaults.copyright);

  // Live job selection & log tail
  const [selectedJobId, setSelectedJobId] = useState<string | null>(activeJobId);
  const [polledLogs, setPolledLogs] = useState<Record<string, string[]>>({});
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);

  const logViewerRef = useRef<HTMLPreElement | null>(null);

  // Sync defaults when sheet opens or project changes
  useEffect(() => {
    if (!open) return;
    setRenderTheme(defaultTheme);
    setStartSec(0);
    setEndSec(projectDurationSec > 0 ? Number(projectDurationSec.toFixed(1)) : 60);
    setMetaTitle(resolvedMetaDefaults.title);
    setMetaCreator(resolvedMetaDefaults.creator);
    setMetaYear(resolvedMetaDefaults.year);
    setMetaCopyright(resolvedMetaDefaults.copyright);
    setSubmitError(null);
    setValidationErrors([]);
    setRoughCutFeedback(null);
  }, [open, defaultTheme, projectDurationSec, projectSlug, resolvedMetaDefaults]);

  useEffect(() => {
    if (activeJobId) {
      setSelectedJobId(activeJobId);
    }
  }, [activeJobId]);

  // Close on Escape
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const projectJobs = useMemo(
    () => jobs.filter((j) => !j.projectSlug || j.projectSlug === projectSlug),
    [jobs, projectSlug],
  );

  const activeRunningJobs = useMemo(
    () => projectJobs.filter((j) => isExportJobActive(j.status)),
    [projectJobs],
  );

  const monitoredJob = useMemo(() => {
    if (selectedJobId) {
      const exact = projectJobs.find((j) => j.jobId === selectedJobId);
      if (exact) return exact;
    }
    if (activeJobId) {
      const active = projectJobs.find((j) => j.jobId === activeJobId);
      if (active) return active;
    }
    return activeRunningJobs[0] ?? null;
  }, [projectJobs, activeRunningJobs, selectedJobId, activeJobId]);

  const recentExportJobs = useMemo(
    () =>
      [...projectJobs].sort((a, b) =>
        String(b.completedAt || b.updatedAt || b.createdAt || '').localeCompare(
          String(a.completedAt || a.updatedAt || a.createdAt || ''),
        ),
      ),
    [projectJobs],
  );

  // Poll relative ./api/exports/:jobId/logs for active monitored job
  useEffect(() => {
    if (!open || !monitoredJob || typeof fetch === 'undefined') return;
    const jobId = monitoredJob.jobId;
    const active = isExportJobActive(monitoredJob.status);
    let cancelled = false;

    const fetchLogs = async () => {
      try {
        const res = await fetch(API_ROUTES.exportLogs(jobId));
        if (!res.ok || cancelled) return;
        const json = await res.json();
        const parsed = ExportLogsResponseSchema.safeParse(json);
        if (parsed.success && !cancelled) {
          setPolledLogs((prev) => ({ ...prev, [jobId]: parsed.data.logs }));
        }
      } catch {
        // Ignore network errors while backend is idle/mocked
      }
    };

    if (monitoredJob.logs.length === 0) {
      void fetchLogs();
    }

    if (!active) return;
    const timer = window.setInterval(() => {
      void fetchLogs();
    }, 2000);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [open, monitoredJob?.jobId, monitoredJob?.status, monitoredJob?.logs.length]);

  const displayedLogs = useMemo(() => {
    if (!monitoredJob) return [];
    const polled = polledLogs[monitoredJob.jobId] ?? [];
    return polled.length > monitoredJob.logs.length ? polled : monitoredJob.logs;
  }, [monitoredJob, polledLogs]);

  // Auto-scroll log tail when expanded
  useEffect(() => {
    if (logViewerRef.current) {
      logViewerRef.current.scrollTop = logViewerRef.current.scrollHeight;
    }
  }, [displayedLogs]);

  // Load canonical config.destinations[] and optional metadata defaults from GET ./api/config when Export sheet opens
  useEffect(() => {
    if (!open || typeof fetch === 'undefined') return;
    const hasPropDestinations = Boolean(destinations && destinations.length > 0);
    if (hasPropDestinations && destinations) {
      setLoadedDestinations([...destinations]);
    }
    if (hasPropDestinations && studioConfigDefaults !== null) {
      return;
    }
    let cancelled = false;
    void fetch(API_ROUTES.config())
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          raw: {
            config?: {
              destinations?: DestinationTemplateConfig[];
              project?: StudioConfigMetadataDefaults;
            };
          } | null,
        ) => {
          if (cancelled) return;
          if (!hasPropDestinations) {
            const list = raw?.config?.destinations;
            if (Array.isArray(list) && list.length > 0) {
              setLoadedDestinations(list);
            }
          }
          const proj = raw?.config?.project;
          if (proj && studioConfigDefaults === null) {
            setLoadedConfigDefaults({
              defaultCreator: proj.defaultCreator,
              defaultCopyright: proj.defaultCopyright,
              creator: proj.creator,
              copyright: proj.copyright,
            });
          }
        },
      )
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, destinations, studioConfigDefaults]);

  const effectiveDestinations = useMemo<readonly DestinationTemplateConfig[]>(() => {
    if (destinations && destinations.length > 0) return destinations;
    return loadedDestinations;
  }, [destinations, loadedDestinations]);

  const selectedDestination = useMemo(() => {
    if (effectiveDestinations.length === 0) return null;
    if (selectedDestinationId) {
      const exact = effectiveDestinations.find((d) => d.id === selectedDestinationId);
      if (exact) return exact;
    }
    return effectiveDestinations[0];
  }, [effectiveDestinations, selectedDestinationId]);

  useEffect(() => {
    if (!open || effectiveDestinations.length === 0) return;
    if (!selectedDestinationId || !effectiveDestinations.some((d) => d.id === selectedDestinationId)) {
      const first = effectiveDestinations[0];
      setSelectedDestinationId(first.id);
      setSelection(mapDestinationToPreset(first));
    }
  }, [open, effectiveDestinations, selectedDestinationId]);

  const selectedSpec = useMemo(
    () =>
      ALL_EXPORT_PRESET_SPECS.find((s) => s.id === selection) ??
      PRIMARY_EXPORT_PRESET_SPECS[1],
    [selection],
  );

  const selectedHeaderResolution = selectedDestination
    ? `${selectedDestination.width}×${selectedDestination.height}`
    : selectedSpec.resolution;

  const selectedExportButtonTitle = selectedDestination
    ? selectedDestination.name
    : selectedSpec.title;

  const showMetadataEditor =
    selection === 'hero_16x9_master' || selection === 'all_delivery_batch';

  const isSelectedPresetRendering = useMemo(
    () => isExportSelectionActive(selection, projectJobs),
    [selection, projectJobs],
  );

  const effectiveMusicLockMismatch = useMemo<MusicLockMismatchInfo | null>(() => {
    if (musicLockMismatch) return musicLockMismatch;
    const lintMismatch = lintIssues.find((issue) => issue.code === 'music_lock_mismatch');
    if (!lintMismatch) return null;
    const details = lintMismatch.details as
      | { expected?: unknown; actual?: unknown; expectedTrack?: string; actualAsset?: string }
      | undefined;
    return {
      message: lintMismatch.message,
      expected: details?.expected ?? (details?.expectedTrack ? { track: details.expectedTrack } : undefined),
      actual: details?.actual ?? (details?.actualAsset ? { asset: details.actualAsset } : undefined),
      expectedTrack: details?.expectedTrack,
      actualAsset: details?.actualAsset,
      clipId: lintMismatch.clipId,
    };
  }, [musicLockMismatch, lintIssues]);

  const musicLockBlocked = Boolean(effectiveMusicLockMismatch);
  const heldSlotsBlocked = heldSlots.length > 0;
  const standardExportBlocked = musicLockBlocked || heldSlotsBlocked;
  const primaryHeldShot = heldSlots[0] ?? null;
  const heldSlotsReasonText =
    heldSlotsBlocked && primaryHeldShot
      ? heldSlots.length === 1
        ? `${primaryHeldShot.shotId} is on hold, so export waits until it's resolved.`
        : `${primaryHeldShot.shotId} and ${heldSlots.length - 1} more ${heldSlots.length - 1 === 1 ? 'shot' : 'shots'} are on hold, so export waits until resolved.`
      : '';

  const handleShowHeldShot = useCallback(() => {
    if (!primaryHeldShot) return;
    if (onShowHeldShot) {
      onShowHeldShot(primaryHeldShot.clipId, primaryHeldShot.shotId);
      onClose();
      return;
    }
    const store = useStudioStore.getState();
    const clip = store.activeProject?.timeline.clips.find(
      (c) => c.id === primaryHeldShot.clipId || c.slot?.shotId === primaryHeldShot.shotId,
    );
    store.setViewportMode('preview');
    store.setInspectorTab('clip');
    if (clip) {
      store.setPlayheadSec(clip.startSec);
      store.setSelectedClipId(clip.id);
    } else {
      store.setSelectedClipId(primaryHeldShot.clipId);
    }
    onClose();
  }, [primaryHeldShot, onShowHeldShot, onClose]);
  const musicLockDiffRows = useMemo(
    () => (effectiveMusicLockMismatch ? extractMusicLockDiffRows(effectiveMusicLockMismatch) : []),
    [effectiveMusicLockMismatch],
  );

  const handleExportAllBatch = useCallback(async () => {
    if (standardExportBlocked || submitting) return;
    setSubmitError(null);
    setValidationErrors([]);
    setSubmitting(true);
    const batchPresets: ExportPreset[] =
      effectiveDestinations.length > 0
        ? Array.from(new Set(effectiveDestinations.map((d) => mapDestinationToPreset(d))))
        : [
            'hero_16x9_master',
            'hero_16x9_share',
            'short_9x16_cut',
            'instagram_4x5_feed',
          ];
    try {
      if (onUpdateContainerTags) {
        const metaValidation = validateMasterContainerTags({
          title: metaTitle,
          creator: metaCreator,
          year: metaYear,
          copyright: metaCopyright,
        });
        if (metaValidation.valid && metaValidation.parsed) {
          await onUpdateContainerTags(metaValidation.parsed);
        }
      }
      if (onStartBatchExport) {
        await onStartBatchExport({
          presets: batchPresets,
          all: true,
          startSec,
          endSec: endSec > 0 ? endSec : undefined,
          fps,
          theme: renderTheme,
          includePoster: true,
          includeContactSheet,
          concurrency,
        });
      } else {
        for (const preset of batchPresets) {
          await onStartExport({
            preset,
            startSec,
            endSec: endSec > 0 ? endSec : undefined,
            fps,
            theme: renderTheme,
            includePoster: preset === 'hero_16x9_master',
            includeContactSheet,
            concurrency,
          });
        }
      }
    } catch (err) {
      setSubmitError(
        err instanceof Error ? err.message : 'Failed to enqueue batch export.',
      );
    } finally {
      setSubmitting(false);
    }
  }, [
    standardExportBlocked,
    submitting,
    onUpdateContainerTags,
    metaTitle,
    metaCreator,
    metaYear,
    metaCopyright,
    onStartBatchExport,
    onStartExport,
    startSec,
    endSec,
    fps,
    renderTheme,
    includeContactSheet,
    concurrency,
    effectiveDestinations,
  ]);

  const handleStart = useCallback(async () => {
    if (isSelectedPresetRendering || standardExportBlocked) return;
    setSubmitError(null);
    const validation = validateExportPayload({
      selection,
      startSec,
      endSec: endSec > 0 ? endSec : undefined,
      fps,
      theme: renderTheme,
      concurrency,
      includePoster: selection === 'all_delivery_batch' ? true : includePoster,
      includeContactSheet,
      containerTags: showMetadataEditor
        ? {
            title: metaTitle,
            creator: metaCreator,
            year: metaYear,
            copyright: metaCopyright,
          }
        : undefined,
    });

    if (!validation.valid) {
      setValidationErrors(validation.errors);
      return;
    }
    setValidationErrors([]);
    setSubmitting(true);

    try {
      if (validation.containerTags && onUpdateContainerTags) {
        await onUpdateContainerTags(validation.containerTags);
      }

      if (selection === 'all_delivery_batch' && onStartBatchExport) {
        await onStartBatchExport({
          presets: validation.requests.map((r) => r.preset),
          all: true,
          startSec,
          endSec: endSec > 0 ? endSec : undefined,
          fps,
          theme: renderTheme,
          includePoster: true,
          includeContactSheet,
          concurrency,
        });
      } else {
        for (const req of validation.requests) {
          await onStartExport(req);
        }
      }
    } catch (err) {
      setSubmitError(
        err instanceof Error ? err.message : 'Failed to enqueue export job.',
      );
    } finally {
      setSubmitting(false);
    }
  }, [
    selection,
    startSec,
    endSec,
    fps,
    renderTheme,
    concurrency,
    includePoster,
    includeContactSheet,
    showMetadataEditor,
    metaTitle,
    metaCreator,
    metaYear,
    metaCopyright,
    onUpdateContainerTags,
    onStartBatchExport,
    onStartExport,
    isSelectedPresetRendering,
    standardExportBlocked,
  ]);

  if (!open) return null;

  const stageInfo = monitoredJob
    ? getEncodingStageInfo(monitoredJob.status, monitoredJob.phase)
    : null;
  const pct = monitoredJob
    ? Math.max(0, Math.min(100, Math.round(monitoredJob.progressPct)))
    : 0;
  const isJobFailed = monitoredJob?.status === 'failed';

  const hasBudgetViolation = monitoredJob
    ? monitoredJob.outputs.some(
        (out) => evaluateSizeBudget(out.sizeBytes, monitoredJob.preset, out.kind).exceedsBudget,
      )
    : false;

  const detailsLogLines = monitoredJob
    ? [
        monitoredJob.error ? `Error: ${monitoredJob.error}` : null,
        ...displayedLogs,
      ].filter((line): line is string => Boolean(line))
    : [];

  const resolveRecentJobTitle = (job: ExportJob): string => {
    const destName = (job as ExportJob & { destinationName?: string }).destinationName;
    if (destName) {
      return destName === 'Rough Cut Proxy' ? 'Rough cut' : destName;
    }
    const matchedDest = effectiveDestinations.find(
      (d) => d.presetKey === job.preset || d.id === job.preset,
    );
    if (matchedDest) return matchedDest.name;
    return getExportPresetShortTitle(job.preset);
  };

  const manifestOutputs = monitoredJob
    ? monitoredJob.outputs.filter((o) => o.filename.toLowerCase().endsWith('.json'))
    : [];
  const visibleOutputs = monitoredJob
    ? monitoredJob.outputs.filter((o) => !o.filename.toLowerCase().endsWith('.json'))
    : [];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Export"
      data-testid="export-dialog"
      data-theme={uiTheme ?? defaultTheme}
      className={className ? `vs-export-backdrop ${className}` : 'vs-export-backdrop'}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="vs-export-sheet" data-agent-id="export-sheet">
        {/* Sheet Header */}
        <header className="vs-export-header">
          <div className="vs-export-header-left">
            <h2 className="vs-export-title">
              <IconFileExport size={16} stroke={1.75} />
              Export
            </h2>
            <div className="vs-export-subtitle">
              <span>{projectTitle || projectSlug}</span>
              <span>·</span>
              <span className="vs-export-mono">{formatClockDuration(projectDurationSec)}</span>
            </div>
          </div>

          <button
            type="button"
            className="vs-btn vs-btn-ghost"
            onClick={onClose}
            aria-label="Close export sheet"
          >
            <IconX size={14} stroke={1.75} />
          </button>
        </header>

        {/* Scrollable Right-Sheet Body */}
        <div className="vs-export-body">
          {/* Calm Music Lock Refusal Notice (NO bypass / "Export anyway" button; single "Ask to restore" action) */}
          {effectiveMusicLockMismatch && (
            <div
              className="vs-music-lock-notice"
              data-testid="export-music-lock-notice"
              role="alert"
            >
              <div className="vs-exp-status">
                <span className="vs-exp-dot vs-exp-dot-err" aria-hidden="true" />
                <strong style={{ fontWeight: 600 }}>Music changed</strong>
              </div>
              <p className="vs-export-error-message" style={{ fontSize: '12px' }}>
                The timeline audio differs from Music lock. Restore the locked track before exporting.
              </p>
              <details
                className="vs-export-details"
                data-testid="export-music-lock-diff"
              >
                <summary>Show difference</summary>
                <table className="vs-music-lock-diff-table" data-testid="export-music-lock-diff-table">
                  <thead>
                    <tr>
                      <th>Field</th>
                      <th>Expected</th>
                      <th>Actual</th>
                    </tr>
                  </thead>
                  <tbody>
                    {musicLockDiffRows.map((row) => (
                      <tr key={row.field}>
                        <td>{row.field}</td>
                        <td
                          className={row.field === 'Track' ? undefined : 'vs-export-mono'}
                          data-testid={row.field === 'Track' ? 'export-music-lock-expected' : undefined}
                        >
                          {row.expected}
                        </td>
                        <td
                          className={row.field === 'Track' ? undefined : 'vs-export-mono'}
                          data-testid={row.field === 'Track' ? 'export-music-lock-actual' : undefined}
                        >
                          {row.actual}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </details>
              {onAskRestoreMusicLock && (
                <div className="vs-music-lock-actions">
                  <button
                    type="button"
                    className="vs-btn"
                    data-testid="export-music-lock-ask-restore"
                    onClick={() => onAskRestoreMusicLock(effectiveMusicLockMismatch)}
                  >
                    Ask to restore
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Destinations FIRST (Single source of truth from Settings -> Destinations; no "More presets") */}
          <section className="vs-export-section" data-agent-id="export-destinations">
            <div className="vs-export-section-head">
              <h3 className="vs-export-section-title">Destination</h3>
              <span className="vs-export-meta-text vs-export-mono">
                {selectedHeaderResolution}
              </span>
            </div>

            <div className="vs-preset-list" role="radiogroup" aria-label="Export destination">
              {effectiveDestinations.length > 0
                ? effectiveDestinations.map((dest) => {
                    const presetId = mapDestinationToPreset(dest);
                    const selected = selectedDestination?.id === dest.id;
                    const lufs =
                      typeof dest.lufsTarget === 'number' ? dest.lufsTarget : dest.targetLufs;
                    const framingLabel =
                      dest.blurredFill || dest.framingMode === 'blurred_fill'
                        ? 'Blurred fill'
                        : dest.framingMode === 'contain'
                          ? 'Letterbox'
                          : null;
                    return (
                      <button
                        key={dest.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        data-preset-option={presetId}
                        data-destination-option={dest.id}
                        data-agent-id={`destination:${dest.id}`}
                        className={`vs-preset-card${selected ? ' vs-selected' : ''}`}
                        onClick={() => {
                          setSelectedDestinationId(dest.id);
                          setSelection(presetId);
                        }}
                      >
                        <div className="vs-preset-top">
                          <span className="vs-preset-name">
                            {renderPresetIcon(presetId)}
                            {dest.name}
                          </span>
                          <span className="vs-preset-budget vs-export-mono">
                            {formatTypographicSigned(lufs, 1)} LUFS
                          </span>
                        </div>
                        <div className="vs-preset-spec">
                          <span className="vs-export-mono">
                            {dest.width}×{dest.height}
                          </span>{' '}
                          · {dest.aspect} ·{' '}
                          <span className="vs-export-mono">{dest.fps} fps</span>
                          {framingLabel ? ` · ${framingLabel}` : ''}
                          {!dest.template && !dest.isTemplate ? ' · Custom' : ''}
                        </div>
                      </button>
                    );
                  })
                : PRIMARY_EXPORT_PRESET_SPECS.map((spec) => {
                    const selected = selection === spec.id;
                    return (
                      <button
                        key={spec.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        data-preset-option={spec.id}
                        data-agent-id={`destination:${spec.id}`}
                        className={`vs-preset-card${selected ? ' vs-selected' : ''}`}
                        onClick={() => setSelection(spec.id)}
                      >
                        <div className="vs-preset-top">
                          <span className="vs-preset-name">
                            {renderPresetIcon(spec.id)}
                            {spec.title}
                          </span>
                          <span className="vs-preset-budget">{spec.budgetLabel}</span>
                        </div>
                        <div className="vs-preset-spec">
                          <span className="vs-export-mono">{spec.resolution}</span> · {spec.captionsSummary}
                        </div>
                      </button>
                    );
                  })}
            </div>
          </section>

          {/* Container Metadata Tags (16:9 Master & Batch All) */}
          {showMetadataEditor && (
            <section className="vs-export-section" data-testid="master-metadata-fields">
              <div className="vs-export-section-head">
                <h3 className="vs-export-section-title">Master metadata</h3>
                <span className="vs-export-meta-text">MP4 tags + .srt</span>
              </div>
              <div className="vs-metadata-box">
                <div className="vs-form-grid">
                  <label className="vs-field">
                    <span className="vs-field-label">Title</span>
                    <input
                      className="vs-export-input"
                      type="text"
                      value={metaTitle}
                      onChange={(e) => setMetaTitle(e.target.value)}
                      placeholder="Film title"
                    />
                  </label>
                  <label className="vs-field">
                    <span className="vs-field-label">Creator</span>
                    <input
                      className="vs-export-input"
                      type="text"
                      value={metaCreator}
                      onChange={(e) => setMetaCreator(e.target.value)}
                      placeholder="Creator name"
                    />
                  </label>
                  <label className="vs-field">
                    <span className="vs-field-label">Year</span>
                    <input
                      className="vs-export-input vs-export-mono"
                      type="text"
                      maxLength={4}
                      value={metaYear}
                      onChange={(e) => setMetaYear(e.target.value)}
                      placeholder={currentYear}
                    />
                  </label>
                  <label className="vs-field">
                    <span className="vs-field-label">Copyright</span>
                    <input
                      className="vs-export-input"
                      type="text"
                      value={metaCopyright}
                      onChange={(e) => setMetaCopyright(e.target.value)}
                      placeholder="Copyright notice"
                    />
                  </label>
                </div>
              </div>
            </section>
          )}

          {/* Options */}
          <section className="vs-export-section" data-agent-id="export-options">
            <h3 className="vs-export-section-title">Options</h3>
            <div className="vs-form-grid-3">
              <label className="vs-field">
                <span className="vs-field-label">Render theme</span>
                <select
                  className="vs-export-input"
                  value={renderTheme}
                  onChange={(e) => setRenderTheme(e.target.value as StudioTheme)}
                >
                  <option value="dark">Dark</option>
                  <option value="light">Light</option>
                </select>
              </label>
              <label className="vs-field">
                <span className="vs-field-label">Frame rate</span>
                <select
                  className="vs-export-input vs-export-mono"
                  value={fps}
                  onChange={(e) => setFps(Number(e.target.value) as FrameRate)}
                >
                  <option value={12}>12 fps</option>
                  <option value={15}>15 fps</option>
                  <option value={24}>24 fps</option>
                  <option value={25}>25 fps</option>
                  <option value={30}>30 fps</option>
                  <option value={60}>60 fps</option>
                </select>
              </label>
              <label className="vs-field">
                <span className="vs-field-label">Parallel renders</span>
                <select
                  className="vs-export-input vs-export-mono"
                  value={concurrency}
                  onChange={(e) => setConcurrency(Number(e.target.value))}
                >
                  <option value={1}>1</option>
                  <option value={2}>2</option>
                  <option value={4}>4</option>
                </select>
              </label>
            </div>

            <div className="vs-form-grid">
              <label className="vs-field">
                <span className="vs-field-label">Start (s)</span>
                <input
                  className="vs-export-input vs-export-mono"
                  type="number"
                  min={0}
                  step={0.1}
                  value={startSec}
                  onChange={(e) => setStartSec(Number(e.target.value))}
                />
              </label>
              <label className="vs-field">
                <span className="vs-field-label">End (s)</span>
                <input
                  className="vs-export-input vs-export-mono"
                  type="number"
                  min={0.1}
                  step={0.1}
                  value={endSec}
                  onChange={(e) => setEndSec(Number(e.target.value))}
                />
              </label>
            </div>

            <div className="vs-checkbox-row">
              <label className="vs-checkbox-label">
                <input
                  type="checkbox"
                  checked={selection === 'all_delivery_batch' ? true : includePoster}
                  disabled={selection === 'all_delivery_batch'}
                  onChange={(e) => setIncludePoster(e.target.checked)}
                />
                Include poster frame (.png)
              </label>
              <label className="vs-checkbox-label">
                <input
                  type="checkbox"
                  checked={includeContactSheet}
                  onChange={(e) => setIncludeContactSheet(e.target.checked)}
                />
                Include contact sheet (.png)
              </label>
            </div>
          </section>

          {/* Active Export Progress (shown live when an export is running or explicitly inspected) */}
          {monitoredJob && stageInfo && (
            <section
              className="vs-export-section"
              aria-label="Export status"
              data-agent-id="export-progress"
            >
              <div className="vs-export-section-head">
                <h3 className="vs-export-section-title">Progress</h3>
              </div>

              <div className="vs-monitor-card" data-testid="export-job-monitor">
                <div className="vs-monitor-head">
                  <span className="vs-monitor-preset">
                    {resolveRecentJobTitle(monitoredJob)}
                  </span>
                  {stageInfo.isActive && onCancelExport && (
                    <button
                      type="button"
                      className="vs-btn vs-btn-ghost vs-btn-danger"
                      onClick={() => void onCancelExport(monitoredJob.jobId)}
                    >
                      <IconPlayerStop size={14} stroke={1.75} />
                      Stop export
                    </button>
                  )}
                </div>

                {isJobFailed ? (
                  <div className="vs-export-error-inline" role="alert">
                    <div className="vs-export-error-row">
                      <p className="vs-export-error-message">
                        {formatExportErrorSentence({
                          error: monitoredJob.error,
                          logs: displayedLogs,
                        })}
                      </p>
                      <button
                        type="button"
                        className="vs-btn"
                        disabled={submitting}
                        onClick={() => void handleStart()}
                      >
                        Try again
                      </button>
                    </div>
                    <details className="vs-export-details">
                      <summary>Details</summary>
                      <pre
                        ref={logViewerRef}
                        className="vs-log-viewer"
                        data-testid="export-log-tail"
                      >
                        {detailsLogLines.length > 0
                          ? detailsLogLines.join('\n')
                          : stageInfo.detail}
                      </pre>
                    </details>
                  </div>
                ) : (
                  <>
                    <div className="vs-progress-row">
                      <div className="vs-progress-meta">
                        <span className="vs-exp-status">
                          <span className={getStageDotClass(stageInfo)} aria-hidden="true" />
                          {stageInfo.label}
                        </span>
                        {monitoredJob.status !== 'completed' && (
                          <span className="vs-progress-mono-meta">
                            {formatProgressMetaLine(monitoredJob, pct)}
                          </span>
                        )}
                      </div>

                      {monitoredJob.status !== 'completed' && monitoredJob.status !== 'cancelled' && (
                        <div
                          className="vs-progress-bar"
                          role="progressbar"
                          aria-valuenow={pct}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-label="Export progress"
                        >
                          <div
                            className="vs-progress-fill"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      )}
                    </div>

                    {monitoredJob.status === 'completed' && monitoredJob.audioVerified && (
                      <div
                        className="vs-audio-verified-row"
                        data-testid="export-audio-verified"
                      >
                        <span
                          className={`vs-exp-dot ${
                            monitoredJob.audioVerified.ok ? 'vs-exp-dot-ok' : 'vs-exp-dot-warn'
                          }`}
                          aria-hidden="true"
                        />
                        <span>
                          {monitoredJob.audioVerified.summary
                            ? replaceHyphenMinusInSummary(monitoredJob.audioVerified.summary)
                            : monitoredJob.audioVerified.lufs !== null &&
                                monitoredJob.audioVerified.lufs !== undefined
                              ? `Audio verified · ${formatTypographicSigned(monitoredJob.audioVerified.lufs, 1)} LUFS`
                              : 'Audio verified'}
                        </span>
                      </div>
                    )}

                    <details className="vs-export-details">
                      <summary>Details</summary>
                      {manifestOutputs.length > 0 && (
                        <div className="vs-output-cards" style={{ marginBottom: '6px' }}>
                          {manifestOutputs.map((out) => {
                            const artifactHref =
                              out.url && out.url.startsWith('./api/')
                                ? out.url
                                : API_ROUTES.renderArtifact(monitoredJob.projectSlug, out.filename);
                            return (
                              <div key={out.relPath} className="vs-output-card">
                                <div className="vs-output-info">
                                  <span className="vs-output-name" title={out.relPath}>
                                    {out.filename}
                                  </span>
                                  <div className="vs-output-meta-row">
                                    <span className="vs-export-mono">{formatBytesMb(out.sizeBytes)}</span>
                                  </div>
                                </div>
                                <a
                                  href={artifactHref}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="vs-btn"
                                  onClick={(e) => {
                                    if (onDownloadArtifact) {
                                      e.preventDefault();
                                      onDownloadArtifact(monitoredJob.projectSlug, out.filename);
                                    }
                                  }}
                                >
                                  <IconDownload size={14} stroke={1.75} />
                                  Download
                                </a>
                              </div>
                            );
                          })}
                        </div>
                      )}
                      <pre
                        ref={logViewerRef}
                        className="vs-log-viewer"
                        data-testid="export-log-tail"
                      >
                        {displayedLogs.length > 0
                          ? displayedLogs.join('\n')
                          : `[${stageInfo.label}] ${stageInfo.detail}`}
                      </pre>
                    </details>
                  </>
                )}

                {hasBudgetViolation && (
                  <div className="vs-exp-status" role="alert">
                    <span className="vs-exp-dot vs-exp-dot-err" aria-hidden="true" />
                    One or more share cuts exceed the 25 MB delivery limit.
                  </div>
                )}
              </div>

              {/* Output Files (excluding manifest.json, which lives under Details) */}
              {visibleOutputs.length > 0 && (
                <div className="vs-output-cards" data-testid="export-output-cards">
                  {visibleOutputs.map((out) => {
                    const budget = evaluateSizeBudget(
                      out.sizeBytes,
                      monitoredJob.preset,
                      out.kind,
                    );
                    const artifactHref =
                      out.url && out.url.startsWith('./api/')
                        ? out.url
                        : API_ROUTES.renderArtifact(monitoredJob.projectSlug, out.filename);
                    const budgetDotClass = budget.exceedsBudget
                      ? 'vs-exp-dot vs-exp-dot-err'
                      : budget.nearBudget
                        ? 'vs-exp-dot vs-exp-dot-warn'
                        : 'vs-exp-dot vs-exp-dot-ok';

                    return (
                      <div key={out.relPath} className="vs-output-card">
                        <div className="vs-output-info">
                          <span className="vs-output-name" title={out.relPath}>
                            {out.filename}
                          </span>
                          <div className="vs-output-meta-row">
                            <span className="vs-export-mono">{budget.formattedSize}</span>
                            <span className="vs-exp-status vs-exp-status-muted">
                              <span className={budgetDotClass} aria-hidden="true" />
                              {budget.badgeLabel}
                            </span>
                          </div>
                        </div>

                        <a
                          href={artifactHref}
                          target="_blank"
                          rel="noreferrer"
                          className="vs-btn"
                          onClick={(e) => {
                            if (onDownloadArtifact) {
                              e.preventDefault();
                              onDownloadArtifact(monitoredJob.projectSlug, out.filename);
                            }
                          }}
                        >
                          <IconDownload size={14} stroke={1.75} />
                          Download
                        </a>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {/* Collapsed Recent exports list (human labels, no raw job IDs, strictly scoped to this project) */}
          {recentExportJobs.length > 0 && (
            <section className="vs-export-section" data-agent-id="export-recent">
              <details className="vs-export-details" data-testid="export-recent-exports">
                <summary>
                  Recent exports ({recentExportJobs.length})
                </summary>
                <div className="vs-output-cards" style={{ marginTop: '8px' }}>
                  {recentExportJobs.map((job) => {
                    const info = getEncodingStageInfo(job.status, job.phase);
                    const age = formatRelativeExportAge(
                      job.completedAt || job.updatedAt || job.createdAt,
                    );
                    const title = resolveRecentJobTitle(job);
                    const primaryOut = job.outputs.find(
                      (o) => !o.filename.toLowerCase().endsWith('.json'),
                    );
                    const artifactHref = primaryOut
                      ? primaryOut.url && primaryOut.url.startsWith('./api/')
                        ? primaryOut.url
                        : API_ROUTES.renderArtifact(job.projectSlug, primaryOut.filename)
                      : null;
                    return (
                      <div
                        key={job.jobId}
                        className="vs-output-card"
                        data-testid="export-recent-row"
                      >
                        <div className="vs-output-info">
                          <span className="vs-output-name">
                            {title} · {info.label}
                            {age ? ` · ${age}` : ''}
                          </span>
                          {primaryOut && (
                            <div className="vs-output-meta-row">
                              <span className="vs-export-mono">
                                {formatBytesMb(primaryOut.sizeBytes)}
                              </span>
                            </div>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            className="vs-btn vs-btn-ghost"
                            onClick={() => setSelectedJobId(job.jobId)}
                          >
                            Details
                          </button>
                          {primaryOut && artifactHref && (
                            <a
                              href={artifactHref}
                              target="_blank"
                              rel="noreferrer"
                              className="vs-btn"
                              aria-label={`Download ${title}`}
                              onClick={(e) => {
                                if (onDownloadArtifact) {
                                  e.preventDefault();
                                  onDownloadArtifact(job.projectSlug, primaryOut.filename);
                                }
                              }}
                            >
                              <IconDownload size={14} stroke={1.75} />
                            </a>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </details>
            </section>
          )}

          {/* Calm Inline Validation / Submit Error */}
          {(validationErrors.length > 0 || submitError) && (
            <div className="vs-validation-inline" role="alert">
              <p className="vs-export-error-message">
                Couldn’t start this export.
              </p>
              <details className="vs-export-details" open={validationErrors.length > 0}>
                <summary>Details</summary>
                <pre className="vs-log-viewer">
                  {[...validationErrors, ...(submitError ? [submitError] : [])].join('\n')}
                </pre>
              </details>
            </div>
          )}
        </div>

        {/* Inline Rough-Cut Export Feedback (one line + single Show in Library action; no toast) */}
        {roughCutFeedback && (
          <div
            className="vs-export-hold-bar"
            data-testid="export-rough-cut-feedback"
            role={roughCutFeedback.ok ? 'status' : 'alert'}
          >
            <div className="vs-export-hold-text">
              <span
                className={`vs-exp-dot ${roughCutFeedback.ok ? 'vs-exp-dot-ok' : 'vs-exp-dot-err'}`}
                aria-hidden="true"
              />
              <span>{roughCutFeedback.message}</span>
            </div>
            {roughCutFeedback.ok && onShowRoughCutInLibrary && (
              <button
                type="button"
                className="vs-btn vs-export-hold-btn"
                data-testid="export-rough-cut-show-library"
                onClick={() => onShowRoughCutInLibrary(roughCutFeedback.libraryItemId)}
              >
                Show in Library
              </button>
            )}
          </div>
        )}

        {/* Calm Pending Generation Notice sits above the footer next to Hold */}
        {pendingGenerationCount > 0 && (
          <div
            className="vs-export-hold-bar"
            data-testid="export-pending-generations-notice"
            role="status"
          >
            <div className="vs-export-hold-text">
              <span className="vs-exp-dot vs-exp-dot-warn" aria-hidden="true" />
              <span>
                {pendingGenerationCount === 1
                  ? "1 clip is still generating. It'll be left out of this export."
                  : `${pendingGenerationCount} clips are still generating. They'll be left out of this export.`}
              </span>
            </div>
          </div>
        )}

        {/* Calm Held Shot Explanation directly above Export footer */}
        {heldSlotsBlocked && primaryHeldShot && (
          <div
            className="vs-export-hold-bar"
            data-testid="export-held-slots-notice"
            role="status"
            aria-label="Shot on HOLD"
          >
            <div className="vs-export-hold-text">
              <span className="vs-exp-dot vs-exp-dot-warn" aria-hidden="true" />
              <span>{heldSlotsReasonText}</span>
            </div>
            <button
              type="button"
              className="vs-btn vs-export-hold-btn"
              data-testid="export-show-hold-shot"
              onClick={handleShowHeldShot}
            >
              Show {primaryHeldShot.shotId}
            </button>
          </div>
        )}

        {/* Footer (32px controls; sole filled primary button in the sheet) */}
        <footer className="vs-export-footer" data-agent-id="export-footer">
          <div className="vs-export-footer-row">
            {onExportRoughCut && (
              <button
                type="button"
                className="vs-btn"
                data-testid="export-rough-cut-btn"
                disabled={roughCutBusy}
                title="Export a fast proxy rough cut"
                onClick={async () => {
                  setRoughCutBusy(true);
                  setRoughCutFeedback(null);
                  try {
                    const res = (await onExportRoughCut()) as
                      | { ok?: boolean; path?: string; libraryItemId?: string; error?: string }
                      | undefined;
                    if (res && res.ok === false) {
                      setRoughCutFeedback({
                        ok: false,
                        message: res.error || 'Rough-cut export failed.',
                      });
                    } else if (res && res.ok) {
                      setRoughCutFeedback({
                        ok: true,
                        message: 'Rough cut saved',
                        libraryItemId: res.libraryItemId,
                      });
                    }
                  } finally {
                    setRoughCutBusy(false);
                  }
                }}
              >
                <IconMovie size={14} stroke={1.75} />
                {roughCutBusy ? 'Exporting…' : 'Export rough cut'}
              </button>
            )}
            {selection !== 'all_delivery_batch' && (
              <button
                type="button"
                className="vs-btn"
                data-testid="export-all-btn"
                disabled={submitting || standardExportBlocked}
                aria-disabled={submitting || standardExportBlocked}
                title={
                  heldSlotsBlocked
                    ? heldSlotsReasonText
                    : musicLockBlocked
                      ? 'Restore the locked music track before exporting.'
                      : undefined
                }
                onClick={() => void handleExportAllBatch()}
              >
                <IconStack2 size={14} stroke={1.75} />
                Export all
              </button>
            )}
            <button
              type="button"
              className="vs-btn vs-btn-primary"
              data-testid="export-primary-btn"
              disabled={submitting || isSelectedPresetRendering || standardExportBlocked}
              aria-disabled={submitting || isSelectedPresetRendering || standardExportBlocked}
              title={
                heldSlotsBlocked
                  ? heldSlotsReasonText
                  : musicLockBlocked
                    ? 'Restore the locked music track before exporting.'
                    : undefined
              }
              onClick={() => void handleStart()}
            >
              <IconFileExport size={14} stroke={1.75} />
              {submitting
                ? 'Starting…'
                : isSelectedPresetRendering
                  ? 'Exporting…'
                  : selection === 'all_delivery_batch'
                    ? 'Export all (4)'
                    : `Export ${selectedExportButtonTitle}`}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
};

export default ExportDialog;

/// <reference types="vite/client" />
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { API_ROUTES, ExportLogsResponseSchema } from '../../shared/api-contract';
import type {
  DestinationTemplateConfig,
  ExportPreset,
  FrameRate,
  StudioTheme,
} from '../../shared/schema';
import { useStudioStore, type MusicLockMismatchInfo } from '../../state/studio-store';
import '../blends/blends.css';
import {
  ALL_EXPORT_PRESET_SPECS,
  PRIMARY_EXPORT_PRESET_SPECS,
  isExportJobActive,
  isExportSelectionActive,
  resolveDefaultMasterContainerTags,
  validateExportPayload,
  validateMasterContainerTags,
  type ExportSelectionId,
  type StudioConfigMetadataDefaults,
} from './export-helpers';
import './ExportDialog.css';


import { mapDestinationToPreset, extractMusicLockDiffRows } from './export-dialog-model';
import type { ExportDialogProps } from './export-dialog-model';

export function useExportDialog({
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
}: ExportDialogProps) {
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

  return {
    monitoredJob,
    displayedLogs,
    effectiveDestinations,
    effectiveMusicLockMismatch,
    musicLockDiffRows,
    selectedHeaderResolution,
    selectedDestination,
    setSelectedDestinationId,
    setSelection,
    selection,
    showMetadataEditor,
    metaTitle,
    setMetaTitle,
    metaCreator,
    setMetaCreator,
    metaYear,
    setMetaYear,
    currentYear,
    metaCopyright,
    setMetaCopyright,
    renderTheme,
    setRenderTheme,
    fps,
    setFps,
    concurrency,
    setConcurrency,
    startSec,
    setStartSec,
    endSec,
    setEndSec,
    includePoster,
    setIncludePoster,
    includeContactSheet,
    setIncludeContactSheet,
    submitting,
    handleStart,
    logViewerRef,
    recentExportJobs,
    setSelectedJobId,
    validationErrors,
    submitError,
    roughCutFeedback,
    heldSlotsBlocked,
    primaryHeldShot,
    heldSlotsReasonText,
    handleShowHeldShot,
    roughCutBusy,
    setRoughCutBusy,
    setRoughCutFeedback,
    standardExportBlocked,
    musicLockBlocked,
    handleExportAllBatch,
    isSelectedPresetRendering,
    selectedExportButtonTitle,
  };
}

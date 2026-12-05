import {
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';


import { formatShotSlotStatus } from '../features/slots/SlotInspectorSection';
import { findAdapterForGeneration, resolveShotCardDisplay, type ResolvedClipRefItem } from '../features/generation/generation-adapter';

import '../features/generation/generation.css';
import { formatLibraryDuration, type LibraryViewItem } from '../features/library/LibraryView';
import type { LibraryItemUsage } from '../shared/api-contract';
import {
  formatSourceTransportLine,
  type BlendRegion,
  type ChangeLogEntry,
  type ClipRef,
  type EffectRegion,
  type ExportJob,
  type MediaAsset,
  type SourceTransport,
  type TimelineClip,
} from '../shared/schema';
import { useStudioStore } from '../state/studio-store';


export interface InspectorPanelProps {
  onClose?: () => void;
}

import {
  KIND_DISPLAY,
  formatClipStatus,
  formatBlendModeLabel,
  resolveSourceTransportForClip,
} from './inspector-format';


export function useInspectorPanel({ onClose }: InspectorPanelProps) {
  const activeProject = useStudioStore((s) => s.activeProject);
  const selectedClipId = useStudioStore((s) => s.selectedClipId);
  const selectedBlendRegionId = useStudioStore((s) => s.selectedBlendRegionId);
  const selectedEffectRegionId = useStudioStore((s) => s.selectedEffectRegionId);
  const selectedLibraryItemIds = useStudioStore((s) => s.selectedLibraryItemIds);
  const libraryItems = useStudioStore((s) => s.libraryItems);
  const exportJobs = useStudioStore((s) => s.exportJobs);
  const changeLog = useStudioStore((s) => s.changeLog);
  const followChanges = useStudioStore((s) => s.followChanges);
  const engines = useStudioStore((s) => s.engines);
  const studioConfig = useStudioStore((s) => s.studioConfig);
  const lintIssues = useStudioStore((s) => s.lintIssues);
  const playheadSec = useStudioStore((s) => {
    if (s.inspectorTab === 'captions') return Math.floor(s.playheadSec * 5) / 5;
    if (s.inspectorTab === 'clip' && s.selectedClipId) {
      return s.isPlaying ? Math.round(s.playheadSec * 15) / 15 : s.playheadSec;
    }
    return -1;
  });
  const tab = useStudioStore((s) => s.inspectorTab);

  const setTab = useStudioStore((s) => s.setInspectorTab);
  const setPlayheadSec = useStudioStore((s) => s.setPlayheadSec);
  const setSelectedClipId = useStudioStore((s) => s.setSelectedClipId);
  const setTakesCompareClipId = useStudioStore((s) => s.setTakesCompareClipId);
  const setViewportMode = useStudioStore((s) => s.setViewportMode);
  const setFollowChanges = useStudioStore((s) => s.setFollowChanges);
  const undoOwnerOp = useStudioStore((s) => s.undoOwnerOp);
  const askToRevertAgentOp = useStudioStore((s) => s.askToRevertAgentOp);
  const askToRestoreOriginalRef = useStudioStore((s) => s.askToRestoreOriginalRef);
  const askToGenerate = useStudioStore((s) => s.askToGenerate);
  const askToUseTake = useStudioStore((s) => s.askToUseTake);
  const askAboutClip = useStudioStore((s) => s.askAboutClip);
  const askAboutTransition = useStudioStore((s) => s.askAboutTransition);
  const openLinkedAudioClip = useStudioStore((s) => s.openLinkedAudioClip);
  const openRegenerateComment = useStudioStore((s) => s.openRegenerateComment);
  const setCommentDraft = useStudioStore((s) => s.setCommentDraft);

  const [copiedPath, setCopiedPath] = useState(false);
  const [previewRefItem, setPreviewRefItem] = useState<ResolvedClipRefItem | null>(null);
  const copiedPathTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copiedPathTimerRef.current) {
        clearTimeout(copiedPathTimerRef.current);
        copiedPathTimerRef.current = null;
      }
    };
  }, []);

  const selectedLibraryItemId =
    selectedLibraryItemIds.length > 0
      ? selectedLibraryItemIds[selectedLibraryItemIds.length - 1]
      : null;

  const activeRegionId = selectedEffectRegionId ?? selectedBlendRegionId;

  const selectedEffectRegion: EffectRegion | null = useMemo(() => {
    if (!activeProject || !activeRegionId) return null;
    return (
      (activeProject.timeline.effectRegions ?? []).find((r) => r.id === activeRegionId) ??
      null
    );
  }, [activeProject, activeRegionId]);

  const selectedBlendRegion: BlendRegion | null = useMemo(() => {
    if (!activeProject || !activeRegionId || selectedEffectRegion) return null;
    const fromProject = (activeProject.blendRegions ?? []).find(
      (r) => r.id === activeRegionId,
    );
    if (fromProject) return fromProject;
    for (const c of activeProject.timeline.clips) {
      if (c.blendRegion && c.blendRegion.id === activeRegionId) {
        return c.blendRegion;
      }
    }
    return null;
  }, [activeProject, activeRegionId, selectedEffectRegion]);

  const selectedLibraryItem: LibraryViewItem | null = useMemo(
    () =>
      !selectedEffectRegion && !selectedBlendRegion && selectedLibraryItemId
        ? libraryItems.find((item) => item.id === selectedLibraryItemId) ?? null
        : null,
    [libraryItems, selectedLibraryItemId, selectedBlendRegion, selectedEffectRegion],
  );

  const selectedClip: TimelineClip | null = useMemo(
    () =>
      !selectedEffectRegion && !selectedBlendRegion && !selectedLibraryItem && selectedClipId
        ? activeProject?.timeline.clips.find((c) => c.id === selectedClipId) ?? null
        : null,
    [activeProject, selectedClipId, selectedLibraryItem, selectedBlendRegion, selectedEffectRegion],
  );

  const selectedClipTrack = useMemo(
    () =>
      selectedClip
        ? activeProject?.timeline.tracks.find((t) => t.id === selectedClip.trackId) ?? null
        : null,
    [activeProject, selectedClip],
  );

  // Resolve underlying MediaAsset & linked clip(s) for either Library item or Timeline clip
  const inspectedContext = useMemo(() => {
    if (!activeProject) return null;
    const tracksById = new Map(activeProject.timeline.tracks.map((t) => [t.id, t]));

    if (selectedLibraryItem) {
      const asset: MediaAsset | null =
        activeProject.mediaBin.find((m) => m.id === selectedLibraryItem.id) ?? null;

      // Clips using this Library item (from API usages or live project state)
      const directClips = activeProject.timeline.clips.filter(
        (c) =>
          c.mediaId === selectedLibraryItem.id ||
          selectedLibraryItem.usages.some((u) => u.clipId === c.id),
      );

      const usages: LibraryItemUsage[] =
        selectedLibraryItem.usages.length > 0
          ? selectedLibraryItem.usages
          : directClips.map((c) => ({
              clipId: c.id,
              clipName: c.name,
              trackId: c.trackId,
              trackName: tracksById.get(c.trackId)?.name ?? c.trackId,
              startSec: c.startSec,
              endSec: Number((c.startSec + c.durationSec).toFixed(3)),
            }));

      const primaryClip = directClips.find((c) => c.generation) ?? directClips[0] ?? null;
      const refs: ClipRef[] = [];
      const seenRef = new Set<string>();
      for (const c of directClips) {
        for (const r of [...(c.refs ?? []), ...(c.generation?.refs ?? [])]) {
          if (seenRef.has(r.id)) continue;
          seenRef.add(r.id);
          refs.push(r);
        }
      }

      const matchedRenderJob: ExportJob | null =
        selectedLibraryItem.kind === 'render'
          ? exportJobs.find((job) =>
              job.outputs.some(
                (o) =>
                  o.filename === selectedLibraryItem.name ||
                  o.relPath === selectedLibraryItem.relPath,
              ),
            ) ?? null
          : null;

      const librarySourceTransport =
        (selectedLibraryItem as LibraryViewItem & { sourceTransport?: SourceTransport })
          .sourceTransport ??
        resolveSourceTransportForClip(primaryClip, asset, studioConfig?.renderNodes ?? []);

      const isRoughCutItem =
        selectedLibraryItem.preset === 'rough_cut' ||
        selectedLibraryItem.destinationId === 'rough_cut' ||
        /rough[-_\s]?cut/i.test(`${selectedLibraryItem.name || ''} ${selectedLibraryItem.relPath || ''}`);
      const durationVal = selectedLibraryItem.durationSec ?? asset?.durationSec;
      const roughCutTitle =
        typeof durationVal === 'number' && Number.isFinite(durationVal)
          ? `Rough cut · ${formatLibraryDuration(durationVal)}`
          : 'Rough cut';

      return {
        mode: 'library' as const,
        clip: primaryClip,
        title: isRoughCutItem ? roughCutTitle : selectedLibraryItem.name,
        subtitle: isRoughCutItem
          ? 'Rough cut'
          : KIND_DISPLAY[selectedLibraryItem.kind] ?? selectedLibraryItem.kind,
        kindLabel: isRoughCutItem
          ? 'Rough cut'
          : KIND_DISPLAY[selectedLibraryItem.kind] ?? selectedLibraryItem.kind,
        isRoughCut: isRoughCutItem,
        isRender: selectedLibraryItem.kind === 'render',
        isGenerated:
          selectedLibraryItem.kind === 'generated' ||
          Boolean(primaryClip?.generation) ||
          Boolean(asset?.provenance),
        width: selectedLibraryItem.width ?? asset?.width,
        height: selectedLibraryItem.height ?? asset?.height,
        durationSec: durationVal,
        fps: asset?.fps ?? activeProject.metadata.fps,
        sizeBytes: selectedLibraryItem.sizeBytes ?? asset?.sizeBytes,
        filePath: selectedLibraryItem.absPath || selectedLibraryItem.relPath,
        relPath: selectedLibraryItem.relPath,
        addedAt: selectedLibraryItem.addedAt,
        status: primaryClip?.status ?? null,
        clipRange: null as { startSec: number; endSec: number } | null,
        generation: primaryClip?.generation ?? null,
        provenance: asset?.provenance ?? null,
        sourceTransport: isRoughCutItem ? null : librarySourceTransport,
        customSourceNote: isRoughCutItem ? 'Made with Export rough cut' : null,
        fallbackPrompt: selectedLibraryItem.prompt ?? selectedLibraryItem.generation?.prompt ?? null,
        actor: primaryClip?.createdBy ?? primaryClip?.updatedBy ?? null,
        shotCard: primaryClip?.shotCard ?? null,
        refs,
        usages,
        renderJob: matchedRenderJob,
      };
    }

    if (selectedClip) {
      const asset: MediaAsset | null = selectedClip.mediaId
        ? activeProject.mediaBin.find((m) => m.id === selectedClip.mediaId) ?? null
        : null;
      const libMatch = selectedClip.mediaId
        ? libraryItems.find((i) => i.id === selectedClip.mediaId) ?? null
        : null;
      const usages: LibraryItemUsage[] = selectedClip.mediaId
        ? activeProject.timeline.clips
            .filter((c) => c.mediaId === selectedClip.mediaId)
            .map((c) => ({
              clipId: c.id,
              clipName: c.name,
              trackId: c.trackId,
              trackName: tracksById.get(c.trackId)?.name ?? c.trackId,
              startSec: c.startSec,
              endSec: Number((c.startSec + c.durationSec).toFixed(3)),
            }))
        : [
            {
              clipId: selectedClip.id,
              clipName: selectedClip.name,
              trackId: selectedClip.trackId,
              trackName: selectedClipTrack?.name ?? selectedClip.trackId,
              startSec: selectedClip.startSec,
              endSec: Number((selectedClip.startSec + selectedClip.durationSec).toFixed(3)),
            },
          ];

      const refsMap = new Map<string, ClipRef>();
      for (const r of [...(selectedClip.refs ?? []), ...(selectedClip.generation?.refs ?? [])]) {
        refsMap.set(r.id, r);
      }

      const kindLabel = asset
        ? KIND_DISPLAY[asset.kind === 'html_scene' ? 'scene' : asset.kind]
        : selectedClipTrack?.name ?? 'Clip';

      const clipSourceTransport = resolveSourceTransportForClip(
        selectedClip,
        asset,
        studioConfig?.renderNodes ?? [],
      );

      return {
        mode: 'clip' as const,
        clip: selectedClip,
        title: selectedClip.name,
        subtitle: selectedClipTrack?.name ?? 'Timeline clip',
        kindLabel,
        isRender: false,
        isGenerated:
          asset?.kind === 'generated' ||
          Boolean(selectedClip.generation) ||
          Boolean(asset?.provenance),
        width: asset?.width ?? libMatch?.width,
        height: asset?.height ?? libMatch?.height,
        durationSec: selectedClip.durationSec,
        fps: asset?.fps ?? activeProject.metadata.fps,
        sizeBytes: asset?.sizeBytes ?? libMatch?.sizeBytes,
        filePath: libMatch?.absPath || asset?.relPath || null,
        relPath: asset?.relPath || null,
        addedAt: asset?.addedAt ?? activeProject.metadata.updatedAt,
        status: selectedClip.status ?? null,
        clipRange: {
          startSec: selectedClip.startSec,
          endSec: Number((selectedClip.startSec + selectedClip.durationSec).toFixed(3)),
        },
        generation: selectedClip.generation ?? null,
        provenance: asset?.provenance ?? null,
        sourceTransport: clipSourceTransport,
        fallbackPrompt: selectedClip.generation?.prompt ?? null,
        actor: selectedClip.createdBy ?? selectedClip.updatedBy ?? null,
        shotCard: selectedClip.shotCard ?? null,
        refs: Array.from(refsMap.values()),
        usages,
        renderJob: null as ExportJob | null,
      };
    }

    return null;
  }, [
    activeProject,
    selectedLibraryItem,
    selectedClip,
    selectedClipTrack,
    libraryItems,
    exportJobs,
    studioConfig?.renderNodes,
  ]);

  const activeCaptionTrack = useMemo(() => {
    if (!activeProject) return null;
    const id = activeProject.captions.activeTrackId;
    return (
      activeProject.captions.tracks.find((t) => t.id === id) ??
      activeProject.captions.tracks[0] ??
      null
    );
  }, [activeProject]);

  const handleCopyPath = async (pathText: string) => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(pathText);
      }
      setCopiedPath(true);
      if (copiedPathTimerRef.current) clearTimeout(copiedPathTimerRef.current);
      copiedPathTimerRef.current = setTimeout(() => {
        copiedPathTimerRef.current = null;
        setCopiedPath(false);
      }, 1600);
    } catch {
      // ignore clipboard restrictions
    }
  };

  const handleJumpToUsage = (usage: LibraryItemUsage) => {
    setViewportMode('preview');
    setPlayheadSec(usage.startSec);
    setSelectedClipId(usage.clipId);
  };

  const handleJumpToChangeClip = (entry: ChangeLogEntry) => {
    if (!activeProject || entry.changedClipIds.length === 0) return;
    const clip = activeProject.timeline.clips.find((c) =>
      entry.changedClipIds.includes(c.id),
    );
    if (!clip) return;
    setViewportMode('preview');
    setPlayheadSec(clip.startSec);
    setSelectedClipId(clip.id);
  };

  const statusDisplay = useMemo(() => {
    if (inspectedContext?.clip?.slot) {
      const slotStatus = formatShotSlotStatus(
        inspectedContext.clip.slot.status,
        inspectedContext.clip.generation?.progress,
      );
      return {
        label: slotStatus.label,
        dotClass: slotStatus.dotClass,
        rawStatus: inspectedContext.clip.slot.status,
      };
    }
    const base = formatClipStatus(inspectedContext?.status);
    if (base) {
      return {
        ...base,
        rawStatus: inspectedContext?.status ?? 'none',
      };
    }
    if (inspectedContext?.clip?.generation?.status === 'running') {
      const rawPct = inspectedContext.clip.generation.progress;
      const pct =
        typeof rawPct === 'number' && Number.isFinite(rawPct) && rawPct > 0
          ? Math.max(0, Math.min(100, Math.round(rawPct)))
          : null;
      return {
        label: pct !== null ? `Generating ${pct}%` : 'Generating',
        dotClass: 'vs-status-dot-accent vs-status-dot-breathing',
        rawStatus: 'generating',
      };
    }
    return null;
  }, [inspectedContext]);
  const matchedAdapter = useMemo(
    () => findAdapterForGeneration(inspectedContext?.generation, engines),
    [inspectedContext?.generation, engines],
  );
  const shotDisplay = useMemo(
    () =>
      resolveShotCardDisplay(
        inspectedContext?.shotCard,
        inspectedContext?.generation,
        studioConfig?.gates ?? [],
      ),
    [inspectedContext?.shotCard, inspectedContext?.generation, studioConfig?.gates],
  );
  const frameIndexing =
    activeProject?.metadata.frameIndexing ?? studioConfig?.project ?? null;

  const effectInspectorData = useMemo(() => {
    if (!selectedEffectRegion || !activeProject) return null;
    const upperClip =
      activeProject.timeline.clips.find((c) => c.id === selectedEffectRegion.upperClipId) ?? null;
    const lowerClip =
      activeProject.timeline.clips.find((c) => c.id === selectedEffectRegion.lowerClipId) ?? null;
    const durationSec = Math.max(0, selectedEffectRegion.endSec - selectedEffectRegion.startSec);
    const kindLabel =
      selectedEffectRegion.kind === 'reveal'
        ? 'Diagonal reveal'
        : selectedEffectRegion.kind === 'pip'
          ? 'Picture-in-picture'
          : 'Blend';
    return {
      region: selectedEffectRegion,
      upperClip,
      lowerClip,
      durationSec,
      kindLabel,
    };
  }, [selectedEffectRegion, activeProject]);

  const blendInspectorData = useMemo(() => {
    if (!selectedBlendRegion || !activeProject) return null;
    const upperClip =
      activeProject.timeline.clips.find((c) => c.id === selectedBlendRegion.upperClipId) ?? null;
    const lowerClip =
      activeProject.timeline.clips.find((c) => c.id === selectedBlendRegion.lowerClipId) ?? null;
    const upperAsset = upperClip?.mediaId
      ? activeProject.mediaBin.find((m) => m.id === upperClip.mediaId) ?? null
      : null;
    const upperSourceTransport = resolveSourceTransportForClip(
      upperClip,
      upperAsset,
      studioConfig?.renderNodes ?? [],
    );
    const modeLabel = formatBlendModeLabel(upperClip?.blendMode);
    return {
      region: selectedBlendRegion,
      upperClip,
      lowerClip,
      modeLabel,
      title: `${modeLabel} · ${selectedBlendRegion.duration.toFixed(1)}s`,
      sourceLine: formatSourceTransportLine(upperSourceTransport),
    };
  }, [selectedBlendRegion, activeProject, studioConfig?.renderNodes]);

  const sourceTransportLine = formatSourceTransportLine(inspectedContext?.sourceTransport);

    return {
    tab,
    setTab,
    onClose,
    effectInspectorData,
    setPlayheadSec,
    setSelectedClipId,
    setViewportMode,
    setCommentDraft,
    blendInspectorData,
    inspectedContext,
    selectedLibraryItem,
    statusDisplay,
    setTakesCompareClipId,
    askAboutClip,
    activeProject,
    matchedAdapter,
    askToGenerate,
    askToUseTake,
    openLinkedAudioClip,
    playheadSec,
    sourceTransportLine,
    askAboutTransition,
    studioConfig,
    copiedPath,
    handleCopyPath,
    frameIndexing,
    lintIssues,
    setPreviewRefItem,
    askToRestoreOriginalRef,
    openRegenerateComment,
    shotDisplay,
    handleJumpToUsage,
    activeCaptionTrack,
    changeLog,
    followChanges,
    setFollowChanges,
    handleJumpToChangeClip,
    undoOwnerOp,
    askToRevertAgentOp,
    previewRefItem,
  };
}

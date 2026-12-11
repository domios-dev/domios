import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Group, Panel, Separator } from 'react-resizable-panels';
import {
  IconAdjustments,
  IconCircleCheck,
  IconCloudOff,
  IconFileExport,
  IconLoader2,
  IconSettings,
  IconX,
} from '@tabler/icons-react';
import {
  applyThemeToDocument,
  createDomiosBridge,
  type DomiosBridgeController,
} from './bridge/domios-bridge';
import { InspectorPanel } from './components/InspectorPanel';
import { PreviewPlayer } from './components/PreviewPlayer';
import { TimelinePanel } from './components/TimelinePanel';
import { CommentComposer } from './features/comments/CommentComposer';
import { CommentThreadPopover } from './features/comments/CommentThreadPopover';
import { TakesCompareModal } from './features/blends/TakesCompareModal';
import { ExportDialog } from './features/export/ExportDialog';
import { GenerationQueuePopover } from './features/generation/GenerationQueuePopover';
import { countPendingGenerationBoxes } from './features/generation/generation-adapter';
import {
  LibraryView,
  type LibraryViewItem,
} from './features/library/LibraryView';
import {
  EmptyProjectsPage,
  ProjectSwitcher,
  type ProjectLiveActivity,
  type ProjectSwitcherItem,
} from './features/projects/ProjectSwitcher';
import { SettingsView } from './features/settings/SettingsView';
import { API_ROUTES } from './shared/api-contract';
import type { AspectRatio, FrameRate } from './shared/schema';
import { clamp, getTimelineDurationSec, roundTime } from './shared/timeline-ops';
import { isLeaseActive, useStudioStore } from './state/studio-store';

function parseUrlConfig() {
  if (typeof window === 'undefined') {
    return {
      captureMode: false,
      projectSlug: null as string | null,
      captureWidth: 1920,
      captureHeight: 1080,
    };
  }
  const params = new URLSearchParams(window.location.search);
  return {
    captureMode: params.get('mode') === 'capture',
    projectSlug: params.get('project'),
    captureWidth: Math.max(320, Number(params.get('width')) || 1920),
    captureHeight: Math.max(320, Number(params.get('height')) || 1080),
  };
}

function deriveSlug(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return false;
}

export const App: React.FC = () => {
  const urlConfig = useMemo(() => parseUrlConfig(), []);
  const bridgeRef = useRef<DomiosBridgeController | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const projects = useStudioStore((s) => s.projects);
  const activeProject = useStudioStore((s) => s.activeProject);
  const theme = useStudioStore((s) => s.theme);
  const exportDialogOpen = useStudioStore((s) => s.exportDialogOpen);
  const exportJobs = useStudioStore((s) => s.exportJobs);
  const activeExportJobId = useStudioStore((s) => s.activeExportJobId);
  const saveStatus = useStudioStore((s) => s.saveStatus);
  const sseConnected = useStudioStore((s) => s.sseConnected);
  const loading = useStudioStore((s) => s.loading);
  const loadError = useStudioStore((s) => s.loadError);
  const toastMessage = useStudioStore((s) => s.toastMessage);
  const commentMode = useStudioStore((s) => s.commentMode);
  const commentDraft = useStudioStore((s) => s.commentDraft);
  const comments = useStudioStore((s) => s.comments);
  const openThreadCommentId = useStudioStore((s) => s.openThreadCommentId);

  // M4 Viewport, Library, ProjectSwitcher, Settings & Lease
  const viewportMode = useStudioStore((s) => s.viewportMode);
  const settingsOpen = useStudioStore((s) => s.settingsOpen);
  const settingsInitialSection = useStudioStore((s) => s.settingsInitialSection);
  const libraryItems = useStudioStore((s) => s.libraryItems);
  const libraryRenders = useStudioStore((s) => s.libraryRenders);
  const importFeedbackItems = useStudioStore((s) => s.importFeedbackItems);
  const hostDragState = useStudioStore((s) => s.hostDragState);
  const libraryLoading = useStudioStore((s) => s.libraryLoading);
  const libraryError = useStudioStore((s) => s.libraryError);
  const selectedLibraryItemIds = useStudioStore((s) => s.selectedLibraryItemIds);
  const libraryFilterKind = useStudioStore((s) => s.libraryFilterKind);
  const librarySearchQuery = useStudioStore((s) => s.librarySearchQuery);
  const libraryScrollTop = useStudioStore((s) => s.libraryScrollTop);
  const projectAttentionBySlug = useStudioStore((s) => s.projectAttentionBySlug);
  const projectActivityBySlug = useStudioStore((s) => s.projectActivityBySlug);
  const activeLease = useStudioStore((s) => s.activeLease);
  const engines = useStudioStore((s) => s.engines);
  const studioConfig = useStudioStore((s) => s.studioConfig);
  const lintIssues = useStudioStore((s) => s.lintIssues);
  const lastExportMusicLockError = useStudioStore((s) => s.lastExportMusicLockError);
  const takesCompareClipId = useStudioStore((s) => s.takesCompareClipId);

  const initializeStudio = useStudioStore((s) => s.initializeStudio);
  const connectSse = useStudioStore((s) => s.connectSse);
  const loadProject = useStudioStore((s) => s.loadProject);
  const createProject = useStudioStore((s) => s.createProject);
  const duplicateProject = useStudioStore((s) => s.duplicateProject);
  const renameProject = useStudioStore((s) => s.renameProject);
  const deleteProject = useStudioStore((s) => s.deleteProject);
  const reopenProjectsFolder = useStudioStore((s) => s.reopenProjectsFolder);
  const clearProjectAttention = useStudioStore((s) => s.clearProjectAttention);
  const setExportDialogOpen = useStudioStore((s) => s.setExportDialogOpen);
  const startExport = useStudioStore((s) => s.startExport);
  const startBatchExport = useStudioStore((s) => s.startBatchExport);
  const cancelExport = useStudioStore((s) => s.cancelExport);
  const clearExportMusicLockError = useStudioStore((s) => s.clearExportMusicLockError);
  const askToRestoreMusicLock = useStudioStore((s) => s.askToRestoreMusicLock);
  const loadStudioEnginesAndConfig = useStudioStore((s) => s.loadStudioEnginesAndConfig);
  const loadProjectLint = useStudioStore((s) => s.loadProjectLint);
  const setTakesCompareClipId = useStudioStore((s) => s.setTakesCompareClipId);
  const clearToast = useStudioStore((s) => s.clearToast);
  const showToast = useStudioStore((s) => s.showToast);
  const clearLoadError = useStudioStore((s) => s.clearLoadError);
  const setCommentDraft = useStudioStore((s) => s.setCommentDraft);
  const setOpenThreadCommentId = useStudioStore((s) => s.setOpenThreadCommentId);
  const setViewportMode = useStudioStore((s) => s.setViewportMode);
  const toggleLibraryView = useStudioStore((s) => s.toggleLibraryView);
  const setSettingsOpen = useStudioStore((s) => s.setSettingsOpen);
  const loadLibrary = useStudioStore((s) => s.loadLibrary);
  const loadRenders = useStudioStore((s) => s.loadRenders);
  const uploadMediaFilesWithFeedback = useStudioStore((s) => s.uploadMediaFilesWithFeedback);
  const dismissImportFeedback = useStudioStore((s) => s.dismissImportFeedback);
  const askAgentUseOnTimeline = useStudioStore((s) => s.askAgentUseOnTimeline);
  const exportRoughCut = useStudioStore((s) => s.exportRoughCut);
  const setSelectedLibraryItemIds = useStudioStore((s) => s.setSelectedLibraryItemIds);
  const setLibraryFilterKind = useStudioStore((s) => s.setLibraryFilterKind);
  const setLibrarySearchQuery = useStudioStore((s) => s.setLibrarySearchQuery);
  const setLibraryScrollTop = useStudioStore((s) => s.setLibraryScrollTop);
  const setDraggingLibraryItem = useStudioStore((s) => s.setDraggingLibraryItem);
  const setPlayheadSec = useStudioStore((s) => s.setPlayheadSec);
  const setSelectedClipId = useStudioStore((s) => s.setSelectedClipId);
  const inspectorOpen = useStudioStore((s) => s.inspectorOpen);
  const setInspectorOpen = useStudioStore((s) => s.setInspectorOpen);
  const closeInspectorAndClearSelection = useStudioStore((s) => s.closeInspectorAndClearSelection);
  const updateContainerTags = useStudioStore((s) => s.updateContainerTags);
  const openInLibrary = useStudioStore((s) => s.openInLibrary);

  // Responsive layout width (< 900px collapses Inspector to right overlay sheet)
  const [appWidth, setAppWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1440,
  );
  const isCompact = appWidth < 900;
  const isPhoneWidth = appWidth <= 520;

  // Delayed 400ms indeterminate loading hairline under toolbar
  const [showLoadingHairline, setShowLoadingHairline] = useState(false);

  // New project right-side sheet state
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newSlugOverride, setNewSlugOverride] = useState<string | null>(null);
  const [newAspect, setNewAspect] = useState<AspectRatio>('16:9');
  const [newFps, setNewFps] = useState<FrameRate>(30);

  // Re-check lease expiry cleanly
  const [leaseTick, setLeaseTick] = useState(0);
  useEffect(() => {
    if (!activeLease) return;
    const msLeft = Date.parse(activeLease.expiresAt) - Date.now();
    if (!Number.isFinite(msLeft) || msLeft <= 0) return;
    const timer = setTimeout(() => setLeaseTick((n) => n + 1), Math.min(msLeft + 250, 60_000));
    return () => clearTimeout(timer);
  }, [activeLease, leaseTick]);

  const effectiveNewSlug = newSlugOverride ?? deriveSlug(newTitle);

  useEffect(() => {
    if (!loading) {
      setShowLoadingHairline(false);
      return;
    }
    const timer = setTimeout(() => setShowLoadingHairline(true), 400);
    return () => clearTimeout(timer);
  }, [loading]);

  // Observe root container width for <900px responsive panel collapse
  useEffect(() => {
    if (urlConfig.captureMode) return;
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w && w > 0) {
        setAppWidth(Math.floor(w));
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [urlConfig.captureMode]);

  // Global Studio shortcuts: Ctrl+, (Settings), G (Toggle Library), Esc (Close sheets / Inspector / Library -> Preview)
  // Note: Ctrl+Shift+A / Cmd+Shift+A is reserved by the Domios host bridge for host "Ask about an area".
  useEffect(() => {
    if (urlConfig.captureMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;

      // Ctrl+, / Cmd+, toggles full-viewport SettingsView
      if (mod && e.key === ',') {
        e.preventDefault();
        setSettingsOpen(!useStudioStore.getState().settingsOpen);
        return;
      }

      if (e.key === 'Escape') {
        if (newProjectOpen) {
          e.preventDefault();
          setNewProjectOpen(false);
          return;
        }
        const st = useStudioStore.getState();
        if (
          !e.defaultPrevented &&
          !st.settingsOpen &&
          !st.exportDialogOpen &&
          !st.takesCompareClipId &&
          !st.commentDraft &&
          !st.openThreadCommentId &&
          !st.commentMode &&
          !document.querySelector('[data-testid="library-preview-modal"]') &&
          !document.querySelector('[data-testid="project-switcher-popover"]')
        ) {
          if (st.inspectorOpen) {
            e.preventDefault();
            st.closeInspectorAndClearSelection();
            return;
          }
          if (st.viewportMode === 'library') {
            e.preventDefault();
            setViewportMode('preview');
          }
        }
        return;
      }

      if (mod || e.altKey || isEditableTarget(e.target)) return;

      const st = useStudioStore.getState();
      if (st.settingsOpen || st.exportDialogOpen || newProjectOpen) return;

      // G toggles Library view (never L, which is reserved for J/K/L shuttle)
      if (!e.shiftKey && e.key.toLowerCase() === 'g') {
        e.preventDefault();
        toggleLibraryView();
        return;
      }

      // Shift+Z: Fit timeline to viewport width
      if (e.shiftKey && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('vs:timeline-fit'));
        return;
      }

      const activeProj = st.activeProject;
      const totalDurSec = activeProj
        ? Math.max(
            activeProj.metadata.durationSec,
            getTimelineDurationSec(activeProj.timeline),
            1,
          )
        : 60;

      // [ and ]: Jump playhead to previous / next clip boundary across the timeline
      if (e.key === '[' || e.key === ']') {
        if (!activeProj) return;
        e.preventDefault();
        const boundaries = new Set<number>([0]);
        for (const clip of activeProj.timeline.clips) {
          boundaries.add(roundTime(Math.max(0, clip.startSec)));
          boundaries.add(roundTime(Math.max(0, clip.startSec + clip.durationSec)));
        }
        const sorted = Array.from(boundaries).sort((a, b) => a - b);
        const cur = st.playheadSec;
        const eps = 0.01;
        let target = cur;
        if (e.key === '[') {
          target = 0;
          for (let i = sorted.length - 1; i >= 0; i -= 1) {
            if (sorted[i] < cur - eps) {
              target = sorted[i];
              break;
            }
          }
        } else {
          target = sorted[sorted.length - 1] ?? totalDurSec;
          for (let i = 0; i < sorted.length; i += 1) {
            if (sorted[i] > cur + eps) {
              target = sorted[i];
              break;
            }
          }
        }
        st.pause();
        st.setPlayheadSec(clamp(target, 0, totalDurSec));
        return;
      }

      if (e.defaultPrevented) return;

      // Home / End: Jump playhead to 0 / durationSec
      if (e.key === 'Home') {
        e.preventDefault();
        e.stopImmediatePropagation();
        st.pause();
        st.setPlayheadSec(0);
        return;
      }
      if (e.key === 'End') {
        e.preventDefault();
        e.stopImmediatePropagation();
        st.pause();
        st.setPlayheadSec(totalDurSec);
        return;
      }

      // Shift+ArrowLeft / Shift+ArrowRight: Step playhead by 1.0s
      if (e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        st.pause();
        const delta = e.key === 'ArrowLeft' ? -1 : 1;
        st.setPlayheadSec(clamp(roundTime(st.playheadSec + delta), 0, totalDurSec));
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    urlConfig.captureMode,
    newProjectOpen,
    setSettingsOpen,
    setViewportMode,
    toggleLibraryView,
  ]);

  // 1. Initialize Domios Bridge (onTheme, onMessage, onHandle BEFORE ready())
  useEffect(() => {
    const controller = createDomiosBridge({
      getActiveProjectSlug: () =>
        useStudioStore.getState().activeProject?.metadata.slug ?? null,
      onThemeChange: (nextTheme) => {
        useStudioStore.getState().setTheme(nextTheme);
      },
      onControlCommand: (command) => {
        const store = useStudioStore.getState();
        switch (command.cmd) {
          case 'open_project':
            void store.loadProject(command.slug);
            break;
          case 'seek':
            store.setPlayheadSec(command.timeSec);
            break;
          case 'start_export':
            store.setExportDialogOpen(true);
            void store.startExport({
              preset: command.preset,
              includeContactSheet: false,
              includePoster: false,
              concurrency: 2,
            });
            break;
          case 'set_theme':
            applyThemeToDocument(command.theme);
            store.setTheme(command.theme);
            break;
        }
      },
      onOpenHandle: (event, meta) => {
        useStudioStore.getState().applyOpenHandle(event, meta);
      },
      onControllerChange: (info) => {
        useStudioStore.getState().setControllerInfo(info);
      },
      onHostDrag: (ev) => {
        const store = useStudioStore.getState();
        if (ev.active && ev.phase !== 'leave' && ev.phase !== 'drop') {
          store.setHostDragState({
            active: true,
            clientX: ev.clientX,
            clientY: ev.clientY,
            count: ev.count,
          });
        } else {
          store.setHostDragState(null);
        }
      },
      onHostFiles: (ev) => {
        const store = useStudioStore.getState();
        store.setHostDragState(null);
        if (ev.ok === false && (!ev.paths || ev.paths.length === 0)) {
          store.showToast(ev.message || 'Could not import dropped files.');
          return;
        }
        if (ev.paths && ev.paths.length > 0) {
          let placeOnTimeline: { trackId: string; startSec: number } | undefined;
          if (typeof ev.clientX === 'number' && typeof ev.clientY === 'number') {
            const vp = document.querySelector('[data-testid="timeline-stage-viewport"]');
            if (vp) {
              const rect = vp.getBoundingClientRect();
              const overTimeline =
                ev.clientX >= rect.left &&
                ev.clientX <= rect.right &&
                ev.clientY >= rect.top &&
                ev.clientY <= rect.bottom;
              if (overTimeline && store.activeProject) {
                const tracks = store.activeProject.timeline.tracks;
                const targetTrack =
                  tracks.find((t) => !t.locked && (t.kind === 'video' || t.kind === 'overlay')) ??
                  tracks.find((t) => !t.locked && t.kind !== 'caption');
                if (targetTrack) {
                  const zoom = store.activeProject.timeline.zoomPxPerSec || 80;
                  const sec = Math.max(0, Number(((ev.clientX - rect.left) / zoom).toFixed(2)));
                  placeOnTimeline = { trackId: targetTrack.id, startSec: sec };
                }
              }
            }
          }
          void store.importInboxFilesWithFeedback(ev.paths, placeOnTimeline);
          return;
        }
        // HTML5 drop fallback emitted by bridge.js when dropped outside LibraryView's own drop target
        if (ev.source === 'html5' && ev.browserFiles && ev.browserFiles.length > 0 && store.viewportMode !== 'library') {
          void store.uploadMediaFilesWithFeedback(ev.browserFiles);
        }
      },
    });
    bridgeRef.current = controller;
    useStudioStore.getState().setCommentBridge({
      sendAction: (name, payload) => controller.sendAction(name, payload),
      sendToAgent: (text) => controller.sendToAgent(text),
    });

    return () => {
      useStudioStore.getState().setCommentBridge(null);
      controller.dispose();
      bridgeRef.current = null;
    };
  }, []);

  // 2. Load Studio Data & Connect Relative SSE ("./api/events")
  useEffect(() => {
    void initializeStudio(urlConfig.projectSlug);
    if (urlConfig.captureMode) return;
    const disconnectSse = connectSse();
    return () => {
      disconnectSse();
    };
  }, [initializeStudio, connectSse, urlConfig.projectSlug, urlConfig.captureMode]);

  // 3. Publish compact status snapshot to window.domios.setState (throttled <= 4 Hz)
  //    Uses store.subscribe so high-frequency playhead scrubbing never re-renders App.
  useEffect(() => {
    if (urlConfig.captureMode) return;
    const publish = () => {
      if (!bridgeRef.current) return;
      const snapshot = useStudioStore.getState().getStudioStateSnapshot();
      bridgeRef.current.publishState(snapshot);
    };
    publish();
    return useStudioStore.subscribe((state, prev) => {
      if (
        state.activeProject !== prev.activeProject ||
        state.theme !== prev.theme ||
        state.playheadSec !== prev.playheadSec ||
        state.isPlaying !== prev.isPlaying ||
        state.aspectRatio !== prev.aspectRatio ||
        state.selectedClipId !== prev.selectedClipId ||
        state.exportJobs !== prev.exportJobs ||
        state.activeExportJobId !== prev.activeExportJobId
      ) {
        publish();
      }
    });
  }, [urlConfig.captureMode]);

  // Build ProjectSwitcher items with live priority activity (Failed > Rendering > Generating > Working)
  const switcherProjects = useMemo<ProjectSwitcherItem[]>(() => {
    const activeSlug = activeProject?.metadata.slug ?? null;
    const activeGenCount = activeProject
      ? activeProject.timeline.clips.filter(
          (c) =>
            c.generation?.status === 'running' ||
            c.generation?.status === 'queued' ||
            c.generation?.status === 'waiting_for_node',
        ).length
      : 0;
    const activeGenFailed = activeProject
      ? activeProject.timeline.clips.some((c) => c.generation?.status === 'failed')
      : false;
    const leaseLive = isLeaseActive(activeLease);

    const list: ProjectSwitcherItem[] = projects.map((proj) => {
      const baseActivity = projectActivityBySlug[proj.slug] ?? {};
      const merged: ProjectLiveActivity =
        proj.slug === activeSlug
          ? {
              failed: baseActivity.failed || activeGenFailed,
              renderingPct: baseActivity.renderingPct ?? null,
              generatingCount: Math.max(baseActivity.generatingCount ?? 0, activeGenCount),
              workingAgentsCount: Math.max(
                baseActivity.workingAgentsCount ?? 0,
                leaseLive ? 1 : 0,
              ),
            }
          : baseActivity;

      const hasAnyActivity =
        Boolean(merged.failed) ||
        typeof merged.renderingPct === 'number' ||
        (merged.generatingCount ?? 0) > 0 ||
        (merged.workingAgentsCount ?? 0) > 0;

      return {
        slug: proj.slug,
        title: proj.title,
        aspectRatio: proj.aspectRatio,
        durationSec: proj.durationSec,
        updatedAt: proj.updatedAt,
        revision: proj.revision,
        dir: proj.dir,
        activity: hasAnyActivity ? merged : null,
      };
    });

    if (activeProject && !list.some((p) => p.slug === activeProject.metadata.slug)) {
      list.unshift({
        slug: activeProject.metadata.slug,
        title: activeProject.metadata.title,
        aspectRatio: activeProject.metadata.canvas.aspectRatio,
        durationSec: activeProject.metadata.durationSec,
        updatedAt: activeProject.metadata.updatedAt,
        revision: activeProject.metadata.revision,
        activity: null,
      });
    }

    return list;
  }, [projects, activeProject, projectActivityBySlug, activeLease, leaseTick]);

  // Headless Playwright Capture Mode: frameless Preview Stage only
  if (urlConfig.captureMode) {
    return (
      <PreviewPlayer
        captureMode
        captureWidth={urlConfig.captureWidth}
        captureHeight={urlConfig.captureHeight}
      />
    );
  }

  const projectSlug = activeProject?.metadata.slug ?? 'domios-demo';
  const projectDurationSec = activeProject
    ? Math.max(
        activeProject.metadata.durationSec,
        getTimelineDurationSec(activeProject.timeline),
        1,
      )
    : 60;

  const runningExport = exportJobs.find(
    (j) =>
      j.status === 'queued' ||
      j.status === 'capturing' ||
      j.status === 'encoding' ||
      j.status === 'muxing',
  );

  const liveLease = isLeaseActive(activeLease) ? activeLease : null;
  const leaseAgentName = liveLease
    ? liveLease.holder.name || liveLease.holder.tab || 'Agent'
    : null;

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedSlug =
      deriveSlug(effectiveNewSlug) || `project-${Date.now().toString(36)}`;
    const title = newTitle.trim() || cleanedSlug;
    await createProject({
      slug: cleanedSlug,
      title,
      aspectRatio: newAspect,
      fps: newFps,
      theme: 'dark',
    });
    setNewTitle('');
    setNewSlugOverride(null);
    setNewProjectOpen(false);
  };

  const handleDownloadArtifact = (slug: string, filename: string) => {
    const url = API_ROUTES.renderArtifact(slug, filename);
    window.open(url, '_blank', 'noopener');
  };

  const handleLibraryDragStart = (item: LibraryViewItem) => {
    setDraggingLibraryItem({
      id: item.id,
      kind: item.kind,
      name: item.name,
      relPath: item.relPath,
      durationSec: item.durationSec,
      width: item.width,
      height: item.height,
      sceneId: item.sceneId,
      role: item.role,
      mimeType: item.mimeType,
    });
  };

  // Toolbar save / connection status (dot + word)
  const toolbarStatus = !sseConnected
    ? { label: 'Offline', kind: 'offline' as const }
    : saveStatus === 'saving'
      ? { label: 'Saving', kind: 'saving' as const }
      : { label: 'Saved', kind: 'saved' as const };

  const heldSlots = useMemo(() => {
    const clips = activeProject?.timeline.clips ?? [];
    return clips
      .filter((c) => c.slot?.status === 'hold')
      .map((c) => ({
        clipId: c.id,
        shotId: c.slot?.shotId || c.name,
        reason: c.slot?.holdReason,
      }));
  }, [activeProject?.timeline.clips]);

  const libraryProjectOptions = useMemo(
    () => switcherProjects.map((p) => ({ slug: p.slug, title: p.title })),
    [switcherProjects],
  );

  const libraryDestinationOptions = useMemo(
    () => (studioConfig?.destinations ?? []).map((d) => ({ id: d.id, name: d.name })),
    [studioConfig?.destinations],
  );

  const viewportPane = (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {/* Main Viewport Content: PreviewPlayer | LibraryView */}
      <div className="min-h-0 flex-1 overflow-hidden">
        {viewportMode === 'library' ? (
          <LibraryView
            projectSlug={projectSlug}
            items={libraryItems}
            renders={libraryRenders}
            projectOptions={libraryProjectOptions}
            destinationOptions={libraryDestinationOptions}
            selectedIds={selectedLibraryItemIds}
            onSelect={setSelectedLibraryItemIds}
            onJumpToClip={(clipId, startSec) => {
              setViewportMode('preview');
              setPlayheadSec(startSec);
              setSelectedClipId(clipId);
            }}
            onDragStartItem={handleLibraryDragStart}
            onDragEndItem={() => setDraggingLibraryItem(null)}
            activeKind={libraryFilterKind}
            onActiveKindChange={setLibraryFilterKind}
            searchQuery={librarySearchQuery}
            onSearchQueryChange={setLibrarySearchQuery}
            initialScrollTop={libraryScrollTop}
            onScrollTopChange={setLibraryScrollTop}
            loading={libraryLoading}
            error={libraryError}
            onRetry={() => void loadLibrary(projectSlug)}
            onAddFiles={(files) => uploadMediaFilesWithFeedback(files)}
            onUseOnTimeline={(item) => askAgentUseOnTimeline(item)}
            onNotify={(msg) => showToast(msg)}
            importFeedbackItems={importFeedbackItems}
            onDismissImportFeedback={dismissImportFeedback}
            hostDragActive={Boolean(hostDragState?.active)}
            onLoadRenders={() => loadRenders()}
          />
        ) : (
          <PreviewPlayer />
        )}
      </div>
    </div>
  );

  return (
    <div
      ref={rootRef}
      className="flex h-screen w-screen flex-col overflow-hidden"
      data-theme={theme}
      style={{ background: 'var(--vs-bg)', color: 'var(--vs-fg)' }}
    >
      {/* 40px Studio Toolbar */}
      <header
        data-agent-id="app-header"
        className="vs-titlebar flex items-center justify-between gap-3 px-3"
      >
        {/* Left: ProjectSwitcher (Ctrl+P) + Preview/Library mode tabs */}
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <ProjectSwitcher
            projects={switcherProjects}
            activeSlug={activeProject?.metadata.slug ?? null}
            attentionBySlug={projectAttentionBySlug}
            onSelectProject={(slug) => void loadProject(slug)}
            onNewProject={() => setNewProjectOpen(true)}
            onRenameProject={async (slug, title) => {
              await renameProject(slug, title);
            }}
            onDuplicateProject={async (slug) => {
              await duplicateProject(slug);
            }}
            onDeleteProject={async (slug) => {
              await deleteProject(slug);
            }}
            onClearAttention={clearProjectAttention}
          />

          {activeProject && !settingsOpen && (
            <>
              <div
                className="h-4 w-px shrink-0"
                style={{ background: 'var(--vs-border-subtle)' }}
              />
              <div
                className="vs-segmented shrink-0"
                role="tablist"
                aria-label="Viewport mode"
                data-agent-id="viewport-tabs"
                style={{ height: '26px', padding: '2px' }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewportMode !== 'library'}
                  data-testid="viewport-tab-preview"
                  className={`vs-segmented-btn ${viewportMode !== 'library' ? 'is-selected' : ''}`}
                  style={{ height: '22px', padding: '0 10px' }}
                  onClick={() => setViewportMode('preview')}
                >
                  Preview
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewportMode === 'library'}
                  data-testid="viewport-tab-library"
                  className={`vs-segmented-btn ${viewportMode === 'library' ? 'is-selected' : ''}`}
                  style={{ height: '22px', padding: '0 10px' }}
                  onClick={() => setViewportMode('library')}
                >
                  Library
                </button>
              </div>
            </>
          )}
        </div>

        {/* Right: Compact Inspector (>=521px), Running Export, Agent Lease, Save status, Settings icon, Export icon */}
        <div className={`flex shrink-0 items-center ${isPhoneWidth ? 'gap-1.5' : 'gap-3'}`}>
          {isCompact && !isPhoneWidth && (
            <button
              type="button"
              className={`vs-btn ${inspectorOpen ? 'vs-btn-active' : 'vs-btn-ghost'}`}
              aria-label="Toggle inspector"
              aria-pressed={inspectorOpen}
              onClick={() => setInspectorOpen(!inspectorOpen)}
            >
              <IconAdjustments size={14} stroke={1.75} />
              <span>Inspector</span>
            </button>
          )}

          {runningExport && (
            <button
              type="button"
              className="vs-btn vs-btn-ghost"
              onClick={() => setExportDialogOpen(true)}
              aria-label={`Open export sheet, rendering ${Math.round(runningExport.progressPct)}%`}
            >
              <span className="vs-status-dot vs-status-dot-accent vs-status-dot-breathing" />
              <span className="text-[12px]" style={{ color: 'var(--vs-fg)' }}>
                Rendering {Math.round(runningExport.progressPct)}%
              </span>
            </button>
          )}

          {leaseAgentName && (
            <div
              className="vs-status"
              data-testid="toolbar-lease-indicator"
              aria-live="polite"
            >
              <span className="vs-status-dot vs-status-dot-accent vs-status-dot-breathing" />
              <span>{leaseAgentName}</span>
            </div>
          )}

          <GenerationQueuePopover
            project={activeProject}
            engines={engines}
            renderNodes={studioConfig?.renderNodes ?? []}
            onSelectClip={(clipId, startSec) => {
              setViewportMode('preview');
              setPlayheadSec(startSec);
              setSelectedClipId(clipId);
            }}
          />

          {!isPhoneWidth && (
            <div className="vs-status vs-save-status" aria-live="polite" data-kind={toolbarStatus.kind}
              title={toolbarStatus.kind === 'offline' ? 'Offline: changes wait until the studio reconnects' : toolbarStatus.label}>
              {toolbarStatus.kind === 'saving' ? <IconLoader2 size={13} stroke={1.75} className="vs-spin" aria-hidden="true" />
                : toolbarStatus.kind === 'offline' ? <IconCloudOff size={13} stroke={1.75} aria-hidden="true" />
                : <IconCircleCheck size={13} stroke={1.75} aria-hidden="true" />}
              <span>{toolbarStatus.label}</span>
            </div>
          )}

          <button
            type="button"
            data-testid="toolbar-settings-btn"
            className={`vs-btn vs-btn-icon ${settingsOpen ? 'vs-btn-active' : 'vs-btn-ghost'}`}
            aria-label="Project settings (Ctrl+,)"
            aria-pressed={settingsOpen}
            title="Project settings (Ctrl+,)"
            onClick={() => setSettingsOpen(true)}
          >
            <IconSettings size={15} stroke={1.75} />
          </button>

          {/* Export is a quiet icon; the export sheet carries the one primary action. */}
          <button
            type="button"
            className="vs-btn vs-btn-icon vs-btn-ghost"
            disabled={!activeProject}
            aria-label="Export"
            data-testid="toolbar-export-btn"
            title={activeProject ? 'Export video' : 'Open a project to export'}
            onClick={() => {
              clearExportMusicLockError();
              void loadProjectLint(projectSlug);
              void loadStudioEnginesAndConfig();
              setExportDialogOpen(true);
            }}
          >
            <IconFileExport size={15} stroke={1.75} aria-hidden="true" />
          </button>
        </div>
      </header>

      {/* Main Workspace Area */}
      <main className="relative min-h-0 flex-1 overflow-hidden">
        {/* 1px Indeterminate Loading Hairline (after 400ms delay) */}
        {showLoadingHairline && (
          <div className="vs-loading-hairline" aria-hidden="true" />
        )}

        {loadError ? (
          <div className="flex h-full items-center justify-center p-6">
            <div className="vs-error-block w-full max-w-md">
              <p className="m-0">{loadError.message}</p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="vs-btn"
                  onClick={() => {
                    const slug = loadError.retrySlug ?? projectSlug;
                    clearLoadError();
                    void loadProject(slug);
                  }}
                >
                  Try again
                </button>
              </div>
              <details className="vs-error-details">
                <summary>Details</summary>
                <pre>{loadError.detail}</pre>
              </details>
            </div>
          </div>
        ) : !loading && !activeProject ? (
          <EmptyProjectsPage
            projects={switcherProjects}
            attentionBySlug={projectAttentionBySlug}
            onSelectProject={(slug) => void loadProject(slug)}
            onNewProject={() => setNewProjectOpen(true)}
            onRenameProject={async (slug, title) => {
              await renameProject(slug, title);
            }}
            onDuplicateProject={async (slug) => {
              await duplicateProject(slug);
            }}
            onDeleteProject={async (slug) => {
              await deleteProject(slug);
            }}
          />
        ) : (
          <Group orientation="vertical" className="h-full w-full">
            {/* Top Pane: Full-Width Preview|Library + Read-Only Inspector (hidden until selection) */}
            <Panel defaultSize="60%" minSize="35%">
              {isCompact || !inspectorOpen ? (
                <div className="flex h-full w-full overflow-hidden">
                  <div className="h-full min-w-0 flex-1">{viewportPane}</div>
                </div>
              ) : (
                <Group orientation="horizontal" className="h-full w-full">
                  <Panel minSize="40%">{viewportPane}</Panel>
                  <Separator className="vs-separator-h" />
                  <Panel defaultSize={300} minSize={250} maxSize={420}>
                    <InspectorPanel onClose={closeInspectorAndClearSelection} />
                  </Panel>
                </Group>
              )}
            </Panel>

            <Separator className="vs-separator-v" />

            {/* Bottom Pane: Konva 60fps Multi-Track Timeline (stays visible under both Preview & Library) */}
            <Panel defaultSize="40%" minSize="22%">
              <TimelinePanel />
            </Panel>
          </Group>
        )}

        {/* Confirmation Toast Banner (confirmations only, 4s; never on ops_applied) */}
        {toastMessage && (
          <div
            role="status"
            className="fixed right-4 bottom-4 z-40 flex items-center gap-2 rounded-lg px-3 py-2 text-[12px]"
            style={{
              background: 'var(--vs-surface-elevated)',
              border: '1px solid var(--vs-border)',
              color: 'var(--vs-fg)',
            }}
          >
            <span>{toastMessage}</span>
            <button
              type="button"
              className="vs-btn vs-btn-ghost vs-btn-icon"
              style={{ height: '22px', width: '22px', minWidth: '22px' }}
              aria-label="Dismiss notification"
              onClick={clearToast}
            >
              <IconX size={14} stroke={1.75} />
            </button>
          </div>
        )}
      </main>

      {/* Full-Viewport Settings Surface (Ctrl+, opens, Esc closes, hides timeline) */}
      {settingsOpen && (
        <SettingsView
          initialSection={settingsInitialSection}
          onClose={() => setSettingsOpen(false)}
          onProjectsFolderChanged={reopenProjectsFolder}
        />
      )}

      {/* Compact (<900px) Inspector Right-Side Overlay Sheet */}
      {isCompact && inspectorOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Inspector"
          className="vs-sheet-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeInspectorAndClearSelection();
          }}
        >
          <div className="vs-sheet" style={{ width: '300px' }}>
            <InspectorPanel onClose={closeInspectorAndClearSelection} />
          </div>
        </div>
      )}

      {/* 320px Flipping Comment Composer Popover (NEVER rendered in captureMode) */}
      {!urlConfig.captureMode && commentDraft?.composerOpen && (
        <CommentComposer
          draft={commentDraft}
          onCancel={() => setCommentDraft(null)}
        />
      )}

      {/* Comment Thread Popover (when user clicks a frame or ruler pin) */}
      {!urlConfig.captureMode &&
        openThreadCommentId &&
        !commentDraft?.composerOpen &&
        (() => {
          const openComment = comments.find((c) => c.id === openThreadCommentId);
          if (!openComment) return null;
          return (
            <CommentThreadPopover
              comment={openComment}
              onClose={() => setOpenThreadCommentId(null)}
            />
          );
        })()}

      {/* Generic 3-Pane A/B Takes Viewer (Loop 8 beats + set_active_take owner op) */}
      <TakesCompareModal
        open={Boolean(takesCompareClipId)}
        project={activeProject}
        clip={
          takesCompareClipId
            ? activeProject?.timeline.clips.find((c) => c.id === takesCompareClipId) ?? null
            : null
        }
        onClose={() => setTakesCompareClipId(null)}
      />

      {/* Export Sheet */}
      <ExportDialog
        open={exportDialogOpen}
        projectSlug={projectSlug}
        projectDurationSec={projectDurationSec}
        projectTitle={activeProject?.metadata.title}
        defaultContainerTags={activeProject?.metadata.containerTags}
        defaultTheme={activeProject?.metadata.theme ?? 'dark'}
        uiTheme={theme}
        pendingGenerationCount={countPendingGenerationBoxes(activeProject?.timeline.clips)}
        lintIssues={lintIssues}
        musicLockMismatch={lastExportMusicLockError}
        heldSlots={heldSlots}
        onExportRoughCut={() => exportRoughCut()}
        onUpdateContainerTags={updateContainerTags}
        onShowRoughCutInLibrary={(itemId) => {
          setExportDialogOpen(false);
          if (itemId) {
            openInLibrary(itemId);
          } else {
            setViewportMode('library');
            setLibraryFilterKind('preview');
          }
        }}
        destinations={studioConfig?.destinations}
        onAskRestoreMusicLock={(mismatch) => askToRestoreMusicLock(mismatch)}
        jobs={exportJobs.filter((j) => j.projectSlug === projectSlug)}
        activeJobId={activeExportJobId}
        onClose={() => {
          clearExportMusicLockError();
          setExportDialogOpen(false);
        }}
        onStartExport={async (req) => {
          await startExport(req);
        }}
        onStartBatchExport={async (req) => {
          await startBatchExport(req);
        }}
        onCancelExport={async (jobId) => {
          await cancelExport(jobId);
        }}
        onDownloadArtifact={handleDownloadArtifact}
      />

      {/* New Project Right-Side Sheet (420px) */}
      {newProjectOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="New project"
          className="vs-sheet-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setNewProjectOpen(false);
          }}
        >
          <form
            data-agent-id="new-project-sheet"
            onSubmit={(e) => void handleCreateProject(e)}
            className="vs-sheet"
          >
            <div className="vs-panel-header" style={{ height: '40px' }}>
              <span className="text-[13px] font-semibold">New project</span>
              <button
                type="button"
                className="vs-btn vs-btn-ghost vs-btn-icon"
                aria-label="Close new project sheet"
                onClick={() => setNewProjectOpen(false)}
              >
                <IconX size={14} stroke={1.75} />
              </button>
            </div>

            <div className="flex flex-1 flex-col gap-3.5 overflow-y-auto p-4">
              <label className="flex flex-col gap-1">
                <span className="vs-field-label">Title</span>
                <input
                  className="vs-input"
                  placeholder="Domios launch trailer"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  autoFocus
                  required
                />
              </label>

              <div className="grid grid-cols-2 gap-3">
                <label className="flex flex-col gap-1">
                  <span className="vs-field-label">Aspect ratio</span>
                  <select
                    className="vs-select"
                    value={newAspect}
                    onChange={(e) => setNewAspect(e.target.value as AspectRatio)}
                  >
                    <option value="16:9">16:9 Widescreen</option>
                    <option value="9:16">9:16 Vertical</option>
                    <option value="4:5">4:5 (Instagram feed)</option>
                    <option value="1:1">1:1 Square</option>
                  </select>
                </label>

                <label className="flex flex-col gap-1">
                  <span className="vs-field-label">Frame rate</span>
                  <select
                    className="vs-select"
                    value={newFps}
                    onChange={(e) => setNewFps(Number(e.target.value) as FrameRate)}
                  >
                    <option value={12}>12 fps</option>
                    <option value={15}>15 fps</option>
                    <option value={24}>24 fps</option>
                    <option value={25}>25 fps</option>
                    <option value={30}>30 fps</option>
                    <option value={60}>60 fps</option>
                  </select>
                </label>
              </div>

              <details className="text-[12px]">
                <summary className="vs-muted cursor-pointer select-none">
                  Folder name
                </summary>
                <div className="mt-2 flex flex-col gap-1">
                  <input
                    aria-label="Folder name"
                    className="vs-input vs-mono"
                    placeholder="domios-launch-trailer"
                    value={effectiveNewSlug}
                    onChange={(e) => setNewSlugOverride(e.target.value)}
                  />
                </div>
              </details>
            </div>

            <div
              className="flex shrink-0 items-center justify-end gap-2 px-4 py-3"
              style={{ borderTop: '1px solid var(--vs-border-subtle)' }}
            >
              <button
                type="button"
                className="vs-btn vs-btn-lg"
                onClick={() => setNewProjectOpen(false)}
              >
                Cancel
              </button>
              <button type="submit" className="vs-btn vs-btn-lg vs-btn-primary">
                Create
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};

export default App;

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectDoc } from '../shared/contract';
import {
  apiUrl,
  deleteProject,
  getStudioConfig,
  patchStudioConfig,
  type StudioConfigResponse,
} from './api';
import type { SaveRenderStatus } from './live';
import type { WebAudioEngine } from './transport/audio-engine';
import type { AgentCuePayload } from './transport/cue';
import { createInitialTransportState, type TransportState } from './transport/transport-state';

export const ACTIVE_PROJECT_STORAGE_KEY = 'aus.active-project';

export interface ProjectLifecycleDeps {
  isEmbed: boolean;
  projectStateReady: boolean;
  activeSlug: string | null;
  activeSlugRef: React.MutableRefObject<string | null>;
  docRef: React.MutableRefObject<ProjectDoc | null>;
  lastProjectSlugRef: React.MutableRefObject<string | null>;
  explicitProjectRef: React.MutableRefObject<boolean>;
  playRequestRef: React.MutableRefObject<number>;
  engine: WebAudioEngine;
  stopRaf: () => void;
  commitTransportState: (next: TransportState) => void;
  setActiveSlug: React.Dispatch<React.SetStateAction<string | null>>;
  setDoc: React.Dispatch<React.SetStateAction<ProjectDoc | null>>;
  setError: React.Dispatch<React.SetStateAction<string | null>>;
  setPendingProjectSwitch: React.Dispatch<
    React.SetStateAction<{ project: string; target?: string; agent: boolean } | null>
  >;
  setAgentCue: React.Dispatch<React.SetStateAction<AgentCuePayload | null>>;
  setSaveStatus: React.Dispatch<React.SetStateAction<SaveRenderStatus>>;
  setUpdatedMixRevision: React.Dispatch<React.SetStateAction<number | null>>;
  setPlayLoading: React.Dispatch<React.SetStateAction<boolean>>;
  setExportSheetOpen: React.Dispatch<React.SetStateAction<boolean>>;
  refreshProjects: () => Promise<void>;
}

/**
 * Owns active-project persistence (`localStorage` + `/api/ui-state`), cleanly leaving
 * an open project, deleting projects, and Settings live Projects folder switching.
 */
export function useProjectLifecycle({
  isEmbed,
  projectStateReady,
  activeSlug,
  activeSlugRef,
  docRef,
  lastProjectSlugRef,
  explicitProjectRef,
  playRequestRef,
  engine,
  stopRaf,
  commitTransportState,
  setActiveSlug,
  setDoc,
  setError,
  setPendingProjectSwitch,
  setAgentCue,
  setSaveStatus,
  setUpdatedMixRevision,
  setPlayLoading,
  setExportSheetOpen,
  refreshProjects,
}: ProjectLifecycleDeps) {
  const lastPersistedProjectRef = useRef<string | null>(null);
  const persistQueueRef = useRef<Promise<void>>(Promise.resolve());

  const [settingsSheetOpen, setSettingsSheetOpen] = useState(false);
  const [studioConfig, setStudioConfig] = useState<StudioConfigResponse | null>(null);
  const studioConfigRef = useRef<StudioConfigResponse | null>(null);
  studioConfigRef.current = studioConfig;
  const [studioConfigLoading, setStudioConfigLoading] = useState(false);
  const [savingProjectsRoot, setSavingProjectsRoot] = useState(false);
  const [studioConfigError, setStudioConfigError] = useState<string | null>(null);

  const enqueuePersistLastProject = useCallback(
    (project: string | null) => {
      if (isEmbed) return;
      persistQueueRef.current = persistQueueRef.current
        .then(async () => {
          await fetch(apiUrl('ui-state'), {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ lastProject: project }),
          });
        })
        .catch(() => {});
    },
    [isEmbed],
  );

  useEffect(() => {
    if (isEmbed || !projectStateReady) return;
    try {
      if (activeSlug) window.localStorage.setItem(ACTIVE_PROJECT_STORAGE_KEY, activeSlug);
      else window.localStorage.removeItem(ACTIVE_PROJECT_STORAGE_KEY);
    } catch {
      /* Storage is optional. */
    }
    if (!activeSlug || lastPersistedProjectRef.current === activeSlug) return;
    lastPersistedProjectRef.current = activeSlug;
    enqueuePersistLastProject(activeSlug);
  }, [activeSlug, isEmbed, projectStateReady, enqueuePersistLastProject]);

  const leaveOpenProject = useCallback(() => {
    stopRaf();
    engine.stop();
    playRequestRef.current += 1;
    setPlayLoading(false);
    commitTransportState(createInitialTransportState());
    explicitProjectRef.current = true;
    activeSlugRef.current = null;
    setActiveSlug(null);
    lastProjectSlugRef.current = null;
    docRef.current = null;
    setDoc(null);
    setError(null);
    setPendingProjectSwitch(null);
    setAgentCue(null);
    setSaveStatus({ kind: 'idle', label: '' });
    setUpdatedMixRevision(null);
    setExportSheetOpen(false);
    try {
      window.localStorage.removeItem(ACTIVE_PROJECT_STORAGE_KEY);
    } catch {
      /* Storage is optional. */
    }
    lastPersistedProjectRef.current = null;
    enqueuePersistLastProject(null);
  }, [
    stopRaf,
    engine,
    playRequestRef,
    setPlayLoading,
    commitTransportState,
    explicitProjectRef,
    activeSlugRef,
    setActiveSlug,
    lastProjectSlugRef,
    docRef,
    setDoc,
    setError,
    setPendingProjectSwitch,
    setAgentCue,
    setSaveStatus,
    setUpdatedMixRevision,
    setExportSheetOpen,
    enqueuePersistLastProject,
  ]);

  useEffect(() => {
    if (!settingsSheetOpen) return;
    let cancelled = false;
    setStudioConfigLoading(true);
    setStudioConfigError(null);
    void getStudioConfig()
      .then((cfg) => {
        if (cancelled) return;
        studioConfigRef.current = cfg;
        setStudioConfig(cfg);
      })
      .catch((err) => {
        if (cancelled) return;
        setStudioConfigError(
          err instanceof Error && err.message ? err.message : 'Could not load settings.',
        );
      })
      .finally(() => {
        if (!cancelled) setStudioConfigLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [settingsSheetOpen]);

  const handleDeleteProject = useCallback(
    async (slug: string): Promise<void> => {
      await deleteProject(slug);
      if (activeSlugRef.current === slug) {
        leaveOpenProject();
      } else {
        setPendingProjectSwitch((cur) => (cur?.project === slug ? null : cur));
      }
      await refreshProjects();
    },
    [activeSlugRef, leaveOpenProject, setPendingProjectSwitch, refreshProjects],
  );

  const handleCommitProjectsRoot = useCallback(
    async (nextRoot: string): Promise<void> => {
      const prevDir = studioConfigRef.current?.projectsDir ?? null;
      setSavingProjectsRoot(true);
      setStudioConfigError(null);
      try {
        const updated = await patchStudioConfig({ projectsRoot: nextRoot });
        studioConfigRef.current = updated;
        setStudioConfig(updated);
        const dirChanged = prevDir !== null && updated.projectsDir !== prevDir;
        if (dirChanged) {
          if (activeSlugRef.current !== null || docRef.current !== null) {
            leaveOpenProject();
          } else {
            setPendingProjectSwitch(null);
          }
          await refreshProjects();
        }
      } catch (err) {
        const msg = err instanceof Error && err.message ? err.message : 'Could not save projects folder.';
        setStudioConfigError(msg);
        throw err;
      } finally {
        setSavingProjectsRoot(false);
      }
    },
    [activeSlugRef, docRef, leaveOpenProject, setPendingProjectSwitch, refreshProjects],
  );

  const clearStudioConfigError = useCallback(() => setStudioConfigError(null), []);

  return {
    settingsSheetOpen,
    setSettingsSheetOpen,
    studioConfig,
    studioConfigLoading,
    savingProjectsRoot,
    studioConfigError,
    clearStudioConfigError,
    handleDeleteProject,
    handleCommitProjectsRoot,
  };
}

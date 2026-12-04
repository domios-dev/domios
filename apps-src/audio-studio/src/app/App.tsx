import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { applyPatches, enablePatches } from 'immer';
import { flushSync } from 'react-dom';

enablePatches();
import {
  IconDownload,
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarRightCollapse,
  IconLayoutBottombarCollapse,
  IconPlayerPause,
  IconPlayerPlay,
  IconPlayerStop,
  IconRepeat,
  IconX,
} from '@tabler/icons-react';
import { Group, Panel, Separator } from 'react-resizable-panels';
import type { Actor, PanelDef, PanelProps, ProjectDoc, RenderManifest, StudioEvent } from '../shared/contract';
import { AbSegment } from './AbSegment';
import { formatRelativeTime } from '../shared/change-display.mjs';
import { apiGet, apiUrl, createUiApi, getProject, listProjects, type ProjectSummary } from './api';
import {
  hasDomiosOpenApp,
  hasOpenProjectHandle,
  joinAbsoluteFilePath,
  notifyDomiosReady,
  publishDomiosState,
  readInitialOpenParams,
  subscribeOpenProject,
  type DomiosTheme,
} from './domios';
import { ExportSheet, RevealPathButton } from './ExportSheet';
import {
  formatActorName,
  formatBarRange,
  formatLegacyChangeSentence,
  formatLoopChip,
  trackVocabulary,
} from './format';
import { subscribeProjectEvents, syncKnownChanges, type ChangeEntry, type SaveRenderStatus } from './live';
import { discoverPanels, getPanelsForRegion } from './panels';
import { ProjectSwitcher } from './ProjectSwitcher';
import { useSelection } from './selection';
import { WebAudioEngine } from './transport/audio-engine';
import { subscribeCueHandle, type AgentCuePayload } from './transport/cue';
import { InspectorSection } from './transport/InspectorSection';
import { handleGlobalKeyDown, isEditableTarget } from './transport/keyboard';
import { useListeningStore } from './transport/listening-store';
import {
  beatsToSec,
  createInitialTransportState,
  formatBarBeat,
  formatTimecode,
  getListeningRevision,
  hasActiveMonitor,
  isLaneAudible,
  reduceTransport,
  secToBeats,
  syncProjectToTransport,
  toPlayheadDetail,
  totalBeatsOf,
  type LoopRange,
  type TransportCommand,
  type TransportState,
} from './transport/transport-state';

interface ProjectInfoSummary {
  revision?: number;
  lastSavedRevision?: number | null;
  renderStatus?: 'current' | 'stale' | 'rendering' | 'none';
  latestRender?: { revision?: number; path?: string } | null;
  link?: { renderRoot?: string } | null;
}

export type RightPanelTab = 'inspector' | 'changes';

interface AppChangeEntry extends ChangeEntry {
  actorKind?: Actor['kind'];
}

const ACTIVE_PROJECT_STORAGE_KEY = 'aus.active-project';

const ASK_SUMMARY_RE =
  /^(?:Asked|Replied to|Resolved|Reopened|Updated)\s+(?:a\s+question|\d+\s+questions?|question)$/i;

function resolveActorKind(
  actor: { kind?: string; label?: string } | string | undefined | null,
): Actor['kind'] {
  const raw =
    typeof actor === 'string'
      ? actor.trim().toLowerCase()
      : actor?.kind?.trim().toLowerCase();
  if (raw === 'owner') return 'owner';
  if (raw === 'system') return 'system';
  return 'agent';
}

export function isAskChangeEntry(
  entry: Pick<ChangeEntry, 'changedIds' | 'summary'>,
): boolean {
  if (entry.changedIds.length > 0) {
    return entry.changedIds.every((id) => /^(?:cmt|ask)\d+$/i.test(id));
  }
  return ASK_SUMMARY_RE.test(entry.summary.trim());
}

export const ARRANGER_HEADER_PX = 30;
export const ARRANGER_SECTIONS_PX = 24;
export const ARRANGER_RULER_PX = 28;
export const ARRANGER_LANE_PX = 52;
export const ARRANGER_MIN_HEIGHT_PX = 160;

/**
 * Default arranger height = chrome + its lanes + one empty lane, min 160px.
 */
export function computeArrangerDefaultHeightPx(doc: Pick<ProjectDoc, 'lanes' | 'sections'>): number {
  const chrome =
    ARRANGER_HEADER_PX +
    ARRANGER_RULER_PX +
    (doc.sections.length > 0 ? ARRANGER_SECTIONS_PX : 0);
  const lanesAndEmpty = (doc.lanes.length + 1) * ARRANGER_LANE_PX;
  return Math.max(ARRANGER_MIN_HEIGHT_PX, chrome + lanesAndEmpty);
}

type PanelVisibility = Record<'left' | 'right' | 'bottom', boolean>;
function readPanelVisibility(slug: string | null): PanelVisibility {
  try {
    const saved = slug ? JSON.parse(window.localStorage.getItem(`aus.visible-panels:${slug}`) ?? '{}') : {};
    return { left: saved.left === true, right: saved.right === true, bottom: saved.bottom === true };
  } catch { return { left: false, right: false, bottom: false }; }
}

export function deriveSaveStatusFromInfo(info: ProjectInfoSummary, docRevision: number): SaveRenderStatus {
  if (info.renderStatus === 'rendering') {
    return {
      kind: 'rendering',
      label: 'Rendering…',
      revision: info.lastSavedRevision ?? docRevision,
    };
  }
  const savedRev = typeof info.lastSavedRevision === 'number' ? info.lastSavedRevision : null;
  if (info.renderStatus === 'current' && savedRev !== null) {
    const rev = typeof info.latestRender?.revision === 'number' ? info.latestRender.revision : savedRev;
    return {
      kind: 'rendered',
      label: `Saved · rev ${rev}`,
      revision: rev,
    };
  }
  if (savedRev !== null && savedRev >= docRevision) {
    return {
      kind: 'saved',
      label: `Saved · rev ${savedRev}`,
      revision: savedRev,
    };
  }
  return {
    kind: 'idle',
    label: '',
    revision: docRevision,
  };
}

export interface AppProps {
  panels?: PanelDef[];
  /** Optional injectable WebAudioEngine for deterministic unit tests with a fake AudioContext. */
  audioEngine?: WebAudioEngine;
}

function renderPanel(panel: PanelDef, props: PanelProps) {
  const Component = panel.component as React.ComponentType<PanelProps>;
  return <Component key={panel.id} {...props} />;
}

function parseRightTabParam(tab: string | null): RightPanelTab | null {
  if (!tab) return null;
  const lower = tab.toLowerCase();
  if (lower === 'inspector' || lower === 'changes') {
    return lower;
  }
  return null;
}

export function App({ panels: customPanels, audioEngine: injectedEngine }: AppProps = {}) {
  const panels = useMemo(() => customPanels ?? discoverPanels(), [customPanels]);
  const leftPanels = useMemo(() => getPanelsForRegion(panels, 'left'), [panels]);
  const centreTopPanels = useMemo(() => getPanelsForRegion(panels, 'centre-top'), [panels]);
  const centreBottomPanels = useMemo(() => getPanelsForRegion(panels, 'centre-bottom'), [panels]);

  const initialOpen = useMemo(() => readInitialOpenParams(), []);
  const isEmbed = window.domios?.isEmbed === true;
  const persistedProject = useMemo(() => {
    if (isEmbed) return null;
    try {
      return window.localStorage.getItem(ACTIVE_PROJECT_STORAGE_KEY)?.trim() || null;
    } catch {
      return null;
    }
  }, [isEmbed]);
  const initialUrlOpts = useMemo(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const rawTheme = params.get('theme')?.trim().toLowerCase();
      const theme = rawTheme === 'light' || rawTheme === 'dark' || rawTheme === 'emerald' ? rawTheme : null;
      const tab = params.get('tab')?.trim() || null;
      return { theme, tab };
    } catch {
      return { theme: null as 'light' | 'dark' | 'emerald' | null, tab: null as string | null };
    }
  }, []);

  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [activeSlug, setActiveSlug] = useState<string | null>(initialOpen?.project ?? null);
  const [projectStateReady, setProjectStateReady] = useState(isEmbed);
  const explicitProjectRef = useRef(Boolean(initialOpen?.project));
  const lastPersistedProjectRef = useRef<string | null>(null);
  const persistQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [doc, setDoc] = useState<ProjectDoc | null>(null);
  const [panelState, setPanelState] = useState<{ slug: string | null; panels: PanelVisibility }>(() => ({ slug: activeSlug, panels: readPanelVisibility(activeSlug) }));
  const visiblePanels = panelState.slug === activeSlug ? panelState.panels : readPanelVisibility(activeSlug);
  const setVisiblePanels = useCallback((update: PanelVisibility | ((current: PanelVisibility) => PanelVisibility)) => {
    setPanelState((state) => {
      const current = state.slug === activeSlug ? state.panels : readPanelVisibility(activeSlug);
      const panels = typeof update === 'function' ? update(current) : update;
      if (activeSlug) try { window.localStorage.setItem(`aus.visible-panels:${activeSlug}`, JSON.stringify(panels)); } catch { /* Storage is optional. */ }
      return { slug: activeSlug, panels };
    });
  }, [activeSlug]);
  const togglePanel = useCallback((panel: keyof PanelVisibility) => {
    setVisiblePanels((current) => ({ ...current, [panel]: !current[panel] }));
  }, [setVisiblePanels]);
  const selection = useSelection((state) => state.selection);
  useEffect(() => { useSelection.getState().set(null); }, [activeSlug]);
  useEffect(() => useSelection.subscribe((state, previous) => {
    if (state.selection && state.selection !== previous.selection) {
      setRightTab('inspector');
      const selected = state.selection;
      const currentDoc = docRef.current;
      if (selected.kind === 'sample_range' || selected.kind === 'spectrogram_region') {
        setActiveBottomTab(selected.kind === 'spectrogram_region' ? 'analysis' : 'sample-editor');
      } else if (selected.kind === 'notes') {
        setActiveBottomTab('piano-roll');
      } else if (selected.kind === 'clip') {
        const clip = currentDoc?.clips.find((item) => item.id === selected.clipId);
        if (clip) setActiveBottomTab(clip.source.kind === 'pattern' ? 'piano-roll' : 'sample-editor');
      } else if (selected.kind === 'item') {
        if (currentDoc?.samples.some((item) => item.id === selected.targetId || item.slices.some((slice) => slice.id === selected.targetId))) setActiveBottomTab('sample-editor');
        else if (currentDoc?.instruments.some((item) => item.id === selected.targetId)) setActiveBottomTab('instrument');
        else if (currentDoc?.patterns.some((item) => item.id === selected.targetId)) setActiveBottomTab('piano-roll');
      }
      setVisiblePanels((current) => ({ ...current, right: true, bottom: true }));
    }
  }), [setVisiblePanels]);
  useEffect(() => {
    const importSample = () => {
      flushSync(() => setVisiblePanels((current) => ({ ...current, left: true })));
      window.dispatchEvent(new Event('aus:choose-sample'));
    };
    window.addEventListener('aus:import-sample', importSample);
    return () => window.removeEventListener('aus:import-sample', importSample);
  }, [setVisiblePanels]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const [activeBottomTab, setActiveBottomTab] = useState<string>(() => {
    if (initialUrlOpts.tab) {
      const match = centreBottomPanels.find(
        (p) => p.id === initialUrlOpts.tab || p.title.toLowerCase() === initialUrlOpts.tab?.toLowerCase(),
      );
      if (match) return match.id;
    }
    return centreBottomPanels[0]?.id ?? '';
  });
  const [rightTab, setRightTab] = useState<RightPanelTab>(
    () => parseRightTabParam(initialUrlOpts.tab) ?? 'inspector',
  );
  const [liveTheme, setLiveTheme] = useState<DomiosTheme | null>(() => window.domios?.theme ?? null);
  const [changedIds, setChangedIds] = useState<ReadonlySet<string>>(new Set());
  const [hoveredChangeIds, setHoveredChangeIds] = useState<ReadonlySet<string>>(new Set());
  const [changes, setChanges] = useState<AppChangeEntry[]>([]);
  const [undoingEntryId, setUndoingEntryId] = useState<string | null>(null);
  const [undoErrorByEntry, setUndoErrorByEntry] = useState<Record<string, string>>({});
  const [saveStatus, setSaveStatus] = useState<SaveRenderStatus>({ kind: 'idle', label: '' });
  const [pendingTarget, setPendingTarget] = useState<string | null>(
    initialOpen?.target ?? null,
  );
  const [pendingChangeEntryId, setPendingChangeEntryId] = useState<string | null>(null);

  // Transport, monitor, A/B, cue, approval, export sheet, and keyboard sheet state
  const [transport, setTransport] = useState<TransportState>(() => createInitialTransportState());
  const [mixAvailable, setMixAvailable] = useState<boolean>(false);
  const [renderingStems, setRenderingStems] = useState<boolean>(false);
  const [renderError, setRenderError] = useState('');
  const [monitorError, setMonitorError] = useState('');
  const [videoLinks, setVideoLinks] = useState<Array<{ videoProjectSlug: string; videoProjectTitle: string; revision: number }>>([]);
  const [unavailableVideoProjects, setUnavailableVideoProjects] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => { setRenderError(''); setMonitorError(''); }, [activeSlug]);
  const [renderedManifests, setRenderedManifests] = useState<RenderManifest[]>([]);
  const [musicManifests, setMusicManifests] = useState<RenderManifest[]>([]);
  const musicManifestsRef = useRef<RenderManifest[]>([]);
  const [latestMixPath, setLatestMixPath] = useState<string | null>(null);
  const [latestMixRevision, setLatestMixRevision] = useState<number | null>(null);
  const [updatedMixRevision, setUpdatedMixRevision] = useState<number | null>(null);
  const renderRootRef = useRef<string | null>(null);
  const [exportSheetOpen, setExportSheetOpen] = useState<boolean>(
    () => initialUrlOpts.tab?.toLowerCase() === 'export',
  );
  const [agentCue, setAgentCue] = useState<AgentCuePayload | null>(null);
  const [pendingProjectSwitch, setPendingProjectSwitch] = useState<{ project: string; target?: string; agent: boolean } | null>(null);
  const [playLoading, setPlayLoading] = useState(false);

  const ownEngineRef = useRef<WebAudioEngine | null>(null);
  if (!injectedEngine && !ownEngineRef.current) {
    ownEngineRef.current = new WebAudioEngine();
  }
  const engine = injectedEngine ?? ownEngineRef.current!;

  useEffect(() => {
    const revisions = [transport.ab.revA, transport.ab.revB];
    engine.setPinnedSources(activeSlug
      ? revisions.filter((revision): revision is number => revision !== null)
        .map((revision) => apiUrl(`projects/${encodeURIComponent(activeSlug)}/renders/${revision}/mix.wav`))
      : []);
  }, [engine, activeSlug, transport.ab.revA, transport.ab.revB]);

  const transportRef = useRef<TransportState>(transport);
  transportRef.current = transport;
  const docRef = useRef<ProjectDoc | null>(doc);
  docRef.current = doc;
  const activeSlugRef = useRef<string | null>(activeSlug);
  activeSlugRef.current = activeSlug;
  const playRequestRef = useRef(0);
  const renderedManifestsRef = useRef<RenderManifest[]>(renderedManifests);
  renderedManifestsRef.current = renderedManifests;

  const rafRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const targetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const changeHighlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const uiApi = useMemo(
    () =>
      createUiApi(
        () => activeSlugRef.current ?? '',
        () => docRef.current?.revision ?? 0,
      ),
    [],
  );

  useEffect(() => {
    setVideoLinks([]);
    setUnavailableVideoProjects(new Set());
    if (!activeSlug) return;
    let cancelled = false;
    void uiApi.get<{ links: Array<{ videoProjectSlug: string; videoProjectTitle: string; revision: number }> }>(`projects/${encodeURIComponent(activeSlug)}/video-links`)
      .then((result) => { if (!cancelled) setVideoLinks(Array.isArray(result.links) ? result.links : []); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [activeSlug, uiApi]);

  // Collect any --ct-* CSS variables pushed inline onto :root by the Domios host bridge.
  const readHostThemeSnapshot = useCallback((raw?: unknown) => {
    const vars: Record<string, string> = {};
    const rootStyle = document.documentElement.style;
    for (let i = 0; i < rootStyle.length; i += 1) {
      const prop = rootStyle[i];
      if (prop.startsWith('--ct-')) {
        vars[prop] = rootStyle.getPropertyValue(prop).trim();
      }
    }
    const modeAttr = document.documentElement.getAttribute('data-ct-theme');
    const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
    const rawVars = obj?.vars && typeof obj.vars === 'object' ? (obj.vars as Record<string, string>) : null;
    const mergedVars = rawVars ? { ...vars, ...rawVars } : vars;
    const mode =
      (typeof obj?.mode === 'string' && obj.mode) ||
      (typeof obj?.theme === 'string' && obj.theme) ||
      (typeof raw === 'string' && raw) ||
      modeAttr ||
      undefined;
    if (!mode && Object.keys(mergedVars).length === 0) return null;
    return {
      mode: (mode === 'light' ? 'light' : 'dark') as 'light' | 'dark',
      ...(mode ? { rawMode: mode } : {}),
      vars: mergedVars,
    };
  }, []);

  // Notify Domios host bridge once on mount, subscribe to live theme, and honour ?theme= standalone.
  useEffect(() => {
    if (initialUrlOpts.theme && !window.domios?.theme) {
      document.documentElement.setAttribute('data-ct-theme', initialUrlOpts.theme);
    }
    const initialSnap = readHostThemeSnapshot(window.domios?.theme);
    if (initialSnap) setLiveTheme(initialSnap);

    const onBridgeTheme = (theme: unknown) => {
      const snap = readHostThemeSnapshot(theme);
      if (snap) setLiveTheme(snap);
    };
    const unsubTheme = window.domios?.onTheme?.(onBridgeTheme as (t: DomiosTheme) => void);
    const onThemeEvent = (ev: Event) => {
      onBridgeTheme((ev as CustomEvent).detail ?? window.domios?.theme);
    };
    window.addEventListener('domios-theme-change', onThemeEvent);
    notifyDomiosReady();
    return () => {
      if (typeof unsubTheme === 'function') unsubTheme();
      window.removeEventListener('domios-theme-change', onThemeEvent);
    };
  }, [initialUrlOpts.theme, readHostThemeSnapshot]);

  // Publish live state (including Domios host theme when present) whenever doc or liveTheme changes.
  useEffect(() => {
    if (!doc) return;
    const snap = liveTheme ?? readHostThemeSnapshot(window.domios?.theme);
    publishDomiosState({
      project: doc.slug,
      revision: doc.revision,
      title: doc.title,
      openAppSupported: hasDomiosOpenApp(),
      openHandleSupported: hasOpenProjectHandle(),
      ...(snap ? { theme: snap } : {}),
    });
  }, [doc, liveTheme, readHostThemeSnapshot]);

  // Sync listening store + emit aus:playhead whenever transport state updates
  const commitTransportState = useCallback((next: TransportState) => {
    transportRef.current = next;
    setTransport(next);
    useListeningStore.getState().sync({
      revision: next.revision,
      playing: next.playing && next.source === 'project',
      monitor: next.monitor,
      ab: next.ab,
      loop: next.loop,
      focusedLaneId: next.focusedLaneId,
    });
    window.dispatchEvent(new CustomEvent('aus:playhead', { detail: toPlayheadDetail(next) }));
  }, []);

  const stopRaf = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const startRaf = useCallback(() => {
    stopRaf();
    const tick = () => {
      const cur = transportRef.current;
      if (!cur.playing) {
        rafRef.current = null;
        return;
      }
      if (engine.isPlaying()) {
        const posSec = engine.getCurrentPositionSec();
        if (cur.source === 'audition') {
          const next: TransportState = { ...cur, auditionSec: posSec };
          transportRef.current = next;
          setTransport(next);
          window.dispatchEvent(new CustomEvent('aus:playhead', { detail: toPlayheadDetail(next) }));
        } else {
          const nextBeat = secToBeats(posSec, cur.tempo);
          const next: TransportState = { ...cur, beat: nextBeat };
          transportRef.current = next;
          setTransport(next);
          window.dispatchEvent(new CustomEvent('aus:playhead', { detail: toPlayheadDetail(next) }));
        }
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [engine, stopRaf]);

  const mixUrlFor = useCallback((slug: string, rev: number): string => {
    const manifest = renderedManifestsRef.current.find((m) => m.revision === rev);
    if (manifest) {
      return apiUrl(`projects/${encodeURIComponent(slug)}/renders/${rev}/mix.wav`);
    }
    return apiUrl(`projects/${encodeURIComponent(slug)}/mix.wav?rev=${rev}`);
  }, []);

  const stemUrlFor = useCallback((slug: string, rev: number, stemName: string): string => {
    return apiUrl(`projects/${encodeURIComponent(slug)}/renders/${rev}/stems/${encodeURIComponent(stemName)}.wav`);
  }, []);

  // Load list of rendered revisions for A/B & stems
  const refreshRenderedManifests = useCallback(
    async (slugToLoad: string) => {
      try {
        const res = await uiApi.get<{ renders?: RenderManifest[]; questionRevisions?: number[] }>(
          `projects/${encodeURIComponent(slugToLoad)}/renders`,
        );
        if (activeSlugRef.current !== slugToLoad) return [];
        const list = Array.isArray(res?.renders) ? [...res.renders].sort((a, b) => b.revision - a.revision) : [];
        setRenderedManifests(list);
        renderedManifestsRef.current = list;
        const questionRevisions = new Set(res?.questionRevisions ?? []);
        const music = list.filter(manifest => !questionRevisions.has(manifest.revision));
        setMusicManifests(music);
        musicManifestsRef.current = music;

        // Decode the newest mix off the Play gesture. If the owner is already
        // listening, move to it only after decode completes; the current source
        // remains audible while a render is still being produced/decoded.
        const newest = list[0];
        if (newest) {
          const newestUrl = apiUrl(`projects/${encodeURIComponent(slugToLoad)}/renders/${newest.revision}/mix.wav`);
          engine.prepareStream(newestUrl);
          void engine.preload(newestUrl).then(async (buffer) => {
            if (!buffer || activeSlugRef.current !== slugToLoad) return;
            if (renderedManifestsRef.current[0]?.revision !== newest.revision) return;
            const playing = transportRef.current;
            if (!playing.playing || playing.source !== 'project' || hasActiveMonitor(playing.monitor)) return;
            if (engine.getActiveUrls().includes(newestUrl)) return;
            const switched = await engine.switchMixCrossfade({
              url: newestUrl,
              fallbackOffsetSec: beatsToSec(playing.beat, playing.tempo),
              loopOn: Boolean(playing.loop?.on),
              loopStartSec: playing.loop ? beatsToSec(playing.loop.startBeat, playing.tempo) : 0,
              loopEndSec: playing.loop
                ? beatsToSec(playing.loop.endBeat, playing.tempo)
                : beatsToSec(totalBeatsOf(playing.bars, playing.tempo.sig), playing.tempo),
            });
            if (switched && activeSlugRef.current === slugToLoad && renderedManifestsRef.current[0]?.revision === newest.revision) {
              setUpdatedMixRevision(newest.revision);
              startRaf();
            }
          });
        }

        // Preload top two renders for gapless A/B and initialize A/B defaults when >= 2 renders exist
        if (music.length >= 2) {
          const curAb = transportRef.current.ab;
          if (curAb.revA !== music[1].revision || curAb.revB !== music[0].revision) {
            const nextState: TransportState = {
              ...transportRef.current,
              ab: {
                enabled: false,
                active: 'A',
                revA: music[1].revision,
                revB: music[0].revision,
              },
            };
            commitTransportState(nextState);
          }
          engine.prepareStream(apiUrl(`projects/${encodeURIComponent(slugToLoad)}/renders/${music[0].revision}/mix.wav`));
          engine.prepareStream(apiUrl(`projects/${encodeURIComponent(slugToLoad)}/renders/${music[1].revision}/mix.wav`));
        }
        return list;
      } catch {
        if (activeSlugRef.current !== slugToLoad) return [];
        setRenderedManifests([]);
        renderedManifestsRef.current = [];
        setMusicManifests([]);
        musicManifestsRef.current = [];
        return [];
      }
    },
    [commitTransportState, engine, startRaf, uiApi],
  );

  // Ensure stems are rendered for the active revision when monitor solo/mute is engaged
  const ensureRenderedStems = useCallback(
    async (slug: string, rev: number): Promise<RenderManifest | null> => {
      const existing = renderedManifestsRef.current.find((m) => m.revision === rev);
      if (existing && existing.stems.length > 0) return existing;

      setMonitorError('');
      setRenderingStems(true);
      useListeningStore.getState().sync({ renderingStems: true });
      try {
        if (!existing && rev === docRef.current?.revision) {
          await uiApi.post(`projects/${encodeURIComponent(slug)}/render`, { wait: true, by: 'monitor' });
        }
        const res = await uiApi.post<{ render?: RenderManifest }>(`projects/${encodeURIComponent(slug)}/renders/${rev}/stems`, {});
        const list = await refreshRenderedManifests(slug);
        const result = res?.render ?? list.find((m) => m.revision === rev) ?? null;
        if (!result?.stems.length) throw new Error('No monitor stems are available.');
        return result;
      } catch (error) {
        if (activeSlugRef.current === slug) setMonitorError(error instanceof Error ? error.message : 'Could not prepare monitor audio');
        return null;
      } finally {
        setRenderingStems(false);
        useListeningStore.getState().sync({ renderingStems: false });
      }
    },
    [refreshRenderedManifests, uiApi],
  );

  const startProjectAudio = useCallback(
    async (state: TransportState, offsetBeat: number, gaplessSwitch = false) => {
      const slug = activeSlugRef.current;
      const currentDoc = docRef.current;
      if (!slug || !currentDoc) return;

      const offsetSec = beatsToSec(offsetBeat, state.tempo);
      const loopOn = Boolean(state.loop?.on);
      const loopStartSec = state.loop ? beatsToSec(state.loop.startBeat, state.tempo) : 0;
      const loopEndSec = state.loop
        ? beatsToSec(state.loop.endBeat, state.tempo)
        : beatsToSec(totalBeatsOf(state.bars, state.tempo.sig), state.tempo);

      const onEnded = () => {
        const latest = transportRef.current;
        if (latest.playing && latest.source === 'project') {
          stopRaf();
          commitTransportState({ ...latest, playing: false });
        }
      };

      const targetRev = getListeningRevision(state);

      if (hasActiveMonitor(state.monitor) && currentDoc.lanes.length > 0) {
        const manifest = await ensureRenderedStems(slug, targetRev);
        if (!manifest || manifest.stems.length === 0) {
          stopRaf();
          commitTransportState({ ...transportRef.current, playing: false });
          return;
        }
        const stems = currentDoc.lanes.map((lane) => {
          const entry = manifest.stems.find((s) => s.lane === lane.id || s.name === lane.stem);
          const stemName = entry?.name ?? lane.stem;
          return {
            laneId: lane.id,
            url: stemUrlFor(slug, manifest.revision, stemName),
            audible: isLaneAudible(lane.id, state.monitor),
          };
        });
        const ok = await engine.startStems({
          stems,
          offsetSec,
          loopOn,
          loopStartSec,
          loopEndSec,
          onEnded,
        });
        if (ok) startRaf();
        else {
          if (activeSlugRef.current === slug) setMonitorError('The monitor audio could not be played.');
          stopRaf();
          commitTransportState({ ...transportRef.current, playing: false });
        }
        return;
      }

      let url = mixUrlFor(slug, targetRev);
      // Revision churn can race autosave while a newer WAV is still decoding.
      // Start from an already decoded revision immediately; the newest revision
      // is swapped in by refreshRenderedManifests when its decode completes.
      if (!engine.hasCached(url) && !state.ab.enabled) {
        const warm = renderedManifestsRef.current.find((manifest) =>
          engine.hasCached(mixUrlFor(slug, manifest.revision)),
        );
        if (warm) url = mixUrlFor(slug, warm.revision);
      }
      const ok = gaplessSwitch
        ? await engine.switchMixGapless({
            url,
            fallbackOffsetSec: offsetSec,
            loopOn,
            loopStartSec,
            loopEndSec,
            onEnded,
          })
        : await engine.startMix({
            url,
            offsetSec,
            loopOn,
            loopStartSec,
            loopEndSec,
            onEnded,
          });
      if (ok) {
        startRaf();
      } else {
        stopRaf();
        commitTransportState({ ...transportRef.current, playing: false });
      }
    },
    [commitTransportState, engine, ensureRenderedStems, mixUrlFor, startRaf, stemUrlFor, stopRaf],
  );

  // Execute a transport command through the pure state machine + thin Web Audio adapter
  const executeTransportCommand = useCallback(
    (cmd: TransportCommand) => {
      const prev = transportRef.current;
      let syncedPrev = prev;
      if (prev.playing && prev.source === 'project' && engine.isPlaying()) {
        const liveBeat = secToBeats(engine.getCurrentPositionSec(), prev.tempo);
        syncedPrev = { ...prev, beat: liveBeat };
      }

      const { state: next, effect } = reduceTransport(syncedPrev, cmd);
      commitTransportState(next);

      if (effect.type === 'stop-audio') {
        stopRaf();
        engine.stop();
        return;
      }

      if (effect.type === 'play-project') {
        const requestId = ++playRequestRef.current;
        setPlayLoading(true);
        // Resume synchronously from the gesture before any asynchronous decode can begin.
        void engine.ensureResumed();
        void startProjectAudio(next, effect.offsetBeat, false).finally(() => {
          if (playRequestRef.current === requestId) setPlayLoading(false);
        });
        return;
      }

      if (effect.type === 'update-loop') {
        const loopOn = Boolean(next.loop?.on);
        const startSec = next.loop ? beatsToSec(next.loop.startBeat, next.tempo) : 0;
        const endSec = next.loop
          ? beatsToSec(next.loop.endBeat, next.tempo)
          : beatsToSec(totalBeatsOf(next.bars, next.tempo.sig), next.tempo);
        engine.updateLoop(loopOn, startSec, endSec);
        return;
      }

      if (effect.type === 'switch-ab') {
        void startProjectAudio(next, next.beat, true);
        return;
      }

      if (effect.type === 'update-monitor') {
        const slug = activeSlugRef.current;
        const currentDoc = docRef.current;
        if (!slug || !currentDoc) return;

        // Preload stems eagerly whenever monitor is turned on (never wait for Play!)
        if (hasActiveMonitor(next.monitor)) {
          const targetRev = getListeningRevision(next);
          const existing = renderedManifestsRef.current.find((m) => m.revision === targetRev);
          if (existing && existing.stems.length > 0) {
            void engine.preloadMany(
              existing.stems.map((s) => stemUrlFor(slug, existing.revision, s.name)),
            );
          } else {
            void ensureRenderedStems(slug, targetRev);
          }
        }

        if (next.playing && next.source === 'project') {
          if (hasActiveMonitor(next.monitor) && engine.getMode() === 'stems') {
            const audibleMap: Record<string, boolean> = {};
            for (const lane of currentDoc.lanes) {
              audibleMap[lane.id] = isLaneAudible(lane.id, next.monitor);
            }
            engine.updateStemGains(audibleMap);
          } else {
            void startProjectAudio(next, next.beat, false);
          }
        }
        return;
      }

      if (effect.type === 'play-audition') {
        const slug = activeSlugRef.current;
        if (!slug) return;
        const url = apiUrl(`projects/${encodeURIComponent(slug)}/samples/${encodeURIComponent(effect.audition.sampleId)}/audio`);
        void engine
          .startAudition({
            url,
            startSec: effect.audition.startSec,
            endSec: effect.audition.endSec,
            loop: effect.audition.loop,
            onEnded: () => {
              const cur = transportRef.current;
              if (cur.source === 'audition') {
                stopRaf();
                commitTransportState({
                  ...cur,
                  playing: false,
                  source: 'project',
                  audition: null,
                  auditionSec: 0,
                });
              }
            },
          })
          .then((ok) => {
            if (ok) startRaf();
            else {
              stopRaf();
              commitTransportState({
                ...transportRef.current,
                playing: false,
                source: 'project',
                audition: null,
                auditionSec: 0,
              });
            }
          });
      }
    },
    [commitTransportState, engine, ensureRenderedStems, startProjectAudio, startRaf, stemUrlFor, stopRaf],
  );

  // Warm & resume AudioContext on first user interaction so Play/Space has zero resume delay
  useEffect(() => {
    const unlock = () => {
      void engine.ensureResumed();
    };
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('keydown', unlock, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
  }, [engine]);

  // Listen for view -> shell `aus:transport` commands (CONTRACT §14.1)
  useEffect(() => {
    const onTransport = (ev: Event) => {
      const detail = (ev as CustomEvent<TransportCommand>).detail;
      if (!detail || typeof detail.cmd !== 'string') return;
      executeTransportCommand(detail);
    };
    window.addEventListener('aus:transport', onTransport);
    return () => window.removeEventListener('aus:transport', onTransport);
  }, [executeTransportCommand]);

  // Global DAW keyboard shortcuts (CONTRACT §14.4 & §14.7)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !isEditableTarget(e.target) && !isEditableTarget(document.activeElement)) {
        const panel = ({ '1': 'left', '2': 'right', '3': 'bottom' } as const)[e.key as '1' | '2' | '3'];
        if (panel) { e.preventDefault(); togglePanel(panel); return; }
      }
      if (e.key === 'Escape' && !isEditableTarget(e.target)) setVisiblePanels({ left: false, right: false, bottom: false });
      const currentDoc = docRef.current;
      const cur = transportRef.current;
      handleGlobalKeyDown(e, {
        sig: currentDoc?.tempo.sig ?? cur.tempo.sig,
        loopOn: Boolean(cur.loop?.on),
        selection: useSelection.getState().selection,
        focusedLaneId: cur.focusedLaneId,
        sections: currentDoc?.sections ?? [],
        dispatch: executeTransportCommand,
        clearSelection: () => useSelection.getState().set(null),
      });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [executeTransportCommand, togglePanel, setVisiblePanels]);

  // Subscribe to `cue` open handle (CONTRACT §14.5) — NEVER auto-plays or moves playhead!
  useEffect(() => {
    return subscribeCueHandle((cue) => {
      if (cue.project && activeSlugRef.current && cue.project !== activeSlugRef.current) {
        return;
      }
      setAgentCue(cue);
    });
  }, []);

  useEffect(() => {
    if (isEmbed) return;
    let cancelled = false;
    void Promise.all([
      listProjects().catch(() => []),
      apiGet<{ lastProject: string | null }>('ui-state').catch(() => ({ lastProject: null })),
    ]).then(([list, state]) => {
      if (cancelled) return;
      if (!explicitProjectRef.current) {
        const serverProject = list.some((project) => project.slug === state.lastProject) ? state.lastProject : null;
        setActiveSlug(serverProject ?? persistedProject);
      }
      setProjectStateReady(true);
    });
    return () => { cancelled = true; };
  }, [isEmbed, persistedProject]);

  useEffect(() => {
    if (isEmbed || !projectStateReady) return;
    try {
      if (activeSlug) window.localStorage.setItem(ACTIVE_PROJECT_STORAGE_KEY, activeSlug);
      else window.localStorage.removeItem(ACTIVE_PROJECT_STORAGE_KEY);
    } catch { /* Storage is optional. */ }
    if (!activeSlug || lastPersistedProjectRef.current === activeSlug) return;
    lastPersistedProjectRef.current = activeSlug;
    const project = activeSlug;
    persistQueueRef.current = persistQueueRef.current.then(async () => {
      await fetch(apiUrl('ui-state'), {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ lastProject: project }),
      });
    }).catch(() => {});
  }, [activeSlug, isEmbed, projectStateReady]);

  const requestProjectSwitch = useCallback((project: string, target?: string, agent = false) => {
    explicitProjectRef.current = true;
    if (transportRef.current.playing && transportRef.current.source === 'project') {
      setPendingProjectSwitch({ project, target, agent });
      return;
    }
    setActiveSlug(project);
    setPendingTarget(target ?? null);
    setPendingProjectSwitch(null);
  }, []);

  // Load the list without adopting its backend-context order as an owner selection.
  const refreshProjects = useCallback(async () => {
    try {
      const list = await listProjects();
      setProjects(list);
    } catch (err) {
      setError((err as Error).message || 'Could not load projects.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshProjects();
  }, [refreshProjects]);

  // Load active project document whenever activeSlug changes (preserving playhead on same-project rev bumps).
  const lastProjectSlugRef = useRef<string | null>(null);
  const refreshDoc = useCallback(
    async (slugToLoad: string) => {
      try {
        const loaded = await getProject(slugToLoad);
        if (activeSlugRef.current !== slugToLoad) return;
        if (docRef.current?.slug === slugToLoad && docRef.current.revision > loaded.revision) return;
        setDoc(loaded);
        docRef.current = loaded;
        setError(null);
        setSaveStatus((prev) =>
          prev.revision === loaded.revision
            ? prev
            : { kind: 'idle', label: '', revision: loaded.revision },
        );

        if (lastProjectSlugRef.current !== slugToLoad) {
          lastProjectSlugRef.current = slugToLoad;
          stopRaf();
          engine.stop();
          const currentAb = transportRef.current.ab;
          const manifests = musicManifestsRef.current;
          const initialAb =
            currentAb.revA !== null || currentAb.revB !== null
              ? currentAb
              : manifests.length >= 2
                ? { enabled: false, active: 'A' as const, revA: manifests[1].revision, revB: manifests[0].revision }
                : { enabled: false, active: 'A' as const, revA: null, revB: null };
          const fresh = syncProjectToTransport(
            {
              ...createInitialTransportState({
                tempo: loaded.tempo,
                bars: loaded.bars,
                revision: loaded.revision,
              }),
              ab: initialAb,
            },
            loaded,
          );
          commitTransportState(fresh);
          setAgentCue(null);
        } else {
          const preserved = syncProjectToTransport(transportRef.current, loaded);
          commitTransportState(preserved);
        }
      } catch (err) {
        if (activeSlugRef.current === slugToLoad) {
          setError((err as Error).message || `Could not load project "${slugToLoad}".`);
        }
      } finally {
        setLoading(false);
      }
    },
    [commitTransportState, engine, stopRaf],
  );

  useEffect(() => {
    syncKnownChanges(changes);
  }, [changes]);

  useEffect(() => {
    if (!activeSlug) {
      setDoc(null);
      setChanges([]);
      setRenderedManifests([]);
      renderedManifestsRef.current = [];
      setMusicManifests([]);
      musicManifestsRef.current = [];
      setLatestMixPath(null);
      setLatestMixRevision(null);
      return;
    }
    setChanges([]);
    setUndoErrorByEntry({});
    setRenderedManifests([]);
    renderedManifestsRef.current = [];
    setMusicManifests([]);
    musicManifestsRef.current = [];
    setLatestMixPath(null);
    setLatestMixRevision(null);
    setUpdatedMixRevision(null);
    transportRef.current = {
      ...transportRef.current,
      ab: { enabled: false, active: 'A', revA: null, revB: null },
    };
    void refreshDoc(activeSlug);
    void refreshRenderedManifests(activeSlug);

    let cancelled = false;
    void uiApi
      .get<{
        entries?: Array<{
          entryId?: string;
          revision?: number;
          actor?: { kind?: string; label?: string } | string;
          summary?: string;
          at?: string;
          changedIds?: string[];
        }>;
      }>(`projects/${encodeURIComponent(activeSlug)}/log?limit=50`)
      .then(async (res) => {
        if (cancelled || !Array.isArray(res?.entries) || res.entries.length === 0) return;
        const historyDoc = docRef.current?.slug === activeSlug ? docRef.current : await getProject(activeSlug);
        if (cancelled) return;
        const hydrated: AppChangeEntry[] = [];
        for (const item of res.entries) {
          if (!item || typeof item.entryId !== 'string' || typeof item.revision !== 'number') continue;
          const changed = Array.isArray(item.changedIds)
            ? item.changedIds.filter((id): id is string => typeof id === 'string')
            : [];
          const summary = formatLegacyChangeSentence(historyDoc, item.summary, { added: [], updated: changed, removed: [] }, changed);
          let atText = '';
          if (typeof item.at === 'string' && item.at.trim()) {
            const dt = new Date(item.at);
            atText = Number.isNaN(dt.getTime()) ? '' : dt.toISOString();
          }
          hydrated.push({
            id: item.entryId,
            revision: item.revision,
            actor: formatActorName(item.actor),
            actorKind: resolveActorKind(item.actor),
            changedIds: changed,
            summary,
            at: atText,
          });
        }
        if (hydrated.length === 0) return;
        setChanges((prev) => {
          const seen = new Set(prev.map((c) => c.id));
          const merged = [...prev];
          for (const h of hydrated) {
            if (!seen.has(h.id)) {
              seen.add(h.id);
              merged.push(h);
            }
          }
          return merged.slice(0, 50);
        });
      })
      .catch(() => {
        // Log endpoint unavailable; retain live SSE entries only.
      });

    return () => {
      cancelled = true;
    };
  }, [activeSlug, refreshDoc, refreshRenderedManifests, uiApi]);

  // Refresh when local owner upload emits aus:doc-refresh.
  useEffect(() => {
    const onRefresh = () => {
      if (activeSlugRef.current && typeof EventSource === 'undefined') {
        void refreshDoc(activeSlugRef.current);
      }
    };
    window.addEventListener('aus:doc-refresh', onRefresh);
    return () => window.removeEventListener('aus:doc-refresh', onRefresh);
  }, [refreshDoc]);

  // Prepare the preview for each active revision so playback can start promptly.
  useEffect(() => {
    if (!activeSlug || !doc || doc.slug !== activeSlug) {
      setMixAvailable(false);
      return;
    }
    let cancelled = false;
    const url = apiUrl(`projects/${encodeURIComponent(activeSlug)}/mix.wav?rev=${doc.revision}`);

    engine.prepareStream(url);
    fetch(url, { method: 'HEAD' })
      .then((res) => {
        if (!cancelled) setMixAvailable(res.ok);
      })
      .catch(() => {
        if (!cancelled) setMixAvailable(false);
      });

    return () => { cancelled = true; };
  }, [activeSlug, doc?.revision, engine]);

  // Hydrate persisted render status when a project is opened; live events carry subsequent changes.
  useEffect(() => {
    if (!activeSlug || !doc || doc.slug !== activeSlug) return;
    let cancelled = false;
    const infoUrl = apiUrl(`projects/${encodeURIComponent(activeSlug)}/info`);
    fetch(infoUrl)
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as ProjectInfoSummary;
      })
      .then((info) => {
        if (!cancelled && info && typeof info === 'object') {
          setSaveStatus(deriveSaveStatusFromInfo(info, docRef.current?.revision ?? doc.revision));
          const renderRoot =
            typeof info.link?.renderRoot === 'string' && info.link.renderRoot.trim()
              ? info.link.renderRoot.trim()
              : null;
          if (renderRoot) {
            renderRootRef.current = renderRoot;
          }
          const latestPath =
            typeof info.latestRender?.path === 'string' && info.latestRender.path.trim()
              ? info.latestRender.path.trim()
              : null;
          const absMix = latestPath ? joinAbsoluteFilePath(renderRoot ?? renderRootRef.current ?? '', latestPath) : '';
          if (absMix) {
            setLatestMixPath(absMix);
            setLatestMixRevision(
              typeof info.latestRender?.revision === 'number' ? info.latestRender.revision : null,
            );
          } else {
            setLatestMixPath(null);
            setLatestMixRevision(null);
          }

        }
      })
      .catch(() => {
        // Render/info route unavailable; retain fallback status.
      });

    return () => {
      cancelled = true;
    };
  }, [activeSlug, doc?.slug]);

  // Subscribe to open_project Domios handle (CONTRACT §7.5).
  useEffect(() => {
    return subscribeOpenProject(({ project, target }) => requestProjectSwitch(project, target, true));
  }, [requestProjectSwitch]);

  // Scroll to, outline, and select targeted [data-agent-id] once the target project is rendered.
  useEffect(() => {
    if (!pendingTarget || !doc) return;
    const targetAgentId = doc.lanes.some((item) => item.id === pendingTarget) ? `track:${pendingTarget}`
      : doc.clips.some((item) => item.id === pendingTarget) ? `clip:${pendingTarget}`
      : doc.sections.some((item) => item.id === pendingTarget) ? `section:${pendingTarget}`
      : doc.samples.some((item) => item.id === pendingTarget) ? `sample:${pendingTarget}`
      : doc.instruments.some((item) => item.id === pendingTarget) ? `instrument:${pendingTarget}`
      : doc.patterns.some((item) => item.id === pendingTarget) ? `pattern:${pendingTarget}` : pendingTarget;
    const selector = `[data-agent-id="${CSS.escape ? CSS.escape(targetAgentId) : targetAgentId.replace(/"/g, '\\"')}"]`;
    const el = document.querySelector(selector);
    if (!el) {
      if (doc.samples.some((item) => item.id === pendingTarget) || doc.instruments.some((item) => item.id === pendingTarget) || doc.patterns.some((item) => item.id === pendingTarget)) {
        setVisiblePanels((current) => current.left ? current : { ...current, left: true });
      }
      const preferredTab = /^n\d+$/.test(pendingTarget)
        ? 'piano-roll'
        : /^ana\d+$/.test(pendingTarget)
          ? 'analysis'
          : /^slc\d+$/.test(pendingTarget)
            ? 'sample-editor'
            : /^ins\d+:/.test(pendingTarget)
              ? 'instrument'
              : null;
      if (preferredTab && preferredTab !== activeBottomTab && centreBottomPanels.some((p) => p.id === preferredTab)) {
        setActiveBottomTab(preferredTab);
      }
      return;
    }

    if (doc.clips.some((c) => c.id === pendingTarget)) {
      useSelection.getState().set({ kind: 'clip', clipId: pendingTarget });
    } else if (
      doc.lanes.some((l) => l.id === pendingTarget) ||
      doc.instruments.some((i) => i.id === pendingTarget) ||
      doc.samples.some((s) => s.id === pendingTarget || s.slices.some((sl) => sl.id === pendingTarget)) ||
      doc.patterns.some((p) => p.id === pendingTarget) ||
      doc.sections.some((s) => s.id === pendingTarget)
    ) {
      useSelection.getState().set({ kind: 'item', targetId: pendingTarget });
    }

    document.querySelectorAll('[data-aus-target="true"]').forEach((node) => {
      node.removeAttribute('data-aus-target');
    });
    el.setAttribute('data-aus-target', 'true');
    if (typeof (el as HTMLElement).scrollIntoView === 'function') {
      (el as HTMLElement).scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    setPendingTarget(null);

    if (targetTimerRef.current) clearTimeout(targetTimerRef.current);
    targetTimerRef.current = setTimeout(() => {
      el.removeAttribute('data-aus-target');
    }, 4000);
  }, [pendingTarget, doc, activeBottomTab, centreBottomPanels, visiblePanels]);

  // The unfiltered stream keeps the switcher current for other locally edited projects.
  useEffect(() => subscribeProjectEvents(null, (ev) => {
    if (ev.project === activeSlugRef.current) return;
    if (ev.type === 'ops_applied') {
      setProjects((projects) => projects.map((project) => project.slug === ev.project && ev.revision > project.revision
        ? { ...project, revision: ev.revision, ...(ev.title ? { title: ev.title } : {}) }
        : project));
    } else if (ev.type === 'project_created' && ev.title !== undefined && ev.revision !== undefined) {
      setProjects((projects) => projects.some((project) => project.slug === ev.project) ? projects
        : [...projects, { slug: ev.project, title: ev.title!, revision: ev.revision! }].sort((a, b) => a.slug.localeCompare(b.slug)));
    }
  }), []);

  // Subscribe to SSE live events (never move playhead, scroll, or focus on agent updates).
  useEffect(() => {
    if (!activeSlug) return;
    return subscribeProjectEvents(activeSlug, (ev: StudioEvent) => {
      if (ev.type !== 'project_created' && ev.project !== activeSlugRef.current) return;
      if (ev.type === 'ops_applied') {
        const ids = [...ev.diff.added, ...ev.diff.updated];
        setChangedIds(new Set(ids));
        if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = setTimeout(() => setChangedIds(new Set()), 2500);

        const actorLabel = formatActorName(ev.actor);
        const actorKind = resolveActorKind(ev.actor);
        const sentence = formatLegacyChangeSentence(docRef.current, ev.summary, ev.diff, ids);
        setChanges((prev) => [
          {
            id: ev.entryId,
            revision: ev.revision,
            actor: actorLabel,
            actorKind,
            changedIds: ids,
            summary: sentence,
            at: new Date().toISOString(),
          },
          ...prev.filter((c) => c.id !== ev.entryId).slice(0, 49),
        ]);
        if (!docRef.current || ev.revision >= docRef.current.revision) setSaveStatus({ kind: 'idle', label: `Unsaved · rev ${ev.revision}`, revision: ev.revision });
        setProjects((current) => current.map((project) => project.slug === ev.project && ev.revision > project.revision
          ? { ...project, revision: ev.revision, ...(ev.title ? { title: ev.title } : {}) }
          : project));
        const current = docRef.current;
        if (!current || current.slug !== ev.project || ev.revision > current.revision + 1 || (ev.revision === current.revision + 1 && !ev.patches)) {
          void refreshDoc(ev.project);
          if (current && ev.revision > current.revision + 1) void refreshProjects();
        } else if (ev.revision === current.revision + 1 && ev.patches) {
          try {
            const next = { ...applyPatches(current, ev.patches), revision: ev.revision };
            docRef.current = next;
            setDoc(next);
            setProjects((projects) => projects.map((project) => project.slug === ev.project ? { ...project, title: next.title, revision: next.revision } : project));
            commitTransportState(syncProjectToTransport(transportRef.current, next));
          } catch {
            void refreshDoc(ev.project);
            void refreshProjects();
          }
        }
      } else if (ev.type === 'project_created') {
        if (ev.title !== undefined && ev.revision !== undefined) {
          setProjects((projects) => projects.some((project) => project.slug === ev.project) ? projects : [...projects, { slug: ev.project, title: ev.title!, revision: ev.revision! }].sort((a, b) => a.slug.localeCompare(b.slug)));
        } else void refreshProjects();
      } else if (ev.type === 'project_saved') {
        setSaveStatus({ kind: 'saved', label: `Saved · rev ${ev.revision}`, revision: ev.revision });
      } else if (ev.type === 'render_started') {
        setSaveStatus({ kind: 'rendering', label: 'Rendering…', revision: ev.revision });
      } else if (ev.type === 'render_done') {
        setSaveStatus({ kind: 'rendered', label: `Saved · rev ${ev.revision}`, revision: ev.revision });
        if (ev.latest?.path) {
          const absMix = joinAbsoluteFilePath(renderRootRef.current ?? '', ev.latest.path);
          if (absMix) {
            setLatestMixPath(absMix);
            setLatestMixRevision(ev.latest.revision ?? ev.revision);
          }
        }
        void refreshRenderedManifests(ev.project);
      } else if (ev.type === 'render_failed') {
        setRenderError(ev.error || 'Render failed');
        setSaveStatus({
          kind: 'failed',
          label: `Render failed · rev ${ev.revision}`,
          revision: ev.revision,
          error: ev.error,
        });
      } else if (ev.type === 'open_project') {
        // Project scoped SSE is not an owner command. Explicit switches use the host handle.
      }
    }, () => {
      if (activeSlugRef.current) void refreshDoc(activeSlugRef.current);
      void refreshProjects();
    });
  }, [activeSlug, refreshDoc, refreshProjects, refreshRenderedManifests, commitTransportState]);

  // Listen for view -> shell `aus:open-change` ({ detail: { entryId } }): switch to Changes, scroll and briefly highlight.
  useEffect(() => {
    const onOpenChange = (ev: Event) => {
      const detail = (ev as CustomEvent<{ entryId?: string }>).detail;
      const entryId = typeof detail?.entryId === 'string' && detail.entryId.trim() ? detail.entryId.trim() : null;
      setRightTab('changes');
      if (entryId) {
        setPendingChangeEntryId(entryId);
      }
    };
    window.addEventListener('aus:open-change', onOpenChange);
    return () => window.removeEventListener('aus:open-change', onOpenChange);
  }, []);

  useEffect(() => {
    if (!pendingChangeEntryId || rightTab !== 'changes') return;
    const escaped = CSS.escape
      ? CSS.escape(pendingChangeEntryId)
      : pendingChangeEntryId.replace(/"/g, '\\"');
    const el = document.querySelector(`[data-entry-id="${escaped}"]`);
    if (!el) return;

    document.querySelectorAll('[data-aus-change-highlight="true"]').forEach((node) => {
      node.removeAttribute('data-aus-change-highlight');
      node.removeAttribute('data-aus-target');
    });
    el.setAttribute('data-aus-change-highlight', 'true');
    el.setAttribute('data-aus-target', 'true');
    if (typeof (el as HTMLElement).scrollIntoView === 'function') {
      (el as HTMLElement).scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    setPendingChangeEntryId(null);

    if (changeHighlightTimerRef.current) clearTimeout(changeHighlightTimerRef.current);
    changeHighlightTimerRef.current = setTimeout(() => {
      el.removeAttribute('data-aus-change-highlight');
      el.removeAttribute('data-aus-target');
    }, 3000);
  }, [pendingChangeEntryId, rightTab, changes]);

  useEffect(() => {
    return () => {
      stopRaf();
      if (ownEngineRef.current) {
        ownEngineRef.current.dispose();
        ownEngineRef.current = null;
      }
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      if (targetTimerRef.current) clearTimeout(targetTimerRef.current);
      if (changeHighlightTimerRef.current) clearTimeout(changeHighlightTimerRef.current);
    };
  }, [stopRaf]);

  const handleLoopToggle = () => {
    const sel = useSelection.getState().selection;
    let fallbackRange: LoopRange | null = null;
    if (!transport.loop?.on && sel?.kind === 'time_range') {
      fallbackRange = { startBeat: sel.startBeat, endBeat: sel.endBeat };
    }
    executeTransportCommand({ cmd: 'loop-enabled', on: !transport.loop?.on, fallbackRange });
  };

  const handlePlayAbSide = useCallback(
    (side: 'A' | 'B') => {
      const cur = transportRef.current;
      const [latest, previous] = musicManifestsRef.current;
      if (!latest || !previous) return;
      executeTransportCommand({ cmd: 'ab-set', revA: previous.revision, revB: latest.revision, active: side, enabled: true });
      if (!cur.playing || cur.source !== 'project') {
        executeTransportCommand({ cmd: 'play' });
      }
    },
    [executeTransportCommand],
  );

  const handleExportSubmit = async (opts: { out: string; bits: 16 | 24 | 32; stems: boolean }) => {
    if (!activeSlug) return { ok: false, message: 'No project selected.' };
    try {
      const res = await uiApi.post<{ out?: string; absolutePath?: string; downloadId?: string }>(
        `projects/${encodeURIComponent(activeSlug)}/export`,
        opts,
      );
      return {
        ok: true,
        message: `Exported to ${res?.absolutePath?.trim() || res?.out || opts.out}`,
        ...(res?.downloadId ? { downloadUrl: apiUrl(`projects/${encodeURIComponent(activeSlug)}/exports/${encodeURIComponent(res.downloadId)}`) } : {}),
        ...(typeof res?.absolutePath === 'string' && res.absolutePath.trim()
          ? { absolutePath: res.absolutePath.trim() }
          : {}),
      };
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 404 || status === 503) {
        return { ok: false, message: 'Render engine not available.' };
      }
      return { ok: false, message: (err as Error).message || 'Export failed.' };
    }
  };

  const handleListenBeforeAfter = (entry: ChangeEntry, side: 'A' | 'B') => {
    const revBefore = Math.max(0, entry.revision - 1);
    const revAfter = entry.revision;
    executeTransportCommand({
      cmd: 'ab-set',
      revA: revBefore,
      revB: revAfter,
      active: side,
      enabled: true,
    });
    if (!transportRef.current.playing) {
      executeTransportCommand({ cmd: 'play' });
    }
  };

  const handleUndoEntry = async (entry: AppChangeEntry) => {
    if (!doc || !activeSlug || entry.actorKind !== 'owner' || undoingEntryId) return;
    setUndoingEntryId(entry.id);
    setUndoErrorByEntry((prev) => {
      if (!(entry.id in prev)) return prev;
      const next = { ...prev };
      delete next[entry.id];
      return next;
    });
    try {
      await uiApi.post(
        `projects/${encodeURIComponent(activeSlug)}/ops/${encodeURIComponent(entry.id)}/undo`,
        {
          expectedRevision: doc.revision,
          actor: { kind: 'owner' },
        },
      );
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : 'Could not undo change.';
      setUndoErrorByEntry((prev) => ({ ...prev, [entry.id]: message }));
    } finally {
      setUndoingEntryId((cur) => (cur === entry.id ? null : cur));
    }
  };

  const handlePlayCue = () => {
    if (!agentCue) return;
    if (agentCue.loop) {
      executeTransportCommand({
        cmd: 'loop',
        range: { startBeat: agentCue.startBeat, endBeat: agentCue.endBeat },
      });
    }
    executeTransportCommand({ cmd: 'seek', beat: agentCue.startBeat });
    executeTransportCommand({ cmd: 'play' });
  };

  const handleOpenVideoProject = async (videoProjectSlug: string) => {
    const audioProjectSlug = activeSlugRef.current;
    try {
      const result = await window.domios?.openApp?.('video-studio', { object: videoProjectSlug, handle: 'open_project', payload: { project: videoProjectSlug } });
      if (result && typeof result === 'object' && 'ok' in result && result.ok === false) throw new Error('open failed');
    } catch {
      if (activeSlugRef.current === audioProjectSlug) {
        setUnavailableVideoProjects((current) => new Set(current).add(videoProjectSlug));
      }
    }
  };

  const handleRenderProject = async () => {
    if (!activeSlug || !doc) return;
    setSaveStatus({ kind: 'rendering', label: 'Rendering…', revision: doc.revision });
    setRenderError('');
    try {
      await uiApi.post(`projects/${encodeURIComponent(activeSlug)}/render`, { wait: true, by: 'owner' });
      await refreshRenderedManifests(activeSlug);
    } catch (error) {
      setSaveStatus({ kind: 'failed', label: 'Render failed', revision: doc.revision });
      setRenderError(error instanceof Error && error.message ? error.message : 'Render failed');
    }
  };

  const effectiveChangedIds = useMemo(() => {
    if (hoveredChangeIds.size === 0) return changedIds;
    const merged = new Set(changedIds);
    for (const id of hoveredChangeIds) merged.add(id);
    return merged;
  }, [changedIds, hoveredChangeIds]);

  const panelProps: PanelProps | null =
    doc && activeSlug && doc.slug === activeSlug
      ? {
          slug: activeSlug,
          doc,
          revision: doc.revision,
          changedIds: effectiveChangedIds,
          api: uiApi,
        }
      : null;

  const selectedBottomPanel =
    centreBottomPanels.find((p) => p.id === activeBottomTab) ?? centreBottomPanels[0] ?? null;

  const sig = doc?.tempo.sig ?? transport.tempo.sig;
  const isPlayingProject = transport.playing && transport.source === 'project';
  const playheadBarBeat = formatBarBeat(transport.beat, sig);
  const playheadSecText = formatTimecode(beatsToSec(transport.beat, transport.tempo));
  const loopOn = Boolean(transport.loop?.on);
  const loopRangeText =
    loopOn && transport.loop
      ? formatBarRange({ tempo: doc?.tempo ?? transport.tempo }, transport.loop.startBeat, transport.loop.endBeat)
      : null;
  const loopChipText =
    loopOn && transport.loop
      ? formatLoopChip({ tempo: doc?.tempo ?? transport.tempo }, transport.loop.startBeat, transport.loop.endBeat)
      : null;
  const canPlayProject = mixAvailable || renderedManifests.length > 0;
  const arrangerDefaultHeightPx = doc ? computeArrangerDefaultHeightPx(doc) : ARRANGER_MIN_HEIGHT_PX;

  return (
    <div
      className="relative flex h-full w-full flex-col overflow-hidden"
      data-aus-playing={isPlayingProject ? 'true' : 'false'}
    >
      {/* Single 40px top bar in Video Studio shell order */}
      <header
        data-testid="studio-topbar" data-agent-id="app-header"
        className="aus-titlebar relative z-[101] flex shrink-0 flex-nowrap items-center justify-between gap-2 px-3 text-xs"
      >
        {/* Left: Project switcher */}
        <div className="flex min-w-0 shrink-0 flex-nowrap items-center gap-2">
          <ProjectSwitcher
            projects={projects}
            activeSlug={activeSlug}
            activeTitle={doc?.title}
            onOpen={refreshProjects}
            onSelectProject={(slug) => requestProjectSwitch(slug)}
          />
          {pendingProjectSwitch && (
            <button
              type="button"
              className="aus-surface aus-muted inline-flex h-7 items-center rounded-md border px-2 text-[11px] whitespace-nowrap"
              disabled={transport.playing && transport.source === 'project'}
              aria-label={`${pendingProjectSwitch.agent ? 'Agent opened' : 'Project selected'} ${projects.find((p) => p.slug === pendingProjectSwitch.project)?.title ?? pendingProjectSwitch.project} · Switch`}
              style={{ borderColor: 'var(--ct-border-subtle, var(--ct-border))' }}
              onClick={() => {
                setActiveSlug(pendingProjectSwitch.project);
                setPendingTarget(pendingProjectSwitch.target ?? null);
                setPendingProjectSwitch(null);
              }}
            >
              {pendingProjectSwitch.agent ? 'Agent opened' : 'Project selected'} {projects.find((p) => p.slug === pendingProjectSwitch.project)?.title ?? pendingProjectSwitch.project} · Switch
            </button>
          )}
        </div>

        {/* Centre: Transport (Play/Pause, Stop, Loop, timecode, Loop chip) */}
        <div className="flex shrink-0 flex-nowrap items-center gap-1.5" role="group" aria-label="Transport" data-agent-id="transport">
          <button
            type="button"
            className={`aus-btn ${isPlayingProject ? 'aus-btn-active' : 'aus-btn-ghost'}`}
            disabled={!canPlayProject || !doc}
            title={!doc ? 'No project' : canPlayProject ? 'Play or pause preview mix (Space)' : 'Render engine not available'}
            aria-label={playLoading ? 'Loading' : isPlayingProject ? 'Pause' : 'Play'}
            aria-pressed={isPlayingProject}
            onClick={() => executeTransportCommand({ cmd: 'toggle' })}
          >
            {playLoading ? (
              <span>Loading…</span>
            ) : isPlayingProject ? (
              <IconPlayerPause size={13} stroke={1.75} aria-hidden="true" />
            ) : (
              <IconPlayerPlay size={13} stroke={1.75} aria-hidden="true" />
            )}
            {!playLoading && <span>{isPlayingProject ? 'Pause' : 'Play'}</span>}
          </button>

          <button
            type="button"
            className="aus-btn aus-btn-ghost"
            disabled={!canPlayProject || !doc}
            title="Stop and return to loop start or beginning (Enter)"
            aria-label="Stop"
            onClick={() => executeTransportCommand({ cmd: 'stop' })}
          >
            <IconPlayerStop size={13} stroke={1.75} aria-hidden="true" />
            <span>Stop</span>
          </button>

          <button
            type="button"
            className={`aus-btn ${loopOn ? 'aus-btn-active' : 'aus-btn-ghost'}`}
            disabled={!canPlayProject || !doc}
            title={!doc ? 'No project' : canPlayProject ? 'Toggle loop playback (L)' : 'Render engine not available'}
            aria-label="Loop"
            aria-pressed={loopOn}
            onClick={handleLoopToggle}
          >
            <IconRepeat size={13} stroke={1.75} aria-hidden="true" />
            <span>Loop</span>
          </button>

          {/* Time readout: bar:beat + m:ss.mmm */}
          <div
            role="status"
            aria-label="Playhead position"
            aria-valuenow={playheadBarBeat as unknown as number}
            aria-valuetext={playheadBarBeat}
            data-testid="transport-readout"
            className="aus-surface aus-border aus-mono inline-flex h-7 items-center gap-2 rounded-md border px-2 text-xs whitespace-nowrap"
          >
            <span data-testid="readout-bar-beat">{playheadBarBeat}</span>
            <span className="aus-muted" data-testid="readout-timecode">
              {playheadSecText}
            </span>
          </div>
          {updatedMixRevision !== null && (
            <span className="aus-muted text-[10px] whitespace-nowrap" role="status" aria-label={`Updated revision ${updatedMixRevision}`}>
              Updated · rev {updatedMixRevision}
            </span>
          )}

          {loopRangeText && loopChipText && (
            <span
              role="status"
              aria-label="Loop range"
              aria-valuenow={loopChipText as unknown as number}
              aria-valuetext={loopChipText}
              data-testid="transport-loop-readout"
              className="aus-chip-accent inline-flex h-7 items-center rounded-md border px-2 text-[11px] whitespace-nowrap"
            >
              <span data-testid="transport-loop-label">Loop</span>
              <span className="aus-muted whitespace-pre" aria-hidden="true">{' · '}</span>
              <span className="aus-mono" data-testid="transport-loop-value">
                {loopRangeText}
              </span>
            </span>
          )}

          <div className="aus-transport-status">
            {renderError || monitorError ? (
              <div role="alert" className="aus-status aus-transport-error">
                <span className="aus-dot aus-dot-error" aria-hidden="true" />
                <span>{renderError ? "Couldn't render the mix." : "Couldn't prepare playback audio."}</span>
                <button type="button" className="aus-btn aus-btn-quiet" onClick={() => {
                  if (renderError) void handleRenderProject();
                  else { const slug = activeSlugRef.current; if (slug) void ensureRenderedStems(slug, getListeningRevision(transportRef.current)); }
                }}>Retry</button>
                <details className="aus-error-details"><summary>Details</summary><div>{renderError || monitorError}</div></details>
              </div>
            ) : renderingStems ? (
              <span role="status" className="aus-status"><span className="aus-dot aus-dot-rendering" aria-hidden="true" />Preparing monitor audio…</span>
            ) : doc && doc.clips.length > 0 && !canPlayProject ? (
              <span className="aus-muted text-xs whitespace-nowrap">Not rendered yet ·{' '}<button type="button" className="underline" onClick={() => void handleRenderProject()}>Render</button></span>
            ) : null}
          </div>
        </div>

        {/* Right: A/B segment, ● Saved · rev N, Approve (→ ● Approved), Keyboard icon, Export (sole filled primary) */}
        <div className="flex shrink-0 flex-nowrap items-center gap-2">
          {([
            ['left', 'Library', '1', IconLayoutSidebarLeftCollapse],
            ['right', 'Inspector', '2', IconLayoutSidebarRightCollapse],
            ['bottom', 'Editor', '3', IconLayoutBottombarCollapse],
          ] as const).map(([panel, label, shortcut, Icon]) => (
            <button key={panel} type="button" className={`aus-btn aus-btn-icon ${visiblePanels[panel] ? 'aus-btn-active' : 'aus-btn-ghost'}`}
              aria-label={`${visiblePanels[panel] ? 'Hide' : 'Show'} ${label.toLowerCase()} · Alt+${shortcut}`} aria-pressed={visiblePanels[panel]} title={`${visiblePanels[panel] ? 'Hide' : 'Show'} ${label.toLowerCase()} · Alt+${shortcut}`}
              onClick={() => togglePanel(panel)}><Icon size={15} stroke={1.75} aria-hidden="true" /></button>
          ))}
          <AbSegment
            ab={transport.ab}
            playing={transport.playing}
            source={transport.source}
            currentRevision={doc?.revision ?? transport.revision}
            manifests={musicManifests}
            onPlaySide={handlePlayAbSide}
          />

          {doc && saveStatus.label && !renderError && (
            <div
              className="aus-status"
              role="status"
              aria-label="Save and render status"
              data-testid="save-status"
            >
              <span className={`aus-dot aus-dot-${saveStatus.kind}`} aria-hidden="true" />
              <span>{saveStatus.label}</span>
            </div>
          )}

          <div className="aus-export-control">
          <button
            type="button"
            className={`aus-btn ${doc && doc.clips.length > 0 ? 'aus-btn-primary' : 'aus-btn-ghost'}`}
            aria-disabled={!doc || doc.clips.length === 0}
            aria-describedby={!doc || doc.clips.length === 0 ? 'export-disabled-reason' : undefined}
            data-testid="export-btn"
            onClick={() => { if (doc && doc.clips.length > 0) setExportSheetOpen(true); }}
          >
            <IconDownload size={13} stroke={1.75} aria-hidden="true" />
            <span>Export</span>
          </button>
          {(!doc || doc.clips.length === 0) && <span id="export-disabled-reason" role="tooltip" className="aus-export-tooltip">Nothing to export yet</span>}
          </div>
        </div>
      </header>



      {/* Dismissible agent cue chip (CONTRACT §14.5) — never auto-plays; uses outline button so Export is sole primary */}
      {agentCue && (
        <div
          role="region"
          aria-label="Agent cue"
          data-testid="agent-cue-chip"
          className="aus-surface aus-border flex shrink-0 items-center justify-between gap-3 border-b px-3 py-1.5 text-xs"
        >
          <div className="flex items-center gap-2">
            <span className="aus-dot aus-dot-rendering" aria-hidden="true" />
            <span>
              Agent cue: {formatBarRange({ tempo: doc?.tempo ?? transport.tempo }, agentCue.startBeat, agentCue.endBeat)}
              {agentCue.loop ? ' (loop)' : ''}
              {agentCue.note ? ` — ${agentCue.note}` : ''}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className="aus-btn aus-btn-quiet"
              style={{ height: '24px', padding: '0 8px' }}
              aria-label="Play agent cue"
              onClick={handlePlayCue}
            >
              <IconPlayerPlay size={12} aria-hidden="true" />
              <span>Play</span>
            </button>
            <button
              type="button"
              className="aus-btn aus-btn-ghost"
              style={{ height: '24px', padding: '0 8px' }}
              aria-label="Dismiss agent cue"
              onClick={() => setAgentCue(null)}
            >
              <IconX size={12} aria-hidden="true" />
              <span>Dismiss</span>
            </button>
          </div>
        </div>
      )}

      <main className="flex-1 min-h-0 overflow-hidden">
        {(loading || !projectStateReady) && !doc ? (
          <div className="flex h-full items-center justify-center text-sm aus-muted">Loading project…</div>
        ) : error && !doc ? (
          <div className="flex h-full flex-col items-center justify-center gap-1 p-6 text-center">
            <p className="text-sm font-medium">Could not open project</p>
            <p className="aus-muted text-xs">{error}</p>
          </div>
        ) : activeSlug && !panelProps ? (
          <div className="flex h-full items-center justify-center text-sm aus-muted">Loading project…</div>
        ) : !panelProps ? (
          <div className="flex h-full flex-col items-center justify-center gap-1 p-6 text-center">
            <p className="text-sm font-medium">{projects.length === 0 ? 'No projects yet' : 'Select a project to begin'}</p>
            <p className="aus-muted text-xs">
              {projects.length === 0 ? 'Ask an agent: aus project new <name>' : 'Choose a project from the switcher.'}
            </p>
          </div>
        ) : (
          <Group orientation="horizontal" className="h-full w-full">
            {visiblePanels.left && <>
            <Panel defaultSize={240} minSize={180} maxSize={360} className="aus-surface overflow-hidden">
              <aside data-agent-id="library" aria-label="Project library" className="h-full overflow-hidden">
                {leftPanels.map((p) => renderPanel(p, panelProps))}
              </aside>
            </Panel>

            <Separator className="aus-separator aus-separator-h" />
            </>}

            <Panel minSize="40%" className="overflow-hidden">
              <Group key={`centre-split-${panelProps.slug}`} orientation="vertical" className="h-full w-full">
                <Panel
                  defaultSize={arrangerDefaultHeightPx}
                  minSize={ARRANGER_MIN_HEIGHT_PX}
                  maxSize={visiblePanels.bottom ? '75%' : undefined}
                  className="overflow-hidden"
                >
                  <section aria-label="Arrangement area" className="relative h-full overflow-hidden">
                    {centreTopPanels.length > 0 ? (
                      centreTopPanels.map((p) => renderPanel(p, panelProps))
                    ) : (
                      <div className="flex h-full flex-col items-center justify-center gap-1 p-6 text-center">
                        <p className="text-sm font-medium">{panelProps.doc.title}</p>
                        <p className="aus-muted text-xs">
                          Arranger view will appear here when the arrangement domain is loaded.
                        </p>
                      </div>
                    )}
                  </section>
                </Panel>

                {visiblePanels.bottom && <>
                <Separator
                  className="aus-separator aus-separator-v"
                  data-testid="centre-split-divider"
                />

                <Panel minSize={180} className="aus-surface flex flex-col overflow-hidden">
                  <div className="aus-panel-header">
                    <div
                      role="tablist"
                      aria-label="Editor tabs"
                      className="aus-segmented"
                      style={{ height: '24px', padding: '1px' }}
                    >
                      {centreBottomPanels.map((tab) => {
                        const active = selectedBottomPanel?.id === tab.id;
                        return (
                          <button
                            key={tab.id}
                            type="button"
                            role="tab"
                            aria-selected={active}
                            className={`aus-segmented-btn${active ? ' is-selected' : ''}`}
                            style={{ height: '20px', padding: '0 8px', fontSize: '11px' }}
                            onClick={() => setActiveBottomTab(tab.id)}
                          >
                            {tab.title}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <div className="flex-1 min-h-0 overflow-hidden">
                    {selectedBottomPanel && renderPanel(selectedBottomPanel, panelProps)}
                  </div>
                </Panel>
                </>}
              </Group>
            </Panel>

            {visiblePanels.right && <>
            <Separator className="aus-separator aus-separator-h" />

            {/* Right Region: Video Studio-style tabbed panel (Inspector | Changes) */}
            <Panel defaultSize={300} minSize={250} maxSize={420} className="aus-panel overflow-hidden">
              <aside
                aria-label="Review and changes"
                data-testid="right-panel"
                className="flex h-full flex-col overflow-hidden"
              >
                <div className="aus-panel-header">
                  <div
                    className="aus-segmented"
                    role="tablist"
                    aria-label="Right panel tabs"
                    data-testid="right-panel-tablist"
                    style={{ height: '24px', padding: '1px' }}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={rightTab === 'inspector'}
                      data-testid="right-tab-inspector"
                      className={`aus-segmented-btn${rightTab === 'inspector' ? ' is-selected' : ''}`}
                      style={{ height: '20px', padding: '0 8px', fontSize: '11px' }}
                      onClick={() => setRightTab('inspector')}
                    >
                      <span>Inspector</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={rightTab === 'changes'}
                      data-testid="right-tab-changes"
                      className={`aus-segmented-btn${rightTab === 'changes' ? ' is-selected' : ''}`}
                      style={{ height: '20px', padding: '0 8px', fontSize: '11px' }}
                      onClick={() => setRightTab('changes')}
                    >
                      <span>Changes</span>
                    </button>
                  </div>
                </div>

                <div className="flex-1 min-h-0 overflow-hidden">
                  {rightTab === 'inspector' && (
                    <div
                      role="tabpanel"
                      aria-label="Inspector"
                      data-agent-id="inspector"
                      data-testid="right-panel-inspector"
                      className="h-full overflow-y-auto p-3"
                    >
                      <InspectorSection doc={panelProps.doc} api={panelProps.api} />
                      {!selection && videoLinks.map((link) => (
                        <div key={`${link.videoProjectSlug}:${link.revision}`} className="mt-3 border-t pt-2.5 text-xs aus-border">
                          <p>Used in Video Studio: {link.videoProjectTitle}, rev {link.revision}</p>
                          {unavailableVideoProjects.has(link.videoProjectSlug)
                            ? <p role="status" className="aus-muted">Video Studio isn't available here</p>
                            : window.domios?.openApp && <button type="button" className="aus-text-link" onClick={() => void handleOpenVideoProject(link.videoProjectSlug)}>Open in Video Studio</button>}
                        </div>
                      ))}
                      {!selection && (latestMixRevision !== null || renderedManifests[0]) && (
                        <div data-testid="render-mix-line" className="mt-3 border-t pt-2.5 text-xs aus-border">
                          <p>Latest render rev {renderedManifests[0]?.revision ?? latestMixRevision} · mix.wav</p>
                          {latestMixPath && <RevealPathButton filePath={latestMixPath} testId="render-reveal-btn" compact />}
                        </div>
                      )}
                    </div>
                  )}

                  {rightTab === 'changes' && (
                    <section
                      role="tabpanel"
                      aria-label="Changes"
                      data-testid="right-panel-changes" data-agent-id="changes"
                      className="h-full overflow-y-auto p-3 text-xs"
                    >
                      {changes.length === 0 ? (
                        <p className="aus-muted">Agent edits appear here live without moving your view.</p>
                      ) : (
                        <ol className="flex flex-col gap-2">
                          {changes.map((ch) => {
                            const revBefore = Math.max(0, ...changes.filter(entry => entry.revision < ch.revision).map(entry => entry.revision));
                            const abMatchesEntry =
                              transport.ab.enabled &&
                              transport.ab.revA === revBefore &&
                              transport.ab.revB === ch.revision;
                            const isAskEntry = isAskChangeEntry(ch);
                            const isOwnerEntry = ch.actorKind === 'owner';
                            const undoError = undoErrorByEntry[ch.id];
                            return (
                              <li
                                key={ch.id}
                                data-entry-id={ch.id} data-agent-id={`change:${ch.id}`}
                                className="rounded-md border p-2.5 aus-border"
                                style={{ background: 'var(--ct-surface)' }}
                                onMouseEnter={() => setHoveredChangeIds(new Set(ch.changedIds))}
                                onMouseLeave={() => setHoveredChangeIds(new Set())}
                              >
                                <div className="mt-1 flex items-center justify-between gap-2 text-[11px]">
                                  <span className="inline-flex min-w-0 items-center gap-1.5" data-testid="change-meta">
                                    <span
                                      className="aus-dot aus-dot-idle"
                                      data-testid="change-actor-dot"
                                      aria-hidden="true"
                                    />
                                    <span className="truncate" style={{ color: 'var(--ct-fg)' }}>
                                      {ch.actor}
                                    </span>
                                    <span className="aus-muted" aria-hidden="true">
                                      ·
                                    </span>
                                    <span className="aus-muted aus-mono shrink-0">rev {ch.revision}</span>
                                    <span className="aus-muted" aria-hidden="true">·</span>
                                    <span className="font-medium" data-testid="change-summary">{trackVocabulary(ch.summary)}</span>
                                  </span>
                                  {ch.at && <span className="aus-muted aus-mono shrink-0">{formatRelativeTime(ch.at)}</span>}
                                </div>
                                {!isAskEntry && (
                                  <div className="mt-2 flex items-center justify-between gap-2">
                                    <div
                                      className="aus-segmented"
                                      role="group"
                                      aria-label="Listen before and after"
                                      data-testid="change-listen-segment"
                                      style={{ height: '24px', padding: '1px' }}
                                    >
                                      <button
                                        type="button"
                                        className={`aus-segmented-btn${
                                          abMatchesEntry && transport.ab.active === 'A' ? ' is-selected' : ''
                                        }`}
                                        style={{ height: '20px', padding: '0 8px', fontSize: '11px' }}
                                        aria-label={`Listen before ${ch.id}`}
                                        onClick={() => handleListenBeforeAfter(ch, 'A')}
                                      >
                                        Before
                                      </button>
                                      <button
                                        type="button"
                                        className={`aus-segmented-btn${
                                          abMatchesEntry && transport.ab.active === 'B' ? ' is-selected' : ''
                                        }`}
                                        style={{ height: '20px', padding: '0 8px', fontSize: '11px' }}
                                        aria-label={`Listen after ${ch.id}`}
                                        onClick={() => handleListenBeforeAfter(ch, 'B')}
                                      >
                                        After
                                      </button>
                                    </div>
                                    {isOwnerEntry ? (
                                      <button
                                        type="button"
                                        className="aus-text-link"
                                        aria-label={`Undo ${ch.id}`}
                                        data-testid="change-undo-link"
                                        disabled={undoingEntryId === ch.id}
                                        onClick={() => void handleUndoEntry(ch)}
                                      >
                                        Undo
                                      </button>
                                    ) : null}
                                  </div>
                                )}
                                {undoError && (
                                  <p
                                    role="alert"
                                    className="mt-1.5 text-[11px]"
                                    style={{ color: 'var(--ct-err)' }}
                                  >
                                    {undoError}
                                  </p>
                                )}
                              </li>
                            );
                          })}
                        </ol>
                      )}
                    </section>
                  )}
                </div>
              </aside>
            </Panel>
            </>}
          </Group>
        )}
      </main>

      <ExportSheet
        open={exportSheetOpen}
        doc={doc}
        latestRender={renderedManifests[0] ?? null}
        onClose={() => setExportSheetOpen(false)}
        onExport={handleExportSubmit}
      />
    </div>
  );
}
export default App;

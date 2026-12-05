import { useCallback, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { ProjectDoc, RenderManifest, UiApi } from '../shared/contract';
import { apiUrl } from './api';
import type { WebAudioEngine } from './transport/audio-engine';
import { useListeningStore } from './transport/listening-store';
import { beatsToSec, getListeningRevision, hasActiveMonitor, isLaneAudible, reduceTransport, secToBeats, toPlayheadDetail, totalBeatsOf, type TransportCommand, type TransportState } from './transport/transport-state';

export function useAppTransport({
  engine, transportRef, setTransport, rafRef, renderedManifestsRef, uiApi,
  activeSlugRef, setRenderedManifests, setMusicManifests, musicManifestsRef,
  setUpdatedMixRevision, setMonitorError, setRenderingStems, docRef,
  playRequestRef, setPlayLoading,
}: {
  engine: WebAudioEngine;
  transportRef: RefObject<TransportState>;
  setTransport: Dispatch<SetStateAction<TransportState>>;
  rafRef: RefObject<number | null>;
  renderedManifestsRef: RefObject<RenderManifest[]>;
  uiApi: UiApi;
  activeSlugRef: RefObject<string | null>;
  setRenderedManifests: Dispatch<SetStateAction<RenderManifest[]>>;
  setMusicManifests: Dispatch<SetStateAction<RenderManifest[]>>;
  musicManifestsRef: RefObject<RenderManifest[]>;
  setUpdatedMixRevision: Dispatch<SetStateAction<number | null>>;
  setMonitorError: Dispatch<SetStateAction<string>>;
  setRenderingStems: Dispatch<SetStateAction<boolean>>;
  docRef: RefObject<ProjectDoc | null>;
  playRequestRef: RefObject<number>;
  setPlayLoading: Dispatch<SetStateAction<boolean>>;
}) {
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

  return { commitTransportState, stopRaf, refreshRenderedManifests, ensureRenderedStems, executeTransportCommand };
}

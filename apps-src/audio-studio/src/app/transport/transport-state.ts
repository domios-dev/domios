import type { ProjectDoc } from '../../shared/contract';

export interface LoopRange {
  startBeat: number;
  endBeat: number;
}

export interface PlayheadLoop extends LoopRange {
  on: boolean;
}

export type TransportSource = 'project' | 'audition';

export interface MonitorState {
  solo: string[];
  mute: string[];
}

export interface AbState {
  enabled: boolean;
  active: 'A' | 'B';
  revA: number | null;
  revB: number | null;
}

export interface AuditionSpec {
  sampleId: string;
  sliceId?: string;
  startSec?: number;
  endSec?: number;
  loop?: boolean;
}

export interface PlayheadEventDetail {
  beat: number;
  sec: number;
  playing: boolean;
  loop: PlayheadLoop | null;
  source: TransportSource;
  auditionSampleId?: string;
}

export interface ListeningSnapshot {
  revision: number;
  ab?: 'A' | 'B';
  monitor: { solo: string[]; mute: string[] };
  loop: PlayheadLoop | null;
}

export interface TransportState {
  tempo: { bpm: number; sig: [number, number] };
  bars: number;
  revision: number;
  beat: number;
  playing: boolean;
  source: TransportSource;
  loop: PlayheadLoop | null;
  audition: AuditionSpec | null;
  auditionSec: number;
  monitor: MonitorState;
  ab: AbState;
  focusedLaneId: string | null;
}

export type TransportCommand =
  | { cmd: 'seek'; beat: number }
  | { cmd: 'play' }
  | { cmd: 'pause' }
  | { cmd: 'toggle' }
  | { cmd: 'stop' }
  | { cmd: 'loop'; range: LoopRange | null }
  | { cmd: 'loop-enabled'; on: boolean; fallbackRange?: LoopRange | null }
  | { cmd: 'loop-in' }
  | { cmd: 'loop-out' }
  | { cmd: 'audition'; sampleId: string; sliceId?: string; startSec?: number; endSec?: number; loop?: boolean }
  | { cmd: 'audition-stop' }
  | { cmd: 'monitor-solo'; laneId: string }
  | { cmd: 'monitor-mute'; laneId: string }
  | { cmd: 'monitor-clear' }
  | { cmd: 'ab-toggle' }
  | { cmd: 'ab-set'; revA?: number | null; revB?: number | null; active?: 'A' | 'B'; enabled?: boolean }
  | { cmd: 'focus-lane'; laneId: string | null }
  | { cmd: 'step'; beats: number }
  | { cmd: 'home' }
  | { cmd: 'end' }
  | { cmd: 'jump-section'; direction: 'prev' | 'next'; sections: Array<{ startBeat: number; endBeat: number }> };

export type TransportEffect =
  | { type: 'none' }
  | { type: 'play-project'; offsetBeat: number }
  | { type: 'stop-audio' }
  | { type: 'update-loop' }
  | { type: 'play-audition'; audition: AuditionSpec }
  | { type: 'update-monitor' }
  | { type: 'switch-ab' };

const EPS = 1e-9;

export function beatsPerBar(sig: readonly [number, number]): number {
  return sig[0] > 0 ? sig[0] : 4;
}

export function totalBeatsOf(bars: number, sig: readonly [number, number]): number {
  return Math.max(1, bars) * beatsPerBar(sig);
}

export function secondsPerBeat(tempo: { bpm: number; sig: readonly [number, number] }): number {
  const bpm = tempo.bpm > 0 ? tempo.bpm : 120;
  const denom = tempo.sig[1] > 0 ? tempo.sig[1] : 4;
  return (60 / bpm) * (4 / denom);
}

export function beatsToSec(beats: number, tempo: { bpm: number; sig: readonly [number, number] }): number {
  return Math.max(0, beats) * secondsPerBeat(tempo);
}

export function secToBeats(sec: number, tempo: { bpm: number; sig: readonly [number, number] }): number {
  return Math.max(0, sec) / secondsPerBeat(tempo);
}

export function clampBeat(beat: number, bars: number, sig: readonly [number, number]): number {
  if (!Number.isFinite(beat)) return 0;
  const max = totalBeatsOf(bars, sig);
  return Math.max(0, Math.min(max, beat));
}

/** Formats musical position using DAW dots: bar.beat.hundredths (e.g. "5.1.00", "1.2.41"). */
export function formatBarBeat(beats: number, sig: readonly [number, number]): string {
  const bpb = beatsPerBar(sig);
  const safe = Number.isFinite(beats) && beats > EPS ? beats : 0;
  const hundredthsPerBar = Math.max(100, Math.round(bpb * 100));
  const totalHundredths = Math.round(safe * 100);
  const bar = Math.floor(totalHundredths / hundredthsPerBar) + 1;
  const remInBar = totalHundredths % hundredthsPerBar;
  const beat = Math.floor(remInBar / 100) + 1;
  const sub = remInBar % 100;
  return `${bar}.${beat}.${String(sub).padStart(2, '0')}`;
}

export function formatTimecode(sec: number): string {
  const safe = Number.isFinite(sec) && sec > 0 ? sec : 0;
  const totalMs = Math.round(safe * 1000);
  const mins = Math.floor(totalMs / 60000);
  const remMs = totalMs - mins * 60000;
  const secs = Math.floor(remMs / 1000);
  const ms = remMs - secs * 1000;
  return `${mins}:${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

export function createInitialTransportState(opts?: {
  tempo?: { bpm: number; sig: [number, number] };
  bars?: number;
  revision?: number;
}): TransportState {
  return {
    tempo: opts?.tempo ? { bpm: opts.tempo.bpm, sig: [opts.tempo.sig[0], opts.tempo.sig[1]] } : { bpm: 120, sig: [4, 4] },
    bars: opts?.bars ?? 16,
    revision: opts?.revision ?? 0,
    beat: 0,
    playing: false,
    source: 'project',
    loop: null,
    audition: null,
    auditionSec: 0,
    monitor: { solo: [], mute: [] },
    ab: { enabled: false, active: 'A', revA: null, revB: null },
    focusedLaneId: null,
  };
}

/**
 * Syncs a new document revision into transport state without moving the owner's playhead,
 * loop, monitor, or A/B choices (CONTRACT §14.3, OWNER-AGENT-BOUNDARY).
 */
export function syncProjectToTransport(
  state: TransportState,
  doc: Pick<ProjectDoc, 'tempo' | 'bars' | 'revision' | 'lanes'>,
): TransportState {
  const nextTotal = totalBeatsOf(doc.bars, doc.tempo.sig);
  const laneIdSet = new Set(doc.lanes.map((l) => l.id));
  const solo = state.monitor.solo.filter((id) => laneIdSet.has(id));
  const mute = state.monitor.mute.filter((id) => laneIdSet.has(id));
  const focusedLaneId =
    state.focusedLaneId && laneIdSet.has(state.focusedLaneId)
      ? state.focusedLaneId
      : (doc.lanes[0]?.id ?? null);

  let nextLoop = state.loop;
  if (nextLoop) {
    const startBeat = Math.max(0, Math.min(nextTotal, nextLoop.startBeat));
    const endBeat = Math.max(startBeat, Math.min(nextTotal, nextLoop.endBeat));
    nextLoop = endBeat > startBeat + EPS ? { startBeat, endBeat, on: nextLoop.on } : null;
  }

  return {
    ...state,
    tempo: { bpm: doc.tempo.bpm, sig: [doc.tempo.sig[0], doc.tempo.sig[1]] },
    bars: doc.bars,
    revision: doc.revision,
    beat: Math.max(0, Math.min(nextTotal, state.beat)),
    loop: nextLoop,
    monitor: { solo, mute },
    focusedLaneId,
  };
}

export function isLaneAudible(laneId: string, monitor: MonitorState): boolean {
  if (monitor.mute.includes(laneId)) {
    return false;
  }
  if (monitor.solo.length > 0) {
    return monitor.solo.includes(laneId);
  }
  return true;
}

export function hasActiveMonitor(monitor: MonitorState): boolean {
  return monitor.solo.length > 0 || monitor.mute.length > 0;
}

export function getListeningRevision(state: TransportState): number {
  if (state.ab.enabled) {
    const chosen = state.ab.active === 'A' ? state.ab.revA : state.ab.revB;
    if (chosen !== null && chosen !== undefined) return chosen;
  }
  return state.revision;
}

export function toPlayheadDetail(state: TransportState): PlayheadEventDetail {
  const sec = state.source === 'audition'
    ? state.auditionSec
    : beatsToSec(state.beat, state.tempo);
  return {
    beat: state.beat,
    sec,
    playing: state.playing,
    loop: state.loop ? { ...state.loop } : null,
    source: state.source,
    ...(state.source === 'audition' && state.audition ? { auditionSampleId: state.audition.sampleId } : {}),
  };
}

export function toListeningSnapshot(state: TransportState): ListeningSnapshot {
  const snapshot: ListeningSnapshot = {
    revision: getListeningRevision(state),
    monitor: {
      solo: [...state.monitor.solo],
      mute: [...state.monitor.mute],
    },
    loop: state.loop ? { ...state.loop } : null,
  };
  if (state.ab.enabled) {
    snapshot.ab = state.ab.active;
  }
  return snapshot;
}

function normalizeLoopRange(range: LoopRange, bars: number, sig: readonly [number, number]): LoopRange | null {
  const max = totalBeatsOf(bars, sig);
  const startBeat = Math.max(0, Math.min(max, Math.min(range.startBeat, range.endBeat)));
  const endBeat = Math.max(0, Math.min(max, Math.max(range.startBeat, range.endBeat)));
  if (endBeat <= startBeat + EPS) return null;
  return { startBeat, endBeat };
}

export function reduceTransport(
  state: TransportState,
  command: TransportCommand,
): { state: TransportState; effect: TransportEffect } {
  const maxBeats = totalBeatsOf(state.bars, state.tempo.sig);

  switch (command.cmd) {
    case 'seek': {
      const beat = clampBeat(command.beat, state.bars, state.tempo.sig);
      const next: TransportState = { ...state, beat, source: 'project', audition: null };
      if (state.playing && state.source === 'project') {
        return { state: next, effect: { type: 'play-project', offsetBeat: beat } };
      }
      return { state: next, effect: { type: 'none' } };
    }

    case 'play': {
      let startBeat = state.beat;
      if (state.loop?.on && startBeat >= state.loop.endBeat - EPS) {
        startBeat = state.loop.startBeat;
      } else if (!state.loop?.on && startBeat >= maxBeats - EPS) {
        startBeat = 0;
      }
      const next: TransportState = {
        ...state,
        beat: startBeat,
        playing: true,
        source: 'project',
        audition: null,
      };
      return { state: next, effect: { type: 'play-project', offsetBeat: startBeat } };
    }

    case 'pause': {
      if (!state.playing) {
        return { state, effect: { type: 'none' } };
      }
      const next: TransportState = {
        ...state,
        playing: false,
        source: 'project',
        audition: null,
      };
      return { state: next, effect: { type: 'stop-audio' } };
    }

    case 'toggle': {
      if (state.playing) {
        return reduceTransport(state, { cmd: 'pause' });
      }
      return reduceTransport(state, { cmd: 'play' });
    }

    case 'stop': {
      const returnBeat = state.loop?.on ? state.loop.startBeat : 0;
      const next: TransportState = {
        ...state,
        beat: clampBeat(returnBeat, state.bars, state.tempo.sig),
        playing: false,
        source: 'project',
        audition: null,
        auditionSec: 0,
      };
      return { state: next, effect: { type: 'stop-audio' } };
    }

    case 'loop': {
      if (command.range === null) {
        const next: TransportState = { ...state, loop: null };
        return {
          state: next,
          effect: state.playing && state.source === 'project' ? { type: 'update-loop' } : { type: 'none' },
        };
      }
      const normalized = normalizeLoopRange(command.range, state.bars, state.tempo.sig);
      if (!normalized) {
        return { state, effect: { type: 'none' } };
      }
      const next: TransportState = {
        ...state,
        loop: { ...normalized, on: true },
      };
      return {
        state: next,
        effect: state.playing && state.source === 'project' ? { type: 'update-loop' } : { type: 'none' },
      };
    }

    case 'loop-enabled': {
      if (!command.on) {
        const next: TransportState = {
          ...state,
          loop: state.loop ? { ...state.loop, on: false } : null,
        };
        return {
          state: next,
          effect: state.playing && state.source === 'project' ? { type: 'update-loop' } : { type: 'none' },
        };
      }
      const candidate =
        (command.fallbackRange ? normalizeLoopRange(command.fallbackRange, state.bars, state.tempo.sig) : null) ??
        (state.loop ? { startBeat: state.loop.startBeat, endBeat: state.loop.endBeat } : null) ??
        { startBeat: 0, endBeat: maxBeats };
      const next: TransportState = {
        ...state,
        loop: { ...candidate, on: true },
      };
      return {
        state: next,
        effect: state.playing && state.source === 'project' ? { type: 'update-loop' } : { type: 'none' },
      };
    }

    case 'loop-in': {
      const startBeat = clampBeat(state.beat, state.bars, state.tempo.sig);
      const existingEnd = state.loop?.endBeat ?? maxBeats;
      const bpb = beatsPerBar(state.tempo.sig);
      const endBeat = existingEnd > startBeat + EPS ? existingEnd : Math.min(maxBeats, startBeat + bpb);
      if (endBeat <= startBeat + EPS) {
        return { state, effect: { type: 'none' } };
      }
      const next: TransportState = {
        ...state,
        loop: { startBeat, endBeat, on: true },
      };
      return {
        state: next,
        effect: state.playing && state.source === 'project' ? { type: 'update-loop' } : { type: 'none' },
      };
    }

    case 'loop-out': {
      const endBeat = clampBeat(state.beat, state.bars, state.tempo.sig);
      const existingStart = state.loop?.startBeat ?? 0;
      const startBeat = existingStart < endBeat - EPS ? existingStart : 0;
      if (endBeat <= startBeat + EPS) {
        return { state, effect: { type: 'none' } };
      }
      const next: TransportState = {
        ...state,
        loop: { startBeat, endBeat, on: true },
      };
      return {
        state: next,
        effect: state.playing && state.source === 'project' ? { type: 'update-loop' } : { type: 'none' },
      };
    }

    case 'audition': {
      const spec: AuditionSpec = {
        sampleId: command.sampleId,
        sliceId: command.sliceId,
        startSec: command.startSec,
        endSec: command.endSec,
        loop: command.loop,
      };
      // Project playhead (`beat`) is intentionally preserved untouched (CONTRACT §14.1).
      const next: TransportState = {
        ...state,
        playing: true,
        source: 'audition',
        audition: spec,
        auditionSec: Math.max(0, command.startSec ?? 0),
      };
      return { state: next, effect: { type: 'play-audition', audition: spec } };
    }

    case 'audition-stop': {
      if (state.source !== 'audition') {
        return { state, effect: { type: 'none' } };
      }
      const next: TransportState = {
        ...state,
        playing: false,
        source: 'project',
        audition: null,
        auditionSec: 0,
      };
      return { state: next, effect: { type: 'stop-audio' } };
    }

    case 'monitor-solo': {
      const exists = state.monitor.solo.includes(command.laneId);
      const solo = exists
        ? state.monitor.solo.filter((id) => id !== command.laneId)
        : [...state.monitor.solo, command.laneId];
      const next: TransportState = {
        ...state,
        monitor: { ...state.monitor, solo },
        focusedLaneId: command.laneId,
      };
      return { state: next, effect: { type: 'update-monitor' } };
    }

    case 'monitor-mute': {
      const exists = state.monitor.mute.includes(command.laneId);
      const mute = exists
        ? state.monitor.mute.filter((id) => id !== command.laneId)
        : [...state.monitor.mute, command.laneId];
      const next: TransportState = {
        ...state,
        monitor: { ...state.monitor, mute },
        focusedLaneId: command.laneId,
      };
      return { state: next, effect: { type: 'update-monitor' } };
    }

    case 'monitor-clear': {
      if (!hasActiveMonitor(state.monitor)) {
        return { state, effect: { type: 'none' } };
      }
      const next: TransportState = {
        ...state,
        monitor: { solo: [], mute: [] },
      };
      return { state: next, effect: { type: 'update-monitor' } };
    }

    case 'ab-set': {
      const revA = command.revA !== undefined ? command.revA : state.ab.revA;
      const revB = command.revB !== undefined ? command.revB : state.ab.revB;
      const active = command.active ?? state.ab.active;
      const enabled = command.enabled !== undefined ? command.enabled : (revA !== null && revB !== null);
      const changed =
        revA !== state.ab.revA ||
        revB !== state.ab.revB ||
        active !== state.ab.active ||
        enabled !== state.ab.enabled;
      const next: TransportState = {
        ...state,
        ab: { enabled, active, revA, revB },
      };
      return {
        state: next,
        effect: changed && state.playing && state.source === 'project' ? { type: 'switch-ab' } : { type: 'none' },
      };
    }

    case 'ab-toggle': {
      if (state.ab.revA === null || state.ab.revB === null) {
        return { state, effect: { type: 'none' } };
      }
      const active: 'A' | 'B' = state.ab.active === 'A' ? 'B' : 'A';
      const next: TransportState = {
        ...state,
        ab: { ...state.ab, enabled: true, active },
      };
      return {
        state: next,
        effect: state.playing && state.source === 'project' ? { type: 'switch-ab' } : { type: 'none' },
      };
    }

    case 'focus-lane': {
      if (state.focusedLaneId === command.laneId) {
        return { state, effect: { type: 'none' } };
      }
      return { state: { ...state, focusedLaneId: command.laneId }, effect: { type: 'none' } };
    }

    case 'step': {
      const target = clampBeat(state.beat + command.beats, state.bars, state.tempo.sig);
      return reduceTransport(state, { cmd: 'seek', beat: target });
    }

    case 'home': {
      return reduceTransport(state, { cmd: 'seek', beat: 0 });
    }

    case 'end': {
      return reduceTransport(state, { cmd: 'seek', beat: maxBeats });
    }

    case 'jump-section': {
      const points = Array.from(
        new Set([0, ...command.sections.map((s) => s.startBeat), maxBeats]),
      ).sort((a, b) => a - b);
      if (command.direction === 'prev') {
        let target = 0;
        for (const pt of points) {
          if (pt < state.beat - EPS) target = pt;
        }
        return reduceTransport(state, { cmd: 'seek', beat: target });
      }
      let target = maxBeats;
      for (const pt of points) {
        if (pt > state.beat + EPS) {
          target = pt;
          break;
        }
      }
      return reduceTransport(state, { cmd: 'seek', beat: target });
    }
  }
}

export function dispatchTransportCommand(cmd: TransportCommand): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<TransportCommand>('aus:transport', { detail: cmd }));
}

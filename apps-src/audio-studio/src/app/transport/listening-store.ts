import { create } from 'zustand';
import type { AbState, ListeningSnapshot, MonitorState, PlayheadLoop } from './transport-state';

export interface ListeningStoreState {
  revision: number;
  playing: boolean;
  monitor: MonitorState;
  ab: AbState;
  loop: PlayheadLoop | null;
  focusedLaneId: string | null;
  renderingStems: boolean;
  sync: (partial: Partial<Omit<ListeningStoreState, 'sync' | 'getSnapshot'>>) => void;
  getSnapshot: () => ListeningSnapshot;
}

export const useListeningStore = create<ListeningStoreState>((set, get) => ({
  revision: 0,
  playing: false,
  monitor: { solo: [], mute: [] },
  ab: { enabled: false, active: 'A', revA: null, revB: null },
  loop: null,
  focusedLaneId: null,
  renderingStems: false,
  sync: (partial) => set(partial),
  getSnapshot: () => {
    const s = get();
    const revision =
      s.ab.enabled && (s.ab.active === 'A' ? s.ab.revA : s.ab.revB) !== null
        ? (s.ab.active === 'A' ? s.ab.revA! : s.ab.revB!)
        : s.revision;
    const snap: ListeningSnapshot = {
      revision,
      monitor: {
        solo: [...s.monitor.solo],
        mute: [...s.monitor.mute],
      },
      loop: s.loop ? { ...s.loop } : null,
    };
    if (s.ab.enabled) {
      snap.ab = s.ab.active;
    }
    return snap;
  },
}));

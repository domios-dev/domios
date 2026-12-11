import { create } from 'zustand';
import type { Selection } from '../shared/contract';

interface SelectionState {
  selection: Selection | null;
  set: (selection: Selection | null) => void;
}

export const useSelection = create<SelectionState>((set) => ({
  selection: null,
  set: (selection) => set({ selection }),
}));

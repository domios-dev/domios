import { create } from 'zustand';

interface LibraryViewState {
  selectedSampleId: string | null;
  selectSample: (id: string | null) => void;
}

export const useLibraryView = create<LibraryViewState>((set) => ({
  selectedSampleId: null,
  selectSample: (selectedSampleId) => set({ selectedSampleId }),
}));

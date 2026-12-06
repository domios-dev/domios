import type { StoreApi } from 'zustand';
import type { ClipStatus, TimelineState } from '../shared/schema';
import type { StudioStoreState } from './studio-store-types';

export interface StudioStoreContext {
  set: StoreApi<StudioStoreState>['setState'];
  get: StoreApi<StudioStoreState>['getState'];
  scheduleAutoSave: () => void;
  commitTimeline: (timeline: TimelineState, recordHistory?: boolean) => void;
  applyClipStatusLocally: (clipId: string, status: ClipStatus | null, revision?: number) => void;
}

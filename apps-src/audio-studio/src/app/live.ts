import type { StudioEvent } from '../shared/contract';
import { apiUrl } from './api';

export interface ChangeEntry {
  id: string;
  revision: number;
  actor: string;
  changedIds: string[];
  summary: string;
  at: string;
}

const knownChangesById = new Map<string, ChangeEntry>();

export function syncKnownChanges(entries: readonly ChangeEntry[]): void {
  knownChangesById.clear();
  for (const entry of entries) {
    knownChangesById.set(entry.id, entry);
  }
}

export function getChangeEntryById(entryId: string): ChangeEntry | undefined {
  return knownChangesById.get(entryId);
}

export interface SaveRenderStatus {
  kind: 'idle' | 'saved' | 'rendering' | 'rendered' | 'failed';
  label: string;
  revision?: number;
  error?: string;
}

const EVENT_TYPES: Array<StudioEvent['type']> = [
  'ops_applied',
  'project_created',
  'project_saved',
  'render_started',
  'render_done',
  'render_failed',
  'analysis_done',
  'ask_created',
  'asks_changed',
  'open_project',
];

export function subscribeProjectEvents(
  projectSlug: string | null,
  onEvent: (event: StudioEvent) => void,
  onReconnect?: () => void,
): () => void {
  if (typeof EventSource === 'undefined') {
    return () => {};
  }
  const qs = projectSlug ? `?project=${encodeURIComponent(projectSlug)}` : '';
  const es = new EventSource(apiUrl(`events${qs}`));
  let connected = false;
  es.onopen = () => {
    if (connected) onReconnect?.();
    connected = true;
  };

  const handleMessage = (ev: MessageEvent) => {
    try {
      const parsed = JSON.parse(ev.data) as StudioEvent;
      if (parsed && typeof parsed.type === 'string') {
        onEvent(parsed);
      }
    } catch {
      // Ignore non-JSON frames.
    }
  };

  for (const type of EVENT_TYPES) {
    es.addEventListener(type, handleMessage as EventListener);
  }
  es.onmessage = handleMessage;

  return () => {
    for (const type of EVENT_TYPES) {
      es.removeEventListener(type, handleMessage as EventListener);
    }
    es.close();
  };
}

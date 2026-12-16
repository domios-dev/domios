import type { ChatDocument } from "./chatDocuments";

export interface DocumentFileCheck { paths: string[]; home: string | null; }
export interface DocumentSnapshot { documents: readonly ChatDocument[]; home: string | null; }
const empty: DocumentSnapshot = { documents: [], home: null };

export function existingDocuments(documents: readonly ChatDocument[], paths: readonly string[]): ChatDocument[] {
  const existing = new Set(paths);
  return documents.filter((document) => existing.has(document.previewPath ?? document.path));
}

const MAX_CACHED_TABS = 12;

export function createChatDocumentsModel(check: (paths: string[], tabId: string) => Promise<DocumentFileCheck>) {
  const sources = new Map<string, readonly ChatDocument[]>();
  const snapshots = new Map<string, DocumentSnapshot>();
  const pending = new Map<string, Promise<void>>();
  const listeners = new Set<() => void>();
  const emit = () => { for (const listener of listeners) listener(); };
  const trim = () => {
    while (sources.size > MAX_CACHED_TABS) {
      const oldest = sources.keys().next().value;
      if (oldest === undefined) break;
      sources.delete(oldest);
      snapshots.delete(oldest);
      pending.delete(oldest);
    }
  };
  const refresh = (tabId: string): Promise<void> => {
    const inFlight = pending.get(tabId);
    if (inFlight) return inFlight;
    const source = sources.get(tabId);
    if (!source?.length) return Promise.resolve();
    const request = check([...new Set(source.map((document) => document.previewPath ?? document.path))], tabId).then((result) => {
      if (sources.get(tabId) !== source) return;
      const next = { documents: existingDocuments(source, result.paths), home: result.home };
      if (JSON.stringify(snapshots.get(tabId) ?? empty) === JSON.stringify(next)) return;
      snapshots.set(tabId, next);
      emit();
    }, () => {
      if (sources.get(tabId) !== source) return;
      snapshots.set(tabId, empty);
      emit();
    }).finally(() => { if (pending.get(tabId) === request) pending.delete(tabId); });
    pending.set(tabId, request);
    return request;
  };
  return {
    set(tabId: string, documents: readonly ChatDocument[]) {
      if (sources.get(tabId) === documents || JSON.stringify(sources.get(tabId)) === JSON.stringify(documents)) return;
      sources.delete(tabId);
      sources.set(tabId, documents);
      pending.delete(tabId);
      snapshots.delete(tabId);
      snapshots.set(tabId, empty);
      trim();
      emit();
      void refresh(tabId);
    },
    refresh,
    evict(tabId: string) {
      const previous = snapshots.get(tabId);
      const hadSource = sources.delete(tabId);
      const hadSnapshot = snapshots.delete(tabId);
      const hadPending = pending.delete(tabId);
      if ((hadSource || hadSnapshot || hadPending) && previous && previous.documents.length > 0) emit();
    },
    clear() { sources.clear(); snapshots.clear(); pending.clear(); emit(); },
    get(tabId: string) { return snapshots.get(tabId) ?? empty; },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

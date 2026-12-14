import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useState } from "react";
import { editFrontendDraft, frontendSignals } from "./frontendUpdate/appState";
import { hasComposerDraft, readComposerDraft } from "./frontendUpdate/drafts";
import { composerDraftPersistence, type DraftPersistence } from "./frontendUpdate/draftPersistence";

export interface DraftSaveStatus {
  saveUnavailable: boolean;
}

/** While `secret` holds, nothing typed for this tab is written to disk. */
export function useSecretDraft(tabId: string, secret: boolean): void {
  const persistence = useContext(DraftPersistenceContext);
  useLayoutEffect(() => {
    if (!secret) return;
    const releases = [`tab-session-chat:${tabId}`, `tab-session-chat-capsules:${tabId}`].map((scope) => persistence.keepInMemory(scope));
    return () => { for (const release of releases) release(); };
  }, [persistence, secret, tabId]);
}

function readDraft(scope: string, persistence: DraftPersistence): string {
  if (persistence.isUnsaved(scope)) return persistence.records.get(scope) ?? "";
  const drafts = frontendSignals.checkpointView().drafts;
  return hasComposerDraft(drafts, scope) ? readComposerDraft(drafts, scope) : persistence.records.get(scope) ?? "";
}

export const DraftPersistenceContext = createContext(composerDraftPersistence);

// One blur/pagehide pair flushes every persistence in use, instead of one pair per mounted draft.
const flushOnLeave = new Map<DraftPersistence, number>();
function flushAll() { for (const persistence of flushOnLeave.keys()) void persistence.flush().catch(() => {}); }
function retainFlushOnLeave(persistence: DraftPersistence): () => void {
  if (flushOnLeave.size === 0) {
    window.addEventListener("blur", flushAll);
    window.addEventListener("pagehide", flushAll);
  }
  flushOnLeave.set(persistence, (flushOnLeave.get(persistence) ?? 0) + 1);
  return () => {
    const left = (flushOnLeave.get(persistence) ?? 1) - 1;
    if (left > 0) flushOnLeave.set(persistence, left);
    else flushOnLeave.delete(persistence);
    if (flushOnLeave.size > 0) return;
    window.removeEventListener("blur", flushAll);
    window.removeEventListener("pagehide", flushAll);
  };
}

export function usePersistentDraft(
  scope: string,
  override?: DraftPersistence,
): [string, (value: string) => void, DraftSaveStatus] {
  const inherited = useContext(DraftPersistenceContext);
  const persistence = override ?? inherited;
  const [state, setState] = useState(() => ({
    scope,
    value: readDraft(scope, persistence),
    saveUnavailable: persistence.repeatedlyFailed(scope),
  }));
  const value = state.scope === scope ? state.value : readDraft(scope, persistence);
  const saveUnavailable = state.scope === scope ? state.saveUnavailable : persistence.repeatedlyFailed(scope);

  useEffect(() => {
    let active = true;
    const sync = () => {
      if (!active) return;
      const nextValue = readDraft(scope, persistence);
      const nextSaveUnavailable = persistence.repeatedlyFailed(scope);
      setState(previous =>
        previous.scope === scope && previous.value === nextValue && previous.saveUnavailable === nextSaveUnavailable
          ? previous
          : { scope, value: nextValue, saveUnavailable: nextSaveUnavailable },
      );
    };
    const stop = persistence.subscribe(sync, scope);
    void persistence.initialize().then(() => {
      if (!active) return;
      const restored = readDraft(scope, persistence);
      if (!hasComposerDraft(frontendSignals.checkpointView().drafts, scope)) editFrontendDraft(scope, restored);
      sync();
    });
    sync();
    const release = retainFlushOnLeave(persistence);
    return () => {
      active = false;
      stop();
      void persistence.flush().catch(() => {});
      release();
    };
  }, [scope, persistence]);

  const edit = useCallback((next: string) => {
    // The checkpoint of a frontend update reaches the disk as well.
    editFrontendDraft(scope, persistence.staysInMemory(scope) ? "" : next);
    persistence.edit(scope, next);
    setState(previous => {
      const nextSaveUnavailable = previous.scope === scope ? previous.saveUnavailable : persistence.repeatedlyFailed(scope);
      return previous.scope === scope && previous.value === next && previous.saveUnavailable === nextSaveUnavailable
        ? previous
        : { scope, value: next, saveUnavailable: nextSaveUnavailable };
    });
  }, [scope, persistence]);
  return [value, edit, { saveUnavailable }];
}

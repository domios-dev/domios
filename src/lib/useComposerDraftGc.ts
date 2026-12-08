import { useEffect, useRef } from "react";
import { composerDraftPersistence } from "./frontendUpdate/draftPersistence";
import { pruneOutputRetention } from "./outputStream";

export function useComposerDraftGc(tabs: Readonly<Record<string, unknown>>): void {
  const previousKey = useRef<string | null>(null);
  useEffect(() => {
    const ids = Object.keys(tabs);
    const key = ids.length ? [...ids].sort().join("\0") : "";
    if (key === previousKey.current) return;
    previousKey.current = key;
    const live = new Set(ids);
    void composerDraftPersistence.prune(live);
    pruneOutputRetention(live);
  }, [tabs]);
}

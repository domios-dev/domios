import { useLayoutEffect, useMemo, useRef } from "react";
import type { TabNameStore } from "@codeterm/chat-ui";
import { useLatestCallback } from "../../hooks/useLatestCallback";

export function useChatTabNameResolver(names: ReadonlyMap<string, string>) {
  return useLatestCallback((ref: string): string | undefined => names.get(ref), []);
}

/** Exposes tab names through a stable external store so renames notify only subscribed leaf cards. */
export function useChatTabNameStore(names: ReadonlyMap<string, string>): TabNameStore {
  const namesRef = useRef(names);
  const listenersRef = useRef(new Set<() => void>());
  namesRef.current = names;
  useLayoutEffect(() => {
    for (const listener of listenersRef.current) listener();
  }, [names]);
  return useMemo<TabNameStore>(() => ({
    subscribe(listener) {
      listenersRef.current.add(listener);
      return () => {
        listenersRef.current.delete(listener);
      };
    },
    getSnapshot() {
      return namesRef.current;
    },
  }), []);
}

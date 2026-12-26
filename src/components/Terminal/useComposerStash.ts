import { useRef } from "react";
import { swapStash } from "./composerModels";

export function useComposerStash(tabId: string) {
  const state = useRef({ tabId, stashed: "" });
  if (state.current.tabId !== tabId) state.current = { tabId, stashed: "" };
  return {
    swap(draft: string) {
      const next = swapStash(draft, state.current.stashed);
      state.current.stashed = next.stashed;
      return next.draft;
    },
  };
}

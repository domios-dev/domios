import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { listen } from "../../lib/bridge";
import { onResync } from "../../lib/resync";
import { webFetch, webJson } from "../../lib/webApi";
import {
  clearConsumedTurnKeysCache,
  createPromptSuggestionState,
  formatPromptSuggestionFirstLine,
  promptSuggestionReducer,
  readConsumedTurnKeys,
  recordConsumedTurnKey,
  resolveOfferedPromptSuggestion,
  type PromptSuggestion,
  type PromptSuggestionBlockers,
  type PromptSuggestionPayload,
} from "./promptSuggestionModel";

export interface PromptSuggestionClient {
  fetch: (tabId: string, signal?: AbortSignal) => Promise<PromptSuggestionPayload | null>;
  dismiss: (tabId: string) => Promise<void>;
  subscribe: (handler: (payload: PromptSuggestionPayload) => void) => Promise<() => void>;
}

const defaultClient: PromptSuggestionClient = {
  fetch(tabId, signal) {
    return webJson<PromptSuggestionPayload>(
      "GET",
      `/api/tabs/${encodeURIComponent(tabId)}/prompt-suggestion`,
      undefined,
      { signal },
    );
  },
  async dismiss(tabId) {
    await webFetch(`/api/tabs/${encodeURIComponent(tabId)}/prompt-suggestion`, {
      method: "DELETE",
    });
  },
  subscribe(handler) {
    return listen<PromptSuggestionPayload>("prompt-suggestion-changed", (event) => {
      if (event.payload) handler(event.payload);
    });
  },
};

let clientForTest: PromptSuggestionClient | null = null;

export function __setPromptSuggestionClientForTest(client: PromptSuggestionClient | null): void {
  clientForTest = client;
  clearConsumedTurnKeysCache();
}

interface UsePromptSuggestionResult {
  offered: PromptSuggestion | null;
  firstLine: string;
  accept: () => string | null;
  dismiss: () => void;
  consumeOnInput: () => void;
}

export function usePromptSuggestion(
  tabId: string,
  blockers: PromptSuggestionBlockers,
  enabled = true,
): UsePromptSuggestionResult {
  const [state, dispatch] = useReducer(
    promptSuggestionReducer,
    tabId,
    (id) => createPromptSuggestionState(id, readConsumedTurnKeys(id)),
  );

  const offered = enabled ? resolveOfferedPromptSuggestion(state, tabId, blockers) : null;
  const firstLine = offered ? formatPromptSuggestionFirstLine(offered.text) : "";

  const latestRef = useRef({ tabId, state, offered });
  latestRef.current = { tabId, state, offered };

  useEffect(() => {
    if (!tabId || !enabled) return;
    dispatch({ type: "reset", tabId, consumedTurnKeys: readConsumedTurnKeys(tabId) });

    const client = clientForTest ?? defaultClient;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    let requestController: AbortController | null = null;
    let requestGeneration = 0;

    const load = () => {
      requestController?.abort();
      const controller = new AbortController();
      requestController = controller;
      const generation = ++requestGeneration;
      void client.fetch(tabId, controller.signal).then((payload) => {
        if (disposed || generation !== requestGeneration) return;
        dispatch({ type: "receive", payload });
      }).catch(() => {});
    };

    const stopResync = onResync(load);
    void client.subscribe((payload) => {
      if (disposed) return;
      if (payload.tab_id !== undefined && payload.tab_id !== tabId) return;
      requestGeneration += 1;
      requestController?.abort();
      dispatch({ type: "receive", payload });
    }).then((off) => {
      if (disposed) off();
      else unlisten = off;
    }).catch(() => {});

    load();

    return () => {
      disposed = true;
      stopResync();
      requestController?.abort();
      unlisten?.();
    };
  }, [tabId, enabled]);

  const consumeTurn = useCallback((turnKey: string) => {
    recordConsumedTurnKey(latestRef.current.tabId, turnKey);
    dispatch({ type: "consume", turnKey });
  }, []);

  const accept = useCallback((): string | null => {
    const current = latestRef.current.offered;
    if (!current) return null;
    consumeTurn(current.turnKey);
    return current.text;
  }, [consumeTurn]);

  const dismiss = useCallback(() => {
    const current = latestRef.current.offered ?? latestRef.current.state.suggestion;
    if (!current) return;
    consumeTurn(current.turnKey);
    const client = clientForTest ?? defaultClient;
    void client.dismiss(latestRef.current.tabId).catch(() => {});
  }, [consumeTurn]);

  const consumeOnInput = useCallback(() => {
    const current = latestRef.current.state.suggestion;
    if (!current) return;
    consumeTurn(current.turnKey);
  }, [consumeTurn]);

  return { offered, firstLine, accept, dismiss, consumeOnInput };
}

export function useCoarsePointer(): boolean {
  const [coarse, setCoarse] = useState(() =>
    typeof window !== "undefined" && Boolean(window.matchMedia?.("(pointer: coarse)")?.matches),
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(pointer: coarse)");
    const update = () => setCoarse(Boolean(query.matches));
    update();
    query.addEventListener?.("change", update);
    return () => query.removeEventListener?.("change", update);
  }, []);

  return coarse;
}

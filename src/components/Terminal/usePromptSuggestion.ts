import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { listen } from "../../lib/bridge";
import { onResync } from "../../lib/resync";
import type { AppConfig, ProviderDescriptor } from "../../lib/types";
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

export function isPromptSuggestionEnabledForProvider(
  tabProvider: string | null,
  provider: ProviderDescriptor | null | undefined,
  config: AppConfig | null | undefined,
): boolean {
  if (!tabProvider) return false;
  if (config && config.prompt_suggestions_enabled === false) return false;
  if (provider?.agent_runtime?.sdkRuntime?.nativePromptSuggestions === true) {
    return config?.agent?.native_prompt_suggestions === true;
  }
  return true;
}

export function usePromptSuggestion(
  tabId: string,
  blockers: PromptSuggestionBlockers,
  enabled = true,
  sessionKey = "",
): UsePromptSuggestionResult {
  const [state, dispatch] = useReducer(
    promptSuggestionReducer,
    tabId,
    (id) => createPromptSuggestionState(id, readConsumedTurnKeys(id)),
  );

  const offered = enabled ? resolveOfferedPromptSuggestion(state, tabId, blockers) : null;
  const firstLine = offered ? formatPromptSuggestionFirstLine(offered.text) : "";

  const latestRef = useRef({ tabId, state, offered, enabled });
  latestRef.current = { tabId, state, offered, enabled };
  const pendingInputDismissedRef = useRef(false);

  useEffect(() => {
    if (blockers.agentBusy) {
      pendingInputDismissedRef.current = false;
    }
  }, [blockers.agentBusy]);

  useEffect(() => {
    pendingInputDismissedRef.current = false;
    dispatch({ type: "reset", tabId, consumedTurnKeys: readConsumedTurnKeys(tabId) });
    if (!tabId || !enabled) return;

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
      if (typeof payload.text === "string" && payload.text.trim().length > 0) {
        pendingInputDismissedRef.current = false;
      }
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
  }, [tabId, enabled, sessionKey]);

  const consumeTurn = useCallback((turnKey: string) => {
    recordConsumedTurnKey(latestRef.current.tabId, turnKey);
    dispatch({ type: "consume", turnKey });
  }, []);

  const accept = useCallback((): string | null => {
    const current = latestRef.current.offered;
    if (!current) return null;
    consumeTurn(current.turnKey);
    pendingInputDismissedRef.current = true;
    const client = clientForTest ?? defaultClient;
    void client.dismiss(latestRef.current.tabId).catch(() => {});
    return current.text;
  }, [consumeTurn]);

  const dismiss = useCallback(() => {
    const current = latestRef.current.offered ?? latestRef.current.state.suggestion;
    if (!current) return;
    consumeTurn(current.turnKey);
    pendingInputDismissedRef.current = true;
    const client = clientForTest ?? defaultClient;
    void client.dismiss(latestRef.current.tabId).catch(() => {});
  }, [consumeTurn]);

  const consumeOnInput = useCallback(() => {
    const { tabId: currentTabId, state: currentState, enabled: isEnabled } = latestRef.current;
    if (currentState.suggestion) {
      consumeTurn(currentState.suggestion.turnKey);
    }
    if (isEnabled && currentTabId && !pendingInputDismissedRef.current) {
      pendingInputDismissedRef.current = true;
      const client = clientForTest ?? defaultClient;
      void client.dismiss(currentTabId).catch(() => {});
    }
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

import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { listen } from "../../lib/bridge";
import { onResync } from "../../lib/resync";
import type { AppConfig, ProviderDescriptor } from "../../lib/types";
import { webFetch, webJson } from "../../lib/webApi";
import {
  clearConsumedTurnKeysCache,
  createPromptSuggestionState,
  formatPromptSuggestionFirstLine,
  normalizePromptSuggestion,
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
  dismiss: (tabId: string, turnKey?: string) => Promise<void>;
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
  async dismiss(tabId, turnKey) {
    const query = turnKey ? `?turn_key=${encodeURIComponent(turnKey)}` : "";
    await webFetch(`/api/tabs/${encodeURIComponent(tabId)}/prompt-suggestion${query}`, {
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
    return config?.agent?.native_prompt_suggestions !== false;
  }
  return true;
}

export function usePromptSuggestion(
  tabId: string,
  blockers: PromptSuggestionBlockers,
  enabled = true,
  sessionKey = "",
  invalidateOnInactive = false,
): UsePromptSuggestionResult {
  const [state, dispatch] = useReducer(
    promptSuggestionReducer,
    tabId,
    (id) => createPromptSuggestionState(id, readConsumedTurnKeys(id)),
  );

  const awaitingFirstRunChoice = blockers.awaitingFirstRunChoice === true;
  const scopeRef = useRef({ tabId, sessionKey, awaitingFirstRunChoice, identity: {} });
  const previousScope = scopeRef.current;
  const identityChanged = previousScope.tabId !== tabId || previousScope.sessionKey !== sessionKey;
  if (identityChanged || previousScope.awaitingFirstRunChoice !== awaitingFirstRunChoice) {
    scopeRef.current = { tabId, sessionKey, awaitingFirstRunChoice, identity: identityChanged ? {} : previousScope.identity };
  }
  const scope = scopeRef.current;
  const blockedScopesRef = useRef(new WeakSet<object>());
  const previousScopeRef = useRef(scope);
  const receivedScopeRef = useRef<typeof scope | null>(null);
  if (!blockers.isActive && !awaitingFirstRunChoice) {
    receivedScopeRef.current = null;
  }
  const dismissalRef = useRef<Promise<void>>(Promise.resolve());
  const offered = enabled && receivedScopeRef.current === scope
    ? resolveOfferedPromptSuggestion(state, tabId, blockers) : null;
  const firstLine = offered ? formatPromptSuggestionFirstLine(offered.text) : "";
  const hasDraftBlocker = !blockers.draftEmpty
    || blockers.hasAttachments
    || blockers.hasCapsules
    || blockers.hasReply;

  const latestRef = useRef({
    tabId,
    state,
    offered,
    enabled,
    isActive: blockers.isActive,
    invalidateOnInactive,
    scope,
  });
  latestRef.current = {
    tabId,
    state,
    offered,
    enabled,
    isActive: blockers.isActive,
    invalidateOnInactive,
    scope,
  };
  const pendingInputDismissedRef = useRef(false);
  const cycleInvalidatedRef = useRef(
    invalidateOnInactive && (!enabled || !blockers.isActive || hasDraftBlocker),
  );
  const prevBusyRef = useRef({ tabId, sessionKey, agentBusy: blockers.agentBusy });
  const prevActiveRef = useRef({
    tabId,
    sessionKey,
    isActive: blockers.isActive,
    enabled,
    invalidateOnInactive,
  });
  const prevIdentityRef = useRef({ tabId, sessionKey });

  const consumeTurn = useCallback((turnKey: string) => {
    recordConsumedTurnKey(latestRef.current.tabId, turnKey);
    dispatch({ type: "consume", turnKey });
  }, []);

  useLayoutEffect(() => {
    const scope = latestRef.current.scope;
    const previous = previousScopeRef.current;
    previousScopeRef.current = scope;
    if (previous.identity !== scope.identity) dismissalRef.current = Promise.resolve();
    if (!awaitingFirstRunChoice) return;
    blockedScopesRef.current.add(scope);
    if (previous.identity === scope.identity) blockedScopesRef.current.add(previous);
    const current = latestRef.current.state.suggestion;
    if (current && receivedScopeRef.current?.identity === scope.identity) consumeTurn(current.turnKey);
    if (enabled && tabId) {
      dismissalRef.current = (clientForTest ?? defaultClient).dismiss(tabId).catch(() => {});
    }
  }, [tabId, sessionKey, awaitingFirstRunChoice, enabled, consumeTurn]);

  useEffect(() => {
    const prev = prevBusyRef.current;
    prevBusyRef.current = { tabId, sessionKey, agentBusy: blockers.agentBusy };
    if (prev.tabId !== tabId || prev.sessionKey !== sessionKey) return;
    if (!prev.agentBusy && blockers.agentBusy) {
      if (invalidateOnInactive) {
        if (enabled && blockers.isActive && !hasDraftBlocker) {
          cycleInvalidatedRef.current = false;
          pendingInputDismissedRef.current = false;
        }
      } else {
        pendingInputDismissedRef.current = false;
      }
    }
  }, [tabId, sessionKey, blockers.agentBusy, blockers.isActive, enabled, hasDraftBlocker, invalidateOnInactive]);

  useEffect(() => {
    const prev = prevActiveRef.current;
    prevActiveRef.current = {
      tabId,
      sessionKey,
      isActive: blockers.isActive,
      enabled,
      invalidateOnInactive,
    };
    if (!invalidateOnInactive) return;
    const sameScope = prev.tabId === tabId && prev.sessionKey === sessionKey;
    if (!enabled) {
      cycleInvalidatedRef.current = true;
      const current = latestRef.current.state.suggestion;
      if (current) consumeTurn(current.turnKey);
      return;
    }
    if (!blockers.isActive) {
      const blurredFromActive = sameScope && prev.isActive;
      const becameNativeInactive = sameScope && !prev.invalidateOnInactive;
      const current = latestRef.current.state.suggestion;
      cycleInvalidatedRef.current = true;
      if (current) {
        consumeTurn(current.turnKey);
        pendingInputDismissedRef.current = true;
        if (tabId) {
          void (clientForTest ?? defaultClient).dismiss(tabId, current.turnKey).catch(() => {});
        }
      } else if ((blurredFromActive || becameNativeInactive) && tabId && !pendingInputDismissedRef.current) {
        pendingInputDismissedRef.current = true;
        void (clientForTest ?? defaultClient).dismiss(tabId).catch(() => {});
      }
    }
  }, [tabId, sessionKey, blockers.isActive, enabled, invalidateOnInactive, consumeTurn]);

  useEffect(() => {
    const scope = latestRef.current.scope;
    const prevId = prevIdentityRef.current;
    const identityChanged = prevId.tabId !== tabId || prevId.sessionKey !== sessionKey;
    prevIdentityRef.current = { tabId, sessionKey };
    if (identityChanged) {
      pendingInputDismissedRef.current = false;
      cycleInvalidatedRef.current = latestRef.current.invalidateOnInactive
        && (!enabled || !latestRef.current.isActive);
    } else if (!enabled && latestRef.current.invalidateOnInactive) {
      cycleInvalidatedRef.current = true;
    }

    const currentBeforeReset = latestRef.current.state.suggestion;
    if (!enabled && latestRef.current.invalidateOnInactive && currentBeforeReset) {
      recordConsumedTurnKey(latestRef.current.tabId, currentBeforeReset.turnKey);
    }
    receivedScopeRef.current = null;
    dispatch({ type: "reset", tabId, consumedTurnKeys: readConsumedTurnKeys(tabId) });
    if (!tabId || !enabled || !blockers.isActive) return;

    const client = clientForTest ?? defaultClient;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    let requestController: AbortController | null = null;
    let requestGeneration = 0;

    const handleIncoming = (payload: PromptSuggestionPayload | null | undefined) => {
      const currentScope = latestRef.current.scope;
      if (currentScope.identity !== scope.identity || !latestRef.current.enabled) return;
      if (payload?.tab_id !== undefined && payload.tab_id !== tabId) return;
      const parsed = normalizePromptSuggestion(payload);
      if (blockedScopesRef.current.has(scope)) {
        if (parsed) {
          recordConsumedTurnKey(tabId, parsed.turnKey);
          dispatch({ type: "consume", turnKey: parsed.turnKey });
          void client.dismiss(tabId, parsed.turnKey).catch(() => {});
        }
        return;
      }
      if (disposed || latestRef.current.scope !== scope) return;
      if (latestRef.current.invalidateOnInactive) {
        if (parsed && (cycleInvalidatedRef.current || !latestRef.current.isActive)) {
          cycleInvalidatedRef.current = true;
          consumeTurn(parsed.turnKey);
          void client.dismiss(tabId, parsed.turnKey).catch(() => {});
          return;
        }
      } else if (parsed) {
        pendingInputDismissedRef.current = false;
      }
      receivedScopeRef.current = scope;
      dispatch({ type: "receive", payload });
    };

    const load = () => {
      requestController?.abort();
      const controller = new AbortController();
      requestController = controller;
      const generation = ++requestGeneration;
      void dismissalRef.current.then(() => {
        if (disposed || controller.signal.aborted) return null;
        return client.fetch(tabId, controller.signal);
      }).then((payload) => {
        if (!blockedScopesRef.current.has(scope) && generation !== requestGeneration) return;
        handleIncoming(payload);
      }).catch(() => {});
    };

    const stopResync = onResync(load);
    void client.subscribe((payload) => {
      if (disposed) return;
      if (payload.tab_id !== undefined && payload.tab_id !== tabId) return;
      requestGeneration += 1;
      requestController?.abort();
      handleIncoming(payload);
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
  }, [tabId, enabled, blockers.isActive, sessionKey, consumeTurn, awaitingFirstRunChoice]);

  const accept = useCallback((): string | null => {
    const current = latestRef.current.offered;
    if (!current) return null;
    if (latestRef.current.invalidateOnInactive) {
      cycleInvalidatedRef.current = true;
    }
    consumeTurn(current.turnKey);
    pendingInputDismissedRef.current = true;
    const client = clientForTest ?? defaultClient;
    void client.dismiss(latestRef.current.tabId, current.turnKey).catch(() => {});
    return current.text;
  }, [consumeTurn]);

  const dismiss = useCallback(() => {
    const current = latestRef.current.offered ?? latestRef.current.state.suggestion;
    if (!current) return;
    if (latestRef.current.invalidateOnInactive) {
      cycleInvalidatedRef.current = true;
    }
    consumeTurn(current.turnKey);
    pendingInputDismissedRef.current = true;
    const client = clientForTest ?? defaultClient;
    void client.dismiss(latestRef.current.tabId, current.turnKey).catch(() => {});
  }, [consumeTurn]);

  const consumeOnInput = useCallback(() => {
    const {
      tabId: currentTabId,
      state: currentState,
      enabled: isEnabled,
      invalidateOnInactive: isNative,
    } = latestRef.current;
    if (isNative) {
      cycleInvalidatedRef.current = true;
    }
    const client = clientForTest ?? defaultClient;
    if (currentState.suggestion) {
      const turnKey = currentState.suggestion.turnKey;
      consumeTurn(turnKey);
      if (isEnabled && currentTabId) {
        pendingInputDismissedRef.current = true;
        void client.dismiss(currentTabId, turnKey).catch(() => {});
      }
      return;
    }
    if (isEnabled && currentTabId && !pendingInputDismissedRef.current) {
      pendingInputDismissedRef.current = true;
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

import { useCallback, useMemo, useRef, useState } from "react";
import { sameJson } from "../../lib/sameJson";
import { invoke } from "../../lib/bridge";
import { useMuxSelector } from "../../store/multiplexer/hooks";
import type { ExtendedState } from "../../store/multiplexer/tree";
import {
  composerBackgroundWorkItems,
  isTerminalWork,
  withProviderBackgroundWork,
  type ComposerBackgroundWorkItem,
  type ExtendedProviderBackgroundRoster,
} from "./composerBackgroundWorkModel";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { runtimeBackgroundProcesses } from "../../lib/tabActivity";
import type { BackgroundProcessAuthority, BackgroundStopRequestStatus, BackgroundStopResult } from "../../lib/backgroundProcesses";
import type { LocalPreviewFile } from "../../../gen/LocalPreviewFile";

function useBackgroundProcessState(tabId: string) {
  return useMuxSelector(
    useCallback((state: ExtendedState) => {
      const tab = state.tabs[tabId];
      const rootThreadId = tab?.agent_session_id ?? undefined;
      const bindingNonce = tab?.session_binding_nonce;
      const runtime = tab?.agent_runtime_state;
      const authority = rootThreadId && bindingNonce && runtime?.state === "loaded"
        ? { rootThreadId, bindingNonce, epoch: runtime.epoch }
        : null;
      return {
        providerWork: tab?.provider_signals?.background as ExtendedProviderBackgroundRoster | undefined,
        rootThreadId,
        bindingNonce,
        agentName: tab?.title?.trim() || undefined,
        authority,
        terminals: runtimeBackgroundProcesses(tab),
      };
    }, [tabId]),
    sameJson,
  );
}

function sameAuthority(a: BackgroundProcessAuthority, b: BackgroundProcessAuthority): boolean {
  return a.rootThreadId === b.rootThreadId && a.bindingNonce === b.bindingNonce && a.epoch === b.epoch;
}

export function useComposerBackgroundWork(tabId: string, subagentsVisible: boolean, messages: readonly NormalizedChatMessage[]) {
  const { authority, rootThreadId, bindingNonce, agentName, terminals, providerWork } = useBackgroundProcessState(tabId);
  const [warning, setWarning] = useState<{ tabId: string; authority: BackgroundProcessAuthority; message: string }>();
  const [dismissedUnknown, setDismissedUnknown] = useState<{ scope: string; ids: string[] }>({ scope: "", ids: [] });

  const bindingKey = `${rootThreadId ?? ""}:${bindingNonce ?? ""}:${authority?.epoch ?? 0}`;
  const scope = `${tabId}:${bindingKey}`;
  const dismissStopWarning = useCallback(() => setWarning(undefined), []);

  const stop = useCallback(async (item: ComposerBackgroundWorkItem) => {
    if (item.kind === "terminal") {
      if (!authority || !item.processId) return;
      const processIds = item.memberProcessIds?.length ? item.memberProcessIds : [item.processId];
      for (const processId of processIds) {
        const result = await invoke<BackgroundStopResult>("agent_runtime_stop_background_process", {
          tabId,
          request: { ...authority, threadId: item.threadId, processId },
        });
        if (result.status === "degraded") {
          const message = result.reason === "attributionUnavailable"
            ? `Could not identify the OS processes for ${item.name}.`
            : `Could not confirm that the OS processes for ${item.name} exited.`;
          setWarning({ tabId, authority, message });
        }
      }
      return;
    }
    if (item.nativeStopTaskId && item.nativeRunToken && item.nativeHandleGeneration && rootThreadId && bindingNonce) {
      await invoke<BackgroundStopRequestStatus>("agent_provider_ask_stop_background_work", {
        tabId,
        request: {
          sessionId: rootThreadId,
          bindingNonce,
          taskId: item.nativeStopTaskId,
          runToken: item.nativeRunToken,
          handleGeneration: item.nativeHandleGeneration,
        },
      });
      return;
    }
    throw new Error("Stop is unavailable for this background item");
  }, [authority, tabId, rootThreadId, bindingNonce]);

  const providerAction = useCallback(<T,>(command: string, item: ComposerBackgroundWorkItem) => {
    const taskId = item.nativeStopTaskId ?? item.rawId;
    if (item.kind !== "shell" || !taskId || !rootThreadId || !bindingNonce) {
      return Promise.reject(new Error("Background process is unavailable in this session"));
    }
    const isNativeLive = item.id.startsWith(`native:${rootThreadId}:`)
      || Boolean(item.nativeRunToken || item.nativeStopTaskId || item.nativeHandleGeneration);
    if (isNativeLive) {
      if (!item.nativeRunToken || !item.nativeHandleGeneration || item.nativeHandleGeneration <= 0) {
        return Promise.reject(new Error("Background process lacks a verified live run identity"));
      }
      return invoke<T>(command, {
        tabId,
        request: {
          sessionId: rootThreadId,
          bindingNonce,
          taskId,
          runToken: item.nativeRunToken,
          handleGeneration: item.nativeHandleGeneration,
        },
      });
    }
    if (item.id !== `provider:${rootThreadId}:${taskId}`) {
      return Promise.reject(new Error("Background process is unavailable in this session"));
    }
    return invoke<T>(command, {
      tabId,
      request: { sessionId: rootThreadId, bindingNonce, taskId },
    });
  }, [tabId, rootThreadId, bindingNonce]);

  const viewOutput = useCallback(async (item: ComposerBackgroundWorkItem) => {
    if (item.kind !== "shell") return item.outputTail;
    const result = await providerAction<LocalPreviewFile>("agent_provider_background_output", item);
    return result.data;
  }, [providerAction]);

  const askStop = useCallback((item: ComposerBackgroundWorkItem) =>
    providerAction<BackgroundStopRequestStatus>("agent_provider_ask_stop_background_work", item), [providerAction]);

  const dismissUnknown = useCallback((item: ComposerBackgroundWorkItem) => {
    if (item.status !== "unknown") return;
    setDismissedUnknown((prev) => {
      const current = prev.scope === scope ? prev.ids : [];
      if (current.includes(item.id)) return prev;
      return { scope, ids: [...current, item.id] };
    });
  }, [scope]);

  const dismissedIds = dismissedUnknown.scope === scope ? dismissedUnknown.ids : [];

  const computed = useMemo(() => {
    const base = withProviderBackgroundWork(
      composerBackgroundWorkItems(messages, terminals, Date.now(), {
        subagentsVisible, rootThreadId, authority: authority ?? undefined,
      }),
      providerWork, rootThreadId, messages,
    );
    return base.filter((item) => !isTerminalWork(item) && !(item.status === "unknown" && dismissedIds.includes(item.id)));
  }, [messages, terminals, subagentsVisible, rootThreadId, authority, providerWork, dismissedIds]);

  // The composer header consumes this through context; unchanged work must keep its identity across transcript renders.
  const itemsRef = useRef(computed);
  if (!sameJson(itemsRef.current, computed)) itemsRef.current = computed;
  const items = itemsRef.current;
  const stopWarning = warning?.tabId === tabId && authority && sameAuthority(warning.authority, authority)
    ? warning.message
    : undefined;
  return useMemo(() => ({
    items,
    bindingKey,
    stop,
    viewOutput,
    askStop,
    dismissUnknown,
    agentName,
    stopWarning,
    dismissStopWarning,
  }), [items, bindingKey, stop, viewOutput, askStop, dismissUnknown, agentName, stopWarning, dismissStopWarning]);
}

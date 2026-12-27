import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "../../lib/bridge";
import {
  buildMcpMutationRequest,
  evaluateMcpOutcome,
  mcpWaitMessage,
  staticMcpUiError,
  type McpRequest,
  type McpServersSnapshot,
} from "./mcpModel";
import { t } from "../../i18n";

export type McpPendingState =
  | { kind: "load" }
  | { kind: "refresh" }
  | { kind: "reload" }
  | { kind: "signIn"; serverName: string }
  | { kind: "reconnect"; serverName: string }
  | { kind: "toggle"; serverName: string; enabled: boolean }
  | null;

export function useSessionMcp(tabId: string, open: boolean) {
  const [snapshot, setSnapshot] = useState<McpServersSnapshot | null>(null);
  const [pending, setPending] = useState<McpPendingState>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const inFlight = useRef(false);
  const seqRef = useRef(0);
  const currentTab = useRef(tabId);
  currentTab.current = tabId;

  const failed = useCallback((kind: NonNullable<McpPendingState>["kind"], reason: unknown) => {
    const wait = mcpWaitMessage(kind, reason);
    if (!wait) setSnapshot(null);
    setNotice(wait);
    setError(wait ? null : staticMcpUiError(kind));
  }, []);

  useEffect(() => {
    seqRef.current += 1;
    inFlight.current = false;
    setSnapshot(null);
    setPending(null);
    setError(null);
    setNotice(null);
  }, [tabId]);

  useEffect(() => {
    if (!open) return;
    const targetTab = tabId;
    const seq = ++seqRef.current;
    inFlight.current = true;
    setPending({ kind: "load" });
    setError(null);
    setNotice(null);
    void invoke<McpServersSnapshot>("agent_runtime_mcp", {
      tabId: targetTab,
      request: { action: "status" } satisfies McpRequest,
    })
      .then((value) => {
        if (currentTab.current !== targetTab || seqRef.current !== seq) return;
        setSnapshot(value);
      })
      .catch((reason) => {
        if (currentTab.current !== targetTab || seqRef.current !== seq) return;
        failed("load", reason);
      })
      .finally(() => {
        if (seqRef.current !== seq) return;
        inFlight.current = false;
        setPending(null);
      });
    return () => {
      seqRef.current += 1;
    };
  }, [open, tabId, failed]);

  const runControl = async (
    nextPending: Exclude<McpPendingState, null | { kind: "load" }>,
    request: McpRequest,
  ) => {
    if (inFlight.current) return;
    const targetTab = tabId;
    const seq = ++seqRef.current;
    inFlight.current = true;
    setPending(nextPending);
    setError(null);
    setNotice(null);
    try {
      const value = await invoke<McpServersSnapshot>("agent_runtime_mcp", {
        tabId: targetTab,
        request,
      });
      if (currentTab.current !== targetTab || seqRef.current !== seq) return;
      setSnapshot(value);
      const outcome = evaluateMcpOutcome(
        nextPending.kind,
        value,
        "serverName" in nextPending ? nextPending.serverName : undefined,
        nextPending.kind === "toggle" ? nextPending.enabled : undefined,
      );
      if (!outcome) {
        setError(null);
        setNotice(null);
      } else if (outcome.kind === "failed") {
        setNotice(null);
        setError(outcome.text);
      } else {
        setError(null);
        setNotice(outcome.text);
      }
    } catch (reason) {
      if (currentTab.current !== targetTab || seqRef.current !== seq) return;
      failed(nextPending.kind, reason);
    } finally {
      if (seqRef.current === seq) {
        inFlight.current = false;
        setPending(null);
      }
    }
  };

  const refresh = () => {
    void runControl({ kind: "refresh" }, { action: "status" });
  };

  const change = (
    nextPending: Exclude<McpPendingState, null | { kind: "load" } | { kind: "refresh" }>,
    request: McpRequest | null,
  ) => {
    if (!request) {
      setSnapshot(null);
      setNotice(null);
      setError(t("Session state changed. Refresh MCP servers before trying again."));
      return;
    }
    void runControl(nextPending, request);
  };

  const reconnect = (serverName: string) =>
    change({ kind: "reconnect", serverName }, buildMcpMutationRequest(snapshot, "reconnect", serverName));
  const toggle = (serverName: string, enabled: boolean) =>
    change({ kind: "toggle", serverName, enabled }, buildMcpMutationRequest(snapshot, "toggle", serverName, enabled));
  const reload = () => change({ kind: "reload" }, buildMcpMutationRequest(snapshot, "reload"));
  const signIn = (serverName: string) =>
    change({ kind: "signIn", serverName }, buildMcpMutationRequest(snapshot, "signIn", serverName));

  return {
    snapshot,
    pending,
    busy: pending !== null,
    error,
    notice,
    refresh,
    reconnect,
    toggle,
    reload,
    signIn,
  };
}

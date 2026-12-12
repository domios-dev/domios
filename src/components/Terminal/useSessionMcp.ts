import { useEffect, useRef, useState } from "react";
import { invoke } from "../../lib/bridge";
import {
  buildMcpMutationRequest,
  evaluateMcpOutcome,
  staticMcpUiError,
  type McpRequest,
  type McpServersSnapshot,
} from "./mcpModel";

export type McpPendingState =
  | { kind: "load" }
  | { kind: "refresh" }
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
      .catch(() => {
        if (currentTab.current !== targetTab || seqRef.current !== seq) return;
        setSnapshot(null);
        setNotice(null);
        setError(staticMcpUiError("load"));
      })
      .finally(() => {
        if (seqRef.current !== seq) return;
        inFlight.current = false;
        setPending(null);
      });
    return () => {
      seqRef.current += 1;
    };
  }, [open, tabId]);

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
        nextPending.kind === "refresh" ? undefined : nextPending.serverName,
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
    } catch {
      if (currentTab.current !== targetTab || seqRef.current !== seq) return;
      setSnapshot(null);
      setNotice(null);
      setError(staticMcpUiError(nextPending.kind));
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

  const reconnect = (serverName: string) => {
    const request = buildMcpMutationRequest(snapshot, "reconnect", serverName);
    if (!request) {
      setSnapshot(null);
      setNotice(null);
      setError("Session state changed. Refresh MCP servers before trying again.");
      return;
    }
    void runControl({ kind: "reconnect", serverName }, request);
  };

  const toggle = (serverName: string, enabled: boolean) => {
    const request = buildMcpMutationRequest(snapshot, "toggle", serverName, enabled);
    if (!request) {
      setSnapshot(null);
      setNotice(null);
      setError("Session state changed. Refresh MCP servers before trying again.");
      return;
    }
    void runControl({ kind: "toggle", serverName, enabled }, request);
  };

  return {
    snapshot,
    pending,
    busy: pending !== null,
    error,
    notice,
    refresh,
    reconnect,
    toggle,
  };
}

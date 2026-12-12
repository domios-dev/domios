import { useEffect, useRef, useState } from "react";
import { invoke } from "../../lib/bridge";
import { DEV_BUILD } from "../../lib/devBuild";
import {
  buildMcpMutationRequest,
  describeMcpOutcome,
  sanitizeMcpUiMessage,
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
      .catch((err) => {
        if (DEV_BUILD) console.debug("Session MCP status unavailable", err);
        if (currentTab.current !== targetTab || seqRef.current !== seq) return;
        setError(sanitizeMcpUiMessage(err, "MCP server status is unavailable."));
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
    fallbackError: string,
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
      setNotice(
        describeMcpOutcome(
          nextPending.kind,
          value,
          nextPending.kind === "refresh" ? undefined : nextPending.serverName,
          nextPending.kind === "toggle" ? nextPending.enabled : undefined,
        ),
      );
    } catch (err) {
      if (DEV_BUILD) console.debug("Session MCP control refused", err);
      if (currentTab.current !== targetTab || seqRef.current !== seq) return;
      setError(sanitizeMcpUiMessage(err, fallbackError));
    } finally {
      if (seqRef.current === seq) {
        inFlight.current = false;
        setPending(null);
      }
    }
  };

  const refresh = () => {
    void runControl({ kind: "refresh" }, { action: "status" }, "Could not refresh MCP servers.");
  };

  const reconnect = (serverName: string) => {
    const request = buildMcpMutationRequest(snapshot, "reconnect", serverName);
    if (!request) {
      setError("Live session binding is unavailable; refresh MCP status first.");
      return;
    }
    void runControl({ kind: "reconnect", serverName }, request, `Could not reconnect ${serverName}.`);
  };

  const toggle = (serverName: string, enabled: boolean) => {
    const request = buildMcpMutationRequest(snapshot, "toggle", serverName, enabled);
    if (!request) {
      setError("Live session binding is unavailable; refresh MCP status first.");
      return;
    }
    void runControl(
      { kind: "toggle", serverName, enabled },
      request,
      `Could not ${enabled ? "enable" : "disable"} ${serverName}.`,
    );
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

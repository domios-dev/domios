import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "../../lib/bridge";
import type { McpChange, McpConfigCheck, McpConfigConfirm, McpConfigList, McpConfigPlan, McpConfigResult, McpEntry } from "./mcpConfigModel";
import { t } from "../../i18n";

export interface McpReview {
  change: McpChange;
  plan: McpConfigPlan;
}

/** The host's own sentence, without the transport's prefix. */
function said(error: unknown): string {
  const words = error instanceof Error ? error.message : String(error);
  const body = /HTTP \d{3}: (.+)$/s.exec(words)?.[1] ?? words;
  return body.length < 300 ? body : t("The request failed. Refresh and try again.");
}

export function useMcpConfig(tabId: string, enabled: boolean) {
  const [list, setList] = useState<McpConfigList | null>(null);
  const [review, setReview] = useState<McpReview | null>(null);
  const [checks, setChecks] = useState<Record<string, McpConfigCheck | McpConfigConfirm | "running">>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const alive = useRef(true);

  const ask = useCallback(async (request: Record<string, unknown>): Promise<Extract<McpConfigResult, { ok: true }>> => {
    const result = await invoke<McpConfigResult>("agent_mcp_config", { tabId, request });
    if (!result.ok) throw new Error(result.error);
    return result;
  }, [tabId]);

  const load = useCallback(async () => {
    try {
      const result = await ask({ op: "list" });
      if (alive.current && result.op === "list") setList(result);
    } catch (reason) {
      if (alive.current) setError(said(reason));
    }
  }, [ask]);

  useEffect(() => {
    alive.current = true;
    if (enabled) void load();
    return () => { alive.current = false; };
  }, [enabled, load]);

  /** One change at a time; a failure stays on screen and nothing else moves. */
  const run = async (work: () => Promise<void>): Promise<boolean> => {
    if (inFlight.current) return false;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await work();
      return true;
    } catch (reason) {
      if (alive.current) setError(said(reason));
      return false;
    } finally {
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  };

  const preview = (change: McpChange) => run(async () => {
    const plan = await ask({ op: "plan", change });
    if (alive.current && plan.op === "plan") setReview({ change, plan });
  });

  const save = () => run(async () => {
    if (!review) return;
    await ask({ op: "apply", change: review.change, revision: review.plan.revision });
    if (alive.current) {
      setReview(null);
      setChecks({});
    }
    await load();
  });

  const forget = (entry: McpEntry) => setChecks(({ [`${entry.scope}:${entry.name}`]: _, ...rest }) => rest);

  /** A project entry answers with what it would do until the person confirms it. */
  const check = async (entry: McpEntry, confirmed = false) => {
    const key = `${entry.scope}:${entry.name}`;
    if (checks[key] === "running") return;
    setChecks((current) => ({ ...current, [key]: "running" }));
    try {
      const result = await ask({ op: "check", scope: entry.scope, name: entry.name, revision: entry.revision, ...(confirmed ? { confirmed } : {}) });
      if (alive.current && (result.op === "check" || result.op === "confirm")) setChecks((current) => ({ ...current, [key]: result }));
    } catch (reason) {
      if (!alive.current) return;
      forget(entry);
      setError(said(reason));
    }
  };

  const refresh = () => { setError(null); setChecks({}); if (enabled) void load(); };
  const back = () => { setReview(null); setError(null); };

  return { list, review, checks, busy, error, preview, save, check, forget, refresh, back };
}

export type McpConfigState = ReturnType<typeof useMcpConfig>;

import type { AnalyticsQuery } from "@codeterm/plugin-sdk";
import { KPI_CHANGE_NOTICE } from "../../../../src/lib/kpiChanges";
import type { AdviceOutcome, CompareOutcome, QueryOutcome } from "../../src/plugin";
import type { CompareQuery } from "./model/compare";

interface CtBridge {
  invoke(method: string, args?: unknown): Promise<unknown>;
  close(): void;
}

function bridge(): CtBridge | undefined {
  return (window as unknown as { ct?: CtBridge }).ct;
}

function isOutcome(value: unknown): value is QueryOutcome {
  const kind = (value as { kind?: unknown } | null)?.kind;
  return kind === "snapshot" || kind === "refused" || kind === "unavailable";
}

function isCompareOutcome(value: unknown): value is CompareOutcome {
  const kind = (value as { kind?: unknown } | null)?.kind;
  return kind === "compare" || kind === "refused" || kind === "unavailable";
}

/** A failed or malformed bridge reply reads as "no answer", never as an empty snapshot. */
export async function queryAnalytics(query: AnalyticsQuery): Promise<QueryOutcome> {
  const ct = bridge();
  if (!ct) return { kind: "unavailable" };
  try {
    const reply = await ct.invoke("query", { query });
    return isOutcome(reply) ? reply : { kind: "unavailable" };
  } catch {
    return { kind: "unavailable" };
  }
}

/** Compare projection from the host; never synthesize task cards or money figures. */
export async function compareAnalytics(query: CompareQuery): Promise<CompareOutcome> {
  const ct = bridge();
  if (!ct) return { kind: "unavailable" };
  try {
    const reply = await ct.invoke("compare", { query });
    return isCompareOutcome(reply) ? reply : { kind: "unavailable" };
  } catch {
    return { kind: "unavailable" };
  }
}

/** Focuses the General Agent tab, nothing else; the host refuses it unless it follows a user click. */
export async function focusMainTab(): Promise<boolean> {
  try {
    const host = (window as unknown as { ct?: { host?: { focusMainTab(): Promise<{ ok?: boolean }> } } }).ct?.host;
    return (await host?.focusMainTab())?.ok === true;
  } catch {
    return false;
  }
}

export function closeView(): void {
  bridge()?.close();
}

export type HostNotice = "shown" | "hidden" | "kpi_changed";

/** Visibility and KPI change notices the host posts to this kept-mounted view. */
export function onHostNotice(callback: (notice: HostNotice) => void): () => void {
  const onMessage = (event: MessageEvent) => {
    if (event.source !== window.parent) return;
    const data = event.data as Record<string, unknown> | null;
    if (data?.__ctActive === true) callback("shown");
    else if (data?.__ctActive === false) callback("hidden");
    else if (data?.[KPI_CHANGE_NOTICE] === true) callback("kpi_changed");
  };
  window.addEventListener("message", onMessage);
  return () => window.removeEventListener("message", onMessage);
}

function isAdviceOutcome(value: unknown): value is AdviceOutcome {
  const kind = (value as { kind?: unknown } | null)?.kind;
  return kind === "runs" || kind === "started" || kind === "refused" || kind === "unavailable";
}

async function adviceCall(method: "adviceRuns" | "adviceRun"): Promise<AdviceOutcome> {
  const ct = bridge();
  if (!ct) return { kind: "unavailable" };
  try {
    const reply = await ct.invoke(method, {});
    return isAdviceOutcome(reply) ? reply : { kind: "unavailable" };
  } catch {
    return { kind: "unavailable" };
  }
}

/** Runs of the plugin's own advisor schedule; the host scopes the read to this plugin. */
export const adviceRuns = () => adviceCall("adviceRuns");

/** Starts that same schedule now, exactly as its timer would. */
export const startAdviceRound = () => adviceCall("adviceRun");

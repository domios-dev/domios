import { describeError, type ErrorDescription } from "../../lib/describeError";
import { WebApiError } from "../../lib/webApi";
import { primaryAction, type CatalogEntry } from "./pluginCatalog";

export interface PluginUpdateTarget {
  id: string;
  displayName: string;
  entry: CatalogEntry;
}

export interface PluginUpdateFailure {
  id: string;
  displayName: string;
  reason: string;
  raw: string;
}

export interface PluginUpdateOutcomeRow {
  id: string;
  name: string;
  summary: string;
}

export type PluginUpdateCheckState =
  | { phase: "idle" }
  | { phase: "checking" }
  | { phase: "checked" }
  | { phase: "check_error"; error: unknown }
  | {
      phase: "updating";
      total: number;
      completed: number;
      current: PluginUpdateTarget;
      failures: PluginUpdateFailure[];
    }
  | {
      phase: "updated";
      total: number;
      succeeded: number;
      failures: PluginUpdateFailure[];
    };

const NETWORK_ERROR_PATTERN =
  /enotfound|econnrefused|econnreset|etimedout|networkerror|failed to fetch|could not resolve host|offline|timed out|dns/i;
const RATE_LIMIT_PATTERN = /GitHub rate limit, retry at \d{2}:\d{2}/i;
const OPAQUE_TEXT_PATTERN =
  /https?:\/\/|\/api\/|\bHTTP\s+\d{3}\b|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|\bat\s+\S+:\d+|\r|\n|^\s*[{[]/i;

export function updatablePlugins(catalog: readonly CatalogEntry[]): CatalogEntry[] {
  return catalog
    .filter((entry) => entry.installed && entry.updateAvailable && !primaryAction(entry).disabled)
    .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id));
}

export function formatUpdatesAvailableText(count: number): string {
  if (count <= 0) return "All plugins are up to date";
  if (count === 1) return "1 update available";
  return `${count} updates available`;
}

export function formatUpdateProgressText(displayName: string, completed: number, total: number): string {
  return `Updating ${displayName} (${completed + 1} of ${total})…`;
}

export function formatUpdatesCompletedText(succeeded: number, remainingCount: number): string {
  const updated = succeeded === 1 ? "Updated 1 plugin." : `Updated ${succeeded} plugins.`;
  if (remainingCount <= 0) return `${updated} All plugins are up to date.`;
  return `${updated} ${formatUpdatesAvailableText(remainingCount)}.`;
}

export function extractRawPluginError(error: unknown): string {
  if (error instanceof WebApiError) {
    try {
      const parsed = JSON.parse(error.body) as { message?: unknown };
      if (typeof parsed?.message === "string" && parsed.message.trim()) {
        return parsed.message.trim();
      }
    } catch {
    }
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

export function plainPluginErrorReason(error: unknown, operation: string, fallback: string): string {
  const raw = extractRawPluginError(error).trim();
  if (!raw) return fallback;

  const rateLimit = raw.match(RATE_LIMIT_PATTERN)?.[0];
  if (rateLimit) return `${rateLimit}.`;

  if (NETWORK_ERROR_PATTERN.test(raw)) {
    return "Could not reach the plugin channel. Check your connection and try again.";
  }

  const described = describeError(error, { operation });
  if (!described.title.startsWith("Something went wrong while ")) {
    return described.cause ? `${described.title}. ${described.cause}` : described.title;
  }

  const httpStatus = raw.match(/\bHTTP (?:status )?(\d{3})\b/i)?.[1];
  if (httpStatus) {
    return `Request failed (HTTP ${httpStatus}).`;
  }

  const cleaned = raw
    .replace(/^Error:\s*/i, "")
    .replace(/^Plugin channel unavailable:\s*/i, "")
    .trim();
  if (cleaned.length > 0 && cleaned.length <= 180 && !OPAQUE_TEXT_PATTERN.test(cleaned)) {
    return cleaned;
  }

  return fallback;
}

export function describePluginRefreshError(error: unknown): ErrorDescription {
  const raw = extractRawPluginError(error).trim();
  return {
    title: "Could not check for plugin updates",
    cause: plainPluginErrorReason(
      error,
      "checking for plugin updates",
      "The plugin channels could not be refreshed. Review the details before trying again.",
    ),
    actions: ["retry"],
    raw,
  };
}

export function describePluginUpdateBatchFailure(
  total: number,
  succeeded: number,
  failures: readonly PluginUpdateFailure[],
): ErrorDescription {
  const title =
    succeeded > 0
      ? `Updated ${succeeded} of ${total} plugins; ${failures.length} failed`
      : failures.length === 1
        ? `Could not update ${failures[0].displayName}`
        : `Could not update ${failures.length} plugins`;
  const raw = failures.map((item) => `${item.displayName}: ${item.raw || item.reason}`).join("\n");
  return {
    title,
    cause: "",
    actions: ["retry"],
    raw,
  };
}

export function pluginUpdateOutcomeRows(
  failures: readonly PluginUpdateFailure[],
): PluginUpdateOutcomeRow[] {
  return failures.map((item) => ({
    id: item.id,
    name: item.displayName,
    summary: item.reason,
  }));
}

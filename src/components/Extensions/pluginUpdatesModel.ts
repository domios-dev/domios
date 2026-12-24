import { describeError, type ErrorDescription } from "../../lib/describeError";
import { WebApiError } from "../../lib/webApi";
import { primaryAction, type CatalogEntry } from "./pluginCatalog";
import { t, tp } from "../../i18n";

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
  if (count <= 0) return t("All plugins are up to date");
  return tp("1 update available", "{count} updates available", count, { count });
}

export function formatUpdateProgressText(displayName: string, completed: number, total: number): string {
  return t("Updating {name} ({current} of {total})…", { name: displayName, current: completed + 1, total });
}

export function formatUpdatesCompletedText(succeeded: number, remainingCount: number): string {
  const updated = tp("Updated 1 plugin.", "Updated {count} plugins.", succeeded, { count: succeeded });
  if (remainingCount <= 0) return t("{updated} All plugins are up to date.", { updated });
  return t("{updated} {remaining}.", { updated, remaining: formatUpdatesAvailableText(remainingCount) });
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
    return t("Could not reach the plugin channel. Check your connection and try again.");
  }

  const described = describeError(error, { operation });
  const genericTitle = t("Something went wrong while {operation}", { operation });
  if (described.title !== genericTitle && !described.title.startsWith("Something went wrong while ")) {
    return described.cause ? `${described.title}. ${described.cause}` : described.title;
  }

  const httpStatus = raw.match(/\bHTTP (?:status )?(\d{3})\b/i)?.[1];
  if (httpStatus) {
    return t("Request failed (HTTP {status}).", { status: httpStatus });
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
    title: t("Could not check for plugin updates"),
    cause: plainPluginErrorReason(
      error,
      t("checking for plugin updates"),
      t("The plugin channels could not be refreshed. Review the details before trying again."),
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
      ? t("Updated {succeeded} of {total} plugins; {failed} failed", {
          succeeded,
          total,
          failed: failures.length,
        })
      : failures.length === 1
        ? t("Could not update {name}", { name: failures[0].displayName })
        : tp("Could not update {count} plugin", "Could not update {count} plugins", failures.length, {
            count: failures.length,
          });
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

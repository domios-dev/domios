import type { ProviderCliStatus } from "./providerCli";
import { t } from "../i18n";
import { providerUpdateFailure } from "./providerUpdateFailure";

export type ProviderUpdateModel = {
  key: string;
  state: "available" | "running" | "succeeded" | "failed" | "unsupported";
  message: string;
  canUpdate: boolean;
  warning?: boolean;
};

const BACKGROUND_WARNING_RE = /background part was not updated/i;
const UPDATED_VERSION_RE = /\bCLI updated to ([^\s;]+)/;

function parseSemver(version: string | null | undefined): { core: number[]; prerelease: string[] } | null {
  if (!version) return null;
  const cleaned = version.trim().replace(/^v/i, "");
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/.exec(cleaned);
  if (!match) return null;
  const core = match.slice(1, 4).map(Number);
  if (!core.every(Number.isSafeInteger)) return null;
  return { core, prerelease: match[4]?.split(".") ?? [] };
}

function compareSemver(left: string | null | undefined, right: string | null | undefined): number | null {
  const a = parseSemver(left), b = parseSemver(right);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1;
  if (!a.prerelease.length || !b.prerelease.length) return Number(!a.prerelease.length) - Number(!b.prerelease.length);
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    const l = a.prerelease[i], r = b.prerelease[i];
    if (l === r) continue;
    if (l === undefined || r === undefined) return l === undefined ? -1 : 1;
    const ln = /^\d+$/.test(l), rn = /^\d+$/.test(r);
    if (ln && rn) return BigInt(l) < BigInt(r) ? -1 : 1;
    if (ln !== rn) return ln ? -1 : 1;
    return l < r ? -1 : 1;
  }
  return 0;
}

function hasNewerVersion(status: ProviderCliStatus): boolean {
  if (!status.latest_version) return false;
  const cmp = compareSemver(status.detected_version, status.latest_version);
  return cmp === null || cmp < 0;
}

function updatedVersionFromSummary(summary: string): string | null {
  return UPDATED_VERSION_RE.exec(summary)?.[1]?.trim() || null;
}

export function providerUpdateModel(provider: string, status: ProviderCliStatus | null): ProviderUpdateModel | null {
  if (!status?.required || status.installed !== true) return null;
  const newerAvailable = hasNewerVersion(status);
  const job = status.update_job;
  if (job) {
    if (job.state === "running") {
      return {
        key: `${job.tab_id}:running`,
        state: "running",
        message: t("Updating {provider} CLI…", { provider }),
        canUpdate: false,
      };
    }
    if (job.state === "succeeded" && !newerAvailable) {
      const updatedVersion = updatedVersionFromSummary(job.summary) ?? status.detected_version?.trim() ?? null;
      if (updatedVersion && status.detected_version && (compareSemver(status.detected_version, updatedVersion) ?? 0) > 0) {
        return null;
      }
      if (BACKGROUND_WARNING_RE.test(job.summary)) {
        return {
          key: `${job.tab_id}:succeeded:warning`,
          state: "succeeded",
          warning: true,
          message: updatedVersion
            ? t("{provider} CLI updated to {version}. Background part was not updated.", { provider, version: updatedVersion })
            : t("{provider} CLI updated. Background part was not updated.", { provider }),
          canUpdate: false,
        };
      }
      return {
        key: `${job.tab_id}:succeeded`,
        state: "succeeded",
        message: updatedVersion
          ? t("{provider} CLI updated to {version}", { provider, version: updatedVersion })
          : t("{provider} CLI updated", { provider }),
        canUpdate: false,
      };
    }
    if (job.state === "failed") {
      const confirmedCurrent = Boolean(status.detected_version) && (
        (Boolean(status.latest_version) && !newerAvailable)
        || (status.update_check_answered === true && !status.latest_version)
      );
      if (confirmedCurrent) return null;
      return {
        key: `${job.tab_id}:failed`,
        state: "failed",
        message: !job.tab_id || job.summary.includes("did not take effect.")
          ? providerUpdateFailure(job.summary)
          : t("Full output is in the update tab."),
        canUpdate: !!status.updater && status.update_action_supported !== false && (newerAvailable || status.update_action_supported === true),
      };
    }
  }
  if (!newerAvailable) return null;
  return {
    key: status.latest_version!,
    state: status.updater ? "available" : "unsupported",
    message: status.updater
      ? t("New {provider} version {version} is out — update?", { provider, version: status.latest_version! })
      : t("{provider} {version} is available. {guidance}", {
        provider,
        version: status.latest_version!,
        guidance: status.update_refusal ? providerUpdateFailure(status.update_refusal) : t("Update using the original installer."),
      }),
    canUpdate: !!status.updater,
  };
}

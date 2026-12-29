import type { ProviderCliStatus } from "./providerCli";
import type { UpdateRow } from "./updatePanelModel";
import { providerUpdateFailure } from "./providerUpdateFailure";

type ProfileStatus = { id: string; installed: boolean | null; package_version?: string | null; latest_package_version?: string | null };
export type ProviderUpdateTarget = { provider: string; profile: string | null };
export type ProviderUpdateRow = UpdateRow & { kind: "provider"; target: ProviderUpdateTarget; canApply: boolean };

export type ProviderRunState =
  | { id: string; provider: string; name: string; state: "active"; fromVersion: string; targetVersion: string | null }
  | { id: string; provider: string; name: string; state: "completed"; fromVersion?: string; newVersion: string | null }
  | { id: string; provider: string; name: string; state: "failed"; fromVersion?: string; targetVersion?: string | null; failureReason: string };

export interface ProviderCliCompletionEvent {
  provider?: string;
  operation?: string;
  success?: boolean;
  old_version?: string | null;
  new_version?: string | null;
  status?: ProviderCliStatus | null;
  summary?: string | null;
}

export function providerRowId(providerId: string, profile: string | null = null): string {
  return JSON.stringify(["provider", providerId, profile]);
}

function compare(current: string, latest: string): number | null {
  const parse = (value: string) => {
    const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value);
    if (!match) return null;
    const core = match.slice(1, 4).map(Number);
    if (!core.every(Number.isSafeInteger)) return null;
    return { core, prerelease: match[4]?.split(".") ?? [] };
  };
  const a = parse(current), b = parse(latest);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1;
  if (!a.prerelease.length || !b.prerelease.length) return Number(!a.prerelease.length) - Number(!b.prerelease.length);
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    const left = a.prerelease[i], right = b.prerelease[i];
    if (left === right) continue;
    if (left === undefined || right === undefined) return left === undefined ? -1 : 1;
    const ln = /^\d+$/.test(left), rn = /^\d+$/.test(right);
    if (ln && rn) return BigInt(left) < BigInt(right) ? -1 : 1;
    if (ln !== rn) return ln ? -1 : 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

export function unavailableProviderUpdateRow(providerId: string, name: string): ProviderUpdateRow {
  return {
    id: providerRowId(providerId),
    group: "Providers",
    name: `${name} CLI`,
    currentVersion: "Unknown",
    targetVersion: null,
    state: "last_known",
    alreadyCurrent: false,
    kind: "provider",
    target: { provider: providerId, profile: null },
    canApply: false,
  };
}

export function providerUpdateRows(providerId: string, name: string, status: ProviderCliStatus): ProviderUpdateRow[] {
  const profiles = status.launch_profiles as ProfileStatus[] | undefined;
  if (profiles) {
    return profiles
      .filter(profile => profile.installed !== false)
      .map<ProviderUpdateRow>(profile => {
        const current = profile.package_version ?? null;
        const latest = profile.latest_package_version ?? null;
        const offer = current !== null && latest !== null && compare(current, latest) === -1;
        return {
          id: providerRowId(providerId, profile.id),
          group: "Providers",
          name: `${name} / ${profile.id} ${current ? "pinned package" : "CLI"}`,
          currentVersion: current ?? "Unknown",
          targetVersion: offer ? latest : null,
          state: "last_known",
          alreadyCurrent: false,
          kind: "provider",
          target: { provider: providerId, profile: profile.id },
          canApply: false,
        };
      });
  }
  if (!status.required || status.installed === false) return [];
  const id = providerRowId(providerId);
  const rowName = `${name} CLI`;
  const target: ProviderUpdateTarget = { provider: providerId, profile: null };
  const current = status.detected_version ?? null;
  const answered = status.update_check_answered === true;
  const hasNewerTarget = status.installed === true
    && answered
    && current !== null
    && Boolean(status.latest_version)
    && compare(current, status.latest_version!) === -1;
  const targetVersion = hasNewerTarget ? status.latest_version! : null;
  const hasUpdater = Boolean(status.updater) && status.update_action_supported !== false;
  const job = status.update_job ?? null;

  if (job?.state === "running") {
    return [{
      id, group: "Providers", name: rowName,
      currentVersion: current ?? "Unknown",
      targetVersion,
      state: "active",
      alreadyCurrent: false,
      kind: "provider",
      target,
      canApply: false,
    }];
  }
  const refusal = status.update_refusal?.includes("managed by Volta") ? status.update_refusal : null;
  if ((job?.state === "failed" || refusal) && hasNewerTarget) {
    return [{
      id, group: "Providers", name: rowName,
      currentVersion: current!,
      targetVersion,
      state: "failed",
      alreadyCurrent: false,
      kind: "provider",
      target,
      canApply: hasUpdater,
      failureReason: providerUpdateFailure(refusal ?? job?.summary ?? "Update failed"),
    }];
  }
  if (hasNewerTarget) {
    return [{
      id, group: "Providers", name: rowName,
      currentVersion: current!,
      targetVersion,
      state: hasUpdater ? "available" : "last_known",
      alreadyCurrent: false,
      kind: "provider",
      target,
      canApply: hasUpdater,
    }];
  }
  if (status.installed !== true || !answered || !current) {
    const canManualUpdate = status.installed === true
      && Boolean(status.updater)
      && status.update_action_supported === true;
    return [{
      id, group: "Providers", name: rowName,
      currentVersion: current ?? "Unknown",
      targetVersion: null,
      state: "last_known",
      alreadyCurrent: false,
      kind: "provider",
      target,
      canApply: canManualUpdate,
    }];
  }
  return [];
}

export function applyProviderRunStates(
  rows: readonly ProviderUpdateRow[],
  runs: Readonly<Record<string, ProviderRunState>>,
): ProviderUpdateRow[] {
  const seen = new Set<string>();
  const merged = rows.map(row => {
    if (row.target.profile !== null) return row;
    const run = runs[row.target.provider];
    if (!run) return row;
    seen.add(row.target.provider);
    if (run.state === "active") {
      return {
        ...row,
        currentVersion: run.fromVersion || row.currentVersion,
        targetVersion: run.targetVersion ?? row.targetVersion,
        state: "active" as const,
        alreadyCurrent: false,
        canApply: false,
        failureReason: undefined,
      };
    }
    if (run.state === "failed") {
      return {
        ...row,
        targetVersion: row.targetVersion ?? run.targetVersion ?? null,
        state: "failed" as const,
        alreadyCurrent: false,
        canApply: row.canApply,
        failureReason: run.failureReason,
      };
    }
    if (row.state === "available" && row.targetVersion && row.targetVersion !== run.newVersion) {
      return row;
    }
    const newVersion = run.newVersion ?? (row.currentVersion !== "Unknown" ? row.currentVersion : null);
    if (run.fromVersion && newVersion && run.fromVersion !== newVersion) {
      return {
        ...row,
        currentVersion: run.fromVersion,
        targetVersion: newVersion,
        state: "completed" as const,
        alreadyCurrent: true,
        canApply: false,
        failureReason: undefined,
      };
    }
    return {
      ...row,
      currentVersion: newVersion ?? row.currentVersion,
      targetVersion: null,
      state: "completed" as const,
      alreadyCurrent: true,
      canApply: false,
      failureReason: undefined,
    };
  });

  for (const run of Object.values(runs)) {
    if (seen.has(run.provider)) continue;
    if (run.state === "active") {
      merged.push({
        id: run.id,
        group: "Providers",
        name: run.name,
        currentVersion: run.fromVersion,
        targetVersion: run.targetVersion,
        state: "active",
        alreadyCurrent: false,
        kind: "provider",
        target: { provider: run.provider, profile: null },
        canApply: false,
      });
    } else if (run.state === "completed") {
      const showTransition = Boolean(run.fromVersion && run.newVersion && run.fromVersion !== run.newVersion);
      merged.push({
        id: run.id,
        group: "Providers",
        name: run.name,
        currentVersion: showTransition ? run.fromVersion! : (run.newVersion ?? run.fromVersion ?? "Unknown"),
        targetVersion: showTransition ? run.newVersion : null,
        state: "completed",
        alreadyCurrent: true,
        kind: "provider",
        target: { provider: run.provider, profile: null },
        canApply: false,
      });
    } else {
      merged.push({
        id: run.id,
        group: "Providers",
        name: run.name,
        currentVersion: run.fromVersion ?? "Unknown",
        targetVersion: run.targetVersion ?? null,
        state: "failed",
        alreadyCurrent: false,
        kind: "provider",
        target: { provider: run.provider, profile: null },
        canApply: false,
        failureReason: run.failureReason,
      });
    }
  }
  return merged;
}

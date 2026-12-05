import type { ProviderCliStatus } from "./providerCli";
import type { UpdateRow } from "./updatePanelModel";

type ProfileStatus = { id: string; installed: boolean | null; package_version?: string | null; latest_package_version?: string | null };
export type ProviderUpdateTarget = { provider: string; profile: string | null };
export type ProviderUpdateRow = UpdateRow & { kind: "provider"; target: ProviderUpdateTarget; canApply: boolean };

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
  return { id: JSON.stringify(["provider", providerId, null]), group: "Providers", name: `${name} CLI`,
    currentVersion: "Unknown", targetVersion: null, state: "last_known", alreadyCurrent: false,
    kind: "provider", target: { provider: providerId, profile: null }, canApply: false, lastKnown: "Update availability unknown" };
}

export function providerUpdateRows(providerId: string, name: string, status: ProviderCliStatus): ProviderUpdateRow[] {
  const profiles = status.launch_profiles as ProfileStatus[] | undefined;
  if (profiles) return profiles.filter(profile => profile.installed !== false).map<ProviderUpdateRow>(profile => {
    const current = profile.package_version ?? null, latest = profile.latest_package_version ?? null;
    const comparison = current !== null && latest !== null ? compare(current, latest) : null;
    const offer = comparison === -1;
    return { id: JSON.stringify(["provider", providerId, profile.id]), group: "Providers", name: `${name} / ${profile.id} ${current ? "pinned package" : "CLI"}`,
      currentVersion: current ?? "Unknown", targetVersion: offer ? latest : null,
      state: offer ? "available" : "last_known", alreadyCurrent: false, kind: "provider", target: { provider: providerId, profile: profile.id }, canApply: false,
      lastKnown: offer ? "Pinned package update available; changing the pin requires a separate supported operation." : comparison === null ? "Update availability unknown" : "No newer pinned package release found" };
  });
  if (!status.required || status.installed === false) return [];
  const answered = (status as ProviderCliStatus & { update_check_answered?: boolean | null }).update_check_answered;
  if (status.installed !== true || answered !== true || !status.detected_version) return [{
    id: JSON.stringify(["provider", providerId, null]), group: "Providers", name: `${name} CLI`,
    currentVersion: status.detected_version ?? "Unknown", targetVersion: null, state: "last_known", alreadyCurrent: false,
    kind: "provider", target: { provider: providerId, profile: null }, canApply: false, lastKnown: "Update availability unknown",
  }];
  if (!status.latest_version || compare(status.detected_version, status.latest_version) !== -1) return [];
  const running = status.update_job?.state === "running";
  const canApply = !running && Boolean((status as ProviderCliStatus & { update_action_supported?: boolean }).update_action_supported && status.updater);
  return [{ id: JSON.stringify(["provider", providerId, null]), group: "Providers", name: `${name} CLI`, currentVersion: status.detected_version,
    targetVersion: status.latest_version, state: running ? "active" : "available", alreadyCurrent: false, kind: "provider", target: { provider: providerId, profile: null }, canApply,
    lastKnown: running ? status.update_job?.summary : canApply ? undefined : status.update_refusal ?? "Update through the provider’s supported installation method." }];
}

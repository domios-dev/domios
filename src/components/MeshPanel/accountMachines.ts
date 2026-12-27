import { registryMachineNames } from "../../lib/registryMachineNames";
import { cleanMachineName } from "../../lib/machineIdentity";
import { connectionPresentation, type ConnectionPhase } from "./connectionPhase";
import type { Notification } from "../../lib/notificationTypes";
import { DEV_BUILD } from "../../lib/devBuild";
import type { AccountMachineRow, AccountMeshFailure, AccountMeshSnapshot, LocalPairFact, MeshTarget } from "./accountMeshClient";
import { msg, t, tp } from "../../i18n";

export const SIGNED_OUT_COPY = msg("Signed out — sign in to use the mesh");
export const SIGN_IN_COPY = msg("Sign in on each machine with the same Domios account to connect automatically.");
export const REMOVED_COPY = msg("This machine was removed from your mesh. Sign in again to rejoin.");
export const REAUTH_REQUIRED_COPY = msg("This machine needs a fresh sign-in to rejoin your mesh.");
export const PLAN_LOCKED_COPY = msg("Locked — this machine is outside your plan's machine limit");
export type AccountPresence = "pending" | "signed_out" | "signed_in";
export type MachineStatus = "signed_out" | "linked" | "linking" | "unreachable" | "waiting" | "auth_refused" | "membership_expired" | "peer_needs_update" | "endpoint_missing" | "endpoint_stale" | "expired" | "revoked" | "over_limit" | "unverified" | "blocked" | "other_account";
export interface MachineControls { plans?: boolean; revoke: MeshTarget | null }
export interface MachineRowView {
  connecting?: boolean;
  canSignOut?: boolean;
  transport?: import("./networkTransport").NetworkIdentity;
  key: string;
  name: string;
  displayName?: string | null;
  sameNameOthers?: number;
  status: MachineStatus;
  detail: string;
  online: boolean | null;
  target: MeshTarget | null;
  controls: MachineControls;
  pairInstanceId: string | null;
  lastSeenAt: number | null;
  admittedAt?: number | null;
}
export interface SelfRowView {
  readOnly?: boolean;
  planLimited: boolean;
  name: string;
  installationId: string;
  metadataRevision: number;
  displayName: string | null;
  sameNameOthers?: number;
}
export type MyMachinesView =
  | { kind: "loading" }
  | { kind: "sign_in"; headline: string; blocked: boolean; saved: MachineRowView[]; notes: string[] }
  | { kind: "account"; machineLimit?: { limit: number; activeCount: number }; reauthRequired: boolean; removed?: boolean; self: SelfRowView | null; registrySelfName?: string; machines: MachineRowView[]; selfSameNameOthers?: number; saved: MachineRowView[]; notes: string[] };
export interface MyMachinesInput {
  account: AccountPresence;
  snapshot: AccountMeshSnapshot | null;
  listFailure?: AccountMeshFailure | null;
  now: number;
}

export function myMachinesView({ account, snapshot, listFailure = null, now }: MyMachinesInput): MyMachinesView {
  if (account === "pending") return { kind: "loading" };
  const notes: string[] = [];
  if (snapshot?.cleanup === "pending") notes.push(t("Address cleanup is pending: endpoint withdrawal is unconfirmed."));
  if (snapshot?.registry?.cursor) notes.push(t("Showing part of your account's machines. Refresh to load more."));
  if (account === "signed_out") {
    const blocked = snapshot?.traffic === "blocked_signed_out";
    return { kind: "sign_in", headline: blocked ? t(SIGNED_OUT_COPY) : t(SIGN_IN_COPY), blocked, saved: [], notes };
  }
  if (!snapshot) return { kind: "loading" };
  const locked = snapshot.traffic === "plan_limit_locked";
  const refusal = snapshot.last_refusal;
  const machineLimit = locked && refusal?.reason === "mesh.machines" ? { limit: refusal.limit, activeCount: refusal.active_count } : undefined;
  const usable = snapshot.traffic !== "blocked_signed_out" && refusal?.reason !== "enrollment_budget";
  const selfId = snapshot.local_installation_id;
  const unique = new Map((snapshot.registry?.rows ?? []).map(row => [row.installation_id, row]));
  const { labels, duplicates } = registryMachineNames(snapshot.registry_names ?? []);
  const sameNames = new Map(duplicates.flatMap(group =>
    group.installations.map(id => [id, group.installations.length - 1] as const)));
  const selfSameNameOthers = sameNames.get(selfId);
  const machines = [...unique.values()].filter(row => row.installation_id !== selfId).map(row => {
    const pair = snapshot.pairs.find(pair => pair.installation_id === row.installation_id) ?? null;
    const phase = snapshot.connections?.find(connection => connection.installation_id === row.installation_id)?.phase;
    const result = {
      ...machineRow(row, pair, now, usable, phase, labels.get(row.installation_id)),
      sameNameOthers: sameNames.get(row.installation_id),
    };
    return machineLimit ? { ...result, controls: { ...result.controls, plans: true } } : result;
  });
  if (refusal && !snapshot.publication_failure) notes.push(enrollmentRetryMessage(snapshot, now) ?? failureMessage(refusal, DEV_BUILD, snapshot.retry_at ?? undefined, true));
  if (snapshot.publication_failure) notes.push(t("Mesh address: {message}", { message: failureMessage(snapshot.publication_failure, DEV_BUILD, snapshot.retry_at ?? undefined, true) }));
  const failure = listFailure ?? snapshot.registry_failure;
  if (failure) notes.push(snapshot.registry ? t("Showing the last account list. {message}", { message: failureMessage(failure) }) : failureMessage(failure));
  const own = snapshot.self;
  const ownRow = unique.get(selfId);
  return {
    kind: "account", machineLimit, selfSameNameOthers, registrySelfName: labels.get(selfId),
    removed: ownRow?.active === false,
    reauthRequired: snapshot.enrollment === "refused" && ["reauth_required", "generation_mismatch", "key_conflict", "revoked"].includes(refusal?.reason ?? ""),
    self: own ? { readOnly: !usable, planLimited: locked, name: labels.get(selfId) ?? cleanMachineName(ownRow?.display_name ?? own.display_name) ?? t("This machine"), installationId: own.installation_id,
      metadataRevision: ownRow?.metadata_revision ?? own.metadata_revision, displayName: ownRow?.display_name ?? own.display_name, sameNameOthers: selfSameNameOthers } : null,
    machines, saved: [], notes,
  };
}

function machineLastSeenAt(row: AccountMachineRow, now: number): number | null {
  let best = row.authenticated_at;
  for (const candidate of [row.membership_expires_at, row.endpoint?.expires_at]) {
    if (typeof candidate === "number" && candidate > 0 && candidate <= now && (best === null || candidate > best)) {
      best = candidate;
    }
  }
  return best;
}

function machineRow(row: AccountMachineRow, pair: LocalPairFact | null, now: number, usable: boolean, phase?: ConnectionPhase, label?: string): MachineRowView {
  const name = label ?? cleanMachineName(row.display_name) ?? t("Unnamed machine");
  const target: MeshTarget = { installation_id: row.installation_id, key_id: row.key_id, key_generation: row.key_generation, slot_revision: row.slot_revision };
  const base = { key: row.installation_id, name, displayName: row.display_name, transport: row.endpoint?.transport, online: pair?.online ?? null,
    target: usable ? target : null, pairInstanceId: pair?.instance_id ?? null, lastSeenAt: machineLastSeenAt(row, now), admittedAt: row.admitted_at,
    canSignOut: usable && row.presence !== "signed_out", controls: { revoke: usable && row.active ? target : null } };
  if (!row.active || row.eligibility === "revoked") return { ...base, status: "revoked", detail: t("Removed from your mesh"), online: false };
  if (row.presence === "signed_out") return { ...base, status: "signed_out", detail: t("Sign in on {name}", { name }), online: false };
  if (row.eligibility === "mesh-allowance") return { ...base, status: "over_limit", detail: t("Outside your plan's machine limit") };
  if (row.eligibility === "verification-unavailable") return { ...base, status: "unverified", detail: t("Account verification is unavailable") };
  if (!usable) return { ...base, status: "blocked", detail: t("Mesh is blocked on this machine") };
  if (row.membership_expires_at !== null && row.membership_expires_at <= now) return { ...base, status: "expired", detail: t("Membership expired — open Domios on {name} to renew", { name }), online: false };
  if (phase === "auth_refused" || phase === "membership_expired" || phase === "peer_needs_update") return { ...base, status: phase, detail: connectionPresentation(phase).label, online: false };
  if (pair?.online) return { ...base, status: "linked", detail: t("Connected") };
  const progress = connectionPresentation(phase);
  if (progress.connecting) return { ...base, status: "linking", detail: progress.label, online: false, connecting: true };
  if (phase === "failed" || phase === "retrying") return { ...base, status: "unreachable", detail: progress.label, online: false };
  if (!row.endpoint) return { ...base, status: "endpoint_missing", detail: t("Open Domios on {name} to publish its endpoint", { name }), online: false };
  if (row.endpoint.expires_at <= now) return { ...base, status: "endpoint_stale", detail: t("Stale endpoint — this installation may be offline"), online: false };
  return { ...base, status: pair ? "unreachable" : "waiting", detail: pair ? t("Unreachable") : t("Waiting for a connection attempt"), online: false };
}

export function accountPresence(kind: "pending" | "signed_out" | "signed_in" | "error"): AccountPresence {
  return kind === "error" ? "signed_out" : kind;
}

export function meshFailureToast(operation: string, failure: AccountMeshFailure): Omit<Notification, "timestamp" | "read"> {
  return {
    id: "mesh-my-machines-failure",
    title: failure.reason === "rate-limited" ? t("Mesh is busy") : t("Could not {operation}", { operation }),
    body: failureMessage(failure),
    severity: failure.reason === "rate-limited" ? "Info" : "Warning",
    level: failure.reason === "rate-limited" ? "verbose" : "action_needed",
    tab_id: null,
    workspace_id: null,
  };
}

export function failureMessage(failure: AccountMeshFailure, devBuild = DEV_BUILD, retryAt?: number, retrying = false): string {
  switch (failure.reason) {
    case "installation_unverified": return t("This installation could not be verified.");
    case "cutoff_after_current_session": return t("Mesh access ends after the current session.");
    case "key_conflict": return t("This machine has a different installation key from the account registry. Rejoin mesh.");
    case "generation_mismatch": return t("This machine's key is out of date. Rejoin mesh.");
    case "challenge_invalid": return t("The installation challenge was rejected. Try enrolling this machine again.");
    case "enrollment_budget": return failure.retry_after_seconds != null && failure.retry_after_seconds > 0
      ? t("Account enrollment limit reached. Try again in {ceil} min.", { ceil: Math.ceil(failure.retry_after_seconds / 60) })
      : t("Account enrollment limit reached, retrying automatically");
    case "proof_invalid": return devBuild
      ? t("This build cannot join this account's mesh (proof rejected). DEV builds use the QA target.")
      : t("This build cannot join this account's mesh (proof rejected).");
    case "mesh.machines": return tp("Your plan allows {count} machine.", "Your plan allows {count} machines.", failure.limit);
    case "rate-limited": {
      const stamp = new Date((retryAt ?? Math.floor(Date.now() / 1000) + failure.retry_after_seconds) * 1000).toISOString();
      return retrying ? t("Busy, retrying at {time}", { time: stamp }) : t("Busy until {time}", { time: stamp });
    }
    case "offline": return t("This machine is offline.");
    case "auth-refused": return t("The peer refused authentication.");
    case "peer-needs-update": return t("Update Domios on that machine to connect.");
    case "peer-unreachable": return t("That machine could not be reached. Both machines must be online.");
    case "handshake-failed": return t("The machines could not complete an authorized handshake.");
    case "signed-out": return t(SIGNED_OUT_COPY);
    case "revoked": return t("This machine was removed from your mesh. Rejoin mesh.");
    case "cancelled": return t("The account changed before the request finished. Try again.");
    case "plan_limit_locked": return t(PLAN_LOCKED_COPY);
    case "reauth_required": return t(REAUTH_REQUIRED_COPY);
    case "verification-unavailable": return t("Machine membership could not be verified right now. Try again later.");
    case "unauthenticated":
    case "app-check": return t("The account session could not be verified. Retrying automatically.");
    case "forbidden": return t("Your account does not allow this action.");
    case "conflict": return t("That machine changed since the list was loaded. Refresh and try again.");
    case "invalid": return t("The request was rejected as invalid.");
    case "authority-unavailable":
    case "unavailable": return t("The account service is unavailable. Try again later.");
    case "replay":
    case "nonce_reused": return t("This request was already used. Try again.");
    case "apply_too_large": return t("This account's machine list is too large to add another machine. Remove a machine and try again.");
    case "cloud.machines": return tp("Your plan allows {count} cloud machine.", "Your plan allows {count} cloud machines.", failure.limit);
    case "lease_required": return t("Cloud hours are needed to start this machine.");
    case "credits_exhausted": return t("Out of cloud hours. Top up to continue.");
    case "machine_busy": return t("This cloud machine is busy with active work. Wait until it is idle and try again.");
    case "invalid_code": return t("That code is not valid.");
    case "expired": return t("That code has expired.");
    case "disabled": return t("That code is no longer active.");
    case "exhausted": return t("That code has already been used up.");
    case "spend_cap_exceeded": return t("This would go over your monthly spending limit.");
    case "below_min": return t("That amount is below the minimum top-up.");
    case "above_max": return t("That amount is above the maximum top-up.");
    case "territory": return t("Cloud hours can't be purchased from your region yet.");
    case "not_found": return t("That cloud machine no longer exists.");
    case "provider_refused": return t("The cloud provider refused the request.");
    case "provider_unavailable": return t("The cloud provider is unavailable. Try again later.");
    case "provider_unconfirmed": return t("The cloud provider did not confirm the request yet. Domios checks again before retrying.");
  }
}

export function enrollmentRetryMessage(snapshot: AccountMeshSnapshot, now: number): string | null {
  const refusal = snapshot.last_refusal;
  if (snapshot.enrollment !== "refused" || refusal?.reason !== "enrollment_budget") return null;
  if (snapshot.retry_at == null) return t("Account enrollment limit reached. Try again later.");
  if (refusal.retry_after_seconds == null) return failureMessage(refusal);
  const remaining = snapshot.retry_at == null ? refusal.retry_after_seconds : Math.max(0, snapshot.retry_at - now);
  return failureMessage({ ...refusal, retry_after_seconds: remaining }, DEV_BUILD, snapshot.retry_at ?? now + remaining);
}

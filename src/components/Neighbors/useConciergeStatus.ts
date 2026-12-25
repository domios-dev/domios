import { useMemo } from "react";
import type { NeighborRuntimeClient } from "./neighborRuntimeClient";
import { useNeighborStatus } from "./neighborStatusStore";
import { t, tp } from "../../i18n";

export interface ConciergeStatus {
  concierge_dormant?: boolean;
  gateway_tab: string | null;
  concierge_missing: boolean;
  /** Null until an inbox count has been observed; never a stand-in zero. */
  pending_count: number | null;
  /** The daemon stops counting at its cap; the real number may be higher. */
  pending_count_capped?: boolean;
  receiving_here: boolean;
  receiver_machine_label: string | null;
  /** "paused": you paused this friend while this machine receives for them. */
  state: "ready" | "concierge_starting" | "concierge_missing" | "concierge_auth_needed" | "concierge_access_needed" | "concierge_provider_refused" | "concierge_start_failed" | "concierge_invalid" | "concierge_crashed" | "concierge_closed" | "receiving_elsewhere" | "not_receiving" | "paused";
}

const STATES: readonly ConciergeStatus["state"][] = ["ready", "concierge_starting", "concierge_missing", "concierge_auth_needed", "concierge_access_needed", "concierge_provider_refused", "concierge_start_failed", "concierge_invalid", "concierge_crashed", "concierge_closed", "receiving_elsewhere", "not_receiving", "paused"];
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

export function parseConciergeStatus(value: unknown): ConciergeStatus | null {
  if (!record(value) || typeof value.concierge_missing !== "boolean" || typeof value.receiving_here !== "boolean"
    || !STATES.includes(value.state as ConciergeStatus["state"])
    || (value.gateway_tab !== null && typeof value.gateway_tab !== "string")
    || (value.receiver_machine_label !== null && typeof value.receiver_machine_label !== "string")
    || (value.pending_count !== null && (typeof value.pending_count !== "number" || !Number.isSafeInteger(value.pending_count) || value.pending_count < 0))) return null;
  return {
    gateway_tab: value.gateway_tab, concierge_missing: value.concierge_missing, pending_count: value.pending_count as number | null,
    receiving_here: value.receiving_here, receiver_machine_label: value.receiver_machine_label, state: value.state as ConciergeStatus["state"],
    ...(value.pending_count_capped === true ? { pending_count_capped: true } : {}),
    ...(value.concierge_dormant === true ? { concierge_dormant: true } : {}),
  };
}

/** Each friendship's concierge on this machine, from the runtime status and its per-friendship events. */
export function useConciergeStatus(client: NeighborRuntimeClient, active: boolean): Record<string, ConciergeStatus> {
  const status = useNeighborStatus(client, active);
  return useMemo(() => {
    const parsed: Record<string, ConciergeStatus> = {};
    for (const [friendship, value] of Object.entries(status?.concierges ?? {})) {
      const entry = parseConciergeStatus(value);
      if (entry) parsed[friendship] = entry;
    }
    return parsed;
  }, [status]);
}

// The daemon stops counting the waiting inbox at this many.
const PENDING_CAP = 100;

/** "No concierge on this machine", with the waiting count only once it has been observed. */
export function missingConciergeLine(status: ConciergeStatus): string {
  if (status.pending_count === null || status.pending_count === 0) return t("No concierge on this machine");
  if (status.pending_count_capped || status.pending_count >= PENDING_CAP) {
    return t("No concierge on this machine — {count}+ messages waiting", { count: status.pending_count });
  }
  return tp(
    "No concierge on this machine — {count} message waiting",
    "No concierge on this machine — {count} messages waiting",
    status.pending_count,
  );
}

export function conciergeNeedsAttention(status: ConciergeStatus | null | undefined): boolean {
  return status !== null && status !== undefined && ["concierge_missing", "concierge_auth_needed", "concierge_access_needed", "concierge_provider_refused", "concierge_start_failed", "concierge_invalid", "concierge_crashed", "concierge_closed"].includes(status.state);
}

export function conciergeStatusLine(status: ConciergeStatus | null | undefined): string {
  switch (status?.state) {
    case "ready": return t("connected");
    case "concierge_starting": return t("concierge starting");
    case "concierge_auth_needed": return t("concierge needs sign-in");
    case "concierge_access_needed": return t("concierge needs access review");
    case "concierge_provider_refused": return t("concierge provider unavailable");
    case "concierge_start_failed": return t("concierge could not start");
    case "concierge_invalid": return t("concierge needs setup");
    case "concierge_crashed": return t("concierge stopped");
    case "concierge_closed": return t("concierge closed");
    case "concierge_missing": return missingConciergeLine(status);
    case "receiving_elsewhere": return status.receiver_machine_label ? t("received on {machine}", { machine: status.receiver_machine_label }) : t("received elsewhere");
    case "not_receiving": return t("not receiving");
    case "paused": return t("disabled");
    default: return t("checking concierge");
  }
}

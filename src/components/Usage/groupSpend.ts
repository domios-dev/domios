import type { ModelGroup, ModelGroupUsage } from "../../lib/types";
import type { UsageSnapshot } from "../../types/usage";
import { t } from "../../i18n";

/** A known balance can be displayed before the provider reports any spend. */
export function hasGroupSpend(usage: ModelGroupUsage | null | undefined): usage is ModelGroupUsage {
  return !!usage && (usage.spend_cents != null || usage.spend_remaining_cents != null);
}

export function groupBalance(usage: ModelGroupUsage, groups?: ModelGroup[]) {
  if (usage.spend_remaining_cents == null) return null;
  const label = groups?.find(group => group.id === usage.group)?.label ?? usage.group;
  return { title: t("{label} balance", { label }), amount: `$${(usage.spend_remaining_cents / 100).toFixed(2)}` };
}

/**
 * The snapshot shape the spend capsule renders, synthesized from a group's
 * provider-declared spend meter. `spend_limit_cents` and
 * `spend_remaining_cents` stay null when the provider could not read a live
 * limit — an honest absence, never a fabricated value.
 */
export function groupSpendSnapshot(
  provider: string,
  usage: ModelGroupUsage,
  capturedAtMs: number,
): UsageSnapshot {
  return {
    id: 0,
    provider,
    account_id: usage.group,
    captured_at: capturedAtMs,
    parsed_ok: true,
    billing_mode: "unknown",
    limits_reported: false,
    session_pct: null,
    session_resets_at: null,
    weekly_pct: null,
    weekly_resets_at: null,
    spend_cents: usage.spend_cents ?? null,
    spend_limit_cents: usage.spend_limit_cents ?? null,
    spend_remaining_cents: usage.spend_remaining_cents ?? null,
    spend_resets_at: usage.spend_resets_at_ms ?? null,
    failure_reason: null,
    probe_command: null,
  };
}

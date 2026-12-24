import { friendReceivingLine } from "./neighborFriendReceiving";
import type { ReceiverState } from "./neighborRuntimeClient";
import { conciergeStatusLine, type ConciergeStatus } from "./useConciergeStatus";
import type { TabActivity } from "../../lib/tabActivity";
import { t } from "../../i18n";

export function neighborSidebarLine(receiver: ReceiverState | null, localKnown: boolean, lifecycle: ConciergeStatus | null,
  activity: Pick<TabActivity, "kind" | "label"> | null, paused: boolean, paid: boolean): string {
  if (receiver && !receiver.receiving_here) return friendReceivingLine(receiver);
  if (paused) return t("disabled");
  if (!receiver && !localKnown) return friendReceivingLine(null);
  if (!paid) return t("paused by plan");
  if (!localKnown) return conciergeStatusLine(lifecycle);
  if (lifecycle && !["ready", "not_receiving", "receiving_elsewhere"].includes(lifecycle.state)) return conciergeStatusLine(lifecycle);
  if (activity?.kind === "failed" || activity?.kind === "waiting-on-user") return t("needs attention · {label}", { label: t(activity.label) });
  if (activity?.kind === "starting") return t("concierge starting");
  return activity?.kind === "working" ? t("working") : t("idle");
}

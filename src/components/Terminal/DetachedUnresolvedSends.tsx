import { memo } from "react";
import type { ExpectedChatRecipient } from "../../lib/types";
import { canAutoResend, deliveryPresentation, deliverySendForRow, type DeliverySend, type HostSendLedger } from "./chatDeliveryModel";
import type { EnrichedChatEntry } from "./chatEnrichment";
import { ChatTranscriptRow, type ChatTranscriptRowContext } from "./ChatTranscriptRow";
import { useUnconfirmedGraceNow } from "./useUnconfirmedGraceNow";

const EMPTY_REPORTS: readonly never[] = [];
const EMPTY_ASKS: readonly never[] = [];

export interface DetachedUnresolvedSendsProps {
  entries: readonly EnrichedChatEntry[];
  deliverySends: readonly DeliverySend[];
  claimedSendIds: readonly string[];
  hostStatuses?: HostSendLedger;
  autoResendEnabled?: boolean;
  currentRecipient?: ExpectedChatRecipient;
  lastStopAt?: number;
  rowContext: ChatTranscriptRowContext;
}

/** Dedicated tail-adjacent area for proven failures and unproven uncertain sends whose
 *  original transcript page or epoch is not loaded, keeping Retry / Edit and resend
 *  accessible without splicing a user-only stretch into scrolled history. */
export const DetachedUnresolvedSends = memo(function DetachedUnresolvedSends({
  entries,
  deliverySends,
  claimedSendIds,
  hostStatuses,
  autoResendEnabled = false,
  currentRecipient,
  lastStopAt,
  rowContext,
}: DetachedUnresolvedSendsProps) {
  const graceNow = useUnconfirmedGraceNow(deliverySends);
  if (entries.length === 0) return null;
  const claimed = new Set(claimedSendIds);
  return (
    <section
      role="region"
      aria-label="Unresolved messages from earlier history"
      data-testid="chat-unresolved-sends"
      className="mt-2 pt-2 border-t border-[var(--ct-border-subtle)]"
    >
      <div className="px-3 pb-1 text-[11px] font-medium text-[var(--ct-muted-fg)]">
        Earlier messages needing attention
      </div>
      {entries.map((entry) => {
        const deliverySend = deliverySendForRow(deliverySends, entry.msg);
        const autoResendActive = Boolean(
          autoResendEnabled
          && deliverySend
          && canAutoResend(deliverySend, { currentRecipient, nowMs: graceNow, sends: deliverySends, lastStopAt }),
        );
        const deliveryView = deliverySend
          ? deliveryPresentation(deliverySend, claimed.has(deliverySend.id), graceNow, autoResendActive)
          : undefined;
        return (
          <ChatTranscriptRow
            key={entry.msg.id}
            entry={entry}
            reports={EMPTY_REPORTS}
            asks={EMPTY_ASKS}
            deliverySend={deliverySend}
            deliveryView={deliveryView}
            deliveryBehindTurn={Boolean(deliverySend && hostStatuses?.get(deliverySend.status?.send_id ?? "")?.state === "held")}
            selected={false}
            joinNext={false}
            selecting={false}
            cursor={false}
            streaming={false}
            latestFailedToolCall={false}
            forkable={false}
            revertible={false}
            context={rowContext}
          />
        );
      })}
    </section>
  );
});

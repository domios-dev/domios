import { useEffect, useRef, useState, type ReactNode } from "react";
import { getAgentDescriptor } from "../../lib/agentDescriptorCache";
import { getPluginProviderMeta } from "../../lib/pluginProviderMeta";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { isGeneralAgent } from "../../lib/roleKind";
import type { Tab } from "../../lib/types";
import { UI_BUTTON } from "../shared/design";
import { sendTrackedChatMessage, type ChatSendStatus } from "./chatSendStatus";
import {
  dismissGeneralExistingSessionsCard,
  subscribeGeneralExistingSessionsDismissal,
} from "./localExistingSessionsStore";
import {
  fetchLocalSessionCounts,
  formatExistingSessionsSummary,
  GENERAL_EXISTING_SESSIONS_ASK_MESSAGE,
  GENERAL_EXISTING_SESSIONS_TITLE,
  readGeneralExistingSessionsDismissed,
  shouldShowGeneralExistingSessionsCard,
  type LocalSessionCountTransport,
  type ProviderSessionCount,
} from "./generalExistingSessionsModel";

export interface GeneralExistingSessionsCardProps {
  counts: readonly ProviderSessionCount[];
  sending?: boolean;
  onAsk: (message: string) => void | Promise<void>;
  onDismiss: () => void;
}

export function GeneralExistingSessionsCard({
  counts,
  sending = false,
  onAsk,
  onDismiss,
}: GeneralExistingSessionsCardProps) {
  const summary = formatExistingSessionsSummary(counts);
  if (!summary) return null;

  return (
    <section
      role="region"
      aria-label={GENERAL_EXISTING_SESSIONS_TITLE}
      data-testid="general-existing-sessions-card"
      className="pointer-events-auto w-full max-w-md rounded-xl border border-[var(--ct-border)] bg-[var(--ct-surface)] px-5 py-4 shadow-[var(--ct-shadow-capsule)]"
    >
      <h2 className="text-[13px] font-semibold leading-snug text-[var(--ct-fg)]">
        {GENERAL_EXISTING_SESSIONS_TITLE}
      </h2>
      <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--ct-muted-fg)]">{summary}</p>
      <div className="mt-3.5 flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={`${UI_BUTTON.primary} min-h-[var(--ct-control-height)] text-[13px] !font-medium`}
          data-testid="general-existing-sessions-ask"
          disabled={sending}
          onClick={() => void onAsk(GENERAL_EXISTING_SESSIONS_ASK_MESSAGE)}
        >
          {sending ? "Asking General…" : "Ask General"}
        </button>
        <button
          type="button"
          className={`${UI_BUTTON.ghost} min-h-[var(--ct-control-height)] text-[13px] font-medium`}
          data-testid="general-existing-sessions-dismiss"
          disabled={sending}
          onClick={onDismiss}
        >
          Not now
        </button>
      </div>
    </section>
  );
}

export interface GeneralExistingSessionsSendPath {
  tabId: string;
  addOptimistic(content: string): string;
  followSentMessage(): void;
  observeChatSendStatus(status: ChatSendStatus): void;
  onError(message: string): void;
}

function resolveProviderDisplayName(providerId: string): string | undefined {
  return getAgentDescriptor(providerId)?.display_name ?? getPluginProviderMeta(providerId)?.displayName;
}

export function ChatEmptyState({
  active,
  tab,
  tabId,
  empty,
  canAskGeneral,
  readOnly,
  bottomInset,
  emblem,
  sendPath,
  transport,
  storage,
}: {
  active: boolean;
  tab: Tab | null | undefined;
  tabId: string;
  empty: boolean;
  canAskGeneral: boolean;
  readOnly: boolean;
  bottomInset: number;
  emblem: ReactNode;
  sendPath: GeneralExistingSessionsSendPath;
  transport?: LocalSessionCountTransport;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
}) {
  const [dismissed, setDismissed] = useState(() => readGeneralExistingSessionsDismissed(storage));
  const [counts, setCounts] = useState<ProviderSessionCount[]>([]);
  const [sending, setSending] = useState(false);
  const inFlightRef = useRef(false);
  const sendPathRef = useRef(sendPath);
  sendPathRef.current = sendPath;
  const transportRef = useRef(transport);
  transportRef.current = transport;

  const isRemoteTab = Boolean(tab?.remote_peer_id || parseCompositeTabId(tabId));
  const isLocalGeneral = isGeneralAgent(tab) && !isRemoteTab;
  const shouldFetch = active && isLocalGeneral && empty && canAskGeneral && !readOnly && !dismissed;

  useEffect(() => subscribeGeneralExistingSessionsDismissal(() => setDismissed(true)), []);

  useEffect(() => {
    if (!shouldFetch) return;
    let cancelled = false;
    void fetchLocalSessionCounts({
      excludeSessionId: tab?.agent_session_id,
      resolveLabel: resolveProviderDisplayName,
      transport: transportRef.current,
    })
      .then((next) => {
        if (!cancelled) setCounts(next);
      })
      .catch(() => {
        if (!cancelled) setCounts([]);
      });
    return () => {
      cancelled = true;
    };
  }, [shouldFetch, tab?.agent_session_id]);

  if (!empty) return null;

  const showCard = shouldShowGeneralExistingSessionsCard({
    isGeneralTab: isLocalGeneral,
    isRemoteTab,
    isEmptyState: empty && canAskGeneral,
    readOnly,
    dismissed,
    counts,
  });

  const handleDismiss = () => {
    dismissGeneralExistingSessionsCard(storage);
    setDismissed(true);
  };

  const handleAsk = async (message: string) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setSending(true);
    dismissGeneralExistingSessionsCard(storage);
    setDismissed(true);
    const { tabId: targetTabId, addOptimistic, followSentMessage, observeChatSendStatus, onError } = sendPathRef.current;
    followSentMessage();
    const messageId = addOptimistic(message);
    try {
      observeChatSendStatus(await sendTrackedChatMessage(targetTabId, messageId, message));
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      inFlightRef.current = false;
      setSending(false);
    }
  };

  if (!showCard) {
    return (
      <div
        className="chat-empty-state pointer-events-none absolute inset-0 flex items-center justify-center select-none"
        data-testid="chat-empty-state"
        aria-hidden
      >
        <span className="chat-empty-mark" aria-hidden>
          {emblem}
        </span>
      </div>
    );
  }

  return (
    <div
      className="chat-empty-state pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center overflow-y-auto px-5 pt-6"
      style={{ paddingBottom: bottomInset }}
      data-testid="chat-empty-state"
    >
      <div className="flex w-full max-w-md flex-col items-center gap-6">
        <span className="chat-empty-mark select-none" aria-hidden>
          {emblem}
        </span>
        <GeneralExistingSessionsCard
          counts={counts}
          sending={sending}
          onAsk={handleAsk}
          onDismiss={handleDismiss}
        />
      </div>
    </div>
  );
}

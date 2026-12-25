import { useMemo, type KeyboardEvent } from "react";
import { useChatReveal } from "../../lib/chatMessageReveal";
import { jumpToChatMessage } from "./jumpToChatMessage";
import {
  DEEP_LINK_UNAVAILABLE_COPY,
  needsYouNotificationItems,
  type DeepLinkScope,
  type NeedsYouNotificationItem,
} from "../../lib/notificationDeepLink";
import type { Notification, Tab, Workspace } from "../../lib/types";
import { RefText, refPlainText, type BoardRefs } from "../Canvas/missionControl/BoardRefText";
import { openNotificationCenter } from "./openNotificationCenter";
import { getLocale, t } from "../../i18n";

export interface NeedsYouDeepLinks {
  notifications: Notification[];
  tabs: Record<string, Tab>;
  workspaces: Workspace[];
  scope: DeepLinkScope;
  onSelectTab: (workspaceId: string, tabId: string) => void | Promise<void>;
  /** Removes these notifications for good; the panel passes exactly the ones it shows. */
  onClear?: (ids: string[]) => void;
}

const NO_ITEMS: NeedsYouNotificationItem[] = [];
const NO_REFS: BoardRefs = new Map();

export function useNeedsYouNotificationItems(links?: NeedsYouDeepLinks): NeedsYouNotificationItem[] {
  const reveal = useChatReveal();
  return useMemo(
    () => (links
      ? needsYouNotificationItems(links.notifications, links.tabs, links.workspaces, links.scope, reveal)
      : NO_ITEMS),
    [links, reveal],
  );
}

/** The whole row is the one jump to its chat message; plan and task names inside keep their own links. */
export function NeedsYouNotificationRow({
  item,
  refs = NO_REFS,
  tabs,
  onSelectTab,
}: {
  item: NeedsYouNotificationItem;
  refs?: BoardRefs;
  tabs: NeedsYouDeepLinks["tabs"];
  onSelectTab: NeedsYouDeepLinks["onSelectTab"];
}) {
  const { state } = item;
  const askingTab = item.sourceTabId ? tabs[item.sourceTabId] : undefined;
  const canOpenAsker = state.kind === "unavailable" && state.reason === "no_target" && Boolean(askingTab && item.workspaceId);
  const unavailable = state.kind === "unavailable" && state.reason !== "no_target" ? t(DEEP_LINK_UNAVAILABLE_COPY[state.reason]) : null;
  const title = refPlainText(item.title, refs);
  const activate = () => {
    if (canOpenAsker && askingTab && item.workspaceId) {
      void onSelectTab(item.workspaceId, askingTab.id);
      return;
    }
    if (state.kind !== "available") return;
    const tab = tabs[state.tabId];
    if (!tab) return;
    jumpToChatMessage(
      { workspaceId: state.workspaceId, tabId: state.tabId, messageId: state.messageId, notificationId: item.id },
      tab,
      onSelectTab,
    );
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    activate();
  };
  return (
    <li
      data-testid="mc-board-needs-you-item"
      data-kind="notification"
      data-notification-id={item.id}
      data-deep-link={state.kind}
    >
      <div
        role="link"
        tabIndex={0}
        aria-disabled={state.kind !== "available" && !canOpenAsker ? true : undefined}
        aria-label={unavailable ? `${title}, ${unavailable}` : title}
        data-testid="needs-you-notification-link"
        className="mc-board-needs-link"
        onClick={activate}
        onKeyDown={onKeyDown}
      >
        <p className="mc-board-needs-title">
          <RefText text={item.title} refs={refs} />
        </p>
        {canOpenAsker && (
          <p className="mc-board-caption">
            {[askingTab?.title, item.timestamp ? new Date(item.timestamp).toLocaleString(getLocale()) : "", t("Open question")].filter(Boolean).join(" · ")}
          </p>
        )}
        {unavailable && (
          <p data-testid="needs-you-notification-unavailable" className="mc-board-caption">
            {unavailable}
          </p>
        )}
      </div>
      {canOpenAsker && <button type="button" className="mc-board-more" onClick={() => openNotificationCenter(item.id)}>Answer question</button>}
    </li>
  );
}

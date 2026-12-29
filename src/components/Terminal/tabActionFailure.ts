import { t } from "../../i18n";
import { setClientTabUiMode } from "../../lib/clientTabUiMode";
import { describeError, isRestartConversationMissing, reportedErrorReason } from "../../lib/describeError";
import type { ErrorOperation } from "../../lib/errorOperations";
import type { Notice } from "../../lib/notices";
import type { TabMenuAction } from "./tabMenuModel";

export function tabMenuActionOperation(action: TabMenuAction): ErrorOperation {
  switch (action.type) {
    case "restart": return "restarting this tab";
    case "reconnect": return "reconnecting this tab";
    case "sleep": return "putting this tab to sleep";
    case "compact": return "compacting this conversation";
    case "close": return "closing this tab";
    case "switchModel": return "changing the agent model";
    case "switchProvider": return "switching providers";
    case "switchAccount": return "switching accounts";
    default: return "updating this tab";
  }
}

export function tabActionFailureNotice({ error, operation, id, tabId, workspaceId, retry, openChat }: {
  error: unknown;
  operation: ErrorOperation;
  id: string;
  tabId: string;
  workspaceId?: string | null;
  retry?: () => void | Promise<void>;
  openChat?: () => void;
}): Notice {
  const description = describeError(error, { operation });
  const noConversation = isRestartConversationMissing(error);
  const reason = description.genericFallback ? reportedErrorReason(error) : null;
  const copyDetails = description.genericFallback ? reason ?? "" : description.raw;
  return {
    kind: "toast", id, tabId, workspaceId, severity: "Warning",
    title: description.title,
    detail: reason?.slice(0, 2048) ?? description.cause,
    actions: [
      ...(noConversation ? [{ label: t("Open chat"), run: () => {
        setClientTabUiMode(tabId, "chat");
        openChat?.();
      } }] : []),
      ...(copyDetails ? [{ label: t("Copy details"), run: async () => {
        try { await navigator.clipboard.writeText(copyDetails); }
        catch { return; }
      } }] : []),
      ...(!noConversation && retry ? [{ label: t("Retry"), run: retry }] : []),
    ],
  };
}

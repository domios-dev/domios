import { describeError, isAuthoredCause } from "../../lib/describeError";
import { createNoticePublisher, type NoticePorts } from "../../lib/notices";
import { CHAT_ERROR_TOAST_LIFETIME_MS } from "../Notifications/toastLifetime";
import type { AccountAccessIssue } from "./prewriteAuthRefusal";
import { t } from "../../i18n";

export interface ChatErrorIssue { title: string; detail: string; raw: string; access?: AccountAccessIssue }

/** A pending deadline stays a passing toast; a real failure is reported to the tab's recovery dock until it recovers or is dismissed. */
export function createChatErrorNotice(tabId: string, ports: NoticePorts & {
  dismissToast: (id: string) => void;
  report: (issue: ChatErrorIssue | null) => void;
  providerName?: () => string | undefined;
}) {
  const id = `chat-error:${tabId}`;
  let lastError: string | null = null;
  let accessIssue: AccountAccessIssue | undefined;
  let recovered = false;
  return {
    show(message: string, access?: AccountAccessIssue) {
      if (access) {
        accessIssue = access;
        ports.report({ title: "", detail: "", raw: "", access });
        return;
      }
      if (accessIssue || message === lastError) return;
      lastError = message; recovered = false;
      const description = describeError(message, { providerName: ports.providerName?.() });
      if (description.pending) {
        createNoticePublisher(ports)({ kind: "toast", tabId, workspaceId: null, id,
          title: description.title, detail: description.cause, severity: "Info", lifetimeMs: CHAT_ERROR_TOAST_LIFETIME_MS });
        return;
      }
      const microphone = !isAuthoredCause(message) && !message.toLowerCase().includes("needs https") && /microphone|mic api|media device|getusermedia|notallowederror|denied permission|permission denied|not allowed by the user agent/i.test(message);
      ports.report(microphone
        ? { title: t("Microphone unavailable"), detail: t("Open microphone permissions in Settings if needed."), raw: message }
        : { title: t("That didn't go through"), detail: description.cause || description.title, raw: description.raw });
    },
    dismiss(expected?: AccountAccessIssue) {
      if (expected && expected !== accessIssue) return;
      lastError = null; accessIssue = undefined; ports.report(null);
    },
    /** A later message was accepted, so nothing the last one ran into is true any more. */
    sent() { lastError = null; accessIssue = undefined; recovered = true; ports.dismissToast(id); ports.report(null); },
    cancelTemporaryAccess() { if (accessIssue?.kind === "temporary") { accessIssue = undefined; ports.report(null); } },
    recover() { if (accessIssue || recovered) return; recovered = true; lastError = null; ports.dismissToast(id); ports.report(null); },
  };
}

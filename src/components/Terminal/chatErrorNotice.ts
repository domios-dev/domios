import { describeError, isAuthoredCause } from "../../lib/describeError";
import { createNoticePublisher, type NoticePorts } from "../../lib/notices";
import { CHAT_ERROR_TOAST_LIFETIME_MS } from "../Notifications/toastLifetime";

export interface ChatErrorIssue { title: string; detail: string; raw: string; accountRecheckKey?: string }

/** A pending deadline stays a passing toast; a real failure is reported to the tab's recovery dock until it recovers or is dismissed. */
export function createChatErrorNotice(tabId: string, ports: NoticePorts & { dismissToast: (id: string) => void; report: (issue: ChatErrorIssue | null) => void }) {
  const id = `chat-error:${tabId}`;
  let lastError: string | null = null;
  let lastRecheckKey: string | undefined;
  let recovered = false;
  return {
    show(message: string, accountRecheckKey?: string) {
      if (lastRecheckKey && !accountRecheckKey) return;
      if (message === lastError && accountRecheckKey === lastRecheckKey) return;
      lastRecheckKey = accountRecheckKey;
      lastError = message; recovered = false;
      const description = describeError(message);
      if (description.pending) {
        createNoticePublisher(ports)({ kind: "toast", tabId, workspaceId: null, id,
          title: description.title, detail: description.cause, severity: "Info", lifetimeMs: CHAT_ERROR_TOAST_LIFETIME_MS });
        return;
      }
      const microphone = !isAuthoredCause(message) && !message.toLowerCase().includes("needs https") && /microphone|mic api|media device|getusermedia|notallowederror|denied permission|permission denied|not allowed by the user agent/i.test(message);
      ports.report(microphone
        ? { title: "Microphone unavailable", detail: "Open microphone permissions in Settings if needed.", raw: message }
        : { title: "That didn't go through", detail: description.cause || description.title, raw: description.raw,
            ...(accountRecheckKey ? { accountRecheckKey } : {}) });
    },
    dismiss() { lastError = null; lastRecheckKey = undefined; ports.report(null); },
    recover() { if (lastRecheckKey || recovered) return; recovered = true; lastError = null; ports.dismissToast(id); ports.report(null); },
  };
}

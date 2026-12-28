import { t } from "../../i18n";
import type { Notice } from "../../lib/notices";

export type RemoteChatOpenFailure = "general" | "offline" | "cached" | "unavailable";

export function remoteChatOpenFailure(input: { viewerWorkspace: boolean; peer: boolean; availability?: string; cached?: boolean; session: boolean }): RemoteChatOpenFailure | null {
  if (!input.viewerWorkspace) return "general";
  if (!input.peer || input.availability !== "online") return "offline";
  if (input.cached) return "cached";
  return input.session ? null : "unavailable";
}

export function remoteChatOpenNotice(tabId: string, reason: RemoteChatOpenFailure): Notice {
  const title = reason === "general" ? t("Enable General in Settings to open this remote chat.")
    : reason === "offline" ? t("This computer is offline. Open Domios there and reconnect.")
      : reason === "cached" ? t("Only cached chat data is available. Reconnect to this computer and try again.")
        : t("This remote chat is no longer available. Refresh this computer's tabs.");
  return { kind: "toast", severity: "Info", id: `remote-chat-open:${tabId}`, title };
}

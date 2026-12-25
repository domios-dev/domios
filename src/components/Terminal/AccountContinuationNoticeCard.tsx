import { useState } from "react";
import { ChatNoticeCard } from "@codeterm/chat-ui";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { getLocale, t } from "../../i18n";

export function AccountContinuationNoticeCard({message}:{message:NormalizedChatMessage}) {
  const [expanded,setExpanded]=useState(false);
  const resets=typeof message.toolInput?.resetsAtMs==="number" ? new Date(message.toolInput.resetsAtMs).toLocaleString(getLocale()):null;
  return <ChatNoticeCard testId="account-continued-notice" quiet role="status" icon={null} title={message.content} expanded={expanded} onToggle={()=>setExpanded(value=>!value)}>
    {typeof message.toolInput?.verification==="string" && <p>{message.toolInput.verification}</p>}
    {resets && <p>{t("Limit resets {resets}.", { resets })}</p>}
    {typeof message.toolInput?.boundary==="string" && <p>{t("Boundary: {boundary}", { boundary: message.toolInput.boundary })}</p>}
  </ChatNoticeCard>;
}

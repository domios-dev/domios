import { useState } from "react";
import { SessionBindingRecoveryForm } from "../SessionBindingRecoveryForm";
import { RecoveryNotice } from "./RecoveryNotice";
import { t } from "../../../i18n";

export function BindingRepair({ tabId, sessionId }: { tabId: string; sessionId: string | null }) {
  const [open, setOpen] = useState(false);
  return <RecoveryNotice needsAttention cause="binding" severity="yellow" testId="agent-rebind" title={t("This tab lost its session link")} detail={t("Repair it to reconnect the conversation.")}
    primary={{ label: t("Recover"), ariaLabel: t("Repair session binding"), run: () => setOpen(true) }}
    body={open ? <SessionBindingRecoveryForm tabId={tabId} suggestedSessionId={sessionId} onClose={() => setOpen(false)} /> : undefined} />;
}

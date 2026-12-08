import { useState } from "react";
import { SessionBindingRecoveryForm } from "../SessionBindingRecoveryForm";
import { RecoveryNotice } from "./RecoveryNotice";

export function BindingRepair({ tabId, sessionId }: { tabId: string; sessionId: string | null }) {
  const [open, setOpen] = useState(false);
  return <RecoveryNotice cause="binding" severity="yellow" testId="agent-rebind" title="This tab lost its session link" detail="Repair it to reconnect the conversation."
    primary={{ label: "Recover", ariaLabel: "Repair session binding", run: () => setOpen(true) }}
    body={open ? <SessionBindingRecoveryForm tabId={tabId} suggestedSessionId={sessionId} onClose={() => setOpen(false)} /> : undefined} />;
}

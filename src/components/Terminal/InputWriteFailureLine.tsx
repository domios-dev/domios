import { RecoveryNotice } from "./recovery/RecoveryNotice";

export function InputWriteFailureLine({ onDismiss }: { onDismiss: () => void }) {
  return <RecoveryNotice cause="input" severity="grey" explainedBy="runtime" testId="input-write-failure"
    title="Terminal input failed" detail="Check the connection before sending again." details="terminal_input_failed" onDismiss={onDismiss} />;
}

import { RecoveryNotice } from "./recovery/RecoveryNotice";
import { t } from "../../i18n";

export function InputWriteFailureLine({ onDismiss }: { onDismiss: () => void }) {
  return <RecoveryNotice needsAttention cause="input" severity="grey" explainedBy="runtime" testId="input-write-failure"
    title={t("Terminal input failed")} detail={t("Check the connection before sending again.")} details="terminal_input_failed" onDismiss={onDismiss} />;
}

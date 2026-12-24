import { ConfirmDialog } from "../Extensions/ConfirmDialog";
import { t } from "../../i18n";

export function ThreadRevertConfirmation({
  turnId,
  onConfirm,
  onCancel,
}: {
  turnId: string;
  onConfirm: (turnId: string) => void;
  onCancel: () => void;
}) {
  return (
    <ConfirmDialog
      title={t("Revert conversation history?")}
      message={t("The runtime will remove every turn after this one from this tab.")}
      confirmLabel={t("Revert")}
      testId="thread-revert-confirm"
      onCancel={onCancel}
      onConfirm={() => onConfirm(turnId)}
    />
  );
}

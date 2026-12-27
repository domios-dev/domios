import type { ReactNode } from "react";
import { CloseConfirmDialog } from "../shared/CloseConfirmDialog";
import { t } from "../../i18n";

export function ConfirmDialog({
  title,
  message,
  icon,
  confirmLabel,
  cancelLabel,
  destructive = false,
  testId = "confirm-dialog",
  onConfirm,
  onCancel,
}: {
  title: string;
  message: ReactNode;
  icon?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  testId?: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <CloseConfirmDialog
      title={title}
      titleIcon={icon}
      consequence={message}
      consequenceTestId={`${testId}-message`}
      consequencePreWrap
      cancelLabel={cancelLabel ?? t("Cancel")}
      cancelTestId={`${testId}-cancel`}
      confirmLabel={confirmLabel ?? t("Confirm")}
      confirmTestId={`${testId}-confirm`}
      confirmVariant={destructive ? "dangerSolid" : "primary"}
      ariaLabel={title}
      testId={testId}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}

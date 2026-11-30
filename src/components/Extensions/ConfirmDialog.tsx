import type { ReactNode } from "react";
import { CloseConfirmDialog } from "../shared/CloseConfirmDialog";

export function ConfirmDialog({
  title,
  message,
  icon,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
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
      cancelLabel={cancelLabel}
      cancelTestId={`${testId}-cancel`}
      confirmLabel={confirmLabel}
      confirmTestId={`${testId}-confirm`}
      confirmVariant={destructive ? "dangerSolid" : "primary"}
      ariaLabel={title}
      testId={testId}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}

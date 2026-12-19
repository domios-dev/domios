import { useId } from "react";
import { FormDialog } from "../shared/FormDialog";
import { Button } from "../shared/Button";

export interface MacScreenRecordingDialogProps {
  onOpenSettings: () => void;
  onCancel: () => void;
}

export function MacScreenRecordingDialog({
  onOpenSettings,
  onCancel,
}: MacScreenRecordingDialogProps) {
  const titleId = useId();
  const descId = useId();

  return (
    <FormDialog
      titleId={titleId}
      descriptionId={descId}
      className="max-w-[400px]"
      data-testid="mac-screen-recording-dialog"
      onCancel={onCancel}
      onSubmit={(event) => {
        event.preventDefault();
        onOpenSettings();
      }}
    >
      <h2 id={titleId} className="m-0 text-sm font-semibold text-[var(--ct-fg)]">
        Allow Screen Recording
      </h2>
      <p id={descId} className="m-0 text-xs leading-relaxed text-[var(--ct-muted-fg)]">
        Domios needs Screen Recording permission to capture your screen.
      </p>
      <div className="mt-1 flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" data-testid="open-screen-recording-settings">
          Open System Settings
        </Button>
      </div>
    </FormDialog>
  );
}

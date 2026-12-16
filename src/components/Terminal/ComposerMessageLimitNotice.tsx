import { AlertCircle, X } from "lucide-react";
import { Button } from "../shared/Button";

export interface ComposerMessageLimitNoticeProps {
  canAttachAsFile: boolean;
  attaching: boolean;
  onAttachAsFile: () => void;
  onDismiss: () => void;
}

export function ComposerMessageLimitNotice({
  canAttachAsFile,
  attaching,
  onAttachAsFile,
  onDismiss,
}: ComposerMessageLimitNoticeProps) {
  return (
    <div
      role="status"
      data-testid="composer-message-limit-notice"
      className="flex flex-wrap items-center justify-between gap-2"
      style={{
        borderBottom: "1px solid var(--ct-border-subtle)",
        padding: "7px 12px",
      }}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <AlertCircle size={14} style={{ color: "var(--ct-warn)", flexShrink: 0 }} aria-hidden="true" />
        <span style={{ fontSize: "12px", color: "var(--ct-fg)" }}>
          This message is too long to send inline.
        </span>
      </div>
      <div className="flex items-center gap-1">
        {canAttachAsFile && (
          <Button
            type="button"
            size="compact"
            variant="primary"
            loading={attaching}
            disabled={attaching}
            onClick={onAttachAsFile}
          >
            Attach as file
          </Button>
        )}
        <Button
          type="button"
          size="compact"
          variant="icon"
          aria-label="Keep editing"
          onClick={onDismiss}
        >
          <X size={14} aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

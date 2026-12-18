import { useCallback, useEffect, useId, useRef, type RefObject } from "react";
import { X } from "lucide-react";
import { Button } from "../shared/Button";
import { FormDialog } from "../shared/FormDialog";
import { SessionMcpDetails } from "./SessionMcpDetails";

export interface SessionMcpDialogProps {
  open: boolean;
  tabId: string;
  sessionKey: string;
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  configurable?: boolean;
}

function SessionMcpDialogBody({
  tabId,
  sessionKey,
  anchorRef,
  onClose,
  configurable,
}: Omit<SessionMcpDialogProps, "open">) {
  const titleId = useId();
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);

  useEffect(() => () => {
    if (!restoreFocusRef.current) return;
    const target = anchorRef.current;
    if (target?.isConnected) target.focus({ preventScroll: true });
    queueMicrotask(() => {
      if (target?.isConnected && (!document.activeElement || document.activeElement === document.body)) {
        target.focus({ preventScroll: true });
      }
    });
  }, [anchorRef]);

  const dismiss = useCallback(() => {
    restoreFocusRef.current = true;
    onClose();
  }, [onClose]);

  return (
    <FormDialog
      titleId={titleId}
      onCancel={dismiss}
      onSubmit={(event) => event.preventDefault()}
      keepCentered
      className="max-w-md"
      initialFocusRef={closeButtonRef}
      data-testid="session-mcp-dialog"
    >
      <SessionMcpDetails
        key={sessionKey}
        tabId={tabId}
        titleId={titleId}
        configurable={configurable}
        headerActions={(
          <Button
            ref={closeButtonRef}
            variant="icon"
            size="compact"
            data-testid="session-mcp-close"
            aria-label="Close MCP servers"
            onClick={dismiss}
          >
            <X size={14} aria-hidden="true" />
          </Button>
        )}
      />
    </FormDialog>
  );
}

export function SessionMcpDialog(props: SessionMcpDialogProps) {
  if (!props.open) return null;
  return (
    <SessionMcpDialogBody
      tabId={props.tabId}
      sessionKey={props.sessionKey}
      anchorRef={props.anchorRef}
      onClose={props.onClose}
      configurable={props.configurable}
    />
  );
}

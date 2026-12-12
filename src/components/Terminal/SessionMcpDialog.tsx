import { useCallback, useEffect, useId, useRef, type RefObject } from "react";
import { X } from "lucide-react";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { Button } from "../shared/Button";
import { SessionMcpDetails } from "./SessionMcpDetails";

export interface SessionMcpDialogProps {
  open: boolean;
  tabId: string;
  sessionKey: string;
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}

function SessionMcpDialogBody({
  tabId,
  sessionKey,
  anchorRef,
  onClose,
}: Omit<SessionMcpDialogProps, "open">) {
  const titleId = useId();
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    closeButtonRef.current?.focus({ preventScroll: true });
  }, []);

  const dismiss = useCallback(() => {
    onClose();
    anchorRef.current?.focus({ preventScroll: true });
  }, [anchorRef, onClose]);

  return (
    <AnchoredPopover
      open
      anchor={anchorRef}
      placement="bottom-end"
      gap={4}
      shift
      onClose={onClose}
    >
      <div
        role="dialog"
        aria-labelledby={titleId}
        data-testid="session-mcp-dialog"
        className="w-[min(22rem,calc(100vw-1rem))] max-h-[min(26rem,calc(100dvh-4rem))] overflow-y-auto rounded-lg border border-[var(--ct-border)] bg-[var(--ct-surface)] p-3 text-[var(--ct-fg)] shadow-xl"
      >
        <SessionMcpDetails
          key={sessionKey}
          tabId={tabId}
          titleId={titleId}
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
      </div>
    </AnchoredPopover>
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
    />
  );
}

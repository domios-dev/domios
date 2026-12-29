import { useContext, useEffect, useId, useLayoutEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { CircleAlert, Info, TriangleAlert, X } from "lucide-react";
import { DEV_BUILD } from "../../../lib/devBuild";
import { Button } from "../../shared/Button";
import { FloatingTooltip } from "../../shared/FloatingTooltip";
import { redactSecrets } from "./recoveryQueue";
import { RecoveryContext, type RecoveryMeta } from "./RecoveryScope";
import { ChatStatusContent, useChatStatusHosted } from "../ChatStatusScope";

export interface RecoveryAction {
  label: string;
  run: () => void;
  loading?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  testId?: string;
}

export interface RecoveryNoticeProps extends Omit<RecoveryMeta, "busy"> {
  title: string;
  detail?: string | null;
  /** Raw technical facts; redacted and surfaced in the status icon tooltip and dev logs, never inline. */
  details?: string | null;
  primary?: RecoveryAction;
  secondary?: RecoveryAction;
  /** Rich recovery content (sign-in methods, a folder form), opened by `bodyLabel` when it takes the second action. */
  body?: ReactNode;
  bodyLabel?: string;
  bodyOpen?: boolean;
  needsAttention?: boolean;
  presentation?: "notice" | "card";
  busy?: boolean;
  onDismiss?: () => void;
  testId?: string;
}

/** Single compact composer status indicator per tab: highest-priority state wins, never a pager. */
export function RecoveryNotice(props: RecoveryNoticeProps) {
  const dock = useContext(RecoveryContext);
  const hosted = useChatStatusHosted();
  const id = useId();
  const publish = dock?.publish;
  const { cause, severity, rank, explainedBy, busy } = props;
  useLayoutEffect(() => { publish?.(id, { cause, severity, rank, explainedBy, busy }); }, [publish, id, cause, severity, rank, explainedBy, busy]);
  useLayoutEffect(() => () => publish?.(id, null), [publish, id]);
  const signIn = hosted && cause === "auth";
  if (dock && (signIn ? dock.authId !== id : dock.shownId !== id)) return null;
  const indicator = props.presentation === "card" ? props.body : <RecoveryIndicator {...props} bodyOpen={signIn || props.bodyOpen} />;
  if (hosted) return <ChatStatusContent signIn={signIn} signInCard={signIn && props.presentation === "card"}
    label={props.title} attention={props.needsAttention}>{indicator}</ChatStatusContent>;
  return dock?.slot ? createPortal(indicator, dock.slot) : indicator;
}

function RecoveryIndicator({ title, detail, details, severity, primary, secondary, body, bodyLabel, bodyOpen = false, busy, onDismiss, testId }: RecoveryNoticeProps) {
  const [open, setOpen] = useState(bodyOpen);
  useEffect(() => { if (bodyOpen) setOpen(true); }, [bodyOpen]);
  const bodyId = useId();
  const facts = details?.trim() ? redactSecrets(details.trim()) : "";
  useEffect(() => {
    if (DEV_BUILD && facts) console.debug("[domios:recovery]", title, facts);
  }, [title, facts]);

  const tooltip = [title, detail, facts].filter(Boolean).join("\n\n");
  const Icon = severity === "red" ? CircleAlert : severity === "yellow" ? TriangleAlert : Info;
  const icon = (
    <span className="ct-recovery__icon" data-severity={busy ? "grey" : severity} data-testid="recovery-status-icon">
      <Icon size={13} strokeWidth={2} aria-hidden="true" />
    </span>
  );
  const button = (action: RecoveryAction, variant: "accent" | "ghost") => (
    <Button
      size="compact"
      variant={variant}
      loading={action.loading}
      disabled={action.disabled}
      aria-label={action.ariaLabel}
      data-testid={action.testId}
      onClick={action.run}
    >
      {action.label}
    </Button>
  );
  const hasBody = Boolean(body && (open || !bodyLabel));
  return (
    <section
      className={`ct-recovery__card${hasBody ? " ct-recovery__card--expanded" : ""}`}
      data-testid={testId}
      data-severity={severity}
      aria-label={title}
      role={severity === "red" ? "alert" : "status"}
    >
      <div className="ct-recovery__head">
        {facts || detail ? (
          <FloatingTooltip content={tooltip} placement="top-start" touchMode>
            {icon}
          </FloatingTooltip>
        ) : icon}
        <div className="ct-recovery__text">
          <span className="ct-recovery__title" title={tooltip || title}>{title}</span>
          {detail && <span className="ct-recovery__detail" title={detail}> · {detail}</span>}
        </div>
        {(primary || secondary || (body && bodyLabel)) && (
          <div className="ct-recovery__actions">
            {secondary && !busy && button(secondary, "ghost")}
            {primary && button(primary, !busy && severity !== "grey" ? "accent" : "ghost")}
            {!secondary && body && bodyLabel && !busy && (
              <Button size="compact" variant="ghost" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(value => !value)}>
                {bodyLabel}
              </Button>
            )}
          </div>
        )}
        {onDismiss && severity === "grey" && !busy && (
          <button type="button" className="ct-recovery__close" aria-label="Dismiss" onClick={onDismiss}>
            <X size={12} aria-hidden="true" />
          </button>
        )}
      </div>
      {hasBody && <div id={bodyId} className="ct-recovery__body">{body}</div>}
    </section>
  );
}

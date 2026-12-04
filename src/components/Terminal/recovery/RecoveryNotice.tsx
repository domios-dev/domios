import { useContext, useEffect, useId, useLayoutEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronLeft, ChevronRight, X } from "lucide-react";
import { Button } from "../../shared/Button";
import { redactSecrets } from "./recoveryQueue";
import { RecoveryContext, type RecoveryMeta } from "./RecoveryScope";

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
  /** Raw technical facts; redacted before they are shown or copied. */
  details?: string | null;
  primary?: RecoveryAction;
  secondary?: RecoveryAction;
  /** Rich recovery content (sign-in methods, a folder form), opened by `bodyLabel` when it takes the second action. */
  body?: ReactNode;
  bodyLabel?: string;
  bodyOpen?: boolean;
  busy?: boolean;
  onDismiss?: () => void;
  testId?: string;
}

/** The one presentation of a tab-level problem. It stays where its state lives and shows in the tab's bottom dock. */
export function RecoveryNotice(props: RecoveryNoticeProps) {
  const dock = useContext(RecoveryContext);
  const id = useId();
  const publish = dock?.publish;
  const { cause, severity, rank, explainedBy, busy } = props;
  useLayoutEffect(() => { publish?.(id, { cause, severity, rank, explainedBy, busy }); }, [publish, id, cause, severity, rank, explainedBy, busy]);
  useLayoutEffect(() => () => publish?.(id, null), [publish, id]);
  if (!dock) return <RecoveryCard {...props} />;
  if (dock.shownId !== id) return null;
  const stepper = dock.count > 1 ? { index: dock.index, count: dock.count, step: dock.step } : undefined;
  const card = <RecoveryCard {...props} stepper={stepper} />;
  return dock.slot ? createPortal(card, dock.slot) : card;
}

function RecoveryCard({ title, detail, details, severity, primary, secondary, body, bodyLabel, bodyOpen = false, busy, onDismiss, testId, stepper }:
  RecoveryNoticeProps & { stepper?: { index: number; count: number; step: (by: number) => void } }) {
  const [factsOpen, setFactsOpen] = useState(false);
  const [open, setOpen] = useState(bodyOpen);
  useEffect(() => { if (bodyOpen) setOpen(true); }, [bodyOpen]);
  const [copied, setCopied] = useState(false);
  const bodyId = useId();
  const facts = details?.trim() ? redactSecrets(details.trim()) : "";
  const filled = !busy && severity !== "grey";
  const button = (action: RecoveryAction, variant: "primary" | "accent" | "ghost") => <Button size="sm" variant={variant}
    loading={action.loading} disabled={action.disabled} aria-label={action.ariaLabel} data-testid={action.testId} onClick={action.run}>{action.label}</Button>;
  return <section className="ct-recovery__card" data-testid={testId} data-severity={severity} aria-label={title}
    role={severity === "red" ? "alert" : "status"}>
    <div className="ct-recovery__head">
      <span className="ct-recovery__dot" data-severity={busy ? "grey" : severity} aria-hidden="true" />
      <div className="ct-recovery__text">
        <p className="ct-recovery__title" title={title}>{title}</p>
        {detail && <p className="ct-recovery__detail" title={detail}>{detail}</p>}
      </div>
      {stepper && <span className="ct-recovery__stepper">
        <button type="button" aria-label="Previous problem" onClick={() => stepper.step(-1)}><ChevronLeft size={12} aria-hidden="true" /></button>
        <span>{stepper.index + 1} of {stepper.count}</span>
        <button type="button" aria-label="Next problem" onClick={() => stepper.step(1)}><ChevronRight size={12} aria-hidden="true" /></button>
      </span>}
      {(primary || secondary || (body && bodyLabel)) && <div className="ct-recovery__actions">
        {primary && button(primary, filled ? "primary" : "accent")}
        {secondary && !busy ? button(secondary, "ghost")
          : body && bodyLabel && !busy ? <Button size="sm" variant="ghost" aria-expanded={open} aria-controls={bodyId}
            onClick={() => setOpen(value => !value)}>{bodyLabel}</Button> : null}
      </div>}
      {onDismiss && severity === "grey" && !busy && <button type="button" className="ct-recovery__close" aria-label="Dismiss" onClick={onDismiss}>
        <X size={12} aria-hidden="true" />
      </button>}
    </div>
    {facts && <button type="button" className="ct-recovery__toggle" aria-expanded={factsOpen} onClick={() => setFactsOpen(value => !value)}>
      Details <ChevronDown size={11} aria-hidden="true" />
    </button>}
    {facts && factsOpen && <div className="ct-recovery__facts">
      <pre tabIndex={0}>{facts}</pre>
      <Button size="compact" variant="ghost" onClick={() => {
        void navigator.clipboard?.writeText(facts).then(() => setCopied(true)).catch(() => {});
      }}>{copied ? "Copied" : "Copy details"}</Button>
    </div>}
    {body && (open || !bodyLabel) && <div id={bodyId} className="ct-recovery__body">{body}</div>}
  </section>;
}

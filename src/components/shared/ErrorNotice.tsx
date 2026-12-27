import { ChevronRight, CircleAlert } from "lucide-react";
import { PaneState } from "./PaneState";
import { useState, type KeyboardEvent, type ReactNode } from "react";
import { describeError, type ErrorContext, type ErrorDescription } from "../../lib/describeError";
import { t } from "../../i18n";
import "./ErrorNotice.css";

export interface ErrorNoticeAction { label: string; onClick: () => void; disabled?: boolean; ariaLabel?: string }
export interface ErrorNoticeProps extends ErrorContext {
  error?: unknown;
  children?: ReactNode;
  description?: ErrorDescription;
  actions?: ErrorNoticeAction[];
  blocking?: boolean;
  compact?: boolean;
  role?: "status" | "alert";
  ariaLive?: "polite" | "assertive";
}

function stopRowActivation(event: KeyboardEvent<HTMLElement>) {
  if (event.code === "Enter" || event.code === "Space") event.stopPropagation();
}

export function ErrorNotice({
  error,
  children,
  description,
  actions = [],
  blocking = false,
  compact = false,
  role = "status",
  ariaLive = "polite",
  ...context
}: ErrorNoticeProps) {
  const view = description ?? describeError(error, context);
  const [copyState, setCopyState] = useState("");
  const copy = async () => {
    try { await navigator.clipboard.writeText(view.raw); setCopyState(t("Copied")); }
    catch { setCopyState(t("Copy was unavailable. Select the details and copy them manually.")); }
  };
  if (blocking) return <PaneState error={error} context={{ ...context, description }} actions={actions} />;
  return <section role={role} aria-live={ariaLive} aria-label={view.title} className={`ct-error-notice${compact ? " ct-error-notice--compact" : ""}`}>
    <CircleAlert size={compact ? 14 : 15} strokeWidth={1.85} aria-hidden="true" className="ct-error-notice__icon" />
    <div className="ct-error-notice__body">
      <p className="ct-error-notice__title">{view.title}</p>
      {view.cause && <p className="ct-error-notice__cause">{view.cause}</p>}
      {actions.length > 0 && <div className="ct-error-notice__actions">{actions.map(action =>
        <button key={action.ariaLabel ?? action.label} type="button" aria-label={action.ariaLabel ?? action.label} disabled={action.disabled} onKeyDown={stopRowActivation} onClick={event => { event.stopPropagation(); action.onClick(); }}
          className="ct-error-notice__btn">{action.label}</button>)}</div>}
      {children && <div className="ct-error-notice__extra">{children}</div>}
      {view.raw && <details onClick={event => event.stopPropagation()} onKeyDown={stopRowActivation} className="ct-error-notice__details">
        <summary className="ct-error-notice__summary">
          <ChevronRight size={12} strokeWidth={2} aria-hidden="true" className="ct-error-notice__chevron" />
          <span>Details</span>
        </summary>
        <pre tabIndex={0} className="ct-error-notice__raw">{view.raw}</pre>
        <div className="ct-error-notice__details-foot">
          <button type="button" onClick={() => { void copy(); }} className="ct-error-notice__btn">Copy</button>
          {copyState && <p role="status" className="ct-error-notice__copy-status">{copyState}</p>}
        </div>
      </details>}
    </div>
  </section>;
}

export function InlineErrorNotice(props: Omit<ErrorNoticeProps, "compact">) {
  const { blocking, ...noticeProps } = props;
  return <ErrorNotice {...noticeProps} compact blocking={false} role={props.role ?? (blocking ? "alert" : "status")} />;
}

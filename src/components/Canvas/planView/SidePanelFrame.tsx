import { useEffect, useLayoutEffect, type HTMLAttributes, type ReactNode, type RefObject, type UIEventHandler } from "react";
import { X } from "lucide-react";
import { BackPill } from "../../shared/BackPill";
import type { PresenceState } from "../usePresence";
import { t } from "../../../i18n";

export function SidePanelFrame({
  panelRef,
  state,
  label,
  title,
  actions,
  toolbar,
  children,
  footer,
  onClose,
  contentKey,
  replaced,
  onBack,
  backLabel,
  closeLabel,
  closeTestId,
  bodyClassName,
  onBodyScroll,
  className,
  ...attributes
}: {
  panelRef: RefObject<HTMLElement | null>; state: PresenceState; label: string;
  title: ReactNode; actions?: ReactNode; toolbar?: ReactNode; children: ReactNode; footer?: ReactNode; onClose: () => void;
  contentKey?: string; replaced?: boolean; onBack?: () => void; backLabel?: string; closeLabel?: string;
  closeTestId?: string; bodyClassName?: string; onBodyScroll?: UIEventHandler<HTMLDivElement>;
} & Omit<HTMLAttributes<HTMLElement>, "title">) {
  const closing = state === "closing";
  useLayoutEffect(() => {
    if (!closing) panelRef.current?.focus();
  }, [panelRef, contentKey, closing]);
  // A control that unmounts while focused (Back) leaves focus on BODY; Escape must still dismiss the drawer.
  useEffect(() => {
    if (closing) return;
    const dismissFromBody = (event: KeyboardEvent) => {
      if ((event.code || event.key) !== "Escape" || event.defaultPrevented || document.activeElement !== document.body) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", dismissFromBody);
    return () => document.removeEventListener("keydown", dismissFromBody);
  }, [closing, onClose]);
  const panelClass = className ? `plan-side-panel ${className}` : "plan-side-panel";
  const bodyClass = bodyClassName
    ? `plan-side-panel__body plan-detail-selectable ${bodyClassName}`
    : "plan-side-panel__body plan-detail-selectable";
  return <aside {...attributes} ref={panelRef} data-plan-side-panel="" role="dialog" aria-modal="false" aria-label={label} tabIndex={-1} data-state={state} inert={closing || undefined} className={panelClass} onKeyDown={(event) => {
    if ((event.code || event.key) !== "Escape" || event.defaultPrevented) return;
    event.preventDefault(); event.stopPropagation(); onClose();
  }}>
    <header className="plan-side-panel__header">{title}{actions}
      {onBack ? <BackPill label={backLabel} testId="plan-side-panel-back" onBack={onBack} /> : null}
      <button type="button" data-testid={closeTestId ?? "plan-side-panel-close"} aria-label={closeLabel ?? t("Close {label}", { label })} title="Close (Esc)" className="plan-side-panel__action" onClick={onClose}><X size={15} aria-hidden /></button>
    </header>
    {toolbar}
    <div key={contentKey} data-testid="plan-side-panel-body" data-replaced={replaced ? "" : undefined} className={bodyClass} onScroll={onBodyScroll}>{children}</div>
    {footer}
  </aside>;
}

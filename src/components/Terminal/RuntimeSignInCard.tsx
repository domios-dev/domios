import { useEffect, useRef, type ReactNode } from "react";
import { t } from "../../i18n";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { useRuntimeStatusPopover } from "./useRuntimeStatusPopover";

export function RuntimeSignInCard({ title, description, open, mainAction, copyAction, codeLabel, codeRow, hint, footer,
  alternatives, question, testId }: {
  title: string;
  description: string;
  open: boolean;
  mainAction: ReactNode;
  copyAction?: ReactNode;
  codeLabel: string;
  codeRow: ReactNode;
  hint?: string;
  footer: ReactNode;
  alternatives?: ReactNode;
  question?: ReactNode;
  testId?: string;
}) {
  const { open: otherWays, triggerRef, popoverRef, toggle, close } = useRuntimeStatusPopover();
  const questionRef = useRef<HTMLDivElement>(null);
  const answering = Boolean(question);
  const wasAnswering = useRef(false);
  useEffect(() => {
    if (answering) questionRef.current?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
    else if (wasAnswering.current) triggerRef.current?.focus({ preventScroll: true });
    wasAnswering.current = answering;
  }, [answering, triggerRef]);
  return <section role="group" aria-label={title} className="ct-runtime-sign-in" data-open={open || undefined} data-testid={testId}>
    <div inert={answering || undefined} aria-hidden={answering || undefined}>
      <h3 className="ct-runtime-sign-in__title" title={title}>{title}</h3>
      <p className="ct-runtime-sign-in__description" role="status" aria-live="polite">{description}</p>
      <div className="ct-runtime-sign-in__main" data-copy={Boolean(copyAction) || undefined}>
        {mainAction ?? <button type="button" className="ct-runtime-sign-in__primary" aria-haspopup="dialog" aria-expanded={otherWays}
          onClick={toggle}>{t("Sign in")}</button>}{copyAction}
      </div>
      {open && <div className="ct-runtime-sign-in__code">
        <span className="ct-runtime-sign-in__code-label">{codeLabel}</span>
        {codeRow}
      </div>}
      {alternatives && <button type="button" className="ct-runtime-sign-in__other-trigger" ref={triggerRef}
        aria-haspopup="dialog" aria-expanded={otherWays} onClick={toggle}>{t("Other ways")}</button>}
      <p className="ct-runtime-sign-in__hint">{hint}</p>
      <div className="ct-runtime-sign-in__footer">{footer}</div>
    </div>
    {question && <div ref={questionRef} className="ct-runtime-sign-in__question">{question}</div>}
    <AnchoredPopover open={otherWays} anchor={triggerRef} placement="top-start" margin={12} width={280} onClose={close}>
      <div ref={popoverRef} role="dialog" aria-label={t("Other ways")} tabIndex={-1}
        className="ct-menu ct-runtime-sign-in__alternatives" onClick={event => {
          if (event.target instanceof Element && event.target.closest("button:not(:disabled)")) close();
        }}>{alternatives}</div>
    </AnchoredPopover>
  </section>;
}

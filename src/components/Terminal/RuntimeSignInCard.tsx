import type { ReactNode } from "react";
import { t } from "../../i18n";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { useRuntimeStatusPopover } from "./useRuntimeStatusPopover";

export function RuntimeSignInCard({ title, description, open, mainAction, copyAction, codeLabel, codeRow, hint, footer,
  alternatives, question, status, testId }: {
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
  status?: ReactNode;
  testId?: string;
}) {
  const { open: otherWays, triggerRef, popoverRef, toggle, close } = useRuntimeStatusPopover();
  return <section role="group" aria-label={title} className="ct-runtime-sign-in" data-open={open || undefined} data-testid={testId}>
    <h3 className="ct-runtime-sign-in__title" title={title}>{title}</h3>
    <p className="ct-runtime-sign-in__description" role="status" aria-live="polite">{description}</p>
    <div className="ct-runtime-sign-in__main" data-copy={Boolean(copyAction) || undefined}>
      {mainAction}{copyAction}
    </div>
    <div className="ct-runtime-sign-in__code" hidden={!open}>
      <span className="ct-runtime-sign-in__code-label">{codeLabel}</span>
      {codeRow}
    </div>
    <p className="ct-runtime-sign-in__hint">{hint}</p>
    <div className="ct-runtime-sign-in__footer">
      {footer}
      {alternatives && <button type="button" className="ct-runtime-sign-in__other-trigger" ref={triggerRef}
        aria-haspopup="dialog" aria-expanded={otherWays} onClick={toggle}>{t("Other ways")}</button>}
    </div>
    {status}
    {question && <div className="ct-runtime-sign-in__question">{question}</div>}
    <AnchoredPopover open={otherWays} anchor={triggerRef} placement="top-start" margin={12} width={280} onClose={close}>
      <div ref={popoverRef} role="dialog" aria-label={t("Other ways")} tabIndex={-1}
        className="ct-menu ct-runtime-sign-in__alternatives" onClick={event => {
          if (event.target instanceof Element && event.target.closest("button")) close();
        }}>{alternatives}</div>
    </AnchoredPopover>
  </section>;
}

import type { ReactNode } from "react";
import { Button } from "./Button";
import { BusyState } from "./BusyState";
import { t } from "../../i18n";

/** What a "missing → one-click install" card shows. */
export type RuntimeInstallView =
  | { kind: "needed" }
  | { kind: "installing"; phase: "downloading" | "installing" | "verifying"; outputTabId?: string | null }
  | { kind: "failed"; reason: string; detail?: string | null }
  | { kind: "starting" };

const STEPS = [
  ["downloading", "Download"],
  ["installing", "Install"],
  ["verifying", "Check"],
] as const;

const QUIET = "text-[12.5px] text-[var(--ct-muted-fg)] underline-offset-2 hover:text-[var(--ct-fg)] hover:underline";

/**
 * One calm card for "something this needs is missing": what and why in one sentence, one button that installs it,
 * and the manual route beside it; then the install's steps, a plain-language failure, or "starting". Node.js for the
 * studios and the browser for the Browser surface share it, in the family of the Welcome install and sign-in cards.
 */
export function RuntimeInstallCard({ icon, label, title, why, thing, installSupported, installLabel, manualLabel, onManual,
  readyTitle, startingLabel, view, onInstall, onRecheck, onCancel, onShowOutput, extra, testId = "runtime-install-card" }: {
  icon: ReactNode;
  /** Accessible name of the card. */
  label: string;
  title: string;
  why: string;
  /** What gets installed, e.g. "Node.js" or "the browser". */
  thing: string;
  installSupported: boolean;
  installLabel: string;
  manualLabel: string;
  onManual: () => void;
  readyTitle: string;
  startingLabel: string;
  view: RuntimeInstallView;
  onInstall: () => void;
  onRecheck: () => void;
  /** Stops a running install, when the installer can be cancelled. */
  onCancel?: () => void;
  onShowOutput?: (tabId: string) => void;
  /** An extra quiet action, e.g. "Choose another browser" in Settings. */
  extra?: ReactNode;
  testId?: string;
}) {
  const manual = <button type="button" className={QUIET} onClick={onManual}>{manualLabel}</button>;
  return <section role="group" aria-label={label} data-testid={testId} data-view={view.kind}
    className="mx-auto flex w-full max-w-[26rem] flex-col items-center gap-4 rounded-2xl border border-[var(--ct-border)] bg-[color-mix(in_srgb,var(--ct-surface)_70%,transparent)] px-6 py-7 text-center">
    <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--ct-border)] bg-[var(--ct-bg)] text-[var(--ct-fg)]" aria-hidden="true">{icon}</span>

    {view.kind === "starting" ? <>
      <h3 className="m-0 text-[15px] font-semibold text-[var(--ct-fg)]">{readyTitle}</h3>
      <BusyState inline label={startingLabel} className="text-[13px] text-[var(--ct-muted-fg)]" />
    </> : <>
      <div className="flex flex-col gap-1.5">
        <h3 className={`m-0 text-[15px] font-semibold ${view.kind === "failed" ? "text-[var(--ct-red)]" : "text-[var(--ct-fg)]"}`}>
          {view.kind === "failed" ? t("Could not install {thing}", { thing }) : title}
        </h3>
        <p className="m-0 text-[13px] leading-relaxed text-[var(--ct-muted-fg)] [text-wrap:pretty]">{view.kind === "failed" ? view.reason : why}</p>
      </div>

      {view.kind === "installing" && <div className="flex flex-col items-center gap-2.5">
        <ol aria-label="Install steps" className="m-0 flex list-none gap-4 p-0 text-[13px]">
          {STEPS.map(([step, stepLabel]) => <li key={step} aria-current={view.phase === step ? "step" : undefined}
            className={view.phase === step ? "font-semibold text-[var(--ct-fg)]" : "text-[var(--ct-muted-fg)]"}>{stepLabel}</li>)}
        </ol>
        <BusyState inline label={t("Installing {thing}…", { thing })} className="text-[12.5px] text-[var(--ct-muted-fg)]" />
        {(onCancel || (view.outputTabId && onShowOutput)) && <div className="flex items-center gap-3">
          {view.outputTabId && onShowOutput && <button type="button" className={QUIET} onClick={() => onShowOutput(view.outputTabId!)}>Show output</button>}
          {onCancel && <button type="button" data-testid={`${testId}-cancel`} className={QUIET} onClick={onCancel}>Cancel</button>}
        </div>}
      </div>}

      {view.kind === "needed" && <div className="flex flex-col items-center gap-2.5">
        {installSupported
          ? <Button variant="primary" data-testid={`${testId}-install`} onClick={onInstall}>{installLabel}</Button>
          : <Button variant="primary" data-testid={`${testId}-manual`} onClick={onManual}>{manualLabel}</Button>}
        <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1">
          {installSupported && manual}
          <button type="button" data-testid={`${testId}-recheck`} className={QUIET} onClick={onRecheck}>Check again</button>
          {extra}
        </div>
      </div>}

      {view.kind === "failed" && <div className="flex w-full flex-col items-center gap-2.5">
        <div className="flex items-center gap-3">
          {installSupported && <Button variant="primary" data-testid={`${testId}-retry`} onClick={onInstall}>Retry</Button>}
          {manual}
        </div>
        {view.detail && <details className="w-full text-left text-[12px] text-[var(--ct-muted-fg)]">
          <summary className="cursor-pointer select-none text-center">Details</summary>
          <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap rounded-lg bg-[var(--ct-bg)] p-2.5 font-mono text-[11px] [overflow-wrap:anywhere]">{view.detail}</pre>
        </details>}
      </div>}
    </>}
  </section>;
}

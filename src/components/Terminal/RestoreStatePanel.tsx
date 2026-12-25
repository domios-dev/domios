import { InlineErrorNotice } from "../shared/ErrorNotice";
import type { RestoreStageView } from "../../lib/restoreStageView";
import { BrandState } from "../brand/BrandState";
import { brandStateModel } from "../brand/brandStateModel";
import { Loader } from "../shared/Loader";
import { t } from "../../i18n";

/** A tab or the app restoring: the shared Loader with the restore steps under its caption, or the failure in its place.
 *  Pass `deferred` when opening or reconnecting a chat so a fast load never flashes a loader. */
export function RestoreStatePanel({ view, pulse = false, deferred = false }: {
  view: RestoreStageView;
  pulse?: boolean;
  deferred?: boolean;
}) {
  const currentLabel = view.steps[Math.max(0, view.current)]?.label ?? view.label;
  if (view.phase === "attention") return <section role="status" className="flex h-full flex-col items-center justify-center gap-3 p-6">
    <h2>{view.label}</h2>
    {view.detail && <p>{view.detail}</p>}
  </section>;
  if (view.phase === "failed") {
    return <BrandState model={brandStateModel({ error: { title: view.label, sentence: view.hint ?? t("The session could not be restored.") } })} className="ct-loading-material">
      {view.detail && <InlineErrorNotice error={view.detail} operation={t("restoring this session")} />}
    </BrandState>;
  }
  return (
    <Loader label={view.label} detail={view.phase === "sleeping" ? view.hint ?? undefined : undefined} animate={view.phase !== "sleeping"}
      pulse={pulse} deferred={deferred} surfaceClassName="ct-loading-material">
      {view.phase !== "sleeping" && <div className="ct-loading-progress mx-auto mt-5 w-full max-w-[200px]">
        <div aria-hidden="true" className="restore-progress-labels mb-3 text-xs text-[var(--ct-muted-fg)]">
          {view.steps.map((step, index) => <span key={step.id} data-current={index === Math.max(0, view.current)}>{step.label}</span>)}
        </div>
        <div role="progressbar" aria-label="Restore progress" aria-valuemin={0}
          aria-valuenow={view.phase === "ready" ? view.steps.length : Math.max(0, view.current)}
          aria-valuemax={view.steps.length} aria-valuetext={view.hint ? currentLabel + ". " + view.hint : currentLabel}
          className="flex w-full gap-1">
          {view.steps.map(step => <span key={step.id} aria-hidden="true" data-state={step.state} className="restore-progress-segment"><span /></span>)}
        </div>
        {view.hint && <p className="mt-3 text-xs text-[var(--ct-muted-fg)]">{view.hint}</p>}
      </div>}
    </Loader>
  );
}

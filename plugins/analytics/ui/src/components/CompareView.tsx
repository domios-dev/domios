import { BoardPanel, BoardPanelSection } from "../../../../../src/components/Canvas/missionControl/BoardPanel";
import { DeferredLoader } from "../../../../../packages/chat-ui/src/DeferredLoader";
import type { CompareView as CompareViewState } from "../model/compare";
import { Banner } from "./Banner";
import { CompareCellSummary } from "./CompareCellSummary";

export function CompareView({
  view,
  onRetry,
  classMissing,
}: {
  view: CompareViewState;
  onRetry: () => void;
  classMissing: boolean;
}) {
  const retry = (
    <button type="button" className="mc-board-chip" onClick={onRetry}>
      Try again
    </button>
  );

  if (classMissing) {
    return (
      <Banner testId="analytics-compare-class-needed" tone="warn" title="Choose a task class">
        Same-task-class fairness needs a tag or section so the compare stays fair across tasks.
      </Banner>
    );
  }

  if (view.kind === "loading") {
    return (
      <DeferredLoader state="present" role="status" aria-label="Loading compare" className="analytics-loading">
        <div className="analytics-skeleton" />
        <div className="analytics-skeleton analytics-skeleton-tall" />
      </DeferredLoader>
    );
  }

  if (view.kind === "host_unavailable") {
    return (
      <Banner testId="analytics-compare-host-unavailable" tone="error" title="Compare didn't answer" action={retry}>
        The host couldn't read this machine's compare projection. Figures are hidden rather than shown as zero.
      </Banner>
    );
  }

  if (view.kind === "refused") {
    return (
      <Banner testId="analytics-compare-refused" tone="error" title="This compare was refused" action={retry}>
        {view.message}
      </Banner>
    );
  }

  if (view.kind === "empty") {
    return (
      <BoardPanel testId="analytics-compare-empty" title="No recorded cells">
        <BoardPanelSection>
          <p className="mc-board-note">
            No fair task×cell rows matched these compare filters in this range. Widen the range or keep the default
            all-roles / all-providers filters.
          </p>
        </BoardPanelSection>
      </BoardPanel>
    );
  }

  const taskClass = view.snapshot.task_class;
  const classLabel = taskClass ? ("tag" in taskClass ? taskClass.tag : taskClass.section) : null;

  return (
    <div className="analytics-compare" data-testid="analytics-compare">
      <p className="mc-board-note">
        Fairness <b>{view.snapshot.fairness.replace(/_/g, " ")}</b>
        {classLabel ? ` · class ${classLabel}` : null}. Cell summaries only. Money stays empty under subscription
        billing. Cells with n&lt;3 stay unranked.
      </p>
      <CompareCellSummary summaries={view.snapshot.cell_summaries} />
    </div>
  );
}

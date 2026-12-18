import { BoardPanel, BoardPanelSection } from "../../../../../src/components/Canvas/missionControl/BoardPanel";
import { DeferredLoader } from "../../../../../packages/chat-ui/src/DeferredLoader";
import type { AdviceView as AdviceViewState } from "../model/advice";
import { formatStamp } from "../model/format";
import { focusMainTab } from "../bridge";
import { splitAdviceText } from "../model/adviceSections";
import { Banner } from "./Banner";

const STATUS_LABEL = { running: "Running", success: "Done", failed: "Failed" } as const;

export function AdviceView({
  view,
  starting,
  startError,
  onStart,
  onRetry,
}: {
  view: AdviceViewState;
  starting: boolean;
  startError: string | null;
  onStart: () => void;
  onRetry: () => void;
}) {
  const running = view.kind === "runs" && view.running;
  const runButton = (
    <button
      type="button"
      data-testid="analytics-advice-run"
      className="mc-board-chip"
      disabled={starting || running}
      onClick={onStart}
    >
      {starting || running ? "Advice round running…" : "Get advice"}
    </button>
  );

  return (
    <BoardPanel testId="analytics-advice" title="Model-choice advice" meta={runButton}>
      <BoardPanelSection>
        {startError && (
          <Banner testId="analytics-advice-start-error" tone="error" title="The round didn't start">
            {startError}
          </Banner>
        )}
        {view.kind === "loading" && (
          <DeferredLoader state="present" role="status" aria-label="Loading advice" className="analytics-loading">
            <div className="analytics-skeleton" />
          </DeferredLoader>
        )}
        {view.kind === "host_unavailable" && (
          <Banner
            testId="analytics-advice-unavailable"
            tone="error"
            title="Advice didn't answer"
            action={<button type="button" className="mc-board-chip" onClick={onRetry}>Try again</button>}
          >
            The host couldn't read this plugin's advisor runs.
          </Banner>
        )}
        {view.kind === "refused" && (
          <Banner testId="analytics-advice-refused" tone="warn" title="Advisor is not scheduled">
            {view.message}. Turn on the model-choice review in this plugin's settings.
          </Banner>
        )}
        {view.kind === "empty" && <p className="mc-board-note">No advice round has run yet.</p>}
        {view.kind === "runs" && (
          <ol className="analytics-advice-list" data-testid="analytics-advice-list">
            {view.rows.map((row) => (
              <li key={row.id} className="analytics-advice-run" data-status={row.status}>
                <p className="mc-board-caption">
                  {formatStamp(row.startedAtMs / 1000)} · {STATUS_LABEL[row.status]}
                </p>
                {row.text ? (
                  <AdviceText text={row.text} />
                ) : (
                  <p className="mc-board-note">{row.status === "running" ? "Working on it…" : "No report was left."}</p>
                )}
              </li>
            ))}
          </ol>
        )}
      </BoardPanelSection>
    </BoardPanel>
  );
}

function AdviceText({ text }: { text: string }) {
  const { summary, details } = splitAdviceText(text);
  return (
    <>
      {summary && <div className="analytics-advice-summary" data-testid="analytics-advice-summary">{summary}</div>}
      {summary && (
        <button type="button" data-testid="analytics-advice-discuss" className="mc-board-chip" onClick={() => void focusMainTab()}>
          Discuss with Main
        </button>
      )}
      {details && (
        <details className="analytics-advice-details" data-testid="analytics-advice-details">
          <summary>Details</summary>
          <pre className="analytics-advice-text">{details}</pre>
        </details>
      )}
    </>
  );
}

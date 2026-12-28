import { BusyState } from "../../shared/BusyState";
import type { CSSProperties } from "react";
import { History } from "lucide-react";
import { formatTime } from "../../../lib/formatters";
import type { CronRunInfo } from "../../../lib/types";
import { CronCard, formatRunDuration, missedOccurrence, runOutcomeLabel, runTone, Unavailable } from "./parts";
import { getLocale, t } from "../../../i18n";

let historyTimeLocale: string | null = null;
let historyTimeFormat: Intl.DateTimeFormat | null = null;

function formatHistoryTime(at: number): string {
  const locale = getLocale();
  if (!historyTimeFormat || historyTimeLocale !== locale) {
    historyTimeLocale = locale;
    historyTimeFormat = new Intl.DateTimeFormat(locale, {
      month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    });
  }
  return historyTimeFormat.format(at);
}

function RunTime({ label, at }: { label: string; at: number }) {
  const iso = new Date(at).toISOString();
  return <time className="block" dateTime={iso} title={formatTime(at)}>{label} {formatHistoryTime(at)}</time>;
}

export function CronRunHistory({ runs, allowed, reason, onOpen, runLabel, state = "loaded", onRetry }: { runs: readonly CronRunInfo[]; allowed: boolean; reason?: string; onOpen: (run: CronRunInfo) => void; runLabel?: string; state?: "loading" | "loaded" | "failed"; onRetry?: () => void }) {
  const listed = allowed && runs.length > 0;
  return <CronCard label={t("Run history")} icon={<History size={14} />} bodyless={listed} aside={listed ? <span className="ct-card__meta shrink-0">{t("{count} recent", { count: runs.length })}</span> : undefined}>
    {!allowed ? <Unavailable operation="history" reason={reason} />
      : state === "loading" ? <BusyState label={t("Loading history…")} inline deferred />
      : state === "failed" ? <p className="ct-job-read-error" role="status">{t("Could not load run history.")} {onRetry && <button type="button" onClick={onRetry}>{t("Retry")}</button>}</p>
      : runs.length === 0 ? <p className="ct-job-note">{t("No records yet. Run results will appear here.")}</p>
      : <ol aria-label="Run history" className="ct-rows">{runs.map((run) => {
        const started = formatTime(run.started_at);
        const missed = missedOccurrence(run);
        const summary = run.summary?.trim();
        const preview = summary && summary.length > 160 ? `${summary.slice(0, 160).trimEnd()}…` : summary;
        const summaryIsOutcome = Boolean(runLabel && preview && !missed);
        const outcome = summaryIsOutcome ? preview : runOutcomeLabel(run);
        const late = run.late_by_ms == null ? "" : ` · ${t("Late by {duration}", { duration: formatRunDuration(run.late_by_ms) })}`;
        const label = `${runLabel ? `${runLabel} · ` : ""}${outcome}${late}`;
        const live = run.status === "Running" || run.status === "AwaitingOwnerPrompt";
        const content = <>
          <span className="ct-detail__dot" data-live={live || undefined} style={{ "--ct-detail-tone": runTone(run.status) } as CSSProperties} aria-hidden="true" />
          <span className="ct-run-row__main py-1">
            <span className="block truncate" title={summaryIsOutcome ? summary : undefined}>{label}</span>
            {preview && !summaryIsOutcome && <span className="block truncate text-[var(--ct-muted-fg)]" title={summary}>{preview}</span>}
            <span className="ct-run-row__time block">
              {run.scheduled_occurrence_at != null && <RunTime label={t("Scheduled")} at={run.scheduled_occurrence_at} />}
              {run.fired_at == null
                ? <RunTime label={missed ? t("Recorded") : t("Started")} at={run.started_at} />
                : <>
                    <RunTime label={run.fired_at === run.started_at ? t("Fired and admitted") : t("Fired")} at={run.fired_at} />
                    {run.fired_at !== run.started_at && <RunTime label={t("Admitted")} at={run.started_at} />}
                  </>}
            </span>
          </span>
          <span className="ct-run-row__meta">{!missed && run.finished_at ? formatRunDuration(run.finished_at - run.started_at) : ""}</span>
        </>;
        return <li key={run.run_id} data-run-status={run.status}>
          {run.session_id
            ? <button type="button" className="ct-row ct-run-row" aria-label={t("View transcript: {label} run, {started}", { label, started })} aria-description={summary || undefined} title="View transcript" onClick={() => onOpen(run)}>{content}</button>
            : <div className="ct-row ct-run-row">{content}</div>}
        </li>;
      })}</ol>}
  </CronCard>;
}

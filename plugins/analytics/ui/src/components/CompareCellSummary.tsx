import { t } from "@codeterm/chat-core";
import { BoardPanel, BoardPanelSection } from "../../../../../src/components/Canvas/missionControl/BoardPanel";
import {
  formatCellLabel,
  formatCompareMoney,
  formatQuotaShare,
  formatRankLabel,
  formatStat,
  type CellSummary,
  type QuotaShareMetric,
} from "../model/compare";

function quotaCell(summary: CellSummary): string {
  const share = summary.quota_share;
  if (!share || share.n === 0) return "—";
  return formatStat(share.median);
}

function asQuotaMetric(summary: CellSummary): QuotaShareMetric | null {
  const share = summary.quota_share;
  if (!share || share.n === 0 || !Number.isFinite(share.median)) return null;
  return { state: "value", pct: share.median };
}

export function CompareCellSummary({ summaries }: { summaries: CellSummary[] }) {
  return (
    <BoardPanel testId="analytics-compare-cell-summary" title={t("Cell summaries")} meta={t("median · p75 · n")}>
      <BoardPanelSection>
        {summaries.length === 0 ? (
          <p className="mc-board-note">{t("No cell summaries in this range.")}</p>
        ) : (
          <div className="analytics-compare-table-wrap">
            <table className="mc-board-models-table analytics-compare-table">
              <caption className="analytics-sr">{t("Per-cell median, p75 and sample size")}</caption>
              <thead>
                <tr>
                  <th scope="col">{t("Cell")}</th>
                  <th scope="col" className="mc-board-models-num">
                    n
                  </th>
                  <th scope="col">{t("Rank")}</th>
                  <th scope="col" className="mc-board-models-num">
                    {t("Med rounds")}
                  </th>
                  <th scope="col" className="mc-board-models-num">
                    {t("Med tokens in")}
                  </th>
                  <th scope="col" className="mc-board-models-num">
                    {t("Med tokens out")}
                  </th>
                  <th scope="col" className="mc-board-models-num">
                    {t("Med minutes")}
                  </th>
                  <th scope="col" className="mc-board-models-num">
                    {t("Quota %")}
                  </th>
                  <th scope="col" className="mc-board-models-num">
                    $
                  </th>
                </tr>
              </thead>
              <tbody>
                {summaries.map((summary) => {
                  const label = formatCellLabel(summary.cell);
                  const rankLabel = formatRankLabel(summary);
                  return (
                    <tr
                      key={label}
                      data-testid="analytics-compare-summary-row"
                      data-ranked={summary.ranked && summary.n >= 3 ? "true" : "false"}
                      className="mc-board-models-row"
                    >
                      <th scope="row" className="mc-board-models-name">
                        {label}
                      </th>
                      <td className="mc-board-models-num">{summary.n}</td>
                      <td data-testid="analytics-compare-rank">{rankLabel}</td>
                      <td className="mc-board-models-num">{formatStat(summary.rounds.median)}</td>
                      <td className="mc-board-models-num">{formatStat(summary.tokens_in.median)}</td>
                      <td className="mc-board-models-num">{formatStat(summary.tokens_out.median)}</td>
                      <td className="mc-board-models-num">{formatStat(summary.minutes.median)}</td>
                      <td className="mc-board-models-num" title={quotaCell(summary)}>
                        {formatQuotaShare(asQuotaMetric(summary))}
                      </td>
                      <td className="mc-board-models-num" data-testid="analytics-compare-money">
                        {formatCompareMoney(summary.money)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </BoardPanelSection>
    </BoardPanel>
  );
}

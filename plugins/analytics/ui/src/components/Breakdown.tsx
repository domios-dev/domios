import { Fragment, useEffect, useId, useState, type ReactNode } from "react";
import type { AnalyticsGroupBy, AnalyticsSnapshot } from "@codeterm/plugin-sdk";
import { msg, t } from "@codeterm/chat-core";
import { AnimatedNumber } from "../../../../../src/components/Canvas/missionControl/AnimatedNumber";
import { BoardPanel, BoardPanelSection, Facts, ShowAll } from "../../../../../src/components/Canvas/missionControl/BoardPanel";
import { spendChartToneAttr, type SpendChartTone } from "../../../../../src/components/Canvas/missionControl/spendChart";
import { Segmented } from "../../../../../src/components/shared/Segmented";
import {
  breakdown,
  breakdownCellTitle,
  BREAKDOWN_COLUMN_HELP,
  BREAKDOWN_PREVIEW,
  DEFAULT_BREAKDOWN_SORT,
  accuracyPct,
  formatAccuracy,
  formatPerTask,
  modeMetricValues,
  formatQuotaPerTask,
  formatTaskTime,
  formatVolume,
  TABLE_MODE_OPTIONS,
  timeHeading,
  toggleBreakdownSort,
  valueLabelAriaLabel,
  type BreakdownColumnKey,
  type BreakdownRow,
  type BreakdownSort,
  type BreakdownSortKey,
  type BreakdownTableMode,
} from "../model/breakdown";
import type { CohortLabel } from "../../../src/cohort/cohort";
import { formatCount } from "../model/format";
import { GROUP_BY_OPTIONS } from "../model/query";
import { cohortLabelText, explanationFacts, valueSliceNote } from "../model/value";

const HEADINGS: Record<AnalyticsGroupBy, string> = {
  provider_model: msg("Model"),
  role: msg("Role"),
  workspace: msg("Workspace"),
  team: msg("Team"),
  plan: msg("Plan"),
  task_kind: msg("Task kind"),
};

const UNNAMED_NOTE: Record<AnalyticsGroupBy, string> = {
  provider_model: msg("{unnamed} of {total} turns didn't report a model; they keep their own row and are never assigned elsewhere."),
  role: msg("{unnamed} of {total} turns have no role; they keep their own row and are never assigned elsewhere."),
  workspace: msg("{unnamed} of {total} turns were recorded without a workspace; they keep their own row and are never assigned elsewhere."),
  team: msg("{unnamed} of {total} turns belong to no team; they keep their own row and are never assigned elsewhere."),
  plan: msg("{unnamed} of {total} turns ran outside any plan; they keep their own row and are never assigned elsewhere."),
  task_kind: msg("{unnamed} of {total} turns carry no task kind; they keep their own row and are never assigned elsewhere."),
};

/**
 * Depths always visible without a click.
 * model tab: provider → model; Role/Workspace/Team/Plan: primary only.
 */
function autoRevealDepth(groupBy: AnalyticsGroupBy): number {
  return groupBy === "provider_model" ? 1 : 0;
}

/** Same columns for every group-by. Volume columns come from the selected tree; accuracy is always a %. */
function rowFigures(
  row: BreakdownRow,
  mode: BreakdownTableMode,
): {
  n: string;
  rounds: string;
  tokensIn: string;
  tokensOut: string;
  quota: string;
  accuracy: string;
  time: string;
  valueLabel: CohortLabel | null;
} {
  const metrics = row.taskMetrics;
  const tokensIn = row.totals.new_input + row.totals.read_from_cache;
  const tokensOut = row.totals.generated;
  if (metrics) {
    const shown = modeMetricValues(metrics, mode);
    return {
      n: formatCount(metrics.tasks),
      rounds: formatPerTask(shown.rounds),
      tokensIn: formatVolume(tokensIn, mode),
      tokensOut: formatVolume(tokensOut, mode),
      quota: formatQuotaPerTask(shown.quota, metrics.quota_coverage),
      accuracy: formatAccuracy(accuracyPct(metrics)),
      time: formatTaskTime(shown.minutes),
      valueLabel: row.valueLabel,
    };
  }
  return {
    n: formatVolume(row.totals.turns, mode),
    rounds: "—",
    tokensIn: formatVolume(tokensIn, mode),
    tokensOut: formatVolume(tokensOut, mode),
    quota: "—",
    accuracy: "—",
    time: "—",
    valueLabel: null,
  };
}

function ValueChip({ label, title }: { label: CohortLabel | null; title?: string }) {
  if (!label) return <span title={title}>—</span>;
  return (
    <span
      className="analytics-value-chip"
      data-testid="analytics-value-chip"
      data-value-label={label}
      title={title}
      aria-label={valueLabelAriaLabel(label)}
    >
      {cohortLabelText(label)}
    </span>
  );
}

function FigureCell({
  column,
  row,
  mode,
  display,
  children,
}: {
  column: BreakdownColumnKey;
  row: BreakdownRow;
  mode: BreakdownTableMode;
  display: string;
  children?: ReactNode;
}) {
  return (
    <td className="mc-board-models-num" title={breakdownCellTitle(column, row, mode, display)}>
      {children ?? display}
    </td>
  );
}

function metricsFacts(row: BreakdownRow, mode: BreakdownTableMode, whyButton: ReactNode): Array<{ key: string; node: ReactNode }> {
  const figures = rowFigures(row, mode);
  const metrics = row.taskMetrics;
  const nNode = metrics
    ? (metrics.tasks < 3
      ? t("Tasks {count} · unranked", { count: figures.n })
      : t("Tasks {count}", { count: figures.n }))
    : t("Turns {count}", { count: figures.n });
  return [
    { key: "n", node: nNode },
    { key: "rounds", node: t("Rounds {count}", { count: figures.rounds }) },
    { key: "tin", node: t("Tokens in {count}", { count: figures.tokensIn }) },
    { key: "tout", node: t("Tokens out {count}", { count: figures.tokensOut }) },
    { key: "quota", node: t("Quota {value}", { value: figures.quota }) },
    {
      key: "time",
      node: figures.time !== "—"
        ? t("{heading} {value} m", { heading: timeHeading(mode), value: figures.time })
        : `${timeHeading(mode)} ${figures.time}`,
    },
    { key: "accuracy", node: t("Accuracy {value}", { value: figures.accuracy }) },
    {
      key: "value",
      node: (
        <>
          {t("Value", undefined, "verdict")}{" "}
          <ValueChip label={figures.valueLabel} title={breakdownCellTitle("value", row, mode, "")} /> {whyButton}
        </>
      ),
    },
  ];
}

function SortHeader({
  sortKey,
  sort,
  onSort,
  title,
  children,
  className,
}: {
  sortKey: BreakdownSortKey;
  sort: BreakdownSort;
  onSort: (key: BreakdownSortKey) => void;
  title?: string;
  children: ReactNode;
  className: string;
}) {
  const active = sort.key === sortKey;
  const ariaSort = active ? (sort.dir === "asc" ? "ascending" : "descending") : "none";
  return (
    <th
      scope="col"
      className={`${className} analytics-sort-th`}
      title={title}
      aria-sort={ariaSort}
      data-sort-key={sortKey}
      data-sort-active={active ? "true" : "false"}
      data-sort-dir={active ? sort.dir : undefined}
    >
      <button
        type="button"
        className="analytics-sort-btn"
        onClick={() => onSort(sortKey)}
        aria-label={active
          ? (sort.dir === "asc"
            ? t("Sort by {column}, ascending", { column: typeof children === "string" ? children : sortKey })
            : t("Sort by {column}, descending", { column: typeof children === "string" ? children : sortKey }))
          : t("Sort by {column}", { column: typeof children === "string" ? children : sortKey })}
      >
        {children}
        {active && <span className="analytics-sort-marker" aria-hidden="true">{sort.dir === "asc" ? "↑" : "↓"}</span>}
      </button>
    </th>
  );
}

export function Breakdown({
  snapshot,
  tones,
  groupBy,
  onGroupBy,
  narrow,
  roles,
}: {
  roles: readonly (string | null)[];
  snapshot: AnalyticsSnapshot;
  tones: ReadonlyMap<string, SpendChartTone>;
  groupBy: AnalyticsGroupBy;
  onGroupBy: (groupBy: AnalyticsGroupBy) => void;
  narrow: boolean;
}) {
  const [tableMode, setTableMode] = useState<BreakdownTableMode>("totals");
  const [sort, setSort] = useState<BreakdownSort>(DEFAULT_BREAKDOWN_SORT);
  const hasNormalized = (snapshot.tokens.normalized_groups?.length ?? 0) > 0;
  const mode = hasNormalized ? tableMode : "totals";
  const { rows, totalTurns, unnamedTurns } = breakdown(snapshot, tones, mode, sort, roles);
  const [showAll, setShowAll] = useState(false);
  /** Narrow More/Less for figure details — separate from tree expand. */
  const [detailOpen, setDetailOpen] = useState<string[]>([]);
  /** Rows whose next child level is revealed (starts empty = collapsed). */
  const [treeOpen, setTreeOpen] = useState<string[]>([]);
  /** Rows whose verdict explanation is open. */
  const [whyOpen, setWhyOpen] = useState<string[]>([]);
  const tableId = useId();
  const visible = showAll ? rows : rows.slice(0, BREAKDOWN_PREVIEW);
  const heading = t(HEADINGS[groupBy]);
  const revealThrough = autoRevealDepth(groupBy);
  const groupByOptions = GROUP_BY_OPTIONS.map((opt) => ({ ...opt, label: t(opt.label) }));
  const tableModeOptions = TABLE_MODE_OPTIONS.map((opt) => ({ ...opt, label: t(opt.label) }));

  useEffect(() => {
    setTreeOpen([]);
    setDetailOpen([]);
    setWhyOpen([]);
  }, [groupBy]);

  const onSort = (key: BreakdownSortKey) => setSort((current) => toggleBreakdownSort(current, key));

  const toggleTree = (id: string) =>
    setTreeOpen((ids) => (ids.includes(id) ? ids.filter((entry) => entry !== id) : [...ids, id]));

  const renderRow = (row: BreakdownRow, depth: number, index: string): ReactNode => {
    const figuresOpen = detailOpen.includes(row.id);
    const detailId = `${tableId}-detail-${index}`;
    const metrics = row.taskMetrics;
    const figures = rowFigures(row, mode);
    const nValue = metrics ? metrics.tasks : row.totals.turns;
    const hasChildren = row.children.length > 0;
    const childrenAutoVisible = depth < revealThrough;
    const whyIsOpen = whyOpen.includes(row.id) && row.valueExplanation !== null;
    const whyId = `${tableId}-why-${index}`;
    const toggleWhy = () => setWhyOpen((ids) => (ids.includes(row.id) ? ids.filter((id) => id !== row.id) : [...ids, row.id]));
    const whyButton = row.valueExplanation ? (
      <button
        type="button"
        className="mc-board-more analytics-why-toggle"
        data-testid="analytics-why-toggle"
        aria-expanded={whyIsOpen}
        aria-controls={whyIsOpen ? whyId : undefined}
        aria-label={whyIsOpen
          ? t("Hide why {row} is {label}", { row: row.label, label: row.valueLabel ? cohortLabelText(row.valueLabel) : "" })
          : t("Show why {row} is {label}", { row: row.label, label: row.valueLabel ? cohortLabelText(row.valueLabel) : "" })}
        onClick={toggleWhy}
      >
        {whyIsOpen ? t("Hide why") : t("Why?")}
      </button>
    ) : null;
    const treeExpanded = childrenAutoVisible || treeOpen.includes(row.id);
    const showTreeToggle = hasChildren && !childrenAutoVisible;
    return (
      <Fragment key={row.id}>
        <tr
          data-testid="analytics-breakdown-row"
          data-depth={depth}
          data-tree-open={hasChildren ? (treeExpanded ? "true" : "false") : undefined}
          data-unassigned={row.unnamed ? "true" : "false"}
          data-ranked={metrics ? (metrics.ranked ? "true" : "false") : undefined}
          className="mc-board-models-row"
        >
          <th scope="row" className="mc-board-models-name">
            {showTreeToggle && (
              <button
                type="button"
                className="analytics-tree-toggle"
                data-testid="analytics-tree-toggle"
                aria-expanded={treeExpanded}
                aria-label={treeExpanded ? t("Collapse {label}", { label: row.label }) : t("Expand {label}", { label: row.label })}
                onClick={() => toggleTree(row.id)}
              >
                {treeExpanded ? "▾" : "▸"}
              </button>
            )}
            {row.tone !== null && <span aria-hidden="true" className="mc-board-swatch" data-tone={spendChartToneAttr(row.tone)} />}
            <span className={depth > 0 ? "analytics-child-name" : undefined}>{row.label}</span>
            {narrow && (
              <button
                type="button"
                className="mc-board-more analytics-row-toggle"
                aria-expanded={figuresOpen}
                aria-controls={figuresOpen ? detailId : undefined}
                aria-label={figuresOpen ? t("Hide figures for {label}", { label: row.label }) : t("Show figures for {label}", { label: row.label })}
                onClick={() =>
                  setDetailOpen((ids) =>
                    figuresOpen ? ids.filter((id) => id !== row.id) : [...ids, row.id],
                  )
                }
              >
                {figuresOpen ? t("Less") : t("More")}
              </button>
            )}
          </th>
          {!narrow && (
            <>
              <FigureCell column="n" row={row} mode={mode} display={figures.n} />
              <FigureCell column="rounds" row={row} mode={mode} display={figures.rounds} />
              <FigureCell column="tokensIn" row={row} mode={mode} display={figures.tokensIn} />
              <FigureCell column="tokensOut" row={row} mode={mode} display={figures.tokensOut} />
              <FigureCell column="quota" row={row} mode={mode} display={figures.quota} />
              <FigureCell column="time" row={row} mode={mode} display={figures.time} />
              <FigureCell column="accuracy" row={row} mode={mode} display={figures.accuracy} />
              <FigureCell column="value" row={row} mode={mode} display="">
                <ValueChip label={figures.valueLabel} title={breakdownCellTitle("value", row, mode, "")} /> {whyButton}
              </FigureCell>
            </>
          )}
          {narrow && (
            <td
              className="mc-board-models-num"
              title={breakdownCellTitle("n", row, mode, figures.n)}
            >
              {nValue > 0 ? <AnimatedNumber value={nValue} format={formatCount} /> : "—"}
            </td>
          )}
        </tr>
        {narrow && figuresOpen && (
          <tr id={detailId} className="analytics-breakdown-detail">
            <td colSpan={2}>
              <Facts items={metricsFacts(row, mode, whyButton)} />
            </td>
          </tr>
        )}
        {whyIsOpen && row.valueExplanation && (
          <tr id={whyId} className="analytics-breakdown-detail analytics-why" data-testid="analytics-why">
            <td colSpan={narrow ? 2 : 9}>
              <dl className="analytics-why-list">
                {explanationFacts(row.valueExplanation).map((fact) => (
                  <Fragment key={fact.key}>
                    <dt>{fact.label}</dt>
                    {fact.lines.map((line, i) => (
                      <dd key={i}>{line}</dd>
                    ))}
                  </Fragment>
                ))}
              </dl>
            </td>
          </tr>
        )}
        {treeExpanded &&
          row.children.map((child, childIndex) => renderRow(child, depth + 1, `${index}-${childIndex}`))}
      </Fragment>
    );
  };

  return (
    <BoardPanel testId="analytics-breakdown" title={t("Breakdown")}>
      <BoardPanelSection>
        <div className="analytics-breakdown-toolbar" data-testid="analytics-breakdown-toolbar">
          <Segmented
            value={groupBy}
            options={groupByOptions}
            onChange={onGroupBy}
            aria-label={t("Group by")}
            data-testid="analytics-group-by"
            className="analytics-seg analytics-group-by"
            height={narrow ? 36 : 24}
          />
          {hasNormalized && (
            <Segmented
              value={mode}
              options={tableModeOptions}
              onChange={setTableMode}
              aria-label={t("Table mode")}
              data-testid="analytics-table-mode"
              className="analytics-seg analytics-table-mode"
              height={narrow ? 36 : 24}
            />
          )}
        </div>
        {rows.length === 0 ? (
          <p data-testid="analytics-breakdown-empty" className="mc-board-note">
            {t("No turns recorded in this range.")}
          </p>
        ) : (
          <table
            id={tableId}
            className="mc-board-models-table analytics-breakdown"
            data-sort-key={sort.key}
            data-sort-dir={sort.dir}
          >
            <caption className="analytics-sr">{t("Breakdown by {heading}", { heading: heading.toLowerCase() })}</caption>
            <thead>
              <tr>
                <SortHeader
                  sortKey="name"
                  sort={sort}
                  onSort={onSort}
                  className="mc-board-models-name"
                >
                  {heading}
                </SortHeader>
                {narrow ? (
                  <SortHeader
                    sortKey="n"
                    sort={sort}
                    onSort={onSort}
                    title={t(BREAKDOWN_COLUMN_HELP.n)}
                    className="mc-board-models-num"
                  >
                    n
                  </SortHeader>
                ) : (
                  <>
                    <SortHeader
                      sortKey="n"
                      sort={sort}
                      onSort={onSort}
                      title={t(BREAKDOWN_COLUMN_HELP.n)}
                      className="mc-board-models-num"
                    >
                      n
                    </SortHeader>
                    <SortHeader
                      sortKey="rounds"
                      sort={sort}
                      onSort={onSort}
                      title={t(BREAKDOWN_COLUMN_HELP.rounds)}
                      className="mc-board-models-num"
                    >
                      {t("Rounds")}
                    </SortHeader>
                    <SortHeader
                      sortKey="tokensIn"
                      sort={sort}
                      onSort={onSort}
                      title={t(BREAKDOWN_COLUMN_HELP.tokensIn)}
                      className="mc-board-models-num"
                    >
                      {t("Tokens in")}
                    </SortHeader>
                    <SortHeader
                      sortKey="tokensOut"
                      sort={sort}
                      onSort={onSort}
                      title={t(BREAKDOWN_COLUMN_HELP.tokensOut)}
                      className="mc-board-models-num"
                    >
                      {t("Tokens out")}
                    </SortHeader>
                    <SortHeader
                      sortKey="quota"
                      sort={sort}
                      onSort={onSort}
                      title={t(BREAKDOWN_COLUMN_HELP.quota)}
                      className="mc-board-models-num"
                    >
                      {t("Quota")}
                    </SortHeader>
                    <SortHeader
                      sortKey="time"
                      sort={sort}
                      onSort={onSort}
                      title={t(BREAKDOWN_COLUMN_HELP.time)}
                      className="mc-board-models-num"
                    >
                      {timeHeading(mode)}
                    </SortHeader>
                    <SortHeader
                      sortKey="accuracy"
                      sort={sort}
                      onSort={onSort}
                      title={t(BREAKDOWN_COLUMN_HELP.accuracy)}
                      className="mc-board-models-num"
                    >
                      {t("Accuracy")}
                    </SortHeader>
                    <SortHeader
                      sortKey="value"
                      sort={sort}
                      onSort={onSort}
                      title={t(BREAKDOWN_COLUMN_HELP.value)}
                      className="mc-board-models-num"
                    >
                      {t("Value", undefined, "verdict")}
                    </SortHeader>
                  </>
                )}
              </tr>
            </thead>
            <tbody>{visible.map((parent, index) => renderRow(parent, 0, String(index)))}</tbody>
          </table>
        )}
        <ShowAll
          total={rows.length}
          limit={BREAKDOWN_PREVIEW}
          open={showAll}
          controls={tableId}
          testId="analytics-breakdown-more"
          onToggle={() => setShowAll((value) => !value)}
        />
        <p className="mc-board-caption">
          {unnamedTurns > 0 && `${t(UNNAMED_NOTE[groupBy], { unnamed: formatCount(unnamedTurns), total: formatCount(totalTurns) })} `}
          {t("Columns stay the same for every group-by. Totals keeps volume sums; Per task divides each volume by that row's task count. n is tasks when task-linked, otherwise turns. Accuracy is the first-pass rate (100% when empty).")} {valueSliceNote(roles)} {t("Click a column header to sort siblings. Header hover explains the column; row hover says why that cell is labelled. No money column under subscription.")}
        </p>
      </BoardPanelSection>
    </BoardPanel>
  );
}

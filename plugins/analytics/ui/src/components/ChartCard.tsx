import { useMemo, useState } from "react";
import type { AnalyticsSnapshot } from "@codeterm/plugin-sdk";
import { t } from "@codeterm/chat-core";
import { BoardPanel, BoardPanelSection, Facts } from "../../../../../src/components/Canvas/missionControl/BoardPanel";
import { SpendChart } from "../../../../../src/components/Canvas/missionControl/BoardSpendChart";
import type { SpendChartTone } from "../../../../../src/components/Canvas/missionControl/spendChart";
import { Segmented } from "../../../../../src/components/shared/Segmented";
import { bucketReading, chartData, MEASURE_OPTIONS, measureLabel, type Measure } from "../model/chart";
import { formatCompact, formatCount } from "../model/format";

export function ChartCard({
  snapshot,
  tones,
  labels,
  measure,
  onMeasure,
  nowMs,
  narrow,
}: {
  snapshot: AnalyticsSnapshot;
  tones: ReadonlyMap<string, SpendChartTone>;
  labels: ReadonlyMap<string, string>;
  measure: Measure;
  onMeasure: (measure: Measure) => void;
  nowMs: number;
  narrow: boolean;
}) {
  const [selected, setSelected] = useState<number | null>(null);
  const compact = narrow || snapshot.tokens.series.length > 10;
  const data = useMemo(
    () => chartData(snapshot, measure, tones, labels, nowMs, compact),
    [snapshot, measure, tones, labels, nowMs, compact],
  );
  const unit = snapshot.bucket === "week" ? "week" : "day";
  const format = measure === "turns" ? formatCount : formatCompact;
  const reading = selected === null ? null : bucketReading(data, snapshot, selected, measure);
  const measureOptions = MEASURE_OPTIONS.map((opt) => ({ ...opt, label: t(opt.label) }));
  const chartTitle = unit === "week"
    ? t("{measure} by week", { measure: measureLabel(measure) })
    : t("{measure} by day", { measure: measureLabel(measure) });

  return (
    <BoardPanel
      testId="analytics-chart"
      title={chartTitle}
      className="analytics-chart-panel"
      meta={
        <Segmented
          value={measure}
          options={measureOptions}
          onChange={onMeasure}
          aria-label={t("Measure")}
          data-testid="analytics-measure"
          className="analytics-seg"
          height={narrow ? 36 : 24}
        />
      }
    >
      <BoardPanelSection>
        <SpendChart
          data={data}
          label={measureLabel(measure)}
          unit={unit}
          format={format}
          selectedStart={selected}
          onSelectDay={(start) => setSelected((current) => (current === start ? null : start))}
        />
        <div data-testid="analytics-chart-reading" aria-live="polite" className="analytics-readout">
          {!reading ? (
            <p className="mc-board-caption">{t("Select a bar for its figures.")}</p>
          ) : reading.value === null ? (
            <p className="mc-board-caption">{t("{label}: not recorded, no figure exists.", { label: reading.label })}</p>
          ) : (
            <Facts
              items={[
                { key: "label", node: <b>{reading.label}</b> },
                { key: "value", node: `${measureLabel(measure)} ${format(reading.value)}` },
                ...reading.segments.map((segment) => ({ key: segment.key, node: `${segment.label} ${format(segment.value)}` })),
                ...(measure === "turns" || reading.turns === null ? [] : [{ key: "turns", node: t("Turns {count}", { count: formatCount(reading.turns) }) }]),
              ]}
            />
          )}
        </div>
      </BoardPanelSection>
    </BoardPanel>
  );
}

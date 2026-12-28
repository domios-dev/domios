import { useChartWidth } from "./useChartWidth";
import { getLocale, t } from "../../i18n";
import { useState } from "react";
import { cumByBucket, findOverspendIndex, type Bucket, type CycleRange } from "./cycle";
import { BarTooltip, type BarHover } from "./BarTooltip";

export type Range = CycleRange;

const CHART_H = 198;
const PAD_TOP = 8;
const PAD_BOTTOM = 28;
const PAD_LEFT = 28;
const PAD_RIGHT = 8;

interface UsageChartProps {
  title: string;
  color: string;
  buckets: Bucket[];
  showProjection: boolean;
  usedPct?: number | null;
  rangeLabel: string;
  resetsAt?: number | null;
  showResetLabel?: boolean;
}

export function UsageChart({ title, color, buckets, showProjection, usedPct, rangeLabel, resetsAt, showResetLabel = true }: UsageChartProps) {
  const [hover, setHover] = useState<BarHover | null>(null);
  const max = Math.max(20, ...buckets.map((bucket) => Math.max(bucket.pct ?? 0, bucket.target ?? 0)));
  const magnitude = 10 ** Math.floor(Math.log10(max / 4));
  const step = ([1, 2, 2.5, 5, 10].find((factor) => factor * magnitude * 4 >= max) ?? 10) * magnitude;
  const tickCount = Math.ceil(max / step);
  const niceMax = tickCount * step;
  const overspendIdx = showProjection ? findOverspendIndex(buckets, usedPct) : -1;
  const cum = cumByBucket(buckets, usedPct);
  const { ref, width: chartW } = useChartWidth();
  const innerW = chartW - PAD_LEFT - PAD_RIGHT;
  const innerH = CHART_H - PAD_TOP - PAD_BOTTOM;
  const slot = buckets.length > 0 ? innerW / buckets.length : 0;
  const monthLabelStep = Math.max(1, Math.ceil(44 / Math.max(1, slot)));
  const barW = Math.max(6, Math.min(44, slot * 0.55));
  const ticks = Array.from({ length: tickCount + 1 }, (_, index) => index * step);

  return (
    <div ref={ref} className="ct-usage-chart-wrap">
      <div className="ct-usage-chart-head">
        <span className="ct-usage-chart-title">
          {title}
        </span>
        {showProjection ? <div className="ct-history-legend"><span><i style={{ background: color }} />{t("Actual")}</span><span><i style={{ borderColor: color }} />{t("Plan / forecast")}</span></div> : <span className="ct-usage-chart-meta">{rangeLabel}</span>}
      </div>
      <svg className="ct-usage-chart-svg" viewBox={`0 0 ${chartW} ${CHART_H}`} preserveAspectRatio="none">
        <g stroke="var(--ct-border-subtle)" strokeWidth={1}>
          {ticks.map((t, i) => {
            const y = PAD_TOP + innerH - (t / niceMax) * innerH;
            return <line key={i} x1={PAD_LEFT} y1={y} x2={chartW - PAD_RIGHT} y2={y} opacity={i === 0 ? 1 : 0.4} />;
          })}
        </g>
        <g fontFamily="var(--ct-font-ui)" fontSize={12} fill="var(--ct-muted)">
          {ticks.map((t, i) => {
            const y = PAD_TOP + innerH - (t / niceMax) * innerH;
            return (
              <text key={i} x={PAD_LEFT - 4} y={y + 3} textAnchor="end">
                {Math.round(t)}
              </text>
            );
          })}
        </g>

        {buckets.map((b, i) => {
          const cx = PAD_LEFT + slot * i + slot / 2;
          const px = cx - barW / 2;
          const actual = b.pct == null ? 0 : Math.min(b.pct, niceMax);
          const target = b.target == null ? 0 : Math.min(b.target, niceMax);
          const actualH = (actual / niceMax) * innerH;
          const targetH = (target / niceMax) * innerH;
          const actualY = PAD_TOP + innerH - actualH;
          const targetY = PAD_TOP + innerH - targetH;
          const isFutureOnly = b.projected && showProjection && !b.current;
          const showTarget = showProjection && b.target != null && (b.current || isFutureOnly);
          const dim = b.isFuture && !showProjection;
          const labelVal = isFutureOnly ? null : b.pct;
          const onEnter = () => {
            setHover({
              bucket: b,
              x: (cx / chartW) * 100,
              y: 0,
              cumEnd: cum[i],
              isOverspendStart: i === overspendIdx,
              isAfterOverspend: overspendIdx >= 0 && i > overspendIdx,
            });
          };
          const onLeave = () => setHover(null);
          return (
            <g
              key={i}
              tabIndex={0}
              role="img"
              aria-label={new Date(b.start).toLocaleDateString(getLocale(), { dateStyle: "full" })}
              onFocus={onEnter}
              onBlur={onLeave}
              className="ct-history-day"
              opacity={dim ? 0.25 : 1}
              onMouseEnter={onEnter}
              onMouseLeave={onLeave}
              style={{ cursor: "default" }}
            >
              <rect
                x={px - slot * 0.2}
                y={PAD_TOP}
                width={barW + slot * 0.4}
                height={innerH}
                fill="transparent"
                pointerEvents="all"
              />
              {/* Filled actual bar (past days + today's in-progress fill) */}
              {!isFutureOnly && b.pct != null && (
                <rect
                  x={px}
                  y={actualY}
                  width={barW}
                  height={Math.max(0, actualH)}
                  rx={2}
                  fill={color}
                />
              )}
              {/* Dashed outline = planned daily budget */}
              {(() => {
                const inOver = overspendIdx >= 0 && i >= overspendIdx;
                return showTarget && (
                  <rect
                    x={px}
                    y={targetY}
                    width={barW}
                    height={Math.max(0, targetH)}
                    rx={2}
                    fill="transparent"
                    stroke={inOver ? "var(--u-danger)" : color}
                    strokeWidth={inOver ? 1.6 : 1.2}
                    strokeDasharray="3 3"
                    opacity={b.current ? 0.7 : 1}
                  />
                );
              })()}
              {(b.end - b.start <= 27 * 86_400_000 || i % monthLabelStep === 0) && <text
                x={cx}
                y={CHART_H - 14}
                textAnchor="middle"
                fontFamily="var(--ct-font-ui)"
                fontSize={12}
                fill={b.current ? "var(--ct-fg)" : "var(--ct-muted)"}
                fontWeight={b.current ? 600 : 400}
                className="ct-history-day-label"
              >
                {b.current ? t("Today") : b.label.startsWith("W") && /^W\d+$/.test(b.label) ? t("Week {number}", { number: b.label.slice(1) }) : new Date(b.start).toLocaleDateString(getLocale(), b.end - b.start > 27 * 86_400_000 ? { month: "short" } : { weekday: "short", ...(slot < 52 ? {} : { day: "numeric" as const }) }).replace(/\.$/, "")}
              </text>}
              {labelVal != null && labelVal >= 0.5 && (
                <text
                  x={cx}
                  y={actualY - 3}
                  textAnchor="middle"
                  fontFamily="var(--ct-font-ui)"
                  fontSize={12}
                  fill={color}
                  fontWeight={500}
                >
                  {Math.round(labelVal)}
                </text>
              )}
              {isFutureOnly && b.target != null && b.target >= 0.5 && (
                <text
                  x={cx}
                  y={targetY - 3}
                  textAnchor="middle"
                  fontFamily="var(--ct-font-ui)"
                  fontSize={12}
                  fill="var(--ct-muted)"
                  fontWeight={500}
                >
                  {Math.round(b.target)}
                </text>
              )}
            </g>
          );
        })}

        {resetsAt && (
          <g>
            <line
              x1={chartW - PAD_RIGHT}
              y1={PAD_TOP}
              x2={chartW - PAD_RIGHT}
              y2={PAD_TOP + innerH}
              stroke="var(--u-warn)"
              strokeWidth={1}
              strokeDasharray="2 3"
              opacity={0.6}
            />
            {showResetLabel && <text
              x={chartW - PAD_RIGHT - 4}
              y={PAD_TOP + 13}
              textAnchor="end"
              fontFamily="var(--ct-font-ui)"
              fontSize={12}
              fill="var(--u-warn)"
              opacity={0.85}
            >
              {t("Resets {time}", { time: formatResetMoment(resetsAt) })}
            </text>}
          </g>
        )}
      </svg>
      {hover && <BarTooltip hover={hover} showProjection={showProjection} insideChart />}
    </div>
  );
}

function formatResetMoment(ms: number): string {
  const d = new Date(ms);
  const date = d.toLocaleDateString(getLocale(), { month: "short", day: "numeric" });
  const time = d.toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit", hour12: false });
  return `${date} ${time}`;
}

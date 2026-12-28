import { useChartWidth } from "./useChartWidth";
import { getLocale, t } from "../../i18n";
import { useState } from "react";
import { cumByBucket, findOverspendIndex, type Bucket, type CycleRange } from "./cycle";
import { BarTooltip, type BarHover } from "./BarTooltip";

export type Range = CycleRange;

const CHART_H = 160;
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
}

export function UsageChart({ title, color, buckets, showProjection, usedPct, rangeLabel, resetsAt }: UsageChartProps) {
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
  const barW = Math.max(6, slot * 0.55);
  const ticks = Array.from({ length: tickCount + 1 }, (_, index) => index * step);

  return (
    <div ref={ref} className="ct-usage-chart-wrap">
      <div className="ct-usage-chart-head">
        <span className="ct-usage-chart-title">
          <span className="swatch" style={{ background: color }} />
          {title}
        </span>
        <span className="ct-usage-chart-meta">{rangeLabel}</span>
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
                    strokeDasharray="3 2"
                    opacity={b.current ? 0.7 : 1}
                  />
                );
              })()}
              {overspendIdx >= 0 && i >= overspendIdx && (
                <rect
                  x={px - 1}
                  y={PAD_TOP - 2}
                  width={barW + 2}
                  height={innerH + 4}
                  rx={3}
                  fill="var(--u-danger)"
                  opacity={i === overspendIdx ? 0.1 : 0.05}
                />
              )}
              {i === overspendIdx && (
                <g>
                  <line
                    x1={cx}
                    y1={PAD_TOP}
                    x2={cx}
                    y2={PAD_TOP + innerH}
                    stroke="var(--u-danger)"
                    strokeWidth={1}
                    strokeDasharray="2 2"
                    opacity={0.5}
                  />
                  <rect
                    x={cx - 46}
                    y={PAD_TOP + 1}
                    width={92}
                    height={18}
                    rx={3}
                    fill="var(--u-danger)"
                    opacity={0.85}
                  />
                  <text
                    x={cx}
                    y={PAD_TOP + 13}
                    textAnchor="middle"
                    fontFamily="var(--ct-font-ui)"
                    fontSize={12}
                    fontWeight={600}
                    fill="white"
                  >
                    {t("Overspend")}
                  </text>
                </g>
              )}
              <text
                x={cx}
                y={CHART_H - 14}
                textAnchor="middle"
                fontFamily="var(--ct-font-ui)"
                fontSize={12}
                fill="var(--ct-muted)"
              >
                {b.label.startsWith("W") && /^W\d+$/.test(b.label) ? t("Week {number}", { number: b.label.slice(1) }) : new Date(b.start).toLocaleDateString(getLocale(), b.end - b.start > 27 * 86_400_000 ? { month: "short" } : { weekday: "short" }).replace(/\.$/, "")}
              </text>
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
            <text
              x={chartW - PAD_RIGHT - 4}
              y={PAD_TOP + 13}
              textAnchor="end"
              fontFamily="var(--ct-font-ui)"
              fontSize={12}
              fill="var(--u-warn)"
              opacity={0.85}
            >
              {t("Resets {time}", { time: formatResetMoment(resetsAt) })}
            </text>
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

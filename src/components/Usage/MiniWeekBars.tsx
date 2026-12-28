import { useState } from "react";
import { getLocale, msg, t } from "../../i18n";
import { BarTooltip, type BarHover } from "./BarTooltip";
import { cumByBucket, findOverspendIndex, type Bucket } from "./cycle";

const SPARK_W = 280;
const SPARK_H = 108;
const EXHAUSTION_COPY = [
  msg("At this pace the limit runs out on Sunday"),
  msg("At this pace the limit runs out on Monday"),
  msg("At this pace the limit runs out on Tuesday"),
  msg("At this pace the limit runs out on Wednesday"),
  msg("At this pace the limit runs out on Thursday"),
  msg("At this pace the limit runs out on Friday"),
  msg("At this pace the limit runs out on Saturday"),
];

export function MiniWeekBars({ buckets, usedPct }: { buckets: Bucket[]; usedPct?: number | null }) {
  const [hover, setHover] = useState<BarHover | null>(null);
  const niceMax = Math.max(
    25,
    ...buckets.map((b) => (b.pct == null ? 0 : Math.ceil(b.pct))),
  );
  const ceiling = niceMax <= 25 ? 25 : niceMax <= 50 ? 50 : niceMax <= 75 ? 75 : 100;
  const slot = buckets.length > 0 ? SPARK_W / buckets.length : 0;
  const barW = Math.max(8, slot * 0.6);
  const VALUE_BAND = 18;
  const LABEL_BAND = 18;
  const innerH = SPARK_H - VALUE_BAND - LABEL_BAND;
  const baseY = VALUE_BAND + innerH;
  const overspendIdx = findOverspendIndex(buckets, usedPct);
  const cum = cumByBucket(buckets, usedPct);
  const exhaustion = buckets[overspendIdx];
  const forecastExhaustion = exhaustion && (exhaustion.current || exhaustion.isFuture || exhaustion.projected);
  const hasForecast = buckets.some(b => b.target != null && (b.current || b.projected));
  const locale = getLocale();

  return (
    <div className="ct-usage-spark">
      {exhaustion && forecastExhaustion && <p className="ct-usage-chart-exhaustion">{t(EXHAUSTION_COPY[new Date(exhaustion.start).getDay()])}</p>}
      <svg viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} preserveAspectRatio="none" aria-label="weekly usage per day">
        <line x1={0} y1={baseY} x2={SPARK_W} y2={baseY} stroke="var(--ct-border-subtle)" strokeWidth={1} />
        {buckets.map((b, i) => {
          const cx = slot * i + slot / 2;
          const px = cx - barW / 2;
          const actual = b.pct == null ? 0 : Math.min(b.pct, ceiling);
          const target = b.target == null ? 0 : Math.min(b.target, ceiling);
          const actualH = (actual / ceiling) * innerH;
          const targetH = (target / ceiling) * innerH;
          const actualY = baseY - actualH;
          const targetY = baseY - targetH;
          const isFutureOnly = b.projected && !b.current;
          const showTarget = b.target != null && (b.current || isFutureOnly);
          const dim = b.isFuture && !b.projected;
          const color = "var(--u-weekly)";
          const labelVal = isFutureOnly ? b.target : b.pct;
          const tipY = (() => {
            if (isFutureOnly) return targetY;
            if (b.current && showTarget) return Math.min(actualY, targetY);
            if (b.pct != null) return actualY;
            return baseY - 4;
          })();
          const onEnter = (e: React.MouseEvent<SVGGElement>) => {
            const g = e.currentTarget as SVGGElement;
            const svg = g.ownerSVGElement;
            if (!svg) return;
            const ctm = svg.getScreenCTM();
            if (!ctm) return;
            const pt = svg.createSVGPoint();
            pt.x = cx;
            pt.y = tipY;
            const scr = pt.matrixTransform(ctm);
            setHover({
              bucket: b,
              x: scr.x,
              y: scr.y,
              cumEnd: cum[i],
              isOverspendStart: i === overspendIdx,
              isAfterOverspend: overspendIdx >= 0 && i > overspendIdx,
            });
          };
          const onLeave = () => setHover(null);
          return (
            <g
              key={i}
              opacity={dim ? 0.3 : 1}
              onMouseEnter={onEnter}
              onMouseLeave={onLeave}
              style={{ cursor: "default" }}
            >
              <rect
                x={px - slot * 0.2}
                y={0}
                width={barW + slot * 0.4}
                height={baseY}
                fill="transparent"
                pointerEvents="all"
              />
              {!isFutureOnly && b.pct != null && (
                <rect
                  x={px}
                  y={actualY}
                  width={barW}
                  height={Math.max(0, actualH)}
                  rx={1.5}
                  fill={color}
                />
              )}
              {showTarget && (
                <rect
                  x={px}
                  y={targetY}
                  width={barW}
                  height={Math.max(0, targetH)}
                  rx={1.5}
                  fill="transparent"
                  stroke={overspendIdx >= 0 && i >= overspendIdx ? "var(--u-danger)" : color}
                  strokeWidth={overspendIdx >= 0 && i >= overspendIdx ? 1.3 : 1}
                  strokeDasharray="2 2"
                  opacity={b.current ? 0.7 : 1}
                />
              )}
              {i === overspendIdx && (
                <line
                  x1={slot * i + 1}
                  y1={VALUE_BAND}
                  x2={slot * i + 1}
                  y2={baseY}
                  stroke="var(--u-danger)"
                  strokeWidth={1}
                  strokeDasharray="2 2"
                  opacity={0.7}
                />
              )}
              {labelVal != null && labelVal >= 0.5 && (
                <text
                  x={cx}
                  y={(isFutureOnly ? targetY : actualY) - 2}
                  textAnchor="middle"
                  fontFamily="var(--ct-font-mono)"
                  fontSize={12}
                  fill={isFutureOnly ? "var(--ct-muted-fg)" : color}
                  fontWeight={500}
                >
                  {Math.round(labelVal)}
                </text>
              )}
              <text
                x={cx}
                y={SPARK_H - 2}
                textAnchor="middle"
                fontFamily="var(--ct-font-mono)"
                fontSize={12}
                fill="var(--ct-muted-fg)"
              >
                {new Date(b.start).toLocaleDateString(locale, { weekday: "short" }).replace(/\.$/, "")}
              </text>
            </g>
          );
        })}
      </svg>
      <div className="ct-usage-chart-legend">
        <span><i className="ct-usage-chart-swatch" aria-hidden="true" />{t("Used so far")}</span>
        {hasForecast && <span><i className="ct-usage-chart-swatch is-forecast" aria-hidden="true" />{t("Forecast")}</span>}
        {overspendIdx >= 0 && <span><i className="ct-usage-chart-swatch is-limit" aria-hidden="true" />{t("Limit runs out")}</span>}
      </div>
      {hover && <BarTooltip hover={hover} showProjection />}
    </div>
  );
}

import { AnchoredPopover } from "../shared/AnchoredPopover";
import type { Bucket } from "./cycle";
import { getLocale, t } from "../../i18n";

export interface BarHover {
  bucket: Bucket;
  x: number;
  y: number;
  /** Cumulative weekly % at the END of this bucket's day (actuals for past, target for current/future). */
  cumEnd?: number;
  /** True when this is the FIRST bucket where cum crosses 100%. */
  isOverspendStart?: boolean;
  /** True when an earlier bucket already crossed 100% (this one continues over). */
  isAfterOverspend?: boolean;
}

interface Props {
  hover: BarHover;
  showProjection: boolean;
  insideChart?: boolean;
}

export function BarTooltip({ hover, showProjection, insideChart }: Props) {
  const { bucket: b, x, y, cumEnd, isOverspendStart, isAfterOverspend } = hover;
  const date = new Date(b.start).toLocaleDateString(getLocale(), {
    weekday: "long",
    month: "short",
    day: "numeric",
  });
  const overspending = isOverspendStart || isAfterOverspend;

  let title: string;
  let body: React.ReactNode;

  if (b.current) {
    const spent = b.pct;
    const plan = b.target;
    const delta = plan == null || spent == null ? null : spent - plan;
    title = t("Today");
    body = (
      <>
        <div>
          {spent == null ? t("no samples recorded") : t("spent {pct}% so far", { pct: Math.round(spent) })}
          {plan != null && ` · ${t("plan {pct}%", { pct: Math.round(plan) })}`}
        </div>
        {delta != null && (
          <div className="ct-usage-tip-foot">
            {delta > 0
              ? t("over plan by {pct}% — future days reduced", { pct: Math.round(delta) })
              : delta < 0
                ? t("under plan by {pct}% — future days raised", { pct: Math.round(-delta) })
                : t("on plan")}
          </div>
        )}
      </>
    );
  } else if (b.isFuture && b.projected && showProjection) {
    title = overspending ? t("Overspend") : t("Projection");
    body = (
      <>
        <div>
          {b.isWeekend
            ? t("~{pct}% this day (weekend)", { pct: Math.round(b.target ?? 0) })
            : t("~{pct}% this day", { pct: Math.round(b.target ?? 0) })}
        </div>
        {cumEnd != null && (
          <div>
            {t("cumulative {pct}% by end of day", { pct: Math.round(cumEnd) })}
          </div>
        )}
        <div className={`ct-usage-tip-foot ${overspending ? "danger" : ""}`}>
          {isOverspendStart
            ? t("at this pace, weekly limit hit on this day")
            : isAfterOverspend
              ? t("already past limit on the projected pace")
              : t("based on your avg pace")}
        </div>
      </>
    );
  } else if (b.isFuture) {
    title = t("Upcoming");
    body = <div>no data yet</div>;
  } else if (b.pct == null) {
    title = t("Past day");
    body = <div>no samples recorded</div>;
  } else {
    title = t("Past day");
    body = (
      <div>
        {t("spent {pct}%", { pct: Math.round(b.pct) })}
      </div>
    );
  }

  const content = (
    <div className="ct-usage-tip" role="tooltip">
      <div className="ct-usage-tip-title">{title}</div>
      <div className="ct-usage-tip-body">
        <div style={{ marginBottom: 4, opacity: 0.7, fontSize: 10 }}>{date}</div>
        {body}
      </div>
    </div>
  );
  return insideChart ? (
    <div className="ct-usage-chart-tip" style={{ left: `clamp(0px, ${x}% - 110px, 100% - 220px)` }}>
      {content}
    </div>
  ) : (
    <AnchoredPopover open anchor={{ x, y }} placement="top-center" gap={10} style={{ pointerEvents: "none" }}>
      {content}
    </AnchoredPopover>
  );
}

import { useEffect, useRef, useState } from "react";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { formatResetsAt } from "./format";
import { t } from "../../i18n";

function shortDesc(kind: GaugeMarker["projectionKind"]): string {
  switch (kind) {
    case "cycle_end":
      return t("by end of cycle");
    case "session_reset":
      return t("by session reset");
  }
}

// ---------- Gauge with surveyor-mark projection markers ----------

type MarkerVariant = "session" | "weekly" | "success" | "warn" | "danger";

export interface GaugeMarker {
  projectionKind: "cycle_end" | "session_reset";
  posPct: number; // pinned to right edge if > 100
  valuePct: number;
  variant: MarkerVariant;
  title: string;
  desc: string;
}

interface UsageGaugeProps {
  label: string;
  variant: "session" | "weekly";
  /** Shown in the reset slot instead of a reset time, e.g. a context gauge's "84K of 200K used". */
  note?: string;
  /** Overrides the right-aligned primary value text (defaults to rounded percentage or "—"). */
  valueText?: string;
  valueNote?: string;
  pct: number | null;
  /** Optional vertical tick mark on the gauge bar (0..100%), e.g. compaction point within a larger window. */
  thresholdPct?: number | null;
  resetsAt: number | null;
  state: "neutral" | "warn" | "danger";
  markers?: GaugeMarker[];
  now: number;
  showIntroHint?: boolean;
}

export function UsageGauge({
  label,
  variant,
  pct,
  thresholdPct,
  resetsAt,
  state,
  markers = [],
  now,
  showIntroHint = false,
  note,
  valueText,
  valueNote,
}: UsageGaugeProps) {
  const width = pct == null ? 0 : Math.max(0, Math.min(100, pct));
  const projectionLabels = markers.some((marker) => marker.posPct <= 100) || (showIntroHint && markers.length > 0);
  return (
    <div className={`ct-usage-gauge ${variant} ${state}`}>
      <span className="label">{label}</span>
      <span className="pct">{valueText ?? (pct == null ? t("No data") : `${Math.round(pct)}%`)}
        {valueNote && <small className="ct-usage-value-note">{valueNote}</small>}
      </span>
      {pct != null && <div className="bar-wrap" data-projection-labels={projectionLabels || undefined}>
        <div className="bar">
          <div className="fill" style={{ width: `${width}%` }} />
        </div>
        {thresholdPct != null && thresholdPct > 0 && thresholdPct < 100 && (
          <span
            className="ct-usage-threshold-tick"
            aria-hidden="true"
            style={{ left: `${thresholdPct}%` }}
          />
        )}
        {(() => {
          const pinnedIdx = markers.findIndex((m) => m.posPct > 100);
          const hintIdx = pinnedIdx >= 0 ? pinnedIdx : 0;
          const showLabel = labelVisibility(markers);
          return markers.map((m, i) => (
            <Marker
              key={i}
              marker={m}
              variantDefault={variant}
              introHint={showIntroHint && i === hintIdx ? introFor(m) : undefined}
              showLabel={showLabel[i]}
            />
          ));
        })()}
      </div>}
      <span className="reset">{note ?? (resetsAt ? formatResetsAt(resetsAt, now) : "—")}</span>
    </div>
  );
}

function introFor(m: GaugeMarker): string {
  if (m.posPct > 100) {
    return t("at this pace, will overspend by cycle end");
  }
  return t("projected {pct}% {when}", { pct: Math.round(m.valuePct), when: shortDesc(m.projectionKind) });
}

// Hide labels that would collide with earlier markers.
// Earlier means lower posPct (more left); threshold is ~9% of bar width.
function labelVisibility(markers: GaugeMarker[]): boolean[] {
  const MIN_SPACING_PCT = 9;
  const result: boolean[] = markers.map(() => true);
  const sorted = markers
    .map((m, i) => ({ m, i, x: Math.min(100, m.posPct) }))
    .sort((a, b) => a.x - b.x);
  let lastShown = -Infinity;
  for (const item of sorted) {
    if (item.x - lastShown < MIN_SPACING_PCT) {
      result[item.i] = false;
    } else {
      lastShown = item.x;
    }
  }
  return result;
}

interface MarkerProps {
  marker: GaugeMarker;
  variantDefault: "session" | "weekly";
  introHint?: string;
  showLabel?: boolean;
}

function Marker({ marker, variantDefault, introHint, showLabel = true }: MarkerProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [tipOpen, setTipOpen] = useState(false);
  const [introVisible, setIntroVisible] = useState(Boolean(introHint));
  const isPinned = marker.posPct > 100;
  const left = Math.max(0, Math.min(100, marker.posPct));
  const edgeClass = left >= 92 ? "align-right" : left <= 8 ? "align-left" : "";
  const variant = marker.variant === "session" || marker.variant === "weekly" ? variantDefault : marker.variant;

  useEffect(() => {
    if (!introHint) return;
    const t = setTimeout(() => setIntroVisible(false), 4500);
    return () => clearTimeout(t);
  }, [introHint]);

  const show = () => {
    setIntroVisible(false);
    setTipOpen(true);
  };
  const hide = () => setTipOpen(false);

  return (
    <div
      ref={ref}
      className={`ct-usage-mark ${variant} ${isPinned ? "pinned" : ""} ${edgeClass}`.trim()}
      style={{ left: `clamp(8px, ${left}%, calc(100% - 8px))` }}
      role="img"
      aria-label={`${marker.title} · ${Math.round(marker.valuePct)}%. ${marker.desc}`}
      title={`${marker.title}: ${marker.desc}`}
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocus={show}
      onBlur={hide}
      tabIndex={0}
    >
      <span className="dot" />
      {showLabel && !introVisible && !tipOpen && marker.posPct <= 100 && (
        <span className="num" aria-hidden>
          {Math.round(marker.valuePct)}%
        </span>
      )}
      {introVisible && introHint && !tipOpen && (
        <span className="intro-hint" aria-hidden>
          {introHint}
        </span>
      )}
      <AnchoredPopover open={tipOpen} anchor={ref} placement="top-center" gap={14} className="ct-usage" style={{ pointerEvents: "none" }}>
          <div className={`ct-usage-mark-tip ${variant} ${isPinned ? "pinned" : ""}`} role="tooltip">
            <div className="t-title">{marker.title}</div>
            {!isPinned && (
              <div className="t-num">
                {Math.round(marker.valuePct)}
                <span className="unit">%</span>
              </div>
            )}
            <div className="t-desc">{marker.desc}</div>
          </div>
      </AnchoredPopover>
    </div>
  );
}

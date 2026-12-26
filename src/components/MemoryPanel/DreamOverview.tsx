import type { CSSProperties } from "react";
import { dreamHeatmap, dreamTotals, type DreamNight } from "./dreamModel";
import { getLocale, t, tp } from "../../i18n";

export function DreamOverview({ nights, now }: { nights: DreamNight[]; now: number }) {
  const cells = dreamHeatmap(nights, now);
  const totals = dreamTotals(nights, now);
  const locale = getLocale() === "en" ? "en-US" : getLocale();
  const totalItems: [string, number, string][] = [
    ["nights", totals.nights, t("nights dreamt")],
    ["links", totals.links, t("links made")],
    ["merged", totals.merged, t("duplicates merged")],
    ["stopped", totals.stopped, t("nights stopped")],
  ];
  return <section className="dream-card dream-overview" aria-label="Last 18 weeks">
    <div className="dream-heat-wrap"><div className="dream-row dream-small dream-muted dream-heat-heading"><span>Last 18 weeks</span><span className="dream-heat-description">· each square is a night</span><span className="dream-spacer" />
      <span className="dream-row dream-heat-key">{t("Less")}{[0, 22, 42, 62, 85].map((value) => <i key={value} style={{ "--dream-strength": `${value}%` } as CSSProperties} />)}{t("More", undefined, "scale")}</span>
    </div>
    <div className="dream-heat" aria-label="Nightly activity">{cells.map((cell) => {
      const stopped = cell.nights.some((night) => night.state === "stopped");
      const activity = cell.nights.reduce((sum, night) => sum + night.counters.links + night.counters.merged, 0);
      const strength = cell.nights.length ? [22, 42, 62, 85][Math.min(3, Math.floor(activity / 5))] : 0;
      const date = new Date(cell.at).toLocaleDateString(locale, { month: "short", day: "numeric" });
      const detail = cell.future
        ? t("upcoming")
        : stopped
          ? t("stopped")
          : cell.nights.length
            ? tp("{count} run, {activity} links and merges", "{count} runs, {activity} links and merges", cell.nights.length, { activity })
            : t("no run");
      return <i key={cell.at} title={`${date}: ${detail}`}
        className={[stopped ? "dream-heat-stopped" : "", cell.today ? "dream-heat-today" : "", cell.future ? "dream-heat-future" : ""].join(" ")}
        style={{ "--dream-strength": `${strength}%` } as CSSProperties} />;
    })}</div></div>
    <div className="dream-totals">{totalItems.map(([key, value, label]) =>
      <div key={key}><div className="dream-total">{value}</div><div className="dream-small dream-muted">{label}</div></div>)}</div>
  </section>;
}

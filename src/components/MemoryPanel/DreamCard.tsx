import { Archive, GitMerge, Link, Scale, Brush } from "lucide-react";
import type { CSSProperties } from "react";
import { formatDuration } from "../../lib/timeLabels";
import { parseDream } from "./dreamVisuals";
import { dreamRunData, stoppedDreamCopy, type DreamCounters, type DreamNight } from "./dreamModel";
import { DreamConstellation } from "./DreamConstellation";
import { getLocale, t } from "../../i18n";
export type { DreamDiaryEntry } from "./dreamModel";

export function DreamDate({ night }: { night: DreamNight }) {
  const date = new Date(night.at);
  const locale = getLocale() === "en" ? "en-US" : getLocale();
  return <div className="dream-row dream-small">
    <b>{date.toLocaleDateString(locale, { weekday: "long" })}</b>
    <time dateTime={date.toISOString()} className="dream-muted">
      {date.toLocaleDateString(locale, { month: "short", day: "numeric" })} · {date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}
      {night.worker?.done_at != null && <> · {formatDuration(night.worker.done_at - night.worker.spawned_at)}</>}
    </time>
  </div>;
}

export function DreamChips({ counters: c }: { counters: DreamCounters }) {
  const locale = getLocale() === "en" ? "en-US" : getLocale();
  const chips = [
    { key: "links", n: c.links, label: t("links"), Icon: Link, tone: "var(--ct-accent)", prefix: "+" },
    { key: "merged", n: c.merged, label: t("merged"), Icon: GitMerge, tone: "var(--dream-moon)" },
    { key: "archived", n: c.archived, label: t("archived"), Icon: Archive },
    { key: "reweighted", n: c.reweighted, label: t("re-weighted"), Icon: Scale },
    { key: "tidied", n: c.collapsed + c.backlinks, label: t("edges tidied"), Icon: Brush },
  ];
  const visible = chips.filter((chip) => chip.n > 0);
  if (!visible.length) return null;
  return <div className="dream-row dream-chips">{visible.map(({ key, n, label, Icon, tone, prefix }) =>
    <span className="dream-chip" key={key} style={{ "--dream-tone": tone } as CSSProperties}>
      <Icon size={12} aria-hidden="true" /><b>{prefix}{n.toLocaleString(locale)}</b>{label}
    </span>)}
  </div>;
}

export function dreamInsight(night: DreamNight) {
  if (night.state === "stopped") return stoppedDreamCopy(night.worker).headline;
  if (night.state === "incomplete") return night.entry && parseDream(night.entry.body).insight || t("No insight recorded for this run.");
  return night.entry ? parseDream(night.entry.body).insight : night.worker?.progress_text ?? t("Dreaming now");
}

export function DreamCard({ night, selected, onOpen }: { night: DreamNight; selected: boolean; onOpen: () => void }) {
  const hasThumb = night.state === "stopped" || dreamRunData(night.worker).hasConstellation;
  return <button type="button" className={["dream-card dream-night", selected ? "dream-chosen" : "", hasThumb ? "dream-with-thumb" : ""].join(" ")}
    aria-pressed={selected} onClick={onOpen} data-testid="memory-dream-card" data-dream-id={night.id}>
    {night.state === "stopped" ? <div className="dream-stopped"><span className="dream-dot dream-red" />{t("Stopped")}</div>
      : <DreamConstellation worker={night.worker} seed={night.id} thumbnail />}
    <div className="dream-night-text"><DreamDate night={night} />
      <div className={["dream-learned dream-clamp2", night.state === "stopped" ? "dream-muted" : ""].join(" ")}>{dreamInsight(night)}</div>
      {night.state === "stopped" ? <div className="dream-small dream-muted">{t("{reason} · {diary} · Details", { reason: stoppedDreamCopy(night.worker).reason, diary: night.entry ? t("Diary incomplete") : t("No diary written") })}</div>
        : <><DreamChips counters={night.counters} />{night.state === "incomplete" && <span className="dream-small dream-muted">Incomplete</span>}</>}
    </div>
  </button>;
}

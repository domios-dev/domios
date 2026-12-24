import type { AnalyticsSnapshot } from "@codeterm/plugin-sdk";
import { t } from "@codeterm/chat-core";
import { AnimatedNumber } from "../../../../../src/components/Canvas/missionControl/AnimatedNumber";
import { BoardPanel, BoardPanelSection } from "../../../../../src/components/Canvas/missionControl/BoardPanel";
import { formatCompact, formatCount, formatStamp } from "../model/format";

interface Tile {
  key: string;
  title: string;
  value: number | null;
  format: (value: number) => string;
  caption: string;
  meta?: string;
}

function tabsTile(snapshot: AnalyticsSnapshot, unavailable: boolean): Tile {
  const block = snapshot.tabs_created;
  const base = { key: "tabs", title: t("Tabs created"), format: formatCount };
  if (unavailable) return { ...base, value: null, caption: t("unavailable") };
  if (block.state === "not_attributed") {
    return { ...base, value: null, caption: t("A tab carries only its workspace, so the other filters can't apply to it") };
  }
  if (block.state !== "counted") {
    return { ...base, value: null, meta: t("not recorded"), caption: t("Tab creation isn't counted on this machine yet") };
  }
  if (block.total === null) return { ...base, value: null, caption: t("No counted day in this range") };
  const agent = formatCount(block.by_kind?.agent ?? 0);
  const terminal = formatCount(block.by_kind?.terminal ?? 0);
  return {
    ...base,
    value: block.total,
    caption: block.counted_since !== null
      ? t("{agent} agent · {terminal} terminal · since {time}", { agent, terminal, time: formatStamp(block.counted_since) })
      : t("{agent} agent · {terminal} terminal", { agent, terminal }),
  };
}

export function TotalsTiles({ snapshot, unavailable }: { snapshot: AnalyticsSnapshot; unavailable: boolean }) {
  const totals = unavailable ? null : snapshot.tokens.totals;
  const missing = unavailable ? t("unavailable") : t("not recorded");
  const tiles: Tile[] = [
    { key: "new-input", title: t("New input"), value: totals?.new_input ?? null, format: formatCompact, caption: t("uncached input, the part that costs") },
    { key: "generated", title: t("Generated"), value: totals?.generated ?? null, format: formatCompact, caption: t("output tokens") },
    { key: "cache", title: t("Read from cache"), value: totals?.read_from_cache ?? null, format: formatCompact, caption: t("input served from the provider's cache") },
    { key: "turns", title: t("Turns"), value: totals?.turns ?? null, format: formatCount, caption: t("model turns with token counts") },
    tabsTile(snapshot, unavailable),
  ];
  return (
    <ul className="analytics-tiles" role="list">
      {tiles.map((tile) => (
        <li key={tile.key}>
          <BoardPanel testId={`analytics-total-${tile.key}`} title={tile.title} meta={tile.meta}>
            <BoardPanelSection>
              <b data-testid={`analytics-total-${tile.key}-value`} className={`analytics-amount${tile.value === null ? " is-missing" : ""}`}>
                <AnimatedNumber value={tile.value} format={tile.format} />
              </b>
              <p className="mc-board-caption">{tile.value === null && tile.key !== "tabs" ? missing : tile.caption}</p>
            </BoardPanelSection>
          </BoardPanel>
        </li>
      ))}
    </ul>
  );
}

import { Arrow, ArrowMarker, Box, Caption } from "./primitives";
import { t } from "../../i18n";

const RECALL_MARKER = "help-arrow-recall";

export function SupporterRecallFigure() {
  const sources = [
    { y: 8, label: t("Memory"), sub: "saved facts" },
    { y: 72, label: t("Graph"), sub: "linked facts" },
    { y: 136, label: t("Docs"), sub: "built-in guide" },
  ];
  return (
    <svg
      viewBox="0 0 420 206"
      className="w-full max-w-lg mx-auto"
      role="img"
      aria-label="Memory search with the Spinal Cord: an agent's question gathers candidates from memory, the graph and the docs. The Spinal Cord scores each one, the best come first, and a flag shows when nothing fits well. Results are reordered, never removed."
    >
      <defs>
        <ArrowMarker id={RECALL_MARKER} />
      </defs>
      <Box x={8} y={70} w={84} h={48} label="Question" sub="from an agent" />
      {sources.map((s, i) => (
        <g key={s.label}>
          <Arrow x1={92} y1={90 + i * 4} x2={114} y2={s.y + 22} marker={RECALL_MARKER} />
          <Box x={116} y={s.y} w={92} h={44} label={s.label} sub={s.sub} />
          <Arrow x1={208} y1={s.y + 22} x2={230} y2={84 + i * 10} marker={RECALL_MARKER} />
        </g>
      ))}
      <Box x={232} y={70} w={84} h={48} label="Spinal Cord" sub="scores each" emphasis />
      <Arrow x1={316} y1={88} x2={336} y2={64} marker={RECALL_MARKER} />
      <Arrow x1={316} y1={100} x2={336} y2={132} marker={RECALL_MARKER} dashed />
      <Box x={338} y={40} w={76} h={44} label="Best first" sub="ranked list" emphasis />
      <Box x={338} y={110} w={76} h={44} label="Low match" sub="flagged" dashed />
      <Caption x={210} y={200} text="Results are reordered, never removed" />
    </svg>
  );
}

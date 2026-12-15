import { memo, type RefObject } from "react";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import type { SlashCommandSuggestion } from "../../lib/slashCommands";

export const SlashPicker = memo(function SlashPicker({
  suggestions,
  highlighted,
  onHighlight,
  onPick,
  triggerRef,
}: {
  suggestions: SlashCommandSuggestion[];
  highlighted: number;
  onHighlight: (index: number) => void;
  onPick: (cmd: SlashCommandSuggestion) => void;
  triggerRef: RefObject<HTMLElement | null>;
}) {
  if (suggestions.length === 0) return null;
  return (
    <AnchoredPopover open anchor={triggerRef} placement="top-start" width="anchor">
    <div role="listbox" aria-label="Command suggestions" className="ct-menu max-h-56 overflow-y-auto">
      {suggestions.map((c, i) => (
        <button
          key={c.name}
          type="button"
          role="option"
          aria-selected={i === highlighted}
          data-testid="slash-command-option"
          data-slash-command={c.name}
          onMouseDown={(e) => e.preventDefault()}
          onMouseEnter={() => onHighlight(i)}
          onClick={() => onPick(c)}
          className="ct-menu-row"
        >
          <span className="shrink-0 font-mono font-medium text-[var(--ct-accent)]">{c.name}</span>
          {c.argumentHint && <span className="shrink-0 font-mono text-[var(--ct-muted-fg)]">{c.argumentHint}</span>}
          <span className="ml-auto min-w-0 truncate text-[var(--ct-muted-fg)]">{c.description}</span>
        </button>
      ))}
    </div>
    </AnchoredPopover>
  );
});

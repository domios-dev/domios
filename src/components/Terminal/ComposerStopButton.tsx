import { Square } from "lucide-react";
import { COMPOSER_BUTTON_BASE } from "./composerButton";

/** Same square either way: with messages queued, Stop also moves the agent on to them, which only the tooltip says. */
export function ComposerStopButton({ onStop, queued = 0 }: { onStop: () => void; queued?: number }) {
  const next = queued === 1 ? "the queued message" : `${queued} queued messages`;
  return (
    <button
      type="button"
      data-testid="agent-stop"
      title={queued > 0 ? `Stop and send ${next} (Esc)` : "Stop the agent (Esc)"}
      aria-label={queued > 0 ? `Stop the agent and send ${next}` : "Stop the agent"}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onStop}
      className={`${COMPOSER_BUTTON_BASE} ct-composer-round-button ct-composer-control ct-composer-stop rounded-full border shadow-none`}
    >
      <Square size={12} strokeWidth={0} fill="currentColor" aria-hidden />
    </button>
  );
}

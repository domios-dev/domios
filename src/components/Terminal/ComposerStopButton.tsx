import { Square } from "lucide-react";
import { COMPOSER_BUTTON_BASE } from "./composerButton";

export function ComposerStopButton({ onStop }: { onStop: () => void }) {
  return (
    <button
      type="button"
      data-testid="agent-stop"
      title="Stop the agent: interrupt the running turn"
      aria-label="Stop the agent"
      onMouseDown={(e) => e.preventDefault()}
      onClick={onStop}
      className={`${COMPOSER_BUTTON_BASE} ct-composer-round-button ct-composer-control ct-composer-stop rounded-full border shadow-none`}
    >
      <Square size={12} strokeWidth={0} fill="currentColor" aria-hidden />
    </button>
  );
}

import { useRef } from "react";
import { Square } from "lucide-react";
import { COMPOSER_BUTTON_BASE } from "./composerButton";
import { t, tp } from "../../i18n";

/** Same square either way: with messages queued, Stop also moves the agent on to them, which only the tooltip says. */
export function ComposerStopButton({ onStop, queued = 0 }: { onStop: () => void; queued?: number }) {
  const pressed = useRef(false);
  const title = queued > 0
    ? tp("Stop and send the queued message (Esc)", "Stop and send {count} queued messages (Esc)", queued)
    : t("Stop the agent (Esc)");
  const ariaLabel = queued > 0
    ? tp("Stop the agent and send the queued message", "Stop the agent and send {count} queued messages", queued)
    : t("Stop the agent");
  return (
    <button
      type="button"
      data-testid="agent-stop"
      title={title}
      aria-label={ariaLabel}
      onPointerDown={() => { pressed.current = true; }}
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => {
        // The tap that sent a message ends here once Stop has replaced Send; only a press of its own stops the agent.
        if (e.detail !== 0 && !pressed.current) return;
        pressed.current = false;
        onStop();
      }}
      className={`${COMPOSER_BUTTON_BASE} ct-composer-round-button ct-composer-control ct-composer-stop rounded-full border shadow-none`}
    >
      <Square size={12} strokeWidth={0} fill="currentColor" aria-hidden />
    </button>
  );
}

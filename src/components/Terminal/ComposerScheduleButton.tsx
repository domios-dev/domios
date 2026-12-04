import { Clock3 } from "lucide-react";
import { COMPOSER_BUTTON_BASE } from "./composerButton";

export function ComposerScheduleButton({ onSchedule }: { onSchedule: () => void }) {
  return (
    <button
      type="button"
      data-testid="composer-schedule-button"
      title="Schedule send: deliver a message later or on a repeat"
      aria-label="Schedule send"
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => {
        e.preventDefault();
        onSchedule();
      }}
      className={`${COMPOSER_BUTTON_BASE} ct-composer-round-button ct-composer-control ct-composer-ghost-button rounded-full`}
    >
      <Clock3 size={16} strokeWidth={2} aria-hidden />
    </button>
  );
}

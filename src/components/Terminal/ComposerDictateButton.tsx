import { Mic } from "lucide-react";
import { COMPOSER_BUTTON_BASE } from "./composerButton";
import { t } from "../../i18n";

/** Dictation stays one tap away while the main button is Send: a ghost mic beside it, like the clock. */
export function ComposerDictateButton({ onDictate, unavailableReason }: { onDictate: () => void; unavailableReason?: string | null }) {
  return (
    <button
      type="button"
      data-testid="composer-dictate-button"
      title={unavailableReason ?? t("Dictate")}
      aria-label="Dictate"
      aria-disabled={unavailableReason ? "true" : undefined}
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => {
        e.preventDefault();
        if (!unavailableReason) onDictate();
      }}
      className={`${COMPOSER_BUTTON_BASE} ct-composer-round-button ct-composer-control ct-composer-ghost-button rounded-full`}
    >
      <Mic size={16} strokeWidth={2} aria-hidden />
    </button>
  );
}

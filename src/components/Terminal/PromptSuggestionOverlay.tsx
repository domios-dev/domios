import "./promptSuggestion.css";
import { t } from "../../i18n";

interface PromptSuggestionOverlayProps {
  turnKey: string;
  firstLine: string;
  fullText: string;
  descriptionId: string;
  coarsePointer: boolean;
  onAccept: () => void;
}

export function PromptSuggestionOverlay({
  turnKey,
  firstLine,
  fullText,
  descriptionId,
  coarsePointer,
  onAccept,
}: PromptSuggestionOverlayProps) {
  return (
    <>
      <span id={descriptionId} className="sr-only">
        {t("Suggested: {text}. Press Tab to use it.", { text: fullText })}
      </span>
      <div
        key={turnKey}
        aria-hidden="true"
        data-testid="prompt-suggestion-overlay"
        className="ct-prompt-suggestion"
      >
        <span data-testid="prompt-suggestion-text" className="ct-prompt-suggestion__text">
          {firstLine}
        </span>
        <button
          type="button"
          tabIndex={-1}
          aria-label="Use suggestion"
          title="Use suggestion"
          data-testid="prompt-suggestion-accept"
          data-coarse={coarsePointer ? "true" : undefined}
          className={
            coarsePointer
              ? "ct-prompt-suggestion__keycap ct-prompt-suggestion__keycap--coarse"
              : "ct-prompt-suggestion__keycap"
          }
          onPointerDown={(e) => e.preventDefault()}
          onClick={onAccept}
        >
          <span className="ct-prompt-suggestion__chip">
            {/* i18n-ignore: keyboard key name */}
            {coarsePointer ? t("Use") : "Tab"}
          </span>
        </button>
      </div>
    </>
  );
}

import { ChevronLeft } from "lucide-react";
import { t } from "../../i18n";

/** The one way back out of a view: a quiet pill that names where it returns in its accessible label. */
export function BackPill({ label, onBack, ariaLabel, testId }: { label?: string; onBack: () => void; ariaLabel?: string; testId?: string }) {
  const name = ariaLabel ?? (label ? t("Back to {label}", { label }) : t("Back"));
  return (
    <button type="button" className="ct-bar-pill" aria-label={name} title={name} data-testid={testId} onClick={onBack}>
      <ChevronLeft size={14} aria-hidden="true" />Back
    </button>
  );
}

import { Plus } from "lucide-react";
import { COMPOSER_BUTTON_BASE } from "./composerButton";

export function ComposerAttachButton({
  uploading,
  onClick,
}: {
  uploading: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-testid="composer-attach-button"
      title="Attach file"
      aria-label="Attach file"
      disabled={uploading}
      onClick={onClick}
      className={`${COMPOSER_BUTTON_BASE} ct-composer-round-button ct-composer-control ct-composer-ghost-button rounded-full disabled:opacity-40`}
    >
      <Plus size={18} strokeWidth={2} className={uploading ? "animate-pulse" : undefined} aria-hidden />
    </button>
  );
}

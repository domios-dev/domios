import { t } from "@codeterm/chat-core";
import { ChatCardMenu } from "./ChatCardMenu";
import type { ChatCardMenuItem } from "./blocks/ChatBlockHost";

export function OverpaintGlyph({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path
        d="M3.2 15.8C5.4 13.4 7.5 10.6 9.8 8.3C11.9 6.2 14.2 4.7 16.8 3.6C14.8 5.9 13.1 8.4 10.9 10.7C8.6 13.1 6.1 14.9 3.2 15.8Z"
        fill="currentColor"
      />
    </svg>
  );
}

export function OverpaintTileActions({
  label,
  menuItems,
  onOverpaint,
  iconOnly = false,
}: {
  label: string;
  menuItems: ChatCardMenuItem[];
  onOverpaint?: () => void;
  iconOnly?: boolean;
}) {
  return (
    <div
      className={`ct-overpaint-tile-actions${iconOnly ? " ct-overpaint-tile-actions--icon-only" : ""}`}
      onClick={(event) => event.stopPropagation()}
    >
      {onOverpaint && (
        <>
          <button
            type="button"
            className="ct-overpaint-pill__btn ct-overpaint-pill__desktop"
            aria-label={t("Overpaint {name}", { name: label })}
            title="Overpaint"
            onClick={onOverpaint}
          >
            <OverpaintGlyph size={13} />
            {!iconOnly && <span className="ct-overpaint-pill__label">Overpaint</span>}
          </button>
          {menuItems.length > 0 && <span className="ct-glass-sep ct-overpaint-pill__desktop" style={{ height: 14 }} aria-hidden="true" />}
        </>
      )}
      {menuItems.length > 0 && (
        <ChatCardMenu label={t("Actions for {label}", { label })} items={menuItems} fallback />
      )}
    </div>
  );
}

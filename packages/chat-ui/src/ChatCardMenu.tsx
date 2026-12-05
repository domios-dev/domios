import { useId, useRef, useState } from "react";
import { Check, MoreVertical } from "lucide-react";
import { AnchoredPopover } from "./AnchoredPopover";
import { useChatBlockHost, type ChatCardMenuItem, type ChatCardMenuSpec } from "./blocks/ChatBlockHost";
import { writeClipboardFlavours } from "./capsuleClipboard";
import { useFullscreenViewer } from "./FullscreenOverlay";
import { mergeMessageMenu, useRowMenu } from "./messageMenu";
import { useCompactCard } from "./useCompactToolRow";

function FallbackCardMenu({ label, items }: ChatCardMenuSpec) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        title={label}
        className="ct-fallback-kebab"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((current) => !current);
        }}
      >
        <MoreVertical size={14} aria-hidden />
      </button>
      <AnchoredPopover
        open={open}
        anchor={triggerRef}
        placement="bottom-end"
        gap={4}
        onClose={() => setOpen(false)}
      >
        <div
          id={menuId}
          role="menu"
          aria-label={label}
          className="ct-menu ct-fallback-menu"
          onClick={(event) => event.stopPropagation()}
        >
          {items.map((item: ChatCardMenuItem) => (
            <button
              key={item.testId ?? item.label}
              type="button"
              role={item.checked !== undefined ? "menuitemcheckbox" : "menuitem"}
              aria-checked={item.checked}
              aria-label={item.ariaLabel}
              disabled={item.disabled}
              title={item.title}
              data-testid={item.testId}
              className="ct-menu-row"
              onClick={(event) => {
                event.stopPropagation();
                if (item.disabled) return;
                setOpen(false);
                item.onSelect();
              }}
            >
              {item.icon && <span className="ct-menu-row__icon">{item.icon}</span>}
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {item.checked === true && <Check size={14} aria-hidden className="shrink-0" />}
            </button>
          ))}
        </div>
      </AnchoredPopover>
    </>
  );
}

/**
 * A card's quiet overflow menu; renders nothing without a host menu or items unless `fallback` is set.
 * With `joinRow`, a card that speaks for its chat row shares one menu with the message: on desktop its items
 * move into the row's side-dot menu and no ⋮ is drawn; on a compact touch surface this ⋮ shows the merged list.
 */
export function ChatCardMenu({
  label,
  items,
  joinRow = false,
  fallback = false,
}: ChatCardMenuSpec & { joinRow?: boolean; fallback?: boolean }) {
  const host = useChatBlockHost();
  const key = useId();
  const { compact } = useCompactCard();
  const inReader = Boolean(useFullscreenViewer());
  const row = useRowMenu(key, items, joinRow && !inReader);
  if (row && !compact) return null;
  const shown = row ? mergeMessageMenu(row.messageItems(), items) : items;
  if (shown.length === 0) return null;
  if (!host.renderMenu) {
    return fallback ? <FallbackCardMenu label={label} items={shown} /> : null;
  }
  return <>{host.renderMenu({ label, items: shown })}</>;
}

export function copyPlainText(text: string): void {
  writeClipboardFlavours({ plain: text, portable: text });
}

const ASK_EXCERPT_LIMIT = 4000;

export function askExcerpt(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > ASK_EXCERPT_LIMIT ? `${trimmed.slice(0, ASK_EXCERPT_LIMIT)}…` : trimmed;
}

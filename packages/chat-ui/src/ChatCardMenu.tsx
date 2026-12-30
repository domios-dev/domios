import { useId, useLayoutEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { AnchoredPopover } from "./AnchoredPopover";
import { useChatBlockHost, type ChatCardMenuItem, type ChatCardMenuSpec } from "./blocks/ChatBlockHost";
import { writeClipboardFlavours } from "./capsuleClipboard";
import { useFullscreenViewer } from "./FullscreenOverlay";
import { mergeMessageMenu, useRowMenu } from "./messageMenu";
import { MessageMarkerGlyph, MessageMarkerReason, mergeMessageMarkers } from "./MessageMarker";

function FallbackCardMenu({ label, items, marker, messageItems }: ChatCardMenuSpec) {
  const [open, setOpen] = useState(false);
  const shown = open && messageItems ? mergeMessageMenu(messageItems(), items) : items;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  return (
    <>
      <button
        ref={triggerRef}
        data-message-menu-trigger
        type="button"
        aria-label={[label, marker?.state ? marker.label : undefined].filter(Boolean).join(" · ")}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        title={label}
        className="ct-message-marker-button"
        onPointerDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") { event.preventDefault(); setOpen(true); }
        }}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((current) => !current);
        }}
      >
        <MessageMarkerGlyph marker={marker} />
      </button>
      <AnchoredPopover
        open={open}
        anchor={triggerRef}
        placement="bottom-end"
        gap={4}
        margin={12}
        onClose={() => setOpen(false)}
      >
        <div
          id={menuId}
          role="menu"
          aria-label={label}
          className="ct-menu ct-fallback-menu"
          onClick={(event) => event.stopPropagation()}
        >
          <MessageMarkerReason marker={marker} />
          {shown.map((item: ChatCardMenuItem) => (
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
                triggerRef.current?.focus();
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

export function ChatCardMenu({
  label,
  items,
  joinRow = false,
  fallback = false,
  marker,
}: ChatCardMenuSpec & { joinRow?: boolean; fallback?: boolean }) {
  const host = useChatBlockHost();
  const key = useId();
  const inReader = Boolean(useFullscreenViewer());
  const row = useRowMenu(key, joinRow && !inReader);
  const combinedMarker = mergeMessageMarkers(row?.marker, marker);
  const publishState = row?.onMarkerState;
  useLayoutEffect(() => { publishState?.(marker?.state); }, [publishState, marker?.state]);
  useLayoutEffect(() => () => publishState?.(undefined), [publishState]);
  if (items.length === 0 && !row && !combinedMarker) return null;
  if (!host.renderMenu) {
    return fallback || combinedMarker ? <FallbackCardMenu label={label} items={items} marker={combinedMarker} messageItems={row?.messageItems} /> : null;
  }
  return <>{host.renderMenu({ label, items, marker: combinedMarker, messageItems: row?.messageItems })}</>;
}

export function copyPlainText(text: string): void {
  writeClipboardFlavours({ plain: text, portable: text });
}

const ASK_EXCERPT_LIMIT = 4000;

export function askExcerpt(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > ASK_EXCERPT_LIMIT ? `${trimmed.slice(0, ASK_EXCERPT_LIMIT)}…` : trimmed;
}

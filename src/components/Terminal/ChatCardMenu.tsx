import { useState } from "react";
import { mergeMessageMenu, MessageMarkerGlyph, MessageMarkerReason, type ChatCardMenuSpec } from "@codeterm/chat-ui";
import { useTouchOptimizedUi } from "../../hooks/useTouchOptimizedUi";
import { DropdownMenu } from "../shared/DropdownMenu";

function ChatCardMenuButton({ label, items, marker, messageItems }: ChatCardMenuSpec) {
  const [open, setOpen] = useState(false);
  const touch = useTouchOptimizedUi();
  return (
    <DropdownMenu
      menuLabel={label}
      onOpenChange={setOpen}
      className={`ct-card__menu${open || touch || marker ? " is-shown" : ""}`}
      header={<MessageMarkerReason marker={marker} />}
      maxWidth={touch ? 318 : 288}
      maxHeight={320}
      margin={12}
      items={() => (messageItems ? mergeMessageMenu(messageItems(), items) : items).map((item) => ({
        label: item.label,
        "aria-label": item.ariaLabel,
        icon: item.icon,
        checked: item.checked,
        disabled: item.disabled,
        title: item.title,
        onClick: item.onSelect,
        "data-testid": item.testId,
      }))}
      trigger={<button type="button" data-message-menu-trigger className="ct-message-marker-button" aria-label={[label, marker?.state ? marker.label : undefined].filter(Boolean).join(" · ")}><MessageMarkerGlyph marker={marker} /></button>}
    />
  );
}

export function renderChatCardMenu(menu: ChatCardMenuSpec) {
  return <ChatCardMenuButton {...menu} />;
}

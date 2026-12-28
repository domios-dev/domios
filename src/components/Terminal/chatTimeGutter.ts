import { chatHorizontalInsets } from "@codeterm/chat-ui";
import { chatColumnInsets } from "./chatLayoutInsets";

export function syncChatTimeGutter(surface: HTMLElement, width: number, composerInset: number, timestampWidth: number, columnWidth: number): void {
  const viewportWidth = surface.clientWidth || width;
  const insets = chatHorizontalInsets(viewportWidth, composerInset, timestampWidth, columnWidth);
  const column = chatColumnInsets(width, viewportWidth, columnWidth, insets);
  const show = insets.timeGutter > 0;
  const contentValue = `${insets.contentInset}px`;
  const composerValue = `${insets.composerInset}px`;
  if (surface.style.getPropertyValue("--ct-chat-content-inset") !== contentValue) {
    surface.style.setProperty("--ct-chat-content-inset", contentValue);
  }
  if (surface.style.getPropertyValue("--ct-chat-composer-inset") !== composerValue) {
    surface.style.setProperty("--ct-chat-composer-inset", composerValue);
  }
  const root = surface.closest<HTMLElement>("[data-tab-id]");
  if (root) {
    root.style.setProperty("--ct-chat-content-inset", contentValue);
    root.style.setProperty("--ct-chat-composer-inset", composerValue);
    root.style.setProperty("--ct-chat-column-start", `${column.start}px`);
    root.style.setProperty("--ct-chat-column-end", `${column.end}px`);
  }
  const showAttr = String(show);
  if (surface.dataset.timeGutter !== showAttr) surface.dataset.timeGutter = showAttr;
  for (const time of surface.querySelectorAll<HTMLElement>("[data-testid='chat-message-time']")) {
    if (time.hidden !== !show) time.hidden = !show;
  }
}

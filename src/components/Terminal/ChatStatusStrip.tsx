import { useCallback, useId, useLayoutEffect, useRef } from "react";
import { Layers, TriangleAlert } from "lucide-react";
import { t } from "../../i18n";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { ChatLiveTailSlot } from "./ChatLiveTail";
import { useRuntimeStatusPopover } from "./useRuntimeStatusPopover";
import { requestChatMessageReveal } from "../../lib/chatMessageReveal";
import { useChatStatusScope } from "./ChatStatusScope";
import { useChatTurnTailView } from "./useChatTurnTail";

function useStatusContents(content: HTMLDivElement, onClose: () => void) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    host.current?.append(content);
    const escape = (event: KeyboardEvent) => {
      if (event.defaultPrevented || (event.code !== "Escape" && event.key !== "Escape")) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    content.addEventListener("keydown", escape);
    return () => { content.removeEventListener("keydown", escape); content.remove(); };
  }, [content, onClose]);
  return host;
}

function StatusContents({ content, onClose }: { content: HTMLDivElement; onClose: () => void }) {
  return <div ref={useStatusContents(content, onClose)} />;
}

function useChatStatusHost(open: boolean) {
  const scope = useChatStatusScope();
  const setHosted = scope?.setHosted;
  const setPopoverOpen = scope?.setPopoverOpen;
  useLayoutEffect(() => {
    setHosted?.(true);
    return () => setHosted?.(false);
  }, [setHosted]);
  useLayoutEffect(() => {
    setPopoverOpen?.(open);
    return () => setPopoverOpen?.(false);
  }, [setPopoverOpen, open]);
  return scope;
}

export function ChatStatusStrip({ tabId }: { tabId?: string }) {
  const dialogId = useId();
  const view = useChatTurnTailView();
  const { open, triggerRef, popoverRef, toggle, close } = useRuntimeStatusPopover();
  const scope = useChatStatusHost(open);
  const closeAndFocus = useCallback(() => {
    close();
    triggerRef.current?.focus({ preventScroll: true });
  }, [close, triggerRef]);
  const entries = [...(scope?.entries.values() ?? [])].filter(entry => !entry.signInCard);
  const attention = entries.some(entry => entry.attention);
  const queued = Math.max(0, ...entries.map(entry => entry.queued ?? 0));
  const limit = entries.some(entry => entry.limit);
  const hasContent = entries.length > 0 || view !== null;
  const Icon = attention ? TriangleAlert : Layers;
  const alertLabels = entries.filter(entry => entry.attention && entry.label).map(entry => entry.label);
  const label = attention ? [t("Chat status needs your attention"), ...alertLabels].join(": ") : t("Chat status");
  const fallbackText = queued > 0 ? t("Queued · {count}", { count: queued }) : limit ? t("Waiting for limit") : undefined;
  return <>
    <span className="sr-only" role="status" aria-live="polite">{attention ? label : ""}</span>
    <ChatLiveTailSlot fallbackText={fallbackText} revealMessage={tabId ? id => requestChatMessageReveal(tabId, id, null, "center") : undefined} contextIcon={<button type="button" ref={triggerRef}
      className="ct-chat-status-trigger ct-focus-ring" data-attention={attention || undefined}
      data-empty={!hasContent && !open || undefined} tabIndex={hasContent ? undefined : -1}
      aria-disabled={!hasContent && !open || undefined}
      aria-label={label} aria-haspopup="dialog" aria-controls={open ? dialogId : undefined} aria-expanded={open} onClick={hasContent || open ? toggle : undefined}>
      <Icon size={16} aria-hidden="true" />
    </button>} />
    <AnchoredPopover open={open} anchor={triggerRef} placement="top-end" margin={12} className="ct-chat-status-anchor"
      width="min(var(--ct-chat-status-width, 300px), calc(100dvw - 24px))" onClose={close} style={{ overflowY: "auto" }}>
      <div id={dialogId} ref={popoverRef} role="dialog" aria-label={t("Chat status")} tabIndex={-1} className="ct-menu ct-chat-status-popover">
        {entries.filter(entry => entry.signIn && entry.label).map((entry, index) => <p key={index} className="m-0 pb-2">{entry.label}</p>)}
        {view && <p className="m-0 pb-2 whitespace-pre-wrap break-words">{view.fullText}</p>}
        {scope?.content && <StatusContents content={scope.content} onClose={closeAndFocus} />}
      </div>
    </AnchoredPopover>
  </>;
}

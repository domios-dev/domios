import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { changeComposerSendQueue } from "./chatSendStatus";
import type { QueuedSendAction, QueuedSendItem } from "./composerQueueModel";
import { t } from "../../i18n";
import { useChatBlockActivity } from "../../../packages/chat-ui/src/blocks/liveBinding";
import { QueueLabel } from "./ChatQueue";
import { providerLimitLabel } from "./providerLimitLabel";
import { ChatStatusContent, useChatStatusHosted } from "./ChatStatusScope";

function sendKey({ sendId, correlationId, version }: QueuedSendItem) {
  return { sendId, correlationId, version };
}

export function ComposerQueueTray({ tabId, items, editable, inline = false, target: portalTarget, limitUntil }: {
  limitUntil?: number;
  tabId: string;
  items: readonly QueuedSendItem[];
  editable: boolean;
  inline?: boolean;
  target?: HTMLElement | null;
}) {
  const active = useChatBlockActivity();
  const hosted = useChatStatusHosted();
  const activity = useRef(active);
  activity.current = active;
  const button = useRef<HTMLButtonElement | null>(null);
  const anchorFocused = useRef(false);
  const setButton = useCallback((element: HTMLButtonElement | null) => {
    if (!element) anchorFocused.current = document.activeElement === button.current;
    button.current = element;
    if (element && activity.current && anchorFocused.current) { element.focus({ preventScroll: true }); anchorFocused.current = false; }
  }, []);
  const panel = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const dialogId = useId();
  const [show, setShow] = useState(false);
  const [target, setTarget] = useState<QueuedSendItem | null>(null);
  const [text, setText] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const available = items.length > 0;
  const open = active && (hosted || show) && available;
  const close = () => {
    setShow(false);
    setTarget(null);
    setText("");
  };
  useEffect(() => {
    if (open && !hosted) panel.current?.focus({ preventScroll: true });
  }, [open, hosted]);
  useEffect(() => {
    if (open && target) editor.current?.focus({ preventScroll: true });
  }, [open, target]);
  useEffect(() => {
    if (!available) {
      setShow(false);
      setTarget(null);
      setText("");
    }
  }, [available]);

  const submit = async (action: QueuedSendAction) => {
    if (!activity.current || !editable || pending) return;
    setPending(true);
    setError(null);
    try {
      const receipt = await changeComposerSendQueue(tabId, action);
      if (receipt.outcome === "unavailable") {
        setError(t("This message left the editable queue or changed. Check its current status."));
      } else {
        setTarget(null);
        setText("");
        if (activity.current) panel.current?.focus({ preventScroll: true });
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("The queue change could not be confirmed."));
    } finally {
      setPending(false);
    }
  };
  const queueLabel = t("Queued · {count}", { count: items.length });
  const targetCurrent = target && items.some(item => item.sendId === target.sendId && item.version === target.version);
  const controls = <>
    {limitUntil != null && <span role="status">{providerLimitLabel(limitUntil)} <button type="button"
      disabled={!editable || !active || pending} onClick={() => void submit({ action: "send_now", until: limitUntil })}>{t("Send now")}</button></span>}
    {items.length > 0 && inline && !hosted && <span data-queue-controls>
      <button type="button" ref={setButton} className="ct-chat-queue-toggle" aria-label={queueLabel}
        aria-haspopup={editable ? "dialog" : undefined} aria-expanded={editable ? open : undefined}
        aria-controls={open ? dialogId : undefined} disabled={!editable || !active}
        onMouseDown={event => event.preventDefault()}
        onClick={() => { if (open) close(); else setShow(true); }}>
        <QueueLabel count={items.length} />
      </button>
    </span>}
    {items.length > 0 && !inline && !hosted && (editable ? <button type="button" ref={setButton} className="ct-chat-queue-toggle" aria-label={queueLabel}
      data-queue-controls disabled={!active} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? dialogId : undefined}
      onClick={() => { if (open) close(); else setShow(true); }}><QueueLabel count={items.length} /></button> : <span role="status" aria-label={queueLabel} className="ct-chat-queue-toggle"><QueueLabel count={items.length} /></span>)}
    {error && <span role="alert" className="ct-queue-tray-error">{error}</span>}
  </>;
  const body = (
      <div ref={panel} tabIndex={-1} id={dialogId} role={hosted ? "group" : "dialog"} aria-label={t("Queued messages")}
        className="ct-menu max-h-[min(55dvh,22rem)] overflow-y-auto p-2">
        {hosted && <span role="status">{queueLabel}</span>}
        <ul className="m-0 grid list-none gap-1 p-0">
          {items.map((item, index) => <li key={item.sendId} className="ct-queue-tray-item">
            <span className="ct-queue-tray-number" aria-hidden="true">{index + 1}</span>
            <span className="ct-queue-tray-preview" title={item.preview}>{item.preview || t("Queued message")}</span>
            <span className="ct-queue-tray-actions">
            <button type="button" className="ct-queue-tray-action" aria-label={t("Append to queued message {index}", { index: index + 1 })}
              disabled={!editable || pending || !active} onClick={() => { if (!activity.current || !editable) return; setTarget(item); setText(""); setError(null); }}>Append</button>
            <button type="button" className="ct-queue-tray-action" aria-label={t("Cancel queued message {index}", { index: index + 1 })}
              disabled={!editable || pending || !active} onClick={() => void submit({ ...sendKey(item), action: "cancel" })}>Cancel</button>
            </span>
          </li>)}
        </ul>
        {target && <form className="mt-2 grid gap-1" onSubmit={event => {
          event.preventDefault();
          if (targetCurrent && text.trim()) void submit({ ...sendKey(target), action: "append", text });
        }}>
          <label htmlFor={`${dialogId}-addition`}>Text to append</label>
          <textarea ref={editor} id={`${dialogId}-addition`} rows={2} maxLength={2046} value={text}
            onChange={event => setText(event.target.value)} className="w-full rounded border border-[var(--ct-border)] bg-[var(--ct-bg)] p-1" />
          {!targetCurrent && <p role="status">This message is no longer editable at this version.</p>}
          <button type="submit" className="ct-bar-pill justify-self-start" disabled={!editable || pending || !targetCurrent || !text.trim()}>Save addition</button>
        </form>}
      </div>
  );
  return <ChatStatusContent queued={items.length} limit={limitUntil != null}><div className={inline
    ? "inline-flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-[var(--ct-muted-fg)] empty:hidden"
    : "ct-composer-lane mx-auto flex w-full flex-wrap items-center gap-x-2 text-xs text-[var(--ct-muted-fg)] empty:hidden"}>
    {portalTarget && !hosted ? createPortal(controls, portalTarget) : controls}
    {hosted ? (open && body) : <AnchoredPopover open={open} anchor={button} placement="top-start" width={360} onClose={close}>{body}</AnchoredPopover>}
  </div></ChatStatusContent>;
}

export function useQueuePresentation(count: number) {
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const slot = useMemo(() => <div ref={setTarget} className="ct-chat-queue-slot flex min-w-0 flex-wrap items-center">
    <span role="status" className="ct-chat-queue-fallback ct-chat-queue-toggle"><QueueLabel count={count} /></span>
  </div>, [count]);
  return { slot, target };
}

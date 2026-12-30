import { useLayoutEffect, useMemo, useReducer, useRef, type RefObject } from "react";
import { DeferredLoader } from "@codeterm/chat-ui/DeferredLoader";
import { t } from "../../i18n";
import { currentChatReveal, subscribeChatReveal } from "../../lib/chatMessageReveal";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { getPersistedChatScrollState, isProgrammaticScrollWrite, setPersistedChatScrollState } from "./chatViewport";

/** A held picture is display-only. The reader and every lookup keep their current epoch authority. */
export function useChatScrollRestore<Row extends { msg: { id: string } }>({ tabId, sessionId, epoch, sessionKey,
  ready, active, rows, scrollRef, prepareMessage }: {
  tabId: string;
  sessionId: string | null | undefined;
  epoch: string | null;
  sessionKey: string;
  ready: boolean;
  active: boolean;
  rows: readonly Row[];
  scrollRef: RefObject<HTMLDivElement | null>;
  prepareMessage: (id: string, epoch: string, signal: AbortSignal) => Promise<boolean>;
}) {
  // Match the source-session persistence boundary used before epoch-owned virtualization.
  const memoryKey = `${tabId}:${sessionId ?? ""}`;
  const attempt = useMemo(() => ({ saved: getPersistedChatScrollState(memoryKey), done: false,
    cancelled: false, error: null as unknown, controller: null as AbortController | null }), [memoryKey, epoch]);
  const picture = useRef<{ scope: string; epoch: string | null; sessionKey: string; rows: readonly Row[] } | null>(null);
  if (picture.current?.scope !== memoryKey) picture.current = null;
  const [, update] = useReducer((value: number) => value + 1, 0);
  const [retryVersion, retryRead] = useReducer((value: number) => value + 1, 0);
  const latest = useRef({ rows, prepareMessage }); latest.current = { rows, prepareMessage };
  const anchor = attempt.saved?.mode === "detached" ? attempt.saved.anchor : null;
  const anchorId = anchor?.id ?? anchor?.key;
  const loaded = !attempt.done && anchorId != null && rows.some(row => row.msg.id === anchorId);
  const waiting = Boolean(anchorId && !attempt.done && (!loaded || attempt.cancelled));
  if (!waiting) picture.current = { scope: memoryKey, epoch, sessionKey, rows };
  const held = waiting ? picture.current : null;
  const visible = !waiting || held != null;

  useLayoutEffect(() => {
    if (!active || !ready || !epoch || attempt.done || attempt.cancelled || attempt.error) return;
    if (!anchorId || latest.current.rows.some(row => row.msg.id === anchorId)) { attempt.done = true; return; }
    const controller = new AbortController(); attempt.controller = controller;
    void latest.current.prepareMessage(anchorId, epoch, controller.signal).then(found => {
      if (controller.signal.aborted) return;
      if (!found) setPersistedChatScrollState(memoryKey, { mode: "pinned", scrollTop: 0 });
      attempt.done = true; attempt.controller = null; update();
    }).catch(error => {
      if (controller.signal.aborted) return;
      // A transport failure is not evidence that the saved row is gone.
      attempt.error = error; attempt.controller = null; update();
    });
    return () => { controller.abort(); attempt.controller = null; };
  }, [active, ready, epoch, attempt, anchorId, memoryKey, retryVersion]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!active || !el) return;
    const cancel = (jump = false) => {
      if (!waiting || attempt.done) return;
      attempt.cancelled = true; attempt.controller?.abort(); attempt.controller = null;
      // A jump deliberately replaces the picture. Native scrolling continues within the kept picture.
      if (jump) attempt.done = true;
      update();
    };
    const nativeScroll = () => { if (!isProgrammaticScrollWrite(el)) cancel(); };
    const input = () => cancel();
    el.addEventListener("scroll", nativeScroll); el.addEventListener("wheel", input, { passive: true });
    el.addEventListener("touchmove", input, { passive: true });
    const unsubscribe = subscribeChatReveal(() => {
      const jump = currentChatReveal(); if (jump?.tabId === tabId && jump.outcome === "pending") cancel(true);
    });
    return () => { el.removeEventListener("scroll", nativeScroll); el.removeEventListener("wheel", input);
      el.removeEventListener("touchmove", input); unsubscribe(); };
  }, [active, attempt, scrollRef, tabId, waiting]);

  const retry = () => { attempt.error = null; attempt.cancelled = false; retryRead(); };
  // No new loading copy. The existing delayed loader never paints during a fast lookup.
  const loader = attempt.error ? <div className="absolute inset-x-0 bottom-0"><InlineErrorNotice error={attempt.error}
    actions={[{ label: t("Retry"), onClick: retry }]} /></div>
    : !visible ? <DeferredLoader state="present" className="absolute inset-0 pointer-events-none" aria-label={t("Loading earlier messages")} /> : null;
  return { memoryKey, ready: visible, holding: held != null, rows: held?.rows ?? rows,
    sessionKey: held?.sessionKey ?? sessionKey, epoch: held?.epoch ?? epoch, loader };
}

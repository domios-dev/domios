import { useLayoutEffect, useMemo, useReducer, useRef } from "react";
import { DeferredLoader } from "@codeterm/chat-ui/DeferredLoader";
import { t } from "../../i18n";
import { currentChatReveal, subscribeChatReveal } from "../../lib/chatMessageReveal";
import { getPersistedChatScrollState, setPersistedChatScrollState } from "./chatViewport";
import type { ChatPositionCapture } from "./useChatScroll";

type ScrollRow = { msg: { id: string; type?: string; seq?: number; presentationKey?: string; sourceMessageId?: string } };
/** A held picture is display-only. The reader and every lookup keep their current epoch authority. */
export function useChatScrollRestore<Row extends ScrollRow>({ tabId, sessionId, epoch, sessionKey, ready, active, rows, prepareMessage }: {
  tabId: string; sessionId: string | null | undefined; epoch: string | null; sessionKey: string;
  ready: boolean; active: boolean; rows: readonly Row[];
  prepareMessage: (id: string, epoch: string, signal: AbortSignal) => Promise<boolean>;
}) {
  const memoryKey = `${tabId}:${sessionId ?? ""}`;
  const capturePositionRef = useRef<ChatPositionCapture | null>(null);
  const previous = useRef<{ memoryKey: string; epoch: string | null; ready: boolean; active: boolean } | null>(null);
  const attempt = useMemo(() => ({ initial: getPersistedChatScrollState(memoryKey), stage: "idle" as "idle" | "reading" | "assess" | "done",
    reads: 0, failed: false, requested: "", controller: null as AbortController | null }), [memoryKey, epoch, active, ready]);
  const picture = useRef<{ scope: string; epoch: string | null; sessionKey: string; rows: readonly Row[] } | null>(null);
  const kept = picture.current?.scope === memoryKey ? picture.current : null;
  const capture = active && previous.current?.active && previous.current.memoryKey === memoryKey
    && (previous.current.epoch !== epoch || previous.current.ready !== ready);
  // Chat list updates are synchronous; only leaf children suspend on this path.
  const position = capture ? capturePositionRef.current?.readPosition() ?? null : null;
  const [, update] = useReducer((value: number) => value + 1, 0);
  const latest = useRef(prepareMessage);
  const saved = position ?? getPersistedChatScrollState(memoryKey);
  const anchor = saved?.mode === "detached" ? saved.anchor : null, anchorId = anchor?.id ?? anchor?.key;
  const loaded = anchorId != null && rows.some(row => row.msg.id === anchorId);
  const waiting = (position ?? attempt.initial)?.mode === "detached" && attempt.stage !== "done"
    && (attempt.stage !== "idle" || !loaded);
  const held = waiting ? kept : null;
  const visible = !(waiting && !held && ready && epoch && rows.length > 0);

  useLayoutEffect(() => {
    latest.current = prepareMessage;
    previous.current = { memoryKey, epoch, ready, active };
    if (position) {
      capturePositionRef.current?.commitPosition(position);
      attempt.initial = position;
    }
    if (!active || attempt.stage === "done") return;
    if (saved?.mode !== "detached") {
      attempt.stage = "done"; attempt.controller?.abort(); update(); return;
    }
    if (!ready || !epoch || attempt.stage === "reading") return;
    // Capture once with the kept rows still in the DOM; gesture events themselves remain cheap.
    if (attempt.stage === "assess") {
      const current = capturePositionRef.current?.readPosition();
      if (current) capturePositionRef.current?.commitPosition(current);
    }
    const currentSaved = getPersistedChatScrollState(memoryKey);
    const currentAnchor = currentSaved?.mode === "detached" ? currentSaved.anchor : null;
    const currentId = currentAnchor?.id ?? currentAnchor?.key;
    const currentLoaded = currentId != null && rows.some(row => row.msg.id === currentId);
    const finish = () => {
      const target = currentId == null ? undefined : rows.find(row => row.msg.id === currentId);
      if (target && currentAnchor && currentSaved) setPersistedChatScrollState(memoryKey, { ...currentSaved,
        anchor: { ...currentAnchor, id: target.msg.id, key: target.msg.presentationKey ?? target.msg.sourceMessageId ?? target.msg.id, ordinal: 0 } });
      else setPersistedChatScrollState(memoryKey, { mode: "pinned", scrollTop: 0 });
      attempt.stage = "done"; update();
    };
    if (attempt.stage === "idle" && currentLoaded) { finish(); return; }
    if (!currentId || attempt.failed || attempt.stage === "assess" && (currentLoaded || attempt.reads >= 2 || currentId === attempt.requested)) {
      finish(); return;
    }
    const controller = new AbortController(); attempt.controller = controller;
    attempt.stage = "reading"; attempt.reads++; attempt.requested = currentId;
    void latest.current(currentId, epoch, controller.signal).then(() => {
      if (controller.signal.aborted) return;
      attempt.stage = "assess"; attempt.controller = null; update();
    }).catch(() => {
      if (controller.signal.aborted) return;
      attempt.failed = true; attempt.stage = "assess"; attempt.controller = null; update();
    });
  });
  useLayoutEffect(() => {
    if (!waiting) picture.current = { scope: memoryKey, epoch, sessionKey, rows };
  });
  useLayoutEffect(() => {
    if (!active) return;
    const unsubscribe = subscribeChatReveal(() => {
      const jump = currentChatReveal();
      if (attempt.stage === "done" || jump?.tabId !== tabId || jump.outcome !== "pending") return;
      attempt.stage = "done"; attempt.controller?.abort(); update();
    });
    return () => { unsubscribe(); attempt.controller?.abort(); };
  }, [active, attempt, tabId]);

  const loader = !visible ? <DeferredLoader state="present" className="absolute inset-0 pointer-events-none"
    aria-label={t("Loading earlier messages")} /> : null;
  return { memoryKey, capturePositionRef, initialPosition: position ?? undefined, ready: visible, holding: held != null, rows: held?.rows ?? rows,
    sessionKey: held?.sessionKey ?? sessionKey, epoch: held?.epoch ?? epoch, loader,
    onModeChange: (mode: "pinned" | "detached") => { if (mode === "pinned" && waiting) update(); } };
}

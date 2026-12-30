import { useLayoutEffect, useMemo, useReducer, useRef } from "react";
import { DeferredLoader } from "@codeterm/chat-ui/DeferredLoader";
import { t } from "../../i18n";
import { currentChatReveal, subscribeChatReveal } from "../../lib/chatMessageReveal";
import { getPersistedChatScrollState, setPersistedChatScrollState } from "./chatViewport";

type ScrollRow = { msg: { id: string; type?: string; seq?: number; presentationKey?: string; sourceMessageId?: string } };
/** A held picture is display-only. The reader and every lookup keep their current epoch authority. */
export function useChatScrollRestore<Row extends ScrollRow>({ tabId, sessionId, epoch, sessionKey, ready, active, rows, prepareMessage }: {
  tabId: string; sessionId: string | null | undefined; epoch: string | null; sessionKey: string;
  ready: boolean; active: boolean; rows: readonly Row[];
  prepareMessage: (id: string, epoch: string, signal: AbortSignal) => Promise<boolean>;
}) {
  const memoryKey = `${tabId}:${sessionId ?? ""}`;
  const attempt = useMemo(() => ({ initial: getPersistedChatScrollState(memoryKey), stage: "idle" as "idle" | "reading" | "assess" | "done",
    reads: 0, failed: false, requested: "", controller: null as AbortController | null }), [memoryKey, epoch, active]);
  const picture = useRef<{ scope: string; epoch: string | null; sessionKey: string; rows: readonly Row[] } | null>(null);
  if (picture.current?.scope !== memoryKey) picture.current = null;
  const [, update] = useReducer((value: number) => value + 1, 0);
  const latest = useRef(prepareMessage); latest.current = prepareMessage;
  const saved = getPersistedChatScrollState(memoryKey);
  const anchor = saved?.mode === "detached" ? saved.anchor : null, anchorId = anchor?.id ?? anchor?.key;
  const loaded = anchorId != null && rows.some(row => row.msg.id === anchorId);
  const waiting = attempt.initial?.mode === "detached" && attempt.stage !== "done"
    && (attempt.stage !== "idle" || !loaded);
  if (!waiting) picture.current = { scope: memoryKey, epoch, sessionKey, rows };
  const held = waiting ? picture.current : null, visible = !waiting || held != null;

  useLayoutEffect(() => {
    if (!active || attempt.stage === "done") return;
    if (waiting && held && rows.some(row => row.msg.type === "user" && !held.rows.some(old => old.msg.id === row.msg.id))) {
      attempt.stage = "done"; attempt.controller?.abort(); update(); return;
    }
    if (!ready || !epoch || attempt.stage === "reading") return;
    const finish = (nearest = false) => {
      let target = anchorId == null ? undefined : rows.find(row => row.msg.id === anchorId);
      if (!target && nearest && anchorId && held) {
        const seq = held.rows.find(row => row.msg.id === anchorId)?.msg.seq;
        if (seq != null) target = rows.reduce<Row | undefined>((best, row) => row.msg.seq == null ? best
          : !best || Math.abs(row.msg.seq - seq) < Math.abs(best.msg.seq! - seq) ? row : best, undefined);
      }
      if (target && anchor && saved) setPersistedChatScrollState(memoryKey, { ...saved,
        anchor: { ...anchor, id: target.msg.id, key: target.msg.presentationKey ?? target.msg.sourceMessageId ?? target.msg.id, ordinal: 0 } });
      else setPersistedChatScrollState(memoryKey, { mode: "pinned", scrollTop: 0 });
      attempt.stage = "done"; update();
    };
    if (attempt.stage === "idle" && loaded) { finish(); return; }
    if (!anchorId || attempt.failed || attempt.stage === "assess" && (loaded || attempt.reads >= 2 || anchorId === attempt.requested)) {
      finish(attempt.reads >= 2 && !attempt.failed); return;
    }
    const controller = new AbortController(); attempt.controller = controller;
    attempt.stage = "reading"; attempt.reads++; attempt.requested = anchorId;
    void latest.current(anchorId, epoch, controller.signal).then(() => {
      if (controller.signal.aborted) return;
      attempt.stage = "assess"; attempt.controller = null; update();
    }).catch(() => {
      if (controller.signal.aborted) return;
      attempt.failed = true; attempt.stage = "assess"; attempt.controller = null; update();
    });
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
  return { memoryKey, ready: visible, holding: held != null, rows: held?.rows ?? rows,
    sessionKey: held?.sessionKey ?? sessionKey, epoch: held?.epoch ?? epoch, loader };
}

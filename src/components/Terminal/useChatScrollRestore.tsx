import { useLayoutEffect, useMemo, useReducer, useRef } from "react";
import { t } from "../../i18n";
import { getPersistedChatScrollState, setPersistedChatScrollState } from "./chatViewport";

/** Persistence follows the source session; geometry and in-flight reads still follow the daemon epoch. */
export function useChatScrollRestore({ tabId, sessionId, epoch, ready, active, rows, prepareMessage }: {
  tabId: string;
  sessionId: string | null | undefined;
  epoch: string | null;
  ready: boolean;
  active: boolean;
  rows: readonly { id: string }[];
  prepareMessage: (id: string, epoch: string, signal: AbortSignal) => Promise<boolean>;
}) {
  const memoryKey = `${tabId}:${sessionId ?? ""}`;
  const attempt = useMemo(() => ({ saved: getPersistedChatScrollState(memoryKey), done: false }), [memoryKey, epoch]);
  const [, update] = useReducer((value: number) => value + 1, 0);
  const latest = useRef({ rows, prepareMessage });
  latest.current = { rows, prepareMessage };
  const anchor = attempt.saved?.mode === "detached" ? attempt.saved.anchor : null;
  const anchorId = anchor?.id ?? anchor?.key;
  const loaded = !attempt.done && ready && anchorId != null && rows.some(row => row.id === anchorId);
  const settled = !anchorId || attempt.done || (ready && loaded);

  useLayoutEffect(() => {
    if (!active || !ready || !epoch || attempt.done) return;
    if (!anchorId || latest.current.rows.some(row => row.id === anchorId)) { attempt.done = true; return; }
    const controller = new AbortController();
    // Exactly one Around read, through the same authoritative lookup as an explicit message jump.
    void latest.current.prepareMessage(anchorId, epoch, controller.signal).then(found => {
      if (controller.signal.aborted) return;
      if (!found) setPersistedChatScrollState(memoryKey, { mode: "pinned", scrollTop: 0 });
      attempt.done = true;
      update();
    }).catch(() => {
      if (controller.signal.aborted) return;
      setPersistedChatScrollState(memoryKey, { mode: "pinned", scrollTop: 0 });
      attempt.done = true;
      update();
    });
    return () => controller.abort();
  }, [active, ready, epoch, attempt, anchorId, memoryKey]);

  return { memoryKey, ready: settled, loader: !settled ? <div role="status"
    className="absolute inset-0 flex items-center justify-center text-xs text-[var(--ct-muted)]">
    {t("Loading earlier messages")}
  </div> : null };
}

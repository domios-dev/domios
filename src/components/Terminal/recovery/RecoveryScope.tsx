import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { recoveryQueue, type RecoveryEntry } from "./recoveryQueue";
import { t } from "../../../i18n";
import { ChatStatusScope, useChatStatusHosted } from "../ChatStatusScope";

export type RecoveryMeta = Omit<RecoveryEntry, "id" | "seq">;

interface RecoveryDockState {
  publish: (id: string, meta: RecoveryMeta | null) => void;
  addSlot: (element: HTMLElement, fallback: boolean) => () => void;
  slot: HTMLElement | null;
  shownId: string | null;
  authId: string | null;
  active: boolean;
}

export const RecoveryContext = createContext<RecoveryDockState | null>(null);

/** One active status per tab: the most severe or actionable problem wins, never a pager. */
export function RecoveryScope({ children }: { children: ReactNode }) {
  return useContext(RecoveryContext) ? <>{children}</> : <ChatStatusScope><RecoveryRoot>{children}</RecoveryRoot></ChatStatusScope>;
}

function RecoveryRoot({ children }: { children: ReactNode }) {
  const hosted = useChatStatusHosted();
  const [entries, setEntries] = useState<ReadonlyMap<string, RecoveryEntry>>(new Map());
  const [slots, setSlots] = useState<readonly { element: HTMLElement; fallback: boolean }[]>([]);
  const seq = useRef(0);
  const publish = useCallback((id: string, meta: RecoveryMeta | null) => {
    setEntries(previous => {
      const held = previous.get(id);
      if (!meta) {
        if (!held) return previous;
        const next = new Map(previous);
        next.delete(id);
        return next;
      }
      if (held && held.cause === meta.cause && held.severity === meta.severity && held.rank === meta.rank
        && held.explainedBy === meta.explainedBy && held.busy === meta.busy) return previous;
      return new Map(previous).set(id, { ...meta, id, seq: held?.seq ?? ++seq.current });
    });
  }, []);
  const addSlot = useCallback((element: HTMLElement, fallback: boolean) => {
    const added = { element, fallback };
    setSlots(previous => [...previous, added]);
    return () => setSlots(previous => previous.filter(item => item !== added));
  }, []);
  const queue = useMemo(() => recoveryQueue([...entries.values()]), [entries]);
  const shown = hosted ? queue.find(entry => entry.cause !== "auth") : queue[0];
  const slot = (slots.find(item => !item.fallback) ?? slots[0])?.element ?? null;
  const value = useMemo<RecoveryDockState>(() => ({
    publish, addSlot, slot,
    shownId: shown?.id ?? null,
    authId: queue.find(entry => entry.cause === "auth")?.id ?? null,
    active: Boolean(shown),
  }), [publish, addSlot, slot, queue, shown]);
  return <RecoveryContext.Provider value={value}>{children}</RecoveryContext.Provider>;
}

/** The composer status slot. A `fallback` slot serves tab bodies that have no chat dock of their own. */
export function RecoveryDock({ fallback = false }: { fallback?: boolean }) {
  const scope = useContext(RecoveryContext);
  const hosted = useChatStatusHosted();
  const addSlot = scope?.addSlot;
  const [element, setElement] = useState<HTMLElement | null>(null);
  useEffect(() => element && addSlot ? addSlot(element, fallback) : undefined, [element, addSlot, fallback]);
  const active = !hosted && Boolean(scope && element && scope.slot === element && scope.active);
  return (
    <div className="ct-recovery" role={active ? "region" : undefined} aria-label={active ? t("Chat status") : undefined} data-agent-id="chat-recovery" data-active={active || undefined}>
      <div className="ct-recovery__lane" ref={setElement} />
    </div>
  );
}

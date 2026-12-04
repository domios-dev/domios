import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { recoveryQueue, shownRecovery, type RecoveryEntry } from "./recoveryQueue";

export type RecoveryMeta = Omit<RecoveryEntry, "id" | "seq">;

interface RecoveryDockState {
  publish: (id: string, meta: RecoveryMeta | null) => void;
  addSlot: (element: HTMLElement, fallback: boolean) => () => void;
  slot: HTMLElement | null;
  shownId: string | null;
  index: number;
  count: number;
  step: (by: number) => void;
}

export const RecoveryContext = createContext<RecoveryDockState | null>(null);

/** One problem queue per tab. A scope inside a scope joins the outer one, so a tab never shows two docks. */
export function RecoveryScope({ children }: { children: ReactNode }) {
  return useContext(RecoveryContext) ? <>{children}</> : <RecoveryRoot>{children}</RecoveryRoot>;
}

function RecoveryRoot({ children }: { children: ReactNode }) {
  const [entries, setEntries] = useState<ReadonlyMap<string, RecoveryEntry>>(new Map());
  const [slots, setSlots] = useState<readonly { element: HTMLElement; fallback: boolean }[]>([]);
  const [chosen, setChosen] = useState<string | null>(null);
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
  const index = shownRecovery(queue, chosen);
  const slot = (slots.find(item => !item.fallback) ?? slots[0])?.element ?? null;
  const value = useMemo<RecoveryDockState>(() => ({
    publish, addSlot, slot, index, count: queue.length,
    shownId: queue[index]?.id ?? null,
    step: by => setChosen(queue[(index + by + queue.length) % queue.length]?.cause ?? null),
  }), [publish, addSlot, slot, index, queue]);
  return <RecoveryContext.Provider value={value}>{children}</RecoveryContext.Provider>;
}

/** The bottom slot. A `fallback` slot serves tab bodies that have no chat dock of their own. */
export function RecoveryDock({ fallback = false }: { fallback?: boolean }) {
  const scope = useContext(RecoveryContext);
  const addSlot = scope?.addSlot;
  const [element, setElement] = useState<HTMLElement | null>(null);
  useEffect(() => element && addSlot ? addSlot(element, fallback) : undefined, [element, addSlot, fallback]);
  const active = Boolean(scope && element && scope.slot === element && scope.count > 0);
  return <div className="ct-recovery" role={active ? "region" : undefined} aria-label={active ? "Chat problems" : undefined} data-agent-id="chat-recovery" data-active={active || undefined}
    onKeyDown={event => {
      if (!scope || scope.count < 2 || (event.target as HTMLElement).closest("input, textarea")) return;
      if (event.code === "ArrowLeft") scope.step(-1);
      else if (event.code === "ArrowRight") scope.step(1);
    }}>
    <div className="ct-recovery__lane" ref={setElement} />
  </div>;
}

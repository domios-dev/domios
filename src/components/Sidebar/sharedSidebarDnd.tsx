import { createContext, useContext, useLayoutEffect, useRef, type MutableRefObject, type ReactNode } from "react";
import type { ReorderHandlers } from "./sidebarReorderModel";

export const SharedSidebarHandlers = createContext<MutableRefObject<ReorderHandlers | null> | null>(null);

export function SharedSidebarRegistration({ handlers, children }: { handlers: ReorderHandlers; children: ReactNode }) {
  const shared = useContext(SharedSidebarHandlers);
  useLayoutEffect(() => {
    if (!shared) return;
    shared.current = handlers;
    return () => { if (shared.current === handlers) shared.current = null; };
  }, [shared, handlers]);
  return children;
}

export function SharedSidebarProvider({ children }: { children: (handlers: MutableRefObject<ReorderHandlers | null>) => ReactNode }) {
  const handlers = useRef<ReorderHandlers | null>(null);
  return <SharedSidebarHandlers.Provider value={handlers}>{children(handlers)}</SharedSidebarHandlers.Provider>;
}

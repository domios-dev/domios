import { createContext, useCallback, useContext, type RefObject } from "react";
import type { Tab } from "../../lib/types";

export interface SidebarSelectedRow {
  tabId: string;
  title: string;
  element: HTMLElement;
  /** The tab itself, so the cue can show its harness icon. */
  tab?: Tab;
}

export const SidebarSelectedRowContext = createContext<((row: SidebarSelectedRow) => () => void) | null>(null);

export function useSidebarSelectedRow<T extends HTMLElement>(
  tabId: string, title: string, selected: boolean, rowRef?: RefObject<T | null>, tab?: Tab,
) {
  const register = useContext(SidebarSelectedRowContext);
  const selectedRef = useCallback((element: T | null) => {
    if (!element || !register) return;
    if (rowRef) rowRef.current = element;
    const unregister = register({ tabId, title, element, tab });
    return () => {
      if (rowRef) rowRef.current = null;
      unregister();
    };
  }, [register, rowRef, tabId, title, tab]);
  return selected && register ? selectedRef : rowRef;
}

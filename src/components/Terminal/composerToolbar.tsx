import { createContext, useMemo, type ReactNode } from "react";
import type { Tab } from "../../lib/types";
import { TabStatusLineModelPicker } from "./StatusLineModelPicker";

export interface ComposerToolbarSlots {
  identity?: ReactNode;
  /** Present only while a running turn can be interrupted. */
  onStop?: () => void;
}

// Context rather than props: the memoized ChatComposer stays untouched by status changes.
export const ComposerToolbarContext = createContext<ComposerToolbarSlots>({});

export function ComposerToolbarProvider({ tab, label, onStop, children }: {
  tab?: Tab | null;
  label: string;
  onStop?: () => void;
  children: ReactNode;
}) {
  const value = useMemo(() => ({
    identity: tab && label ? <TabStatusLineModelPicker tab={tab} label={label} /> : undefined,
    onStop,
  }), [tab, label, onStop]);
  return <ComposerToolbarContext.Provider value={value}>{children}</ComposerToolbarContext.Provider>;
}

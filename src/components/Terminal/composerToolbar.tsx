import { createContext, memo, useMemo, useRef, type MutableRefObject, type ReactNode } from "react";
import type { Tab } from "../../lib/types";
import { TabStatusLineModelPicker } from "./StatusLineModelPicker";

export interface ComposerToolbarSlots {
  identity?: ReactNode;
  /** Present only while a running turn can be interrupted. */
  onStop?: () => void;
  /** Messages waiting behind the running turn: Stop ends the turn and sends them on. */
  queued?: number;
  /** The live agent status (dots and what it is doing), shown in the toolbar instead of a strip over the bubble. */
  status?: ReactNode;
}

// Context rather than props: the memoized ChatComposer stays untouched by status changes.
export const ComposerToolbarContext = createContext<ComposerToolbarSlots>({});
/** The current Stop, behind a ref that never changes, so Esc in the composer can press it without re-rendering it. */
export const ComposerStopRefContext = createContext<MutableRefObject<(() => void) | undefined>>({ current: undefined });

export const ComposerToolbarProvider = memo(function ComposerToolbarProvider({ tab, label, onStop, queued = 0, status, children }: {
  tab?: Tab | null;
  label: string;
  onStop?: () => void;
  queued?: number;
  status?: ReactNode;
  children: ReactNode;
}) {
  const value = useMemo(() => ({
    identity: tab && label ? <TabStatusLineModelPicker tab={tab} label={label} /> : undefined,
    onStop,
    queued,
    status,
  }), [tab, label, onStop, queued, status]);
  const stopRef = useRef(onStop);
  stopRef.current = onStop;
  return <ComposerStopRefContext.Provider value={stopRef}>
    <ComposerToolbarContext.Provider value={value}>{children}</ComposerToolbarContext.Provider>
  </ComposerStopRefContext.Provider>;
});

import { createContext, memo, useContext, useMemo, useRef, type MutableRefObject, type ReactNode } from "react";
import type { Tab } from "../../lib/types";
import { ComposerStopButton } from "./ComposerStopButton";
import { TabStatusLineModelPicker } from "./StatusLineModelPicker";

export interface ComposerToolbarSlots {
  identity?: ReactNode;
  /** Present only while a running turn can be interrupted. */
  onStop?: () => void;
  /** An open question must leave a way out, so a typed draft does not take Stop's place. */
  stopPinned?: boolean;
  /** Messages waiting behind the running turn: Stop ends the turn and sends them on. */
  queued?: number;
  /** The live agent status (dots and what it is doing), shown in the toolbar instead of a strip over the bubble. */
  status?: ReactNode;
}

const UNSET_STATUS = Symbol("unset-composer-toolbar-status");

// Context rather than props: the memoized ChatComposer stays untouched by status changes.
export const ComposerToolbarContext = createContext<ComposerToolbarSlots>({});
// Separate status channel so frequent tool/activity ticks never re-render ComposerActions or its hooks.
const ComposerToolbarStatusContext = createContext<ReactNode | typeof UNSET_STATUS>(UNSET_STATUS);
/** The current Stop, behind a ref that never changes, so Esc in the composer can press it without re-rendering it. */
export const ComposerStopRefContext = createContext<MutableRefObject<(() => void) | undefined>>({ current: undefined });

export const ComposerToolbarProvider = memo(function ComposerToolbarProvider({ tab, label, onStop, stopPinned = false, queued = 0, status, children }: {
  tab?: Tab | null;
  label: string;
  onStop?: () => void;
  stopPinned?: boolean;
  queued?: number;
  status?: ReactNode;
  children: ReactNode;
}) {
  const identity = useMemo(
    () => (tab && label ? <TabStatusLineModelPicker tab={tab} label={label} /> : undefined),
    [tab, label],
  );
  const value = useMemo<ComposerToolbarSlots>(() => ({
    identity,
    onStop,
    stopPinned,
    queued,
  }), [identity, onStop, stopPinned, queued]);
  const stopRef = useRef(onStop);
  stopRef.current = onStop;
  return <ComposerStopRefContext.Provider value={stopRef}>
    <ComposerToolbarContext.Provider value={value}>
      <ComposerToolbarStatusContext.Provider value={status}>
        {children}
      </ComposerToolbarStatusContext.Provider>
    </ComposerToolbarContext.Provider>
  </ComposerStopRefContext.Provider>;
});

export const ComposerToolbarIdentity = memo(function ComposerToolbarIdentity() {
  const { identity } = useContext(ComposerToolbarContext);
  return <>{identity}</>;
});

export const ComposerToolbarStatus = memo(function ComposerToolbarStatus({ hidden = false }: { hidden?: boolean }) {
  const dedicated = useContext(ComposerToolbarStatusContext);
  const fallback = useContext(ComposerToolbarContext).status;
  const status = dedicated === UNSET_STATUS ? fallback : dedicated;
  if (hidden || !status) return null;
  return <span className="ct-composer-toolbar-status">{status}</span>;
});

export const ComposerToolbarStop = memo(function ComposerToolbarStop({ hidden = false }: { hidden?: boolean }) {
  const { onStop, stopPinned, queued } = useContext(ComposerToolbarContext);
  if ((hidden && !stopPinned) || !onStop) return null;
  return <ComposerStopButton onStop={onStop} queued={queued} />;
});

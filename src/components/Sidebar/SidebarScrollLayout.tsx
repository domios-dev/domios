import { memo, useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefCallback } from "react";
import { usePhoneViewport } from "../../hooks/useSidebarViewport";
import { AgentIcon } from "../AgentIcon";
import { usePrefersReducedMotion } from "../brand/usePrefersReducedMotion";
import { SidebarSelectedRowContext, type SidebarSelectedRow } from "./sidebarSelectedRow";
import { useSidebarSelectionCue } from "./useSidebarSelectionCue";
import { t } from "../../i18n";

interface SidebarRowRegistry {
  register(row: SidebarSelectedRow): () => void;
  subscribe(listener: () => void): () => void;
  getSnapshot(): readonly SidebarSelectedRow[];
}

function createSidebarRowRegistry(): SidebarRowRegistry {
  let rows: readonly SidebarSelectedRow[] = [];
  const listeners = new Set<() => void>();
  const emit = () => { for (const listener of listeners) listener(); };
  return {
    register(row) {
      rows = [...rows, row];
      emit();
      return () => {
        const next = rows.filter(candidate => candidate !== row);
        if (next.length !== rows.length) {
          rows = next;
          emit();
        }
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot() {
      return rows;
    },
  };
}

interface SidebarScrollLayoutProps {
  activeTabId: string | null;
  children: (scrollRef: RefCallback<HTMLDivElement> | undefined) => ReactNode;
  scrollRef: RefCallback<HTMLDivElement>;
}

export function SidebarScrollLayout({ activeTabId, children, scrollRef }: SidebarScrollLayoutProps) {
  const phone = usePhoneViewport();
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const registryRef = useRef<SidebarRowRegistry | null>(null);
  if (!registryRef.current) registryRef.current = createSidebarRowRegistry();
  const registry = registryRef.current;
  const registerRow = useCallback((row: SidebarSelectedRow) => registry.register(row), [registry]);
  const attachScrollRoot = useCallback((element: HTMLDivElement | null) => {
    setRoot(element);
    const detach = scrollRef(element);
    if (!element) return;
    return () => {
      setRoot(null);
      if (typeof detach === "function") detach();
    };
  }, [scrollRef]);
  return <>
    <div ref={phone ? attachScrollRoot : undefined} className="ct-sidebar-scroll-shell">
      <SidebarSelectedRowContext.Provider value={registerRow}>
        {children(phone ? undefined : attachScrollRoot)}
      </SidebarSelectedRowContext.Provider>
    </div>
    <SidebarSelectionCue root={root} activeTabId={activeTabId} registry={registry} />
  </>;
}

const SidebarSelectionCue = memo(function SidebarSelectionCue({ root, activeTabId, registry }: {
  root: HTMLElement | null; activeTabId: string | null; registry: SidebarRowRegistry;
}) {
  const rows = useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot);
  const cue = useSidebarSelectionCue(root, activeTabId, rows);
  const reducedMotion = usePrefersReducedMotion();
  const keyboardReveal = useRef<SidebarSelectedRow | null>(null);
  useLayoutEffect(() => {
    const row = keyboardReveal.current;
    if (!row) return;
    if (cue?.row.element !== row.element) {
      keyboardReveal.current = null;
    } else if (!cue.visible) {
      keyboardReveal.current = null;
      const activation = row.element instanceof HTMLButtonElement ? row.element
        : row.element.querySelector<HTMLButtonElement>(".sidebar-tab-activation");
      activation?.focus({ preventScroll: true });
    }
  }, [cue]);

  if (!cue) return null;
  const content = <>
    {/* The tab's own harness icon names it at a glance; no status dot. */}
    {cue.row.tab && <AgentIcon tab={cue.row.tab} providerId={cue.row.tab.agent_type ?? undefined} className="ct-sidebar-selection-cue__icon" />}
    {cue.edge === "above" && <span className="ct-sidebar-selection-cue__arrow" aria-hidden="true">↑</span>}
    <span className="ct-sidebar-selection-cue__title">{cue.row.title}</span>
    {cue.edge === "below" && <span className="ct-sidebar-selection-cue__arrow" aria-hidden="true">↓</span>}
  </>;
  return <div className="ct-sidebar-selection-cue" data-edge={cue.edge} data-visible={cue.visible || undefined}
    style={cue.edge === "above" && cue.headerHeight ? { marginTop: cue.headerHeight } : undefined}>
    {cue.visible ? <button type="button" className="ct-sidebar-selection-cue__pill ct-focus-ring"
      aria-label={cue.edge === "above"
        ? t("Show selected tab, {title}, above", { title: cue.row.title })
        : t("Show selected tab, {title}, below", { title: cue.row.title })}
      onBlur={event => {
        if (event.relatedTarget) keyboardReveal.current = null;
      }}
      onClick={event => {
        if (event.detail === 0 && event.currentTarget === document.activeElement) keyboardReveal.current = cue.row;
        cue.row.element.scrollIntoView({ block: "nearest", behavior: reducedMotion ? "auto" : "smooth" });
      }}>
      {content}
    </button> : <span className="ct-sidebar-selection-cue__pill" aria-hidden="true">{content}</span>}
  </div>;
});

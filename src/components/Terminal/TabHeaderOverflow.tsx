import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { TAB_BAR_CONTROL_H } from "./tabBarConstants";
import { observeLayout } from "../../lib/layoutPhases";

type HeaderOverflowRead = { paneWidth: number } | { clipped: (readonly [Element, boolean])[] } | null;

function useHeaderOverflow(isActive: boolean, isFocused: boolean) {
  // One owned chips node moved into the in-tree panel; a portal container would cost every mounted tab a React listener set.
  const chipsRef = useRef<HTMLDivElement>(null);
  const inlineSlot = useRef<HTMLDivElement>(null);
  const panelSlot = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [count, setCount] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [paneWidth, setPaneWidth] = useState(0);
  const open = expanded && isActive && isFocused;

  useEffect(() => { if (!isActive || !isFocused) setExpanded(false); }, [isActive, isFocused]);

  useEffect(() => {
    if (!open) return;
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (target instanceof Node && trigger.current?.contains(target)) return;
      if (target instanceof Element && target.closest("[data-anchored-popover]") !== null) return;
      setExpanded(false);
    };
    const onBlur = () => setExpanded(false);
    document.addEventListener("focusin", onFocusIn, true);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("focusin", onFocusIn, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [open]);

  useLayoutEffect(() => {
    const inline = inlineSlot.current;
    const chips = chipsRef.current;
    const slot = open ? panelSlot.current : inline;
    const actions = inline?.parentElement;
    if (!slot || !inline || !actions || !chips) return;
    if (chips.parentElement !== slot) slot.append(chips);
    const restore = () => { if (chips.parentElement !== inline) inline.append(chips); };
    if (!isActive) return restore;
    if (open) panelSlot.current?.focus({ preventScroll: true });

    const bar = inline.closest(".ct-tab-top-bar");
    const read = (): HeaderOverflowRead => {
      const pane = bar?.getBoundingClientRect();
      if (open) {
        const end = trigger.current?.getBoundingClientRect().right;
        return pane && end !== undefined ? { paneWidth: Math.max(0, Math.min(pane.width - 32, end - pane.left - 8)) } : null;
      }
      const bounds = chips.getBoundingClientRect();
      if (bounds.width === 0) return null;
      const items = Array.from(chips.children);
      const boxes = items.map(item => item.getBoundingClientRect());
      const occupied = boxes.filter(box => box.width > 0);
      const firstBox = occupied.find(box => box.height > 0);
      const gap = parseFloat(getComputedStyle(chips).columnGap) || 0;
      const required = occupied.reduce((width, box) => width + box.width, 0) + gap * Math.max(0, occupied.length - 1);
      const triggerSpace = trigger.current
        ? trigger.current.getBoundingClientRect().width + (parseFloat(getComputedStyle(actions).columnGap) || 0)
        : 0;
      const allFit = trigger.current !== null && required <= bounds.width + triggerSpace + 0.5;
      return {
        clipped: items.map((item, index) => {
          const box = boxes[index];
          const wrapped = firstBox !== undefined && box.top >= firstBox.bottom - 0.5;
          return [item, !allFit && box.width > 0 && (wrapped || box.right > bounds.right + 0.5)] as const;
        }),
      };
    };
    const write = (overflow: HeaderOverflowRead) => {
      if (!overflow) return;
      if ("paneWidth" in overflow) {
        setPaneWidth(overflow.paneWidth);
        return;
      }
      for (const [item, hidden] of overflow.clipped) {
        if (item.hasAttribute("data-tab-chip-clipped") !== hidden) item.toggleAttribute("data-tab-chip-clipped", hidden);
      }
      setCount(overflow.clipped.filter(([, hidden]) => hidden).length);
    };
    const sizes = observeLayout({ read, write });
    const watch = () => {
      sizes?.disconnect();
      if (bar) sizes?.observe(bar);
      sizes?.observe(inline);
      for (const item of chips.children) sizes?.observe(item);
      write(read());
    };
    const mutations = new MutationObserver(watch);
    mutations.observe(chips, { childList: true, subtree: true, characterData: true });
    watch();
    return () => {
      sizes?.disconnect();
      mutations.disconnect();
      restore();
    };
  }, [isActive, open]);

  return { chipsRef, inlineSlot, panelSlot, trigger, count, open, paneWidth, setExpanded };
}

export function TabHeaderOverflow({
  children,
  isActive,
  isFocused = isActive,
}: {
  children: ReactNode;
  isActive: boolean;
  isFocused?: boolean;
}) {
  const { chipsRef, inlineSlot, panelSlot, trigger, count, open, paneWidth, setExpanded } = useHeaderOverflow(isActive, isFocused);
  const panelId = useId();
  const label = open ? "Hide tab details" : `Show all ${count} hidden details`;

  return <>
    <div ref={inlineSlot} className="ct-tab-top-bar__bubbles flex min-w-0 flex-1"><div ref={chipsRef}>{children}</div></div>
    {count > 0 && <>
      <button
        ref={trigger}
        type="button"
        data-bubbles-toggle="true"
        className="ct-bar-pill inline-flex shrink-0 items-center justify-center gap-0.5 px-2 text-xs"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? panelId : undefined}
        aria-label={label}
        title={label}
        onClick={() => setExpanded(!open)}
      >
        +{count}<ChevronDown size={12} aria-hidden />
      </button>
      <AnchoredPopover
        inline
        open={open}
        anchor={trigger}
        placement="bottom-end"
        gap={6}
        onClose={() => setExpanded(false)}
        style={{ maxWidth: paneWidth || undefined }}
      >
        <div
          ref={panelSlot}
          id={panelId}
          role="dialog"
          aria-label="Tab details"
          tabIndex={-1}
          className="ct-menu ct-tab-top-bar__overflow"
          style={{ ["--ct-tab-pill-h" as string]: `${TAB_BAR_CONTROL_H}px` }}
        />
      </AnchoredPopover>
    </>}
  </>;
}

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { ChevronDown } from "lucide-react";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { TAB_BAR_CONTROL_H } from "./tabBarConstants";
import { computeHeaderOverflowHidden } from "./tabHeaderOverflowModel";

function measureChipIntrinsicWidth(item: Element, box: DOMRect): number {
  if (box.width <= 0 && box.height <= 0) return 0;
  const baseWidth = item.scrollWidth > Math.ceil(box.width) + 1 ? item.scrollWidth : box.width;
  let extra = 0;
  for (const child of item.querySelectorAll("*")) {
    const overflow = child.scrollWidth - child.clientWidth;
    if (overflow <= 1) continue;
    const position = getComputedStyle(child).position;
    if (position === "absolute" || position === "fixed") continue;
    extra += overflow;
  }
  return baseWidth + extra;
}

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
    const measure = () => {
      const pane = bar?.getBoundingClientRect();
      if (open) {
        const end = trigger.current?.getBoundingClientRect().right;
        if (pane && end !== undefined) {
          setPaneWidth(Math.max(0, Math.min(pane.width - 32, end - pane.left - 8)));
        }
        return;
      }
      const bounds = chips.getBoundingClientRect();
      const overflowing = trigger.current !== null;
      const triggerWidth = trigger.current?.getBoundingClientRect().width ?? 0;
      if (bounds.width === 0 && triggerWidth === 0) return;
      const triggerSpace = triggerWidth > 0
        ? triggerWidth + (parseFloat(getComputedStyle(actions).columnGap) || 0)
        : 0;
      // When inlineSlot is squeezed to 0 px, bounds.width + triggerSpace overestimates true available width.
      const availableWidth = bounds.width > 0 ? bounds.width + triggerSpace : 0;
      const items = Array.from(chips.children);
      const boxes = items.map((item) => item.getBoundingClientRect());
      const chipWidths = items.map((item, index) => measureChipIntrinsicWidth(item, boxes[index]));
      const inFlow = items.map((item) => getComputedStyle(item).display !== "none");
      const firstBox = boxes.find((box) => box.width > 0 && box.height > 0);
      const domClipped = new Set<number>();
      items.forEach((_, index) => {
        if (!(chipWidths[index] > 0)) return;
        const box = boxes[index];
        const wrapped = firstBox !== undefined && box.top >= firstBox.bottom - 0.5;
        const clippedRight = box.right > bounds.right + 0.5;
        const squeezedOut = box.width <= 0 && box.height > 0;
        if (wrapped || clippedRight || squeezedOut) domClipped.add(index);
      });
      const gap = parseFloat(getComputedStyle(chips).columnGap) || 0;
      const hidden = computeHeaderOverflowHidden({
        chipWidths,
        availableWidth,
        triggerWidth: triggerSpace,
        gap,
        overflowing,
        domClipped,
        inFlow,
      });
      items.forEach((item, index) => {
        const clipped = hidden.has(index);
        if (item.hasAttribute("data-tab-chip-clipped") !== clipped) {
          item.toggleAttribute("data-tab-chip-clipped", clipped);
        }
      });
      setCount(hidden.size);
    };
    let observed = false;
    const sizes = new ResizeObserver(() => {
      // The first delivery after (re)observing replaces a synchronous measure; it still commits before paint.
      if (observed) measure();
      else flushSync(measure);
      observed = true;
    });
    const watch = () => {
      sizes.disconnect();
      observed = false;
      if (bar) sizes.observe(bar);
      sizes.observe(inline);
      for (const item of chips.children) sizes.observe(item);
    };
    const mutations = new MutationObserver(watch);
    mutations.observe(chips, { childList: true, subtree: true, characterData: true });
    watch();
    return () => {
      sizes.disconnect();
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

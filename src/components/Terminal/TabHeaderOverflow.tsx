import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { ChevronDown } from "lucide-react";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { TAB_BAR_CONTROL_H } from "./tabBarConstants";
import { t, tp } from "../../i18n";

export const OVERFLOW_EXIT_HYSTERESIS_PX = 3;

export interface HeaderOverflowExitInput {
  hasTrigger: boolean;
  inlineWidth: number;
  triggerSpace: number;
  chipWidths: readonly number[];
  inFlowCount: number;
  gap: number;
  enterWidth: number | null;
}

export function canExitHeaderOverflow({
  hasTrigger,
  inlineWidth,
  triggerSpace,
  chipWidths,
  inFlowCount,
  gap,
  enterWidth,
}: HeaderOverflowExitInput): boolean {
  if (!hasTrigger || !(inlineWidth > 0)) return false;
  const fullWidth = inlineWidth + Math.max(0, triggerSpace);
  if (enterWidth !== null && fullWidth < enterWidth + OVERFLOW_EXIT_HYSTERESIS_PX) {
    return false;
  }
  const safeGap = Math.max(0, gap);
  let chipSum = 0;
  let positiveCount = 0;
  for (const width of chipWidths) {
    if (width > 0) {
      chipSum += width;
      positiveCount += 1;
    }
  }
  const gapCount = Math.max(0, Math.max(inFlowCount, positiveCount) - 1);
  const required = chipSum + safeGap * gapCount;
  return required <= fullWidth - OVERFLOW_EXIT_HYSTERESIS_PX;
}

function useHeaderOverflow(isActive: boolean, isFocused: boolean) {
  // One owned chips node moved into the in-tree panel; a portal container would cost every mounted tab a React listener set.
  const chipsRef = useRef<HTMLDivElement>(null);
  const inlineSlot = useRef<HTMLDivElement>(null);
  const panelSlot = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const enterWidthRef = useRef<number | null>(null);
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
      const hasTrigger = trigger.current !== null;
      const triggerWidth = trigger.current?.getBoundingClientRect().width ?? 0;
      if (bounds.width === 0 && triggerWidth === 0) return;
      const triggerSpace = triggerWidth > 0
        ? triggerWidth + (parseFloat(getComputedStyle(actions).columnGap) || 0)
        : 0;
      const items = Array.from(chips.children);
      const boxes = items.map(item => item.getBoundingClientRect());
      const chipWidths = items.map((item, index) => {
        const box = boxes[index];
        if (box.width <= 0 && box.height <= 0) return 0;
        return Math.max(box.width, item.scrollWidth);
      });
      const inFlowCount = items.filter(item => getComputedStyle(item).display !== "none").length;
      const gap = parseFloat(getComputedStyle(chips).columnGap) || 0;
      const allFit = canExitHeaderOverflow({
        hasTrigger,
        inlineWidth: bounds.width,
        triggerSpace,
        chipWidths,
        inFlowCount,
        gap,
        enterWidth: enterWidthRef.current,
      });
      const firstBox = boxes.find(box => box.width > 0 && box.height > 0);
      let clipped = 0;
      items.forEach((item, index) => {
        const box = boxes[index];
        const squeezedOut = box.width <= 0 && box.height > 0 && chipWidths[index] > 0;
        const wrapped = firstBox !== undefined && box.top >= firstBox.bottom - 0.5;
        const clippedRight = box.right > bounds.right + 0.5;
        const hidden = !allFit && (squeezedOut || (box.width > 0 && (wrapped || clippedRight)));
        if (item.hasAttribute("data-tab-chip-clipped") !== hidden) {
          item.toggleAttribute("data-tab-chip-clipped", hidden);
        }
        if (hidden) clipped += 1;
      });
      if (clipped > 0 && !hasTrigger) {
        enterWidthRef.current = bounds.width + triggerSpace;
      } else if (clipped === 0) {
        enterWidthRef.current = null;
      }
      setCount(clipped);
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
    const mutations = new MutationObserver(() => {
      enterWidthRef.current = null;
      watch();
    });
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
  const label = open ? t("Hide tab details") : tp("Show all {count} hidden details", "Show all {count} hidden details", count);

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

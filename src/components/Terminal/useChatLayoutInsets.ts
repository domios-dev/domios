import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { syncChatTimeGutter } from "./chatTimeGutter";
import { chatScrollDiagnostic } from "./chatScrollDiagnostic";
import { barMutationsAffectFloating, chatFloatingBottomInset } from "./chatLayoutInsets";
import { CHAT_READABLE_WIDTH_REM } from "./chatLayoutTokens";
import { observeLayout } from "../../lib/layoutPhases";

/** Things that sit on the bubble but overlay the transcript; the transcript keeps that much extra room at its end. */
const FLOATING_OVER_TRANSCRIPT = ".ct-ctx-pill, .ct-agent-stop, .ct-composer-status .ct-agent-row";

export function useChatLayoutInsets(rootRef: RefObject<HTMLDivElement | null>, active = true): number {
  const previousInset = useRef(0);
  const [inset, setInset] = useState(0);
  useLayoutEffect(() => {
    if (!active) return;
    const root = rootRef.current;
    const bar = root?.querySelector<HTMLElement>(".ct-chat-bottom-bar");
    if (!root || !bar) return;
    const surface = root.querySelector<HTMLElement>(".ct-chat-surface");
    // The composer's own lane, not the status tab (which also carries the lane class but sits offset on the bubble).
    const lane = bar.querySelector<HTMLElement>(".ct-composer-dock .ct-composer-lane") ?? bar.querySelector<HTMLElement>(".ct-composer-lane");
    const timeMeasure = document.createElement("span");
    timeMeasure.className = "ct-chat-message-time ct-chat-time-measure";
    timeMeasure.textContent = "00:00";
    timeMeasure.setAttribute("aria-hidden", "true");
    root.append(timeMeasure);
    const measureTimeGutter = () => {
      if (!surface) return;
      const bounds = surface.getBoundingClientRect();
      const rootFontSize = Number.parseFloat(window.getComputedStyle(root).fontSize);
      const columnWidth = CHAT_READABLE_WIDTH_REM * rootFontSize;
      syncChatTimeGutter(surface, bounds.width, Math.max(0, (lane ?? bar).getBoundingClientRect().left - bounds.left), timeMeasure.getBoundingClientRect().width, columnWidth);
    };
    let delivered = false;
    const read = () => {
      // Read all layout geometry before mutating styles/attributes to prevent forced reflows.
      const surfaceBounds = surface?.getBoundingClientRect();
      return {
        surfaceBounds,
        laneLeft: surface ? (lane ?? bar).getBoundingClientRect().left : 0,
        rootFontSize: surface ? Number.parseFloat(window.getComputedStyle(root).fontSize) : 0,
        timeWidth: surface ? timeMeasure.getBoundingClientRect().width : 0,
        barTop: bar.getBoundingClientRect().top,
        tops: Array.from(bar.querySelectorAll<HTMLElement>(FLOATING_OVER_TRANSCRIPT))
          .filter((element) => element.getClientRects().length && window.getComputedStyle(element).visibility !== "hidden")
          .map((element) => element.getBoundingClientRect().top),
      };
    };
    const apply = ({ surfaceBounds, laneLeft, rootFontSize, timeWidth, barTop, tops }: ReturnType<typeof read>) => {
      if (surface && surfaceBounds) {
        syncChatTimeGutter(
          surface,
          surfaceBounds.width,
          Math.max(0, laneLeft - surfaceBounds.left),
          timeWidth,
          CHAT_READABLE_WIDTH_REM * rootFontSize,
        );
      }
      const next = chatFloatingBottomInset(barTop, tops);
      const changed = next !== previousInset.current;
      if (changed) {
        chatScrollDiagnostic(root.dataset.tabId ?? "chat", "inset", { before: previousInset.current, inset: next, barTop });
        previousInset.current = next;
      }
      return { next, changed };
    };
    const measureAndSet = () => setInset(apply(read()).next);
    const resize = observeLayout({
      read,
      write: (geometry) => {
        const { next, changed } = apply(geometry);
        // The activation's first delivery stands in for a layout-effect measure, so its inset still commits before paint.
        if (!delivered && changed) flushSync(() => setInset(next));
        else setInset(next);
        delivered = true;
      },
    });
    resize?.observe(bar);
    if (surface) resize?.observe(surface);
    if (lane) resize?.observe(lane);
    resize?.observe(timeMeasure);
    bar.querySelectorAll(FLOATING_OVER_TRANSCRIPT).forEach((element) => resize?.observe(element));
    const mutations = new window.MutationObserver((records) => {
      if (!barMutationsAffectFloating(records, FLOATING_OVER_TRANSCRIPT)) return;
      bar.querySelectorAll(FLOATING_OVER_TRANSCRIPT).forEach((element) => resize?.observe(element));
      measureAndSet();
    });
    mutations.observe(bar, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "aria-hidden"] });
    let transcriptFrame: number | null = null;
    const scheduleTimeGutter = () => {
      if (typeof window.requestAnimationFrame !== "function") {
        measureTimeGutter();
        return;
      }
      if (transcriptFrame !== null) return;
      transcriptFrame = window.requestAnimationFrame(() => {
        transcriptFrame = null;
        measureTimeGutter();
      });
    };
    const transcript = new window.MutationObserver(scheduleTimeGutter);
    if (surface) transcript.observe(surface, { childList: true, subtree: true });
    if (!resize) window.addEventListener("resize", measureAndSet);
    // With a ResizeObserver, its first delivery (after layout, before paint) takes the activation measure.
    if (!resize) measureAndSet();
    return () => {
      resize?.disconnect();
      mutations.disconnect();
      transcript.disconnect();
      if (transcriptFrame !== null) window.cancelAnimationFrame(transcriptFrame);
      if (!resize) window.removeEventListener("resize", measureAndSet);
      timeMeasure.remove();
    };
  }, [rootRef, active]);
  return inset;
}

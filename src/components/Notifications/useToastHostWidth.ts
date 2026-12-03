import { useLayoutEffect, useRef } from "react";
import { toastStackTop } from "./toastPlacement";

function visibleObstacles(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>("[data-toast-obstacle]")].filter((element) => {
    if (element.closest("[inert], [aria-hidden='true']")) return false;
    const style = window.getComputedStyle?.(element);
    return !style || (style.display !== "none" && style.visibility !== "hidden");
  });
}

function containsObstacle(node: Node): boolean {
  return node instanceof Element
    && (node.hasAttribute("data-toast-obstacle") || node.querySelector("[data-toast-obstacle]") !== null);
}

function affectsObstacles(record: MutationRecord): boolean {
  if (record.type === "attributes") return containsObstacle(record.target);
  return [...record.addedNodes, ...record.removedNodes].some(containsObstacle);
}

export function useToastHostWidth(count: number) {
  const hostRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const resize = () => {
      const obstacles = visibleObstacles();
      if (obstacles.length) {
        if (host.style.position !== "fixed") host.style.position = "fixed";
        const nextTop = `${toastStackTop(host.getBoundingClientRect(), obstacles.map((element) => element.getBoundingClientRect()))}px`;
        if (host.style.top !== nextTop) host.style.top = nextTop;
        if (host.style.marginTop !== "0px" && host.style.marginTop !== "0") host.style.marginTop = "0";
      }
      const nextMaxWidth = `${Math.max(0, host.getBoundingClientRect().right - 8)}px`;
      if (host.style.maxWidth !== nextMaxWidth) host.style.maxWidth = nextMaxWidth;
    };
    const resizeObserver = typeof window.ResizeObserver === "function" ? new window.ResizeObserver(resize) : null;
    const syncObserved = () => {
      resizeObserver?.disconnect();
      resizeObserver?.observe(host);
      for (const element of document.querySelectorAll("[data-toast-obstacle]")) resizeObserver?.observe(element);
    };
    syncObserved();
    resize();
    const mutationObserver = typeof MutationObserver === "function" && document.body
      ? new MutationObserver((records) => {
          if (!records.some(affectsObstacles)) return;
          syncObserved();
          resize();
        })
      : null;
    // Streaming chat churns style/class and child nodes constantly; react only to obstacle visibility changes.
    mutationObserver?.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-toast-obstacle", "inert", "aria-hidden", "hidden"],
    });
    window.addEventListener("resize", resize);
    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener("resize", resize);
    };
  }, [count]);
  return hostRef;
}

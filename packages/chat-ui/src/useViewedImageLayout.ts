import { useLayoutEffect, useState, type RefObject } from "react";
import { CHAT_IMAGE_REVEAL } from "./revealChatDisclosures";

export function useViewedImageLayout(anchor: RefObject<HTMLElement | null>, enabled: boolean) {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = anchor.current;
    if (!enabled || !element) return;
    const measure = () => setWidth(element.clientWidth);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [anchor, enabled]);
  const narrow = width > 0 && width <= 480;
  const columns = width > 0 ? Math.max(1, Math.floor((width + 8) / (narrow ? 160 : 200))) : 4;
  return { narrow, capacity: columns * (narrow ? 2 : 1) };
}

export function useViewedImageReveal(anchor: RefObject<HTMLElement | null>, enabled: boolean, open: (index: number) => void) {
  useLayoutEffect(() => {
    const element = anchor.current;
    if (!enabled || !element) return;
    const reveal = (event: Event) => {
      const target = event.target as HTMLElement;
      const index = Number(target.dataset.chatImageIndex);
      if (Number.isInteger(index) && index >= 0) open(index);
    };
    element.addEventListener(CHAT_IMAGE_REVEAL, reveal);
    return () => element.removeEventListener(CHAT_IMAGE_REVEAL, reveal);
  }, [anchor, enabled, open]);
}

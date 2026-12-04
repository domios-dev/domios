import { useLayoutEffect, type RefObject } from "react";

export function useComposerHeight(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const shell = ref.current;
    // A chat tab has no terminal wrapper; its chat shell carries the values for the transcript's floating controls.
    const root = shell?.closest<HTMLElement>('[data-testid="terminal-tab"]') ?? shell?.closest<HTMLElement>(".ct-chat-shell");
    if (!shell || !root) return;
    const surface = shell.closest<HTMLElement>("[data-composer-height-surface]") ?? shell;
    const publish = () => {
      const top = surface.getBoundingClientRect().top;
      const bubble = surface.querySelector<HTMLElement>(".ct-chat-bottom-bar");
      root.style.setProperty("--ct-composer-height", `${Math.ceil(surface.getBoundingClientRect().height)}px`);
      // What sits above the bubble (status strip, update notice), so floating controls can sit against the bubble itself.
      root.style.setProperty("--ct-composer-above", `${bubble ? Math.max(0, Math.floor(bubble.getBoundingClientRect().top - top)) : 0}px`);
    };
    publish();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(publish);
    observer?.observe(surface);
    return () => { observer?.disconnect(); root.style.removeProperty("--ct-composer-height"); root.style.removeProperty("--ct-composer-above"); };
  }, [ref]);
}

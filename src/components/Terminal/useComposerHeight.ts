import { useLayoutEffect, type RefObject } from "react";
import { observeLayout } from "../../lib/layoutPhases";

export function useComposerHeight(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const shell = ref.current;
    // A chat tab has no terminal wrapper; its chat shell carries the values for the transcript's floating controls.
    const root = shell?.closest<HTMLElement>('[data-testid="terminal-tab"]') ?? shell?.closest<HTMLElement>(".ct-chat-shell");
    if (!shell || !root) return;
    const surface = shell.closest<HTMLElement>("[data-composer-height-surface]") ?? shell;
    const read = () => {
      const bounds = surface.getBoundingClientRect();
      const bubble = surface.querySelector<HTMLElement>(".ct-chat-bottom-bar");
      return { height: bounds.height, above: bubble ? bubble.getBoundingClientRect().top - bounds.top : 0 };
    };
    const write = ({ height, above }: ReturnType<typeof read>) => {
      root.style.setProperty("--ct-composer-height", `${Math.ceil(height)}px`);
      // What sits above the bubble (status strip, update notice), so floating controls can sit against the bubble itself.
      root.style.setProperty("--ct-composer-above", `${Math.max(0, Math.floor(above))}px`);
    };
    write(read());
    const observation = observeLayout({ read, write });
    observation?.observe(surface);
    return () => { observation?.disconnect(); root.style.removeProperty("--ct-composer-height"); root.style.removeProperty("--ct-composer-above"); };
  }, [ref]);
}

import { useLayoutEffect, useRef } from "react";
import { signInOverlayBounds } from "./signInOverlayBounds";

export function useComposerSignInBounds(covered: boolean) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    const editor = editorRef.current;
    if (!covered || !surface || !editor) return;
    let card: HTMLElement | null = null;
    const measure = () => {
      const next = editor.querySelector<HTMLElement>(".ct-composer-card") ?? editor;
      if (next !== card) {
        if (card) resize?.unobserve(card);
        card = next;
        resize?.observe(card);
      }
      const surfaceBox = surface.getBoundingClientRect();
      const cardBox = next.getBoundingClientRect();
      if (surfaceBox.width <= 0 || cardBox.width <= 0) return;
      const viewport = window.visualViewport;
      const bounds = signInOverlayBounds(surfaceBox, cardBox, {
        top: viewport?.offsetTop ?? 0, height: viewport?.height ?? window.innerHeight,
      });
      for (const [name, value] of Object.entries(bounds)) {
        const property = `--ct-sign-in-${name}`;
        const text = `${value}px`;
        if (surface.style.getPropertyValue(property) !== text) surface.style.setProperty(property, text);
      }
    };
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    resize?.observe(surface);
    const children = typeof MutationObserver === "undefined" ? null : new MutationObserver(measure);
    children?.observe(editor, { childList: true, subtree: true });
    const viewport = window.visualViewport;
    measure();
    window.addEventListener("resize", measure);
    viewport?.addEventListener("resize", measure);
    viewport?.addEventListener("scroll", measure);
    return () => {
      resize?.disconnect(); children?.disconnect();
      window.removeEventListener("resize", measure);
      viewport?.removeEventListener("resize", measure);
      viewport?.removeEventListener("scroll", measure);
    };
  }, [covered]);
  return { surfaceRef, editorRef };
}

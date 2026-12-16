function findClickedAnchor(event: Event): HTMLAnchorElement | null {
  if (typeof event.composedPath === "function") {
    for (const node of event.composedPath()) {
      if (
        node instanceof Element
        && node.tagName.toLowerCase() === "a"
        && node.hasAttribute("href")
      ) {
        return node as HTMLAnchorElement;
      }
    }
  }
  const target = event.target;
  if (target instanceof Element) {
    return target.closest<HTMLAnchorElement>("a[href]");
  }
  return null;
}

function resolveUnhandledExternalHref(anchor: HTMLAnchorElement, baseUrl: string, currentOrigin: string): string | null {
  if (anchor.hasAttribute("download")) return null;
  const raw = (anchor.getAttribute("href") ?? "").trim();
  if (!raw || raw.startsWith("#")) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw, baseUrl);
  } catch {
    return null;
  }
  if (parsed.protocol === "mailto:" || parsed.protocol === "tel:") {
    return parsed.pathname.trim().length > 0 ? parsed.href : null;
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    return parsed.origin !== currentOrigin ? parsed.href : null;
  }
  return null;
}

/**
 * Top-level fallback for external anchors without their own click handler (e.g. `<a target="_blank">`).
 * Runs in bubble phase so `MarkdownLink` and component handlers calling `preventDefault()` win with zero double opens,
 * and requires `event.isTrusted` so synthetic `mailto:`/`tel:` anchor clicks never recurse.
 */
export function installExternalLinkHandler(
  openUrl: (url: string) => unknown,
  target: EventTarget = document,
): () => void {
  const onActivate = (event: Event) => {
    if (!(event instanceof MouseEvent) || event.defaultPrevented || !event.isTrusted) return;
    if (event.type === "click" && event.button !== 0) return;
    if (event.type === "auxclick" && event.button !== 1) return;
    const anchor = findClickedAnchor(event);
    if (!anchor) return;
    const href = resolveUnhandledExternalHref(anchor, window.location.href, window.location.origin);
    if (!href) return;
    if (event.type === "click") {
      const selection = window.getSelection?.();
      if (selection && !selection.isCollapsed && selection.toString().length > 0) {
        event.preventDefault();
        return;
      }
    }
    event.preventDefault();
    void Promise.resolve(openUrl(href)).catch(() => {});
  };

  target.addEventListener("click", onActivate, false);
  target.addEventListener("auxclick", onActivate, false);
  return () => {
    target.removeEventListener("click", onActivate, false);
    target.removeEventListener("auxclick", onActivate, false);
  };
}

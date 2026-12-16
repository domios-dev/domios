type VisibilityListener = (visible: boolean) => void;

let sharedObserver: IntersectionObserver | null = null;
const listeners = new Map<Element, VisibilityListener>();

function ensureObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver === "undefined") return null;
  if (!sharedObserver) {
    sharedObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          listeners.get(entry.target)?.(entry.isIntersecting);
        }
      },
      { threshold: 0 },
    );
  }
  return sharedObserver;
}

/** Shares one viewport IntersectionObserver across all animated indicators so scrolled-out
 *  dots pause on the compositor without allocating an observer per row. */
export function observeElementVisibility(
  element: Element,
  onChange: VisibilityListener,
): () => void {
  const observer = ensureObserver();
  if (!observer) return () => {};
  listeners.set(element, onChange);
  observer.observe(element);
  return () => {
    listeners.delete(element);
    observer.unobserve(element);
    if (listeners.size === 0 && sharedObserver) {
      sharedObserver.disconnect();
      sharedObserver = null;
    }
  };
}

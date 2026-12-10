import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";

/** Shows an owned node inside `target`, moving it back home on cleanup. React listens for every event type on each
 *  portal container; a moved node adds no listener. `target` must stay inside the same React root or portal container. */
export function useMoveIntoSlot(node: RefObject<HTMLElement | null>, target: HTMLElement | null): void {
  useLayoutEffect(() => {
    const moved = node.current;
    const home = moved?.parentElement;
    if (!moved || !home || !target || target === home) return;
    target.append(moved);
    return () => { home.append(moved); };
  }, [node, target]);
}

/** A listener-free alternative to `createPortal(children, target)` for a target inside this same React tree. */
export function SlotContent({ target, children }: { target: HTMLElement; children: ReactNode }) {
  const node = useRef<HTMLDivElement>(null);
  useMoveIntoSlot(node, target);
  return <div hidden><div ref={node} style={{ display: "contents" }}>{children}</div></div>;
}

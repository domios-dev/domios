import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

export function TabContentPortal({ host, children }: { host: HTMLElement | null; children: ReactNode }) {
  const home = useRef<HTMLDivElement>(null);
  const [container] = useState(() => {
    const node = document.createElement("div");
    node.className = "h-full w-full";
    return node;
  });
  useLayoutEffect(() => {
    (host ?? home.current)?.appendChild(container);
    return () => container.remove();
  }, [container, host]);

  return <>
    <div ref={home} className="h-full w-full" />
    {createPortal(children, container)}
  </>;
}

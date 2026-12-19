import { useEffect, useRef, useState } from "react";
import { observeElementVisibility } from "./elementVisibilityObserver";

export function MotionInlineDots({ className }: { className: string }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [onScreen, setOnScreen] = useState(true);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    return observeElementVisibility(node, setOnScreen);
  }, []);

  return (
    <span
      ref={ref}
      className={className}
      data-active="true"
      data-motion={!onScreen ? "paused" : undefined}
      aria-hidden="true"
    >
      <i />
      <i />
      <i />
    </span>
  );
}

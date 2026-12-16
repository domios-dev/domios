import { useEffect, useRef, useState } from "react";
import { BrandMark } from "../brand/BrandMark";
import { observeElementVisibility } from "./elementVisibilityObserver";

export interface BusyBrandProps {
  size?: number;
  active?: boolean;
}

/** Breathing brand mark for restoring/busy headers; pauses automatically when scrolled out of view. */
export function BusyBrand({ size = 16, active = true }: BusyBrandProps) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [onScreen, setOnScreen] = useState(true);

  useEffect(() => {
    const node = ref.current;
    if (!active || !node) {
      setOnScreen(true);
      return;
    }
    return observeElementVisibility(node, setOnScreen);
  }, [active]);

  return (
    <span
      ref={ref}
      className="ct-busy-brand"
      aria-hidden="true"
      data-active={active ? "true" : undefined}
      data-motion={active && !onScreen ? "paused" : undefined}
    >
      <BrandMark size={size} />
    </span>
  );
}

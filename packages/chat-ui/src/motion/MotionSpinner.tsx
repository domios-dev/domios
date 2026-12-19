import { useEffect, useRef, useState, type CSSProperties } from "react";
import { observeElementVisibility } from "./elementVisibilityObserver";

export interface MotionSpinnerProps {
  size?: number;
  active?: boolean;
  className?: string;
  style?: CSSProperties;
  title?: string;
  "aria-label"?: string;
  "data-testid"?: string;
}

/** Shared 12 fps APNG spinner that inherits currentColor and swaps to its still
 *  frame when scrolled out of view, hidden, or under prefers-reduced-motion. */
export function MotionSpinner({
  size = 12,
  active = true,
  className,
  style,
  title,
  "aria-label": ariaLabel,
  "data-testid": testId,
}: MotionSpinnerProps) {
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
      className={className ? `ct-motion-spinner ${className}` : "ct-motion-spinner"}
      data-active={active ? "true" : "false"}
      data-motion={active && !onScreen ? "paused" : undefined}
      data-testid={testId}
      role={ariaLabel ? "img" : undefined}
      aria-label={ariaLabel}
      aria-hidden={ariaLabel ? undefined : true}
      title={title}
      style={{ width: size, height: size, ...style }}
    />
  );
}

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { AnchoredPopover } from "./AnchoredPopover";
import type { FloatingPlacement } from "./floatingPosition";

interface FloatingTooltipProps {
  content: ReactNode;
  children: ReactNode;
  placement?: FloatingPlacement;
  className?: string;
  style?: CSSProperties;
  tooltipClassName?: string;
  tooltipStyle?: CSSProperties;
  touchMode?: boolean;
  disabled?: boolean;
  focusable?: boolean;
  hoverDelay?: number;
  longPressDelay?: number;
  boundarySelector?: string;
}

export function FloatingTooltip({
  content,
  children,
  placement = "top-start",
  className,
  style,
  tooltipClassName,
  tooltipStyle,
  touchMode = false,
  disabled = false,
  focusable = true,
  hoverDelay = 0,
  longPressDelay,
  boundarySelector,
}: FloatingTooltipProps) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const tooltipId = useId();
  const [open, setOpen] = useState(false);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const press = useRef<{ x: number; y: number } | null>(null);
  const suppressClick = useRef(false);
  const touchFocus = useRef(false);
  const clearTimers = useCallback(() => {
    if (hoverTimer.current !== null) clearTimeout(hoverTimer.current);
    if (pressTimer.current !== null) clearTimeout(pressTimer.current);
    hoverTimer.current = pressTimer.current = null;
  }, []);
  useEffect(() => clearTimers, [clearTimers]);

  const show = useCallback(() => {
    if (!disabled) setOpen(true);
  }, [disabled]);
  const hide = useCallback(() => { clearTimers(); setOpen(false); }, [clearTimers]);

  useEffect(() => {
    if (disabled) { clearTimers(); setOpen(false); }
  }, [disabled, clearTimers]);

  const label = typeof content === "string" ? content : undefined;
  const tipClassName = [
    "max-h-[40vh] overflow-auto rounded-lg border px-3 py-2 text-[12px] leading-5 shadow-[0_14px_34px_rgba(0,0,0,0.42)] backdrop-blur-xl",
    tooltipClassName,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <>
      <span
        ref={anchorRef}
        tabIndex={disabled || !focusable ? undefined : 0}
        className={className}
        style={style}
        onPointerEnter={(event) => {
          if (event.pointerType !== "mouse") return;
          touchFocus.current = false;
          clearTimers();
          if (hoverDelay > 0) hoverTimer.current = setTimeout(show, hoverDelay);
          else show();
        }}
        onPointerLeave={(event) => {
          clearTimers();
          press.current = null;
          if (event.pointerType === "mouse") setOpen(false);
        }}
        onFocus={() => { if (!touchFocus.current) { clearTimers(); show(); } }}
        onBlur={() => { clearTimers(); touchFocus.current = false; setOpen(false); }}
        onKeyDown={() => { touchFocus.current = false; suppressClick.current = false; }}
        onPointerDown={(event) => {
          suppressClick.current = false;
          if (event.pointerType !== "touch" || longPressDelay === undefined || disabled) return;
          clearTimers();
          touchFocus.current = true;
          press.current = { x: event.clientX, y: event.clientY };
          pressTimer.current = setTimeout(() => { suppressClick.current = true; show(); }, longPressDelay);
        }}
        onPointerMove={(event) => {
          if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 8) { clearTimers(); press.current = null; }
        }}
        onPointerUp={() => { clearTimers(); press.current = null; }}
        onPointerCancel={() => { clearTimers(); press.current = null; suppressClick.current = false; }}
        onClickCapture={(event) => {
          if (!suppressClick.current) return;
          event.preventDefault();
          event.stopPropagation();
          suppressClick.current = false;
        }}
        onClick={(event) => {
          if (!touchMode || disabled) return;
          event.stopPropagation();
          if (open) {
            setOpen(false);
          } else {
            show();
          }
        }}
        aria-label={label}
        aria-describedby={open ? tooltipId : undefined}
      >
        {children}
      </span>
      <AnchoredPopover open={open} anchor={anchorRef} placement={placement} gap={8} onClose={hide} boundarySelector={boundarySelector}>
          <div
            id={tooltipId}
            role="tooltip"
            className={tipClassName}
            style={{
              width: "26.25rem",
              background: "color-mix(in srgb, var(--ct-bg, #0d1117) 88%, black 12%)",
              borderColor: "color-mix(in srgb, var(--ct-muted-fg, #8b949e) 24%, transparent)",
              color: "var(--ct-fg)",
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
              ...tooltipStyle,
            }}
          >
            {content}
          </div>
      </AnchoredPopover>
    </>
  );
}

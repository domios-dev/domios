import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { FloatingPlacement } from "./floatingPosition";
import { useAnchoredPopoverPosition, type PopoverAnchor } from "./useAnchoredPopoverPosition";
import { dismissOnEscape } from "./useEscapeDismissal";
import { useChatBlockActivity } from "./blocks/liveBinding";
import { useFullscreenViewer } from "./FullscreenOverlay";

const PopoverVisibilityContext = createContext(true);

export function AnchoredPopoverVisibility({ visible, children }: { visible: boolean; children: ReactNode }) {
  const parentVisible = useContext(PopoverVisibilityContext);
  return <PopoverVisibilityContext.Provider value={parentVisible && visible}>{children}</PopoverVisibilityContext.Provider>;
}

export interface AnchoredPopoverProps {
  open: boolean;
  /** The trigger element, or a viewport point for context menus and selections. */
  anchor: PopoverAnchor;
  positionAnchor?: PopoverAnchor;
  placement?: FloatingPlacement;
  margin?: number;
  /** Space between anchor and popover; hover popovers pass 0 so the pointer never crosses a gap. */
  gap?: number;
  keepSide?: boolean;
  /** Shift vertically within the viewport when neither side alone fits the full height. */
  shift?: boolean;
  boundarySelector?: string;
  bottomSheet?: boolean;
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
  width?: CSSProperties["width"] | "anchor";
  /** Outside pointer presses and an unhandled Escape call it; Escape returns focus to the anchor. */
  onClose?: () => void;
  onPointerEnter?: (event: React.PointerEvent<HTMLDivElement>) => void;
  onPointerLeave?: (event: React.PointerEvent<HTMLDivElement>) => void;
  floatingRef?: RefObject<HTMLDivElement | null>;
  portalContainer?: Element | null;
  /** Render in place instead of portaling, so content moved into it stays inside its own React container's DOM. */
  inline?: boolean;
}

const ORIGIN_PROBE: CSSProperties = { position: "fixed", top: 0, left: 0, width: 0, height: 0, visibility: "hidden", pointerEvents: "none" };

// A modal dialog above this popover owns its own presses and keys; one that contains the popover does not.
function inForeignModalDialog(target: EventTarget | null, own: Element | null): boolean {
  if (!(target instanceof Element)) return false;
  const dialog = target.closest('[data-modal-dialog], [role="dialog"][aria-modal="true"]');
  return dialog !== null && !(own && dialog.contains(own));
}

function inAnyPopover(target: EventTarget | null, own: Element | null): boolean {
  return target instanceof Element && (target.closest("[data-anchored-popover]") !== null || inForeignModalDialog(target, own));
}

/** The one way to float content next to an anchor: portaled, flipped and clamped inside the visual viewport. */
export function AnchoredPopover({
  open,
  anchor,
  positionAnchor,
  placement = "bottom-start",
  margin,
  gap,
  keepSide,
  shift,
  boundarySelector,
  bottomSheet = false,
  children,
  className = "",
  style,
  width,
  onClose,
  onPointerEnter,
  onPointerLeave,
  floatingRef,
  portalContainer,
  inline = false,
}: AnchoredPopoverProps) {
  const active = useChatBlockActivity();
  const visible = useContext(PopoverVisibilityContext);
  open = open && active && visible;
  const viewer = useFullscreenViewer();
  const ownRef = useRef<HTMLDivElement>(null);
  const contentRef = floatingRef ?? ownRef;
  const position = useAnchoredPopoverPosition(open && !bottomSheet, positionAnchor ?? anchor, contentRef, placement, { margin, gap, keepSide, shift, boundarySelector });
  const anchorElement = "current" in anchor ? anchor : null;
  const probeRef = useRef<HTMLSpanElement>(null);
  const [origin, setOrigin] = useState({ x: 0, y: 0 });

  // In place, a contained or transformed ancestor can become the fixed-position containing block; offset by its origin.
  useLayoutEffect(() => {
    if (!inline || !open) return;
    const box = probeRef.current?.getBoundingClientRect();
    if (box && (box.left !== origin.x || box.top !== origin.y)) setOrigin({ x: box.left, y: box.top });
  });

  // Capture phase: triggers often sit in containers that stop pointer and key propagation.
  // Presses and keys inside any popover belong to it, so a nested popover never closes its parent.
  useEffect(() => {
    if (!open || !onClose) return;
    const outside = (event: PointerEvent) => {
      if (inAnyPopover(event.target, contentRef.current) || (event.target instanceof Node && anchorElement?.current?.contains(event.target))) return;
      onClose();
    };
    const escape = (event: KeyboardEvent) => {
      if (inAnyPopover(event.target, contentRef.current)) return;
      const active = document.activeElement;
      const returnFocus = !active || active === document.body || Boolean(contentRef.current?.contains(active));
      if (dismissOnEscape(event, onClose) && returnFocus) anchorElement?.current?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open, onClose, anchorElement, contentRef]);

  if (!open) return null;
  const vertical = position?.side === "top" ? "bottom" : "top";
  const horizontal = position?.align === "end" ? "right" : position?.align === "center" ? "center" : "left";
  const content = (
    <div
      ref={contentRef}
      data-anchored-popover=""
      data-side={position?.side}
      onKeyDown={(event) => {
        if (inForeignModalDialog(event.target, contentRef.current)) return;
        if (onClose && dismissOnEscape(event, onClose)) anchorElement?.current?.focus({ preventScroll: true });
      }}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      className={`ct-anchored-popover ${bottomSheet ? "ct-menu-sheet " : ""}${className}`.trim()}
      style={bottomSheet ? style : {
        top: (position?.top ?? 0) - origin.y,
        left: (position?.left ?? 0) - origin.x,
        width: width === "anchor" ? anchorElement?.current?.getBoundingClientRect().width : width ?? "max-content",
        maxWidth: position?.maxWidth,
        maxHeight: position?.maxHeight,
        opacity: position ? undefined : 0,
        "--ct-menu-origin": `${vertical} ${horizontal}`,
        "--ct-menu-shift": position?.side === "top" ? "6px" : "-6px",
        ...style,
      } as CSSProperties}
    >
      {children}
    </div>
  );
  if (inline) return <><span ref={probeRef} aria-hidden style={ORIGIN_PROBE} />{content}</>;
  return createPortal(content, portalContainer ?? viewer?.current ?? document.fullscreenElement ?? document.body);
}

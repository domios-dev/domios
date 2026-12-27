import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { t } from "../../../i18n";
import {
  clampPointToRect,
  frameRectFromDrag,
  SNIP_HINT,
  SNIP_MIN_SIDE,
  snipSizeLabel,
  type AreaPoint,
  type AreaRect,
  type PopoverAnchor,
} from "./areaAskModel";

export interface SnipOverlayProps {
  /** Constrains drag coordinates within the overlay; defaults to the overlay's full bounds. */
  drawRect?(): AreaRect;
  /** Maps drag points in overlay px to logical target coordinates; defaults to frame-relative CSS px. */
  pageRect?(start: AreaPoint, end: AreaPoint): AreaRect | null;
  /** One-line guidance shown before the drag begins. */
  hint?: string;
  /** Shorter guidance shown when the overlay frame width is narrow (< 480px). */
  compactHint?: string;
  /** Optional inline cancel button label rendered inside the hint chip. */
  cancelLabel?: string;
  /** Minimum selection side in logical coordinates. */
  minSide?: number;
  /** `frame` is the selection in overlay px, so the area stays outlined while the question is asked. */
  onFinish(rect: AreaRect, anchor: PopoverAnchor, frame: AreaRect): void;
  onCancel(): void;
}

interface Drag {
  pointerId: number;
  start: AreaPoint;
  end: AreaPoint;
}

const COMPACT_HINT_WIDTH_PX = 480;

/** Client-side only: sits above the host surface or app frame without sending input into it. */
export function SnipOverlay({
  drawRect,
  pageRect,
  hint = t(SNIP_HINT),
  compactHint,
  cancelLabel,
  minSide = SNIP_MIN_SIDE,
  onFinish,
  onCancel,
}: SnipOverlayProps) {
  const ref = useRef<HTMLDivElement>(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const [drag, setDrag] = useState<Drag | null>(null);
  const [isCompact, setIsCompact] = useState(false);

  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el || !compactHint) {
      setIsCompact(false);
      return;
    }
    const update = (width: number) => setIsCompact(width > 0 && width < COMPACT_HINT_WIDTH_PX);
    update(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      update(entry ? entry.contentRect.width : el.getBoundingClientRect().width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [compactHint]);

  const activeHint = isCompact && compactHint ? compactHint : hint;

  useEffect(() => {
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onCancelRef.current();
    };
    window.addEventListener("keydown", onWindowKeyDown, true);
    return () => window.removeEventListener("keydown", onWindowKeyDown, true);
  }, []);

  const boundsOf = (el: HTMLDivElement): AreaRect => {
    if (drawRect) return drawRect();
    const box = el.getBoundingClientRect();
    return { x: 0, y: 0, width: box.width, height: box.height };
  };

  const mapRect = (start: AreaPoint, end: AreaPoint): AreaRect | null =>
    pageRect ? pageRect(start, end) : frameRectFromDrag(start, end);

  const local = (event: PointerEvent<HTMLDivElement>): AreaPoint => {
    const box = event.currentTarget.getBoundingClientRect();
    return clampPointToRect(
      { x: event.clientX - box.left, y: event.clientY - box.top },
      boundsOf(event.currentTarget),
    );
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Ignore synthetic pointer events in DOM tests.
    }
    const point = local(event);
    setDrag({ pointerId: event.pointerId, start: point, end: point });
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const end = local(event);
    setDrag({ ...drag, end });
  };

  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const end = local(event);
    setDrag(null);
    const rect = mapRect(drag.start, end);
    if (!rect || rect.width < minSide || rect.height < minSide) return;
    const box = event.currentTarget.getBoundingClientRect();
    const frame: AreaRect = {
      x: Math.min(drag.start.x, end.x),
      y: Math.min(drag.start.y, end.y),
      width: Math.abs(end.x - drag.start.x),
      height: Math.abs(end.y - drag.start.y),
    };
    onFinish(
      rect,
      { x: frame.x + frame.width, y: frame.y + frame.height, width: box.width, height: box.height },
      frame,
    );
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    onCancel();
  };

  const selection = drag && {
    left: Math.min(drag.start.x, drag.end.x),
    top: Math.min(drag.start.y, drag.end.y),
    width: Math.abs(drag.end.x - drag.start.x),
    height: Math.abs(drag.end.y - drag.start.y),
  };
  const size = drag && mapRect(drag.start, drag.end);

  return (
    <div
      ref={ref}
      role="application"
      aria-roledescription="area selection"
      aria-label={activeHint}
      tabIndex={0}
      data-testid="surface-snip"
      data-dragging={selection ? "true" : undefined}
      className="ct-surface-snip"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => setDrag(null)}
      onKeyDown={onKeyDown}
    >
      {selection ? (
        <div className="ct-surface-snip__box" style={selection}>
          {size && <span className="ct-surface-snip__size" data-testid="surface-snip-size">{snipSizeLabel(size)}</span>}
        </div>
      ) : cancelLabel ? (
        <div className="ct-surface-snip__hint is-interactive" data-testid="surface-snip-hint">
          <span>{activeHint}</span>
          <span className="ct-surface-snip__hint-sep" aria-hidden="true">·</span>
          <button
            type="button"
            data-testid="surface-snip-cancel"
            className="ct-surface-snip__cancel"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onCancel();
            }}
          >
            {cancelLabel}
          </button>
        </div>
      ) : (
        <p className="ct-surface-snip__hint" data-testid="surface-snip-hint">{activeHint}</p>
      )}
    </div>
  );
}

/** The snipped area outlined on the live surface or app while its question is open; it never takes input. */
export function SnipFrame({ frame }: { frame: AreaRect }) {
  return (
    <div
      aria-hidden="true"
      data-testid="surface-snip-frame"
      className="ct-surface-snip-frame"
      style={{ left: frame.x, top: frame.y, width: frame.width, height: frame.height }}
    />
  );
}

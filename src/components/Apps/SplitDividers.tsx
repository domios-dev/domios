import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { surfaceDragOverlayStore } from "./surfaceHostContext";
import type { SplitDividerSpec } from "./splitTreeModel";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";
import { t } from "../../i18n";

const KEYBOARD_STEP_PX = 16;
const KEYBOARD_SHIFT_STEP_PX = 64;

export function SplitDividers({ dividers }: { dividers: readonly SplitDividerSpec[] }) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => cleanupRef.current?.(), []);

  const handlePointerDown = (divider: SplitDividerSpec, event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    cleanupRef.current?.();
    event.preventDefault();
    let last = divider.orientation === "vertical" ? event.clientX : event.clientY;
    setDraggingId(divider.id);
    // Iframes under the pointer would otherwise swallow the move events.
    surfaceDragOverlayStore.setDndActive(true);

    const onMove = (move: PointerEvent) => {
      const next = divider.orientation === "vertical" ? move.clientX : move.clientY;
      workspaceAppWindowStore.resizeSplit(divider.beforeKey, divider.afterKey, next - last, divider.usableSpan, {
        persist: false,
      });
      last = next;
    };
    const finish = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      cleanupRef.current = null;
      surfaceDragOverlayStore.setDndActive(false);
      setDraggingId(null);
      workspaceAppWindowStore.persistLayout();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    cleanupRef.current = finish;
  };

  const handleKeyDown = (divider: SplitDividerSpec, event: KeyboardEvent<HTMLDivElement>) => {
    const [back, forward] =
      divider.orientation === "vertical" ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
    if (event.key !== back && event.key !== forward) return;
    event.preventDefault();
    const step = event.shiftKey ? KEYBOARD_SHIFT_STEP_PX : KEYBOARD_STEP_PX;
    workspaceAppWindowStore.resizeSplit(
      divider.beforeKey,
      divider.afterKey,
      event.key === forward ? step : -step,
      divider.usableSpan,
    );
  };

  return (
    <>
      {dividers.map((divider, index) => (
        <div
          key={divider.id}
          role="separator"
          aria-orientation={divider.orientation}
          aria-label={t("Resize split panes {index}", { index: index + 1 })}
          aria-valuenow={Math.round((divider.upperRatio / divider.pairTotal) * 100)}
          aria-valuemin={0}
          aria-valuemax={100}
          tabIndex={0}
          data-testid={`split-divider-${index}`}
          data-dragging={draggingId === divider.id ? "true" : undefined}
          className={`dock-zone-divider is-inner is-${divider.orientation}${draggingId === divider.id ? " is-dragging" : ""}`}
          style={{
            left: `${divider.rect.left}px`,
            top: `${divider.rect.top}px`,
            width: `${divider.rect.width}px`,
            height: `${divider.rect.height}px`,
          }}
          title="Drag or use arrow keys to resize"
          onPointerDown={(event) => handlePointerDown(divider, event)}
          onKeyDown={(event) => handleKeyDown(divider, event)}
        />
      ))}
    </>
  );
}

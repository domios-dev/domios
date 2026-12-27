import {
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  ZONE_LABELS,
  type CrossJunctionSpec,
  type DockZone,
  type InnerDividerSpec,
  type OuterDividerSpec,
  type OuterDividerTrack,
} from "./surfaceWindowModel";
import { t } from "../../i18n";

const KEYBOARD_STEP_PX = 16;
const KEYBOARD_SHIFT_STEP_PX = 64;

export interface DockDividersProps {
  outerDividers: readonly OuterDividerSpec[];
  innerDividers: readonly InnerDividerSpec[];
  crossJunction: CrossJunctionSpec | null;
  draggingTrack: OuterDividerTrack | "cross" | null;
  draggingInnerId: string | null;
  onOuterPointerDown: (divider: OuterDividerSpec, event: ReactPointerEvent<HTMLDivElement>) => void;
  onOuterDoubleClick: (track: OuterDividerTrack) => void;
  onOuterStep: (track: OuterDividerTrack, deltaPx: number) => void;
  onInnerPointerDown: (divider: InnerDividerSpec, event: ReactPointerEvent<HTMLDivElement>) => void;
  onInnerStep: (zone: DockZone, dividerIndex: number, deltaPx: number) => void;
  onCrossPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
}

function trackLabel(track: OuterDividerTrack): string {
  if (track === "top") return t("Resize top dock");
  if (track === "right") return t("Resize right dock");
  return t("Resize bottom dock");
}

export function DockDividers({
  outerDividers,
  innerDividers,
  crossJunction,
  draggingTrack,
  draggingInnerId,
  onOuterPointerDown,
  onOuterDoubleClick,
  onOuterStep,
  onInnerPointerDown,
  onInnerStep,
  onCrossPointerDown,
}: DockDividersProps) {
  const [crossHovered, setCrossHovered] = useState(false);
  const crossHighlighted = crossHovered || draggingTrack === "cross";

  const handleOuterKeyDown = (
    divider: OuterDividerSpec,
    event: ReactKeyboardEvent<HTMLDivElement>,
  ) => {
    const step = event.shiftKey ? KEYBOARD_SHIFT_STEP_PX : KEYBOARD_STEP_PX;
    if (divider.track === "top") {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        onOuterStep("top", step);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        onOuterStep("top", -step);
      }
    } else if (divider.track === "right") {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        onOuterStep("right", step);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        onOuterStep("right", -step);
      }
    } else {
      if (event.key === "ArrowUp") {
        event.preventDefault();
        onOuterStep("bottom", step);
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        onOuterStep("bottom", -step);
      }
    }
  };

  const handleInnerKeyDown = (
    divider: InnerDividerSpec,
    event: ReactKeyboardEvent<HTMLDivElement>,
  ) => {
    const step = event.shiftKey ? KEYBOARD_SHIFT_STEP_PX : KEYBOARD_STEP_PX;
    if (divider.orientation === "vertical") {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        onInnerStep(divider.zone, divider.dividerIndex, -step);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        onInnerStep(divider.zone, divider.dividerIndex, step);
      }
    } else {
      if (event.key === "ArrowUp") {
        event.preventDefault();
        onInnerStep(divider.zone, divider.dividerIndex, -step);
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        onInnerStep(divider.zone, divider.dividerIndex, step);
      }
    }
  };

  return (
    <>
      {outerDividers.map((divider) => {
        const isDragging =
          draggingTrack === divider.track ||
          (draggingTrack === "cross" && (divider.track === "right" || divider.track === "bottom"));
        const linkedCross =
          crossHighlighted && (divider.track === "right" || divider.track === "bottom");
        const legacyRightTestId = divider.track === "right" ? "workspace-app-split-divider" : `dock-divider-${divider.track}`;

        return (
          <div
            key={divider.id}
            role="separator"
            aria-orientation={divider.orientation}
            aria-label={trackLabel(divider.track)}
            aria-valuenow={Math.round(divider.value)}
            aria-valuemin={Math.round(divider.min)}
            aria-valuemax={Math.round(divider.max)}
            tabIndex={0}
            data-testid={legacyRightTestId}
            data-dock-divider={divider.track}
            data-dragging={isDragging ? "true" : undefined}
            data-cross-linked={linkedCross ? "true" : undefined}
            className={`dock-zone-divider is-${divider.orientation}${isDragging ? " is-dragging" : ""}${linkedCross ? " is-cross-linked" : ""}`}
            style={{
              left: `${divider.rect.left}px`,
              top: `${divider.rect.top}px`,
              width: `${divider.rect.width}px`,
              height: `${divider.rect.height}px`,
            }}
            title="Drag to resize, double-click to reset"
            onPointerDown={(e) => onOuterPointerDown(divider, e)}
            onDoubleClick={() => onOuterDoubleClick(divider.track)}
            onKeyDown={(e) => handleOuterKeyDown(divider, e)}
          />
        );
      })}

      {innerDividers.map((divider) => {
        const isDragging = draggingInnerId === divider.id;
        return (
          <div
            key={divider.id}
            role="separator"
            aria-orientation={divider.orientation}
            aria-label={t("Resize {zone} apps {first} and {second}", {
              zone: t(ZONE_LABELS[divider.zone]),
              first: divider.dividerIndex + 1,
              second: divider.dividerIndex + 2,
            })}
            aria-valuenow={Math.round(divider.upperRatio * 100)}
            aria-valuemin={Math.round(divider.minRatio * 100)}
            aria-valuemax={Math.round(Math.max(divider.minRatio, divider.pairTotal - divider.minRatio) * 100)}
            tabIndex={0}
            data-testid={
              divider.zone === "right"
                ? `workspace-app-dock-stack-divider-${divider.dividerIndex}`
                : `dock-inner-divider-${divider.zone}-${divider.dividerIndex}`
            }
            data-dock-inner-divider={divider.zone}
            data-dragging={isDragging ? "true" : undefined}
            className={`dock-zone-divider is-inner is-${divider.orientation}${isDragging ? " is-dragging" : ""}`}
            style={{
              left: `${divider.rect.left}px`,
              top: `${divider.rect.top}px`,
              width: `${divider.rect.width}px`,
              height: `${divider.rect.height}px`,
            }}
            title="Drag to resize stacked apps"
            onPointerDown={(e) => onInnerPointerDown(divider, e)}
            onKeyDown={(e) => handleInnerKeyDown(divider, e)}
          />
        );
      })}

      {crossJunction && (
        <div
          data-testid="dock-cross-junction"
          aria-label="Resize right and bottom docks together"
          className="dock-cross-junction"
          style={{
            left: `${crossJunction.rect.left}px`,
            top: `${crossJunction.rect.top}px`,
            width: `${crossJunction.rect.width}px`,
            height: `${crossJunction.rect.height}px`,
          }}
          onPointerEnter={() => setCrossHovered(true)}
          onPointerLeave={() => setCrossHovered(false)}
          onPointerDown={onCrossPointerDown}
        />
      )}
    </>
  );
}

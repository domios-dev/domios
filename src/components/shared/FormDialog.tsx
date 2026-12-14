import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type CSSProperties, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { trapDialogTab, useDialogFocus } from "./dialogFocusTrap";
import { useBackDismissal } from "../../lib/backDismissal";

/** The same backdrop as Start a session, so content behind a dialog never competes with it. */
const SCRIM = "bg-black/55 backdrop-blur-sm";
/** Over another dialog: a full scrim, so the parent's controls never read through. */
const STACKED_SCRIM = "bg-[color-mix(in_srgb,var(--ct-bg)_88%,transparent)] backdrop-blur-sm";

/**
 * Opens centred, then keeps that top before the first paint, so content that
 * appears later (an effort row, an error) grows the dialog downward instead
 * of re-centring it. A viewport resize re-centres once.
 */
function useStableTop(dialog: RefObject<HTMLFormElement | null>, enabled: boolean): number | null {
  const [top, setTop] = useState<number | null>(null);
  useLayoutEffect(() => {
    const form = dialog.current;
    const host = form?.parentElement;
    if (!enabled || top !== null || !form || !host) return;
    const hostPadding = Number.parseFloat(host.ownerDocument.defaultView?.getComputedStyle(host).paddingTop ?? "") || 0;
    setTop(Math.max(0, form.getBoundingClientRect().top - host.getBoundingClientRect().top - hostPadding));
  }, [dialog, enabled, top]);
  useEffect(() => {
    if (!enabled) return;
    let size = `${window.innerWidth}x${window.innerHeight}`;
    const recentre = () => {
      const next = `${window.innerWidth}x${window.innerHeight}`;
      if (next === size) return;
      size = next;
      setTop(null);
    };
    window.addEventListener("resize", recentre);
    return () => window.removeEventListener("resize", recentre);
  }, [enabled]);
  return enabled ? top : null;
}

export function FormDialog({
  titleId,
  descriptionId,
  ariaLabel,
  onCancel,
  onSubmit,
  children,
  style,
  className = "max-w-sm",
  stacked = false,
  fullscreen = false,
  flush = false,
  keepCentered = false,
  initialFocusRef,
  "data-testid": testId,
}: {
  titleId: string;
  descriptionId?: string;
  ariaLabel?: string;
  onCancel: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
  stacked?: boolean;
  fullscreen?: boolean;
  flush?: boolean;
  keepCentered?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  "data-testid"?: string;
}) {
  const dialog = useDialogFocus<HTMLFormElement>(undefined, initialFocusRef);
  const cancel = useRef(onCancel);
  cancel.current = onCancel;
  useBackDismissal(true, onCancel);
  const explicitlyAnchored = style?.bottom !== undefined || style?.top !== undefined;
  const top = useStableTop(dialog, !fullscreen && !explicitlyAnchored && !keepCentered);
  const anchored = top === null ? style : { ...style, marginTop: top, maxHeight: `calc(100dvh - ${top}px - 2rem)` };
  const frameClass = fullscreen
    ? "h-[100dvh] overflow-hidden"
    : `max-h-[calc(100dvh-2rem)] ${flush ? "overflow-hidden" : "overflow-auto"} rounded-lg border border-[var(--ct-border)]`;
  const spacingClass = flush ? "" : "gap-3 p-4";
  return createPortal(
    <div data-modal-dialog="" className={`fixed inset-0 z-[1000] grid ${top === null ? "place-items-center" : "items-start justify-items-center"} ${stacked ? STACKED_SCRIM : SCRIM} ${fullscreen ? "" : "p-4"}`} data-stacked={stacked || undefined}
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        // Keep the browser's default mouse focus from undoing focus restoration on dismissal.
        event.preventDefault();
        cancel.current();
      }}>
      <form style={anchored} ref={dialog} role="dialog" aria-modal="true" aria-label={ariaLabel} aria-labelledby={ariaLabel ? undefined : titleId} aria-describedby={descriptionId} data-testid={testId}
        className={`flex w-full ${className} ${frameClass} flex-col ${spacingClass} bg-[var(--ct-surface)] text-[var(--ct-fg)] shadow-xl`}
        onSubmit={onSubmit}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.code === "Escape" || event.key === "Escape") { event.preventDefault(); cancel.current(); return; }
          trapDialogTab(event, dialog.current);
        }}>
        {children}
      </form>
    </div>, document.body,
  );
}

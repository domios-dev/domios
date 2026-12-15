import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import "./fullscreenGlass.css";

let fullscreenDepth = 0;
let previousBodyOverflow = "";
const FullscreenViewerContext = createContext<RefObject<HTMLDivElement | null> | null>(null);

export function useFullscreenViewer() {
  return useContext(FullscreenViewerContext);
}

export function useFullscreenKeyboard(open: boolean, ref: RefObject<HTMLDivElement | null>, close: () => void, returnFocusRef?: RefObject<HTMLElement | null>, dialogRef?: RefObject<HTMLDialogElement | null>) {
  const closeRef = useRef(close);
  closeRef.current = close;
  const openerRef = useRef<HTMLElement | null>(null);
  // Capture the opener BEFORE showModal() moves focus inside the <dialog>, and promote to the Top Layer before paint.
  useLayoutEffect(() => {
    if (!open) {
      openerRef.current = null;
      return;
    }
    const dialog = dialogRef?.current;
    if (!openerRef.current) {
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      openerRef.current = active && active !== document.body
        ? active
        : returnFocusRef?.current?.querySelector<HTMLElement>("button") ?? returnFocusRef?.current ?? null;
    }
    if (dialog?.isConnected && !dialog.open) dialog.showModal();
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, [open, ref, returnFocusRef, dialogRef]);
  useEffect(() => {
    if (!open) return;
    const opener = openerRef.current;
    const dialog = dialogRef?.current;
    if (fullscreenDepth === 0) previousBodyOverflow = document.body.style.overflow;
    fullscreenDepth += 1;
    document.body.style.overflow = "hidden";
    (ref.current?.querySelector<HTMLElement>("[data-fullscreen-autofocus]") ?? ref.current?.querySelector<HTMLElement>("button"))?.focus({ preventScroll: true, focusVisible: false } as FocusOptions);
    const handle = (event: KeyboardEvent) => {
      if ((event.code === "Escape" || event.key === "Escape") && ref.current?.querySelector("[data-anchored-popover]")) return;
      const focusedDialog = document.activeElement?.closest('[role="dialog"][aria-modal="true"]');
      if (focusedDialog && focusedDialog !== ref.current) return;
      if (event.code === "Escape" || event.key === "Escape") {
        event.stopImmediatePropagation();
        event.preventDefault();
        closeRef.current();
      } else if (event.code === "Tab" || event.key === "Tab") {
        const controls = Array.from(ref.current?.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], input:not([disabled]), textarea, select, iframe, video[controls], [tabindex="0"]') ?? []).filter(control => !dialog || !control.closest("[hidden]"));
        const index = controls.indexOf(document.activeElement as HTMLElement);
        if (controls.length && (index < 0 || (!event.shiftKey && index === controls.length - 1) || (event.shiftKey && index === 0))) {
          event.preventDefault();
          controls[event.shiftKey ? controls.length - 1 : 0].focus();
        }
      }
    };
    const fromFrame = (event: MessageEvent) => {
      if (event.data?.source !== "ct-html-preview" || event.data?.action !== "close") return;
      const source = event.source;
      if (source === null) return;
      if (Array.from(ref.current?.querySelectorAll("iframe") ?? []).some((frame) => frame.contentWindow !== null && frame.contentWindow === source)) closeRef.current();
    };
    window.addEventListener("keydown", handle, true);
    window.addEventListener("message", fromFrame);
    return () => {
      window.removeEventListener("keydown", handle, true);
      window.removeEventListener("message", fromFrame);
      fullscreenDepth -= 1;
      if (fullscreenDepth === 0) document.body.style.overflow = previousBodyOverflow;
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [open, ref, returnFocusRef, dialogRef]);
}

export function FullscreenOverlay({ panelRef, label, onClose, children, returnFocusRef, closeButton = true, open, header, variant = "default" }: {
  panelRef: RefObject<HTMLDivElement | null>;
  closeButton?: boolean;
  label: string;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  children: ReactNode;
  open?: boolean;
  header?: ReactNode;
  variant?: "default" | "lightbox";
}) {
  const viewer = useFullscreenViewer();
  const portalHost = useRef<HTMLElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const expanded = open ?? true;
  const isLightbox = variant === "lightbox";
  useFullscreenKeyboard(expanded, panelRef, onClose, returnFocusRef, open === undefined ? undefined : dialogRef);
  const content = (
    <FullscreenViewerContext.Provider value={expanded ? panelRef : viewer}>
    <div
      ref={panelRef}
      className={expanded ? "ct-chat-fullscreen ct-fullscreen-backdrop fixed z-[60]" : undefined}
      style={expanded ? { inset: 0, padding: isLightbox ? "env(safe-area-inset-top) 0 env(safe-area-inset-bottom)" : "max(12px, env(safe-area-inset-top)) 12px max(12px, env(safe-area-inset-bottom))" } : { display: "contents" }}
      onClick={expanded ? (event) => { if (open === undefined || event.target === event.currentTarget) onClose(); } : undefined}
      role={expanded ? "dialog" : undefined}
      aria-modal={expanded ? true : undefined}
      aria-label={expanded ? label : undefined}
    >
      <div
        className={expanded ? `relative mx-auto flex h-full w-full flex-col ${isLightbox ? "ct-fullscreen-shell--lightbox" : "ct-fullscreen-shell p-2"}` : undefined}
        style={expanded ? undefined : { display: "contents" }}
        onClick={(event) => event.stopPropagation()}
      >
        {(header || (expanded && closeButton)) && <div className={header ? "flex shrink-0 items-center gap-2" : "flex shrink-0 justify-end pb-1"}>
          {header && <div className="min-w-0 flex-1">{header}</div>}
          {expanded && closeButton && (
            <button
              type="button"
              aria-label="Close fullscreen viewer"
              data-fullscreen-autofocus={open !== undefined ? true : undefined}
              onClick={onClose}
              className="ct-glass-circle"
            >
              <X size={16} aria-hidden />
            </button>
          )}
        </div>}
        <div className={expanded ? "flex min-h-0 flex-1 flex-col" : undefined} style={expanded ? undefined : { display: "contents" }}>{children}</div>
      </div>
    </div>
    </FullscreenViewerContext.Provider>
  );
  if (open === undefined) {
    if (typeof document === "undefined") return null;
    portalHost.current ??= viewer?.current ?? document.body;
    return createPortal(content, portalHost.current);
  }
  return <dialog ref={dialogRef} role="generic" style={{ display: expanded ? "block" : "contents", position: "fixed", inset: 0, width: "100%", height: "100%", maxWidth: "none", maxHeight: "none", overflow: "visible", padding: 0, border: 0, margin: 0, color: "inherit", background: "transparent" }} onCancel={(event) => { event.preventDefault(); onClose(); }}>{content}</dialog>;
}

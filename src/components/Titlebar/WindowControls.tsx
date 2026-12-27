import { useCallback, useEffect, useState } from "react";
import { isMac } from "../../lib/keybindings";
import { nativeBridge } from "../../lib/nativeBridge";
import { t } from "../../i18n";

export type WindowPlatform = "windows" | "macos" | "linux";
export type WindowControlsVariant = "titlebar" | "detached";

export interface WindowFrameState {
  native: boolean;
  mac: boolean;
  platform: WindowPlatform;
  maximized: boolean;
  focused: boolean;
}

export interface WindowControlsProps {
  maximized: boolean;
  focused: boolean;
  variant?: WindowControlsVariant;
  closeLabel?: string;
  platformOverride?: "macos" | "windows";
  onMinimize?: () => void;
  onToggleMaximize?: () => void;
  onClose?: () => void;
}

export interface PlatformWindowControlsProps {
  maximized: boolean;
  focused: boolean;
  variant?: WindowControlsVariant;
  closeLabel?: string;
  onMinimize: () => void;
  onToggleMaximize: () => void;
  onClose: () => void;
}

export function detectWindowPlatform(): WindowPlatform {
  if (isMac) return "macos";
  const raw = typeof navigator !== "undefined" ? navigator.platform || navigator.userAgent || "" : "";
  if (/Linux|X11/i.test(raw)) return "linux";
  return "windows";
}

export function useWindowFrameState(): WindowFrameState {
  const appWindow = nativeBridge.window;
  const native = appWindow !== undefined;
  const platform = detectWindowPlatform();
  const mac = platform === "macos";
  const [maximized, setMaximized] = useState(false);
  const [focused, setFocused] = useState(true);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;

    if (appWindow) {
      if (typeof appWindow.isMaximized === "function") {
        void appWindow
          .isMaximized()
          .then((next) => {
            if (!cancelled) setMaximized(Boolean(next));
          })
          .catch(() => {});
      }
      if (typeof appWindow.isFocused === "function") {
        void appWindow
          .isFocused()
          .then((next) => {
            if (!cancelled) setFocused(Boolean(next));
          })
          .catch(() => {});
      }
      if (typeof appWindow.onWindowStateChange === "function") {
        void appWindow
          .onWindowStateChange((next) => {
            if (cancelled) return;
            setMaximized(Boolean(next.maximized));
            setFocused(Boolean(next.focused));
          })
          .then((stop) => {
            if (cancelled) stop();
            else unlisten = stop;
          })
          .catch(() => {});
      }
    }

    const onFocus = () => setFocused(true);
    const onBlur = () => setFocused(false);
    if (typeof window !== "undefined") {
      window.addEventListener("focus", onFocus);
      window.addEventListener("blur", onBlur);
    }

    return () => {
      cancelled = true;
      unlisten?.();
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", onFocus);
        window.removeEventListener("blur", onBlur);
      }
    };
  }, [appWindow]);

  return { native, mac, platform, maximized, focused };
}

export function WindowControls({
  maximized,
  focused,
  variant = "titlebar",
  closeLabel,
  platformOverride,
  onMinimize,
  onToggleMaximize,
  onClose,
}: WindowControlsProps) {
  const appWindow = nativeBridge.window;
  const handleMinimize = useCallback(() => {
    if (onMinimize) {
      onMinimize();
    } else {
      void appWindow?.minimize();
    }
  }, [onMinimize, appWindow]);
  const handleToggleMaximize = useCallback(() => {
    if (onToggleMaximize) {
      onToggleMaximize();
    } else {
      void appWindow?.toggleMaximize();
    }
  }, [onToggleMaximize, appWindow]);
  const handleClose = useCallback(() => {
    if (onClose) {
      onClose();
    } else {
      void appWindow?.close();
    }
  }, [onClose, appWindow]);

  const useMac = platformOverride ? platformOverride === "macos" : isMac;
  if (useMac) {
    return (
      <MacTrafficLights
        maximized={maximized}
        focused={focused}
        variant={variant}
        closeLabel={closeLabel}
        onMinimize={handleMinimize}
        onToggleMaximize={handleToggleMaximize}
        onClose={handleClose}
      />
    );
  }
  return (
    <WindowsControls
      maximized={maximized}
      focused={focused}
      variant={variant}
      closeLabel={closeLabel}
      onMinimize={handleMinimize}
      onToggleMaximize={handleToggleMaximize}
      onClose={handleClose}
    />
  );
}

export function MacTrafficLights({
  maximized,
  focused,
  variant = "titlebar",
  closeLabel,
  onClose,
  onMinimize,
  onToggleMaximize,
}: PlatformWindowControlsProps) {
  const [hover, setHover] = useState(false);
  const dim = !focused && !hover;
  const resolvedCloseLabel = closeLabel ?? t("Close window");

  return (
    <div
      className={`ct-mac-lights ct-mac-lights--${variant}`}
      data-first-run-allowed="true"
      data-focused={focused ? "true" : "false"}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <button
        type="button"
        data-testid="window-control-close"
        onClick={onClose}
        className="ct-mac-light"
        style={{ backgroundColor: dim ? "var(--ct-muted)" : "var(--ct-window-close)" }}
        aria-label={resolvedCloseLabel}
        title={resolvedCloseLabel}
      >
        {hover && (
          <svg
            width="6"
            height="6"
            viewBox="0 0 6 6"
            fill="none"
            stroke="var(--ct-window-close-glyph)"
            strokeWidth="1.2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <line x1="1" y1="1" x2="5" y2="5" />
            <line x1="5" y1="1" x2="1" y2="5" />
          </svg>
        )}
      </button>
      <button
        type="button"
        data-testid="window-control-minimize"
        onClick={onMinimize}
        className="ct-mac-light"
        style={{ backgroundColor: dim ? "var(--ct-muted)" : "var(--ct-window-minimize)" }}
        aria-label="Minimize"
        title="Minimize"
      >
        {hover && (
          <svg
            width="6"
            height="2"
            viewBox="0 0 6 2"
            fill="none"
            stroke="var(--ct-window-minimize-glyph)"
            strokeWidth="1.2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <line x1="1" y1="1" x2="5" y2="1" />
          </svg>
        )}
      </button>
      <button
        type="button"
        data-testid="window-control-maximize"
        data-maximized={maximized ? "true" : "false"}
        onClick={onToggleMaximize}
        className="ct-mac-light"
        style={{ backgroundColor: dim ? "var(--ct-muted)" : "var(--ct-window-maximize)" }}
        aria-label="Zoom"
        title="Zoom"
      >
        {hover && (
          <svg
            width="6"
            height="6"
            viewBox="0 0 6 6"
            fill="none"
            stroke="var(--ct-window-maximize-glyph)"
            strokeWidth="1.1"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <polyline points="1,3.5 1,1 3.5,1" />
            <polyline points="5,2.5 5,5 2.5,5" />
          </svg>
        )}
      </button>
    </div>
  );
}

export function WindowsControls({
  maximized,
  focused,
  variant = "titlebar",
  closeLabel,
  onClose,
  onMinimize,
  onToggleMaximize,
}: PlatformWindowControlsProps) {
  const maximizeLabel = maximized ? t("Restore") : t("Maximize");
  const resolvedCloseLabel = closeLabel ?? t("Close window");

  // The window's own controls stay usable on the first-run screen.
  return (
    <div
      className={`ct-win-controls ct-win-controls--${variant}`}
      data-first-run-allowed="true"
      data-focused={focused ? "true" : "false"}
    >
      <button
        type="button"
        data-testid="window-control-minimize"
        onClick={onMinimize}
        className="ct-win-control ct-win-control--standard"
        aria-label="Minimize"
        title="Minimize"
      >
        <svg
          width="10"
          height="1"
          viewBox="0 0 10 1"
          fill="currentColor"
          aria-hidden="true"
          className="ct-win-control-glyph"
        >
          <rect width="10" height="1" />
        </svg>
      </button>
      <button
        type="button"
        data-testid="window-control-maximize"
        data-maximized={maximized ? "true" : "false"}
        onClick={onToggleMaximize}
        className="ct-win-control ct-win-control--standard"
        aria-label={maximizeLabel}
        title={maximizeLabel}
      >
        {maximized ? (
          <svg
            width="10"
            height="10"
            viewBox="0 0 10 10"
            fill="none"
            stroke="currentColor"
            strokeWidth="1"
            aria-hidden="true"
            className="ct-win-control-glyph"
          >
            <rect x="0.5" y="2.5" width="7" height="7" />
            <path d="M2.5 2.5V0.5h7v7h-2" />
          </svg>
        ) : (
          <svg
            width="10"
            height="10"
            viewBox="0 0 10 10"
            fill="none"
            stroke="currentColor"
            strokeWidth="1"
            aria-hidden="true"
            className="ct-win-control-glyph"
          >
            <rect x="0.5" y="0.5" width="9" height="9" />
          </svg>
        )}
      </button>
      <button
        type="button"
        data-testid="window-control-close"
        onClick={onClose}
        className="ct-win-control ct-win-control--close"
        aria-label={resolvedCloseLabel}
        title={resolvedCloseLabel}
      >
        <svg
          width="10"
          height="10"
          viewBox="0 0 10 10"
          fill="none"
          stroke="currentColor"
          strokeWidth="1"
          aria-hidden="true"
          className="ct-win-control-glyph"
        >
          <path d="M0.5 0.5l9 9M9.5 0.5l-9 9" />
        </svg>
      </button>
    </div>
  );
}

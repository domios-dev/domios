import type { CSSProperties } from "react";
import type { WorkspaceAppWindowMode } from "./workspaceAppWindowModel";

/**
 * AppSurfaceHost: one abstraction, two backends. "iframe" keeps the app inside the host
 * document (Chromium/WebView2 isolate cross-site frames out of process). "native-webview"
 * renders it in its own child webview, so WKWebView and WebKitGTK give it its own web process.
 */
type AppSurfaceBackend = "iframe" | "native-webview";

export interface AppSurfaceBackendInput {
  /** Platform capability reported by the native shell; null while it is still unknown. */
  nativeChildWebviews: boolean | null;
  mode: WorkspaceAppWindowMode;
  isSurfaceApp: boolean;
  /** True inside the embedded child page, which always hosts its app as an iframe. */
  embedded: boolean;
}

export type AppSurfaceBackendDecision = AppSurfaceBackend | "pending";

/** The app frame's sandbox and permissions, identical in the host page and in a child page. */
export const APP_FRAME_SANDBOX =
  "allow-scripts allow-same-origin allow-forms allow-downloads allow-pointer-lock allow-modals allow-popups allow-popups-to-escape-sandbox";
/**
 * Remote web clients serve apps from the Domios host under `/app-frames/<ticket>/...`, so the
 * frame stays opaque (no `allow-same-origin`), matching the server's CSP `sandbox` directive.
 */
export const APP_FRAME_OPAQUE_SANDBOX =
  "allow-scripts allow-forms allow-downloads allow-modals allow-popups allow-popups-to-escape-sandbox";
export const APP_FRAME_ALLOW = "autoplay; fullscreen; pointer-lock";

/**
 * A hidden app is not rendered (display:none stops its animation frames and throttles timers).
 * An app holding the keepalive lease is only made invisible, so its timers keep full rate.
 */
export function hiddenFrameStyle(keepAlive: boolean): CSSProperties {
  return keepAlive ? { visibility: "hidden", pointerEvents: "none" } : { display: "none" };
}

export function resolveAppSurfaceBackend(input: AppSurfaceBackendInput): AppSurfaceBackendDecision {
  if (input.embedded || input.isSurfaceApp || input.mode === "detached") return "iframe";
  if (input.nativeChildWebviews === null) return "pending";
  return input.nativeChildWebviews ? "native-webview" : "iframe";
}

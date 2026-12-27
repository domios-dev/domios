import { IS_WEB, WebApiError } from "../../lib/webApi";
import type { ActiveAppInstance } from "../../lib/workspaceAppsTypes";
import { buildAppIframeUrl, extractAppEntryAndQuery } from "./workspaceAppBridgeModel";
import { t } from "../../i18n";

const RENEW_MAX_MARGIN_MS = 60_000;
const RENEW_MIN_DELAY_MS = 5_000;
export const REMOTE_FRAME_LOAD_STALL_MS = 15_000;
export const REMOTE_FRAME_BRIDGE_TIMEOUT_MS = 3_000;

let remoteModeOverride: boolean | null = null;

export function __setRemoteAppFrameModeForTest(enabled: boolean | null): void {
  remoteModeOverride = enabled;
}

/** True when `hostname` addresses the local machine (loopback / localhost). */
export function isLoopbackHostname(raw: string): boolean {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/\.+$/, "");
  if (!normalized) return false;
  if (normalized === "localhost" || normalized.endsWith(".localhost")) return true;
  if (normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") return true;
  const parts = normalized.split(".");
  if (parts.length === 4 && parts[0] === "127") {
    return parts.every((part) => {
      if (!/^\d{1,3}$/.test(part)) return false;
      const num = Number(part);
      return Number.isInteger(num) && num >= 0 && num <= 255;
    });
  }
  return false;
}

/**
 * Only non-native web clients opened from another device use `/app-frames/<ticket>/...`.
 * Desktop (Tauri shell) and local browser tabs on localhost/loopback keep `app.frame_url` as-is.
 */
export function shouldUseRemoteAppFrame(input?: {
  isWeb?: boolean;
  hostname?: string | null;
}): boolean {
  if (!input && remoteModeOverride !== null) return remoteModeOverride;
  const isWeb = input?.isWeb ?? IS_WEB;
  if (!isWeb) return false;
  const hostname =
    input && "hostname" in input
      ? (input.hostname ?? "")
      : typeof window !== "undefined"
        ? window.location.hostname
        : "";
  if (!hostname.trim()) return false;
  return !isLoopbackHostname(hostname);
}

/** Relative entry path forwarded when minting a remote frame for a paired-machine (Mesh) app. */
export function extractRemotePeerEntry(
  app: Pick<ActiveAppInstance, "app_id" | "source" | "serve_url">,
): string | null {
  const { entry } = extractAppEntryAndQuery(app);
  return entry ? entry : null;
}

/**
 * Whether `/app-frames/<ticket>/...` is expected to serve HTML with injected `bridge.js`.
 * External `url` apps and explicit non-HTML entries (e.g. `.svg`, `.pdf`) do not require a bridge
 * handshake after `onLoad`, so working non-HTML or non-injected pages are never covered as failed.
 */
export function remoteFrameExpectsBridge(
  app: Pick<ActiveAppInstance, "app_id" | "source" | "serve_url">,
): boolean {
  if (app.source.kind === "url" || app.source.kind === "surface") return false;
  const entry = extractRemotePeerEntry(app);
  if (!entry) return true;
  const lastSegment = entry.split("/").pop() ?? "";
  const dot = lastSegment.lastIndexOf(".");
  if (dot <= 0) return true;
  const ext = lastSegment.slice(dot + 1).toLowerCase();
  return ext === "html" || ext === "htm";
}

/**
 * Combines the daemon-issued `/app-frames/<ticket>/...` path with the app's query/hash and
 * revision/reload cache-busters. Stays strictly relative so it works on both HTTP and HTTPS fronts.
 */
export function buildRemoteAppFrameUrl(
  ticketUrl: string,
  app: Pick<ActiveAppInstance, "app_id" | "source" | "serve_url" | "revision">,
  reloadNonce = 0,
): string {
  const { search, hash } = extractAppEntryAndQuery(app);
  const hashIdx = ticketUrl.indexOf("#");
  const baseWithQuery = hashIdx >= 0 ? ticketUrl.slice(0, hashIdx) : ticketUrl;
  const existingHash = hashIdx >= 0 ? ticketUrl.slice(hashIdx) : "";
  const queryIdx = baseWithQuery.indexOf("?");
  const pathname = queryIdx >= 0 ? baseWithQuery.slice(0, queryIdx) : baseWithQuery;
  const existingSearch = queryIdx >= 0 ? baseWithQuery.slice(queryIdx) : "";
  const mergedParams = new URLSearchParams(existingSearch);
  if (search) {
    const appParams = new URLSearchParams(search);
    appParams.forEach((value, key) => {
      if (!mergedParams.has(key)) mergedParams.set(key, value);
    });
  }
  const mergedSearch = mergedParams.toString();
  const mergedUrl = `${pathname}${mergedSearch ? `?${mergedSearch}` : ""}${existingHash || hash}`;
  return buildAppIframeUrl(mergedUrl, app.revision, reloadNonce);
}

/** Milliseconds until the next proactive ticket renewal (0 = renew immediately). */
export function remoteFrameRenewDelayMs(
  expiresAt: number,
  ttlMs?: number | null,
  now = Date.now(),
): number {
  const remaining = expiresAt - now;
  if (!Number.isFinite(remaining) || remaining <= 0) return 0;
  const effectiveTtl =
    typeof ttlMs === "number" && Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : remaining;
  const margin = Math.min(RENEW_MAX_MARGIN_MS, Math.floor(effectiveTtl * 0.25));
  const halfLife = Math.floor(effectiveTtl * 0.5);
  const target = Math.min(remaining - margin, halfLife);
  if (target <= 0) return 0;
  if (remaining <= RENEW_MIN_DELAY_MS) return Math.max(0, remaining - 1_000);
  return Math.max(RENEW_MIN_DELAY_MS, target);
}

export function isRemoteFrameNotFoundError(err: unknown): boolean {
  return err instanceof WebApiError && (err.status === 404 || err.status === 410);
}

/** Formats a load error for the user without ever exposing a ticket string. */
export function describeRemoteFrameError(err: unknown, appTitle: string): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const redacted = raw.replace(/\/app-frames\/[^/\s?#]+/gi, "/app-frames/<redacted>").trim();
  if (!redacted) return t("Could not load {appTitle}.", { appTitle });
  return redacted.length > 220 ? `${redacted.slice(0, 217)}…` : redacted;
}

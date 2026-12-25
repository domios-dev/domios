import { formatSpan } from "../../lib/timeLabels";
import type { ServeStatus } from "../../lib/webAccess";
import type { NetworkInfo } from "../MeshPanel/webUiTarget";
import { t } from "../../i18n";

export const DOMIOS_APP_BASE_URL = "https://domios.dev/app";
export const PHONE_DOOR_WIDTH = 298;
export const PHONE_DOOR_TILE_SIZE = 232;
export const PHONE_DOOR_QR_SIZE = 208;

export interface StoreLinks {
  iosUrl: string | null;
  androidUrl: string | null;
}

// Per-platform release switch: set each URL once that store page is public.
export const DEFAULT_STORE_LINKS: StoreLinks = {
  iosUrl: null,
  androidUrl: null,
};

export type PhoneDoorState =
  | { kind: "loading" }
  | { kind: "mesh_off" }
  | { kind: "tailscale_not_installed" }
  | { kind: "tailscale_not_running" }
  | { kind: "tailscale_signed_out" }
  | { kind: "tailscale_connecting" }
  | { kind: "ready" };

export type PhoneDoorNeedKind =
  | "tailscale_not_installed"
  | "tailscale_not_running"
  | "tailscale_signed_out"
  | "tailscale_connecting";

export interface PairedPhone {
  id: string;
  name: string;
  created_at_ms: number;
  last_used_at_ms: number | null;
  connected: boolean;
  pending_removal?: boolean;
}

export interface PairingCodeRecord {
  codeId: string;
  code: string;
  url: string;
  expiresAtMs: number;
  machineName: string;
  addresses: string[];
}

export function isTailscaleHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host.startsWith("[fd7a:115c:a1e0:") && host.endsWith("]")) return true;
  if (host.startsWith("fd7a:115c:a1e0:")) return true;
  const octets = host.split(".").map(Number);
  return (
    octets.length === 4 &&
    octets.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) &&
    octets[0] === 100 &&
    octets[1] >= 64 &&
    octets[1] < 128
  );
}

export function normalizePairingAddress(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    if (parsed.pathname !== "/" && parsed.pathname !== "") return null;
    if (parsed.protocol === "https:") {
      return `${parsed.protocol}//${parsed.host}`;
    }
    if (parsed.protocol === "http:" && isTailscaleHost(parsed.hostname)) {
      return `${parsed.protocol}//${parsed.host}`;
    }
    return null;
  } catch {
    return null;
  }
}

export function buildPhonePairingUrl(params: {
  machineName?: string | null;
  code: string;
  addresses: readonly string[];
}): string {
  const safeAddresses = params.addresses
    .map(normalizePairingAddress)
    .filter((addr): addr is string => addr !== null);
  const deduped = [...new Set(safeAddresses)].sort((a, b) => {
    const aHttps = a.startsWith("https://") ? 0 : 1;
    const bHttps = b.startsWith("https://") ? 0 : 1;
    return aHttps - bHttps;
  });
  if (deduped.length === 0) {
    throw new Error("At least one proven Tailscale or HTTPS address is required for phone pairing");
  }
  const parts: string[] = ["v=1"];
  const trimmedName = params.machineName?.trim();
  if (trimmedName) {
    parts.push(`n=${encodeURIComponent(trimmedName)}`);
  }
  parts.push(`c=${encodeURIComponent(params.code)}`);
  for (const addr of deduped) {
    parts.push(`a=${encodeURIComponent(addr)}`);
  }
  return `${DOMIOS_APP_BASE_URL}#${parts.join("&")}`;
}

function listenerHost(listener: string): string {
  try {
    return new URL(`http://${listener}/`).hostname;
  } catch {
    return "";
  }
}

export function hasProvenTailscaleAddress(
  network: NetworkInfo | null,
  serve: ServeStatus | null,
): boolean {
  const snap = serve?.snapshot;
  if (snap?.state === "ready" && snap.health.ok && Boolean(snap.url)) return true;
  if (network?.tailscale_https_url && normalizePairingAddress(network.tailscale_https_url)) {
    return true;
  }
  if (network?.web_listener && isTailscaleHost(listenerHost(network.web_listener))) {
    return true;
  }
  if (
    network?.transport?.state === "connected" &&
    network.tailscale_ip &&
    isTailscaleHost(network.tailscale_ip)
  ) {
    return true;
  }
  return false;
}

export function derivePhoneDoorState(input: {
  meshEnabled: boolean;
  loading: boolean;
  network: NetworkInfo | null;
  serve: ServeStatus | null;
}): PhoneDoorState {
  if (!input.meshEnabled) return { kind: "mesh_off" };
  if (input.loading && !input.network && !input.serve) return { kind: "loading" };

  const transport = input.network?.transport?.state;
  if (transport === "not_installed") return { kind: "tailscale_not_installed" };
  if (transport === "not_running") return { kind: "tailscale_not_running" };
  if (transport === "signed_out") return { kind: "tailscale_signed_out" };
  if (transport === "starting") return { kind: "tailscale_connecting" };

  if (!transport && input.serve?.snapshot?.binary.installed === false) {
    return { kind: "tailscale_not_installed" };
  }

  if (hasProvenTailscaleAddress(input.network, input.serve)) {
    return { kind: "ready" };
  }
  if (input.loading) return { kind: "loading" };
  return { kind: "tailscale_connecting" };
}

export function tailscaleHelpPrompt(kind: PhoneDoorNeedKind, apiPort: number): string {
  const situation: Record<PhoneDoorNeedKind, string> = {
    tailscale_not_installed: "Tailscale is not installed on this computer.",
    tailscale_not_running: "Tailscale is installed on this computer, but it is not running.",
    tailscale_signed_out: "Tailscale is running on this computer, but it is not signed in.",
    tailscale_connecting: "Tailscale does not have a verified address for this computer yet.",
  };
  return [
    // i18n-ignore: prompt sent to General agent stays in English
    "Help me connect my phone to this Domios computer over Tailscale.",
    // i18n-ignore: prompt sent to General agent stays in English
    `Current state: ${situation[kind]} Domios API port: ${apiPort}.`,
    // i18n-ignore: prompt sent to General agent stays in English
    "Check Tailscale status, help me get it installed/started/signed in as needed, and optionally enable HTTPS with Tailscale Serve so the phone QR code becomes ready.",
    // i18n-ignore: prompt sent to General agent stays in English
    "After fixing it, run `domios mesh refresh --json` so the QR code appears automatically.",
  ].join(" ");
}

export function formatPhoneSeen(lastUsedAtMs: number | null, nowMs: number): string {
  if (lastUsedAtMs === null || !Number.isFinite(lastUsedAtMs)) return t("seen just now");
  const age = Math.max(0, nowMs - lastUsedAtMs);
  if (age < 60_000) return t("seen just now");
  return t("seen {span} ago", { span: formatSpan(age) });
}

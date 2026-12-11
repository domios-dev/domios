import { createEventSubscriptionRegistry, eventStreamKey, shareEventSubscriptions } from "./eventSubscriptionRegistry";
import { frontendBootDiagnostic } from "./frontendBootDiagnostic";
import { installWebDiagnosticPort } from "./webDiagnosticPort";
import { type TokenSource, type TransportClient } from "./transportClient";
import type { MuxCarrier } from "./streamMuxModel";
import { withStreamMux } from "./streamMux";
import { bufferedResponse } from "./settledFetch";

export interface DaemonBootstrap { origin: string; token: TokenSource; frontendOrigin?: string; muxCarrier?: MuxCarrier }
export interface ReloadCredentials { apiOrigin: string; token: string }
export const FRONTEND_BOOT_KEY = "codeterm.frontend.boot";
export const DAEMON_TOKEN_PREFIX = "codeterm-web-token:";
declare global { interface Window { __CODETERM_DAEMON__?: DaemonBootstrap } }

export function validateDaemonOrigin(origin: string, pageOrigin?: string, native = false, frontendOrigin?: string): string {
  const url = new URL(origin);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password
    || url.pathname !== "/" || url.search || url.hash) throw new Error("Explicit daemon HTTP origin required");
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (native && !loopback) throw new Error("Native daemon origin must be loopback");
  const nativeFrontend = native && frontendOrigin !== undefined
    && validateDaemonOrigin(frontendOrigin, undefined, true) === pageOrigin;
  if (pageOrigin && /^https?:/.test(pageOrigin) && pageOrigin !== url.origin
    && !nativeFrontend && !(native && ["http://tauri.localhost", "https://tauri.localhost"].includes(pageOrigin))) {
    throw new Error("Daemon credentials belong to another origin");
  }
  return url.origin;
}

export function readReloadCredentials(storage: Pick<Storage, "getItem">): ReloadCredentials | undefined {
  const value = storage.getItem(FRONTEND_BOOT_KEY);
  if (!value) return undefined;
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== "object" || !("apiOrigin" in parsed) || typeof parsed.apiOrigin !== "string"
    || !("token" in parsed) || typeof parsed.token !== "string" || !parsed.token) {
    throw new Error("Invalid frontend reload credentials");
  }
  return { apiOrigin: parsed.apiOrigin, token: parsed.token };
}

// Every raw response app code receives is already drained into bytes, so a status-only caller cannot leave a body readable.
function drainedRequests(client: TransportClient): TransportClient {
  const request = client.request;
  return request ? { ...client, request: (path, init, local) => request(path, init, local).then(bufferedResponse) } : client;
}

let bootstrap: DaemonBootstrap | undefined;
let base: TransportClient | undefined;
let eventSubscriptions: ReturnType<typeof createEventSubscriptionRegistry> | undefined;
let gatewayAvailable: boolean | null = null;
const peers = new Map<string, TransportClient>();
const listeners = new Set<(client: TransportClient) => void>();

function gateway(available: boolean): void {
  if (gatewayAvailable === available) return;
  gatewayAvailable = available;
  if (typeof window !== "undefined") {
    const EventConstructor = window.CustomEvent ?? CustomEvent;
    window.dispatchEvent(new EventConstructor("codeterm-gateway-state", { detail: { available } }));
  }
}

export function configureDaemonTransport(input: DaemonBootstrap | ReloadCredentials): TransportClient {
  const origin = validateDaemonOrigin("origin" in input ? input.origin : input.apiOrigin,
    typeof window === "undefined" ? undefined : window.location.origin,
    typeof window !== "undefined" && "__TAURI_INTERNALS__" in window,
    "frontendOrigin" in input ? input.frontendOrigin : undefined);
  const muxCarrier = "muxCarrier" in input ? input.muxCarrier : undefined;
  if (typeof input.token === "string" && !input.token) throw new Error("Daemon bearer token required");
  if (base && bootstrap?.origin === origin && bootstrap.token === input.token && bootstrap.muxCarrier === muxCarrier) return base;
  gatewayAvailable = null;
  bootstrap = { origin, token: input.token, muxCarrier };
  const client = withStreamMux({ ...bootstrap, onGatewayState: gateway });
  if (eventSubscriptions) eventSubscriptions.replace(client.subscribe);
  else eventSubscriptions = createEventSubscriptionRegistry(client.subscribe);
  base = drainedRequests(shareEventSubscriptions(client, eventSubscriptions));
  peers.clear();
  for (const listener of listeners) listener(base);
  return base;
}

export function initializeDaemonTransport(): TransportClient | undefined {
  if (base) return base;
  if (typeof window === "undefined") return undefined;
  if (!("__TAURI_INTERNALS__" in window)) installWebDiagnosticPort(body => baseDaemonTransport().localJson("POST", "/api/frontend/diagnostic", body, { signal: AbortSignal.timeout(5000) }));
  const injected = window.__CODETERM_DAEMON__;
  frontendBootDiagnostic(injected ? "bootstrap-consumed" : "bootstrap-missing");
  delete window.__CODETERM_DAEMON__;
  const restored = window.sessionStorage ? readReloadCredentials(window.sessionStorage) : typeof sessionStorage === "undefined" ? undefined : readReloadCredentials(sessionStorage);
  try {
    if (restored) { frontendBootDiagnostic("bootstrap-restored"); return configureDaemonTransport({ origin: restored.apiOrigin, token: restored.token, frontendOrigin: injected?.frontendOrigin, muxCarrier: injected?.muxCarrier }); }
    if (injected) return configureDaemonTransport(injected);
  } catch (error) { frontendBootDiagnostic("bootstrap-invalid"); throw error; }
  if ("__TAURI_INTERNALS__" in window) return undefined;
  return configureDaemonTransport({
    origin: window.location.origin ?? `${window.location.protocol}//${window.location.host}`,
    token: () => (window.localStorage ?? localStorage).getItem(DAEMON_TOKEN_PREFIX + (window.location.origin ?? `${window.location.protocol}//${window.location.host}`))
  });
}

export function baseDaemonTransport(): TransportClient {
  const client = base ?? initializeDaemonTransport();
  if (!client) throw new Error("Explicit daemon bootstrap required; native RPC fallback is unavailable");
  return client;
}

export function daemonTransportForPeer(peerId?: string): TransportClient {
  const client = baseDaemonTransport();
  if (!peerId) return client;
  if (!peers.has(peerId)) {
    const peer = withStreamMux({ ...bootstrap!, relayPeerId: peerId, onGatewayState: gateway });
    peers.set(peerId, { ...drainedRequests(peer), subscribe(path, listener, options) {
      if (eventStreamKey(path)?.startsWith("/api/events/stream")) {
        const url = new URL(path, client.origin());
        const params = new URLSearchParams({ peer: peerId, path: url.pathname });
        const since = url.searchParams.get("since");
        if (since) params.set("since", since);
        return client.subscribe(`/api/mesh/relay-stream?${params}`, listener, options);
      }
      return client.subscribe(`/api/mesh/relay-stream?${new URLSearchParams({ peer: peerId, path })}`, listener, options);
    } });
  }
  return peers.get(peerId)!;
}

export function onDaemonTransport(listener: (client: TransportClient) => void): () => void {
  listeners.add(listener);
  if (base) listener(base);
  return () => { listeners.delete(listener); };
}

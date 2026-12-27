// i18n-ignore-file: programmatic bridge client error payloads returned to app iframes
import { daemonTransportForPeer } from "./daemonBootstrap";
import { daemonFetch, localFetch, localJson, WebApiError, webFetch, webJson } from "./webApi";
import {
  exportDomappForTarget,
  importDomappForTarget,
  previewDomappImportForTarget,
} from "./workspaceAppsDomapp";
import type {
  ActiveAppInstance,
  AskWorkspaceAppRequest,
  AskWorkspaceAppResponse,
  DropWorkspaceAppFilesResult,
  ListAppsFilter,
  OpenAppLinkRequest,
  OpenAppLinkResult,
  OpenAppLinkSuccess,
  RemoteAppFrameResponse,
  RevealWorkspaceAppPathResult,
  SavedWorkspaceApp,
  WorkspaceAppPlacementResultResponse,
  WorkspaceAppStateResponse,
  WorkspaceAppsClient,
  WorkspaceAppsClientOverride,
  WorkspaceAppsListResponse,
} from "./workspaceAppsTypes";

export function normalizeAppPeerId(peerId?: string | null): string | null {
  const trimmed = peerId?.trim();
  return trimmed ? trimmed : null;
}

function buildListQuery(filter?: string | ListAppsFilter): string {
  if (!filter) return "";
  if (typeof filter === "string") return `?workspace_id=${encodeURIComponent(filter)}`;
  const params = new URLSearchParams();
  if (filter.workspace_id) params.set("workspace_id", filter.workspace_id);
  if (filter.team_id) params.set("team_id", filter.team_id);
  if (filter.scope) params.set("scope", filter.scope);
  if (filter.tab_id) params.set("tab_id", filter.tab_id);
  const encoded = params.toString();
  return encoded ? `?${encoded}` : "";
}

async function requestJson<T>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown,
  peerId?: string | null,
): Promise<T> {
  const targetPeer = normalizeAppPeerId(peerId);
  if (targetPeer) {
    return daemonTransportForPeer(targetPeer).json<T>(method, path, body);
  }
  return webJson<T>(method, path, body);
}

async function requestVoid(
  method: string,
  path: string,
  body?: unknown,
  peerId?: string | null,
): Promise<void> {
  const targetPeer = normalizeAppPeerId(peerId);
  const init: RequestInit = {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  };
  const res = targetPeer
    ? await daemonFetch({ peerId: targetPeer }, path, init)
    : await webFetch(path, init);
  if (!res.ok) {
    const text = await res.text();
    throw new WebApiError(res.status, path, text);
  }
}

export function createWorkspaceAppsClient(peerId?: string | null): WorkspaceAppsClient {
  const targetPeer = normalizeAppPeerId(peerId);
  return {
    list(filter?: string | ListAppsFilter) {
      return requestJson<WorkspaceAppsListResponse>("GET", `/api/apps${buildListQuery(filter)}`, undefined, targetPeer);
    },
    open(req) {
      return requestJson<ActiveAppInstance>("POST", "/api/apps/open", req, targetPeer);
    },
    launch(slug, scope, workspaceId) {
      return requestJson<ActiveAppInstance>("POST", "/api/apps/launch", {
        slug,
        ...(scope ? { scope } : {}),
        ...(workspaceId ? { workspace_id: workspaceId } : {}),
      }, targetPeer);
    },
    install(slug, scope, options) {
      return requestJson<SavedWorkspaceApp>(
        "POST",
        "/api/apps/install",
        {
          slug,
          ...(scope ? { scope } : {}),
          ...(options?.acceptConsent ? { accept_consent: true } : {}),
        },
        targetPeer,
      );
    },
    uninstall(slug, scope) {
      return requestJson<SavedWorkspaceApp>("POST", "/api/apps/uninstall", { slug, scope }, targetPeer);
    },
    save(appId, req = {}) {
      return requestJson<ActiveAppInstance>("POST", `/api/apps/${encodeURIComponent(appId)}/save`, req, targetPeer);
    },
    ask(appId, req) {
      return requestJson<AskWorkspaceAppResponse>(
        "POST",
        `/api/apps/${encodeURIComponent(appId)}/ask`,
        req,
        targetPeer,
      );
    },
    bind(appId, controllerTabId, scope) {
      return requestJson<ActiveAppInstance>("POST", `/api/apps/${encodeURIComponent(appId)}/bind`, {
        controller_tab_id: controllerTabId,
        ...(scope ? { scope } : {}),
      }, targetPeer);
    },
    setHandles(appId, openHandles) {
      return requestJson<ActiveAppInstance>("POST", `/api/apps/${encodeURIComponent(appId)}/handles`, {
        open_handles: openHandles,
      }, targetPeer);
    },
    post(appId, payload, handle) {
      const body = handle === undefined ? { payload } : { payload, handle };
      return requestVoid("POST", `/api/apps/${encodeURIComponent(appId)}/post`, body, targetPeer);
    },
    setState(appId, state) {
      return requestVoid("POST", `/api/apps/${encodeURIComponent(appId)}/state`, { state }, targetPeer);
    },
    getState(appId) {
      return requestJson<WorkspaceAppStateResponse>("GET", `/api/apps/${encodeURIComponent(appId)}/state`, undefined, targetPeer);
    },
    reload(appId) {
      return requestJson<ActiveAppInstance>("POST", `/api/apps/${encodeURIComponent(appId)}/reload`, {}, targetPeer);
    },
    dock(appId, zone) {
      return requestJson("POST", `/api/apps/${encodeURIComponent(appId)}/dock`, { zone }, targetPeer);
    },
    undock(appId, target = "tab") {
      return requestJson("POST", `/api/apps/${encodeURIComponent(appId)}/undock`, { target }, targetPeer);
    },
    focus(appId) {
      return requestJson("POST", `/api/apps/${encodeURIComponent(appId)}/focus`, {}, targetPeer);
    },
    close(appId) {
      return requestVoid("DELETE", `/api/apps/${encodeURIComponent(appId)}`, undefined, targetPeer);
    },
    deleteSaved(slug) {
      return requestVoid("DELETE", `/api/apps/saved/${encodeURIComponent(slug)}`, undefined, targetPeer);
    },
    fork(slug) {
      return requestJson<unknown>("POST", "/api/apps/fork", { slug }, targetPeer);
    },
    unfork(slug) {
      return requestJson<SavedWorkspaceApp>("POST", "/api/apps/unfork", { slug }, targetPeer);
    },
    exportDomapp(slug) {
      return exportDomappForTarget(slug, targetPeer);
    },
    previewDomappImport(file, options) {
      return previewDomappImportForTarget(file, options, targetPeer);
    },
    importDomapp(file, options) {
      return importDomappForTarget(file, options, targetPeer);
    },
    async openLink(req: OpenAppLinkRequest): Promise<OpenAppLinkResult> {
      try {
        const res = await requestJson<Omit<OpenAppLinkSuccess, "ok">>(
          "POST",
          "/api/apps/open-link",
          req,
          targetPeer,
        );
        return { ok: true, ...res };
      } catch (err) {
        if (err instanceof WebApiError && typeof err.body === "string") {
          try {
            const parsed = JSON.parse(err.body) as Record<string, unknown>;
            if (typeof parsed.error === "string") {
              return {
                ok: false,
                error: parsed.error,
                message: typeof parsed.message === "string" ? parsed.message : "Unable to open app",
                ...(typeof parsed.install_hint === "string" && parsed.install_hint
                  ? { install_hint: parsed.install_hint }
                  : {}),
              };
            }
          } catch {
            // Fall through to generic refusal.
          }
        }
        return {
          ok: false,
          error: "open_app_failed",
          message: err instanceof Error ? err.message : "Unable to open app",
        };
      }
    },
    async revealPath(appId, path) {
      if (targetPeer) {
        return {
          ok: false,
          error: "reveal_local_only",
          message: "Show in folder is only available on the local machine",
        };
      }
      try {
        const res = await localJson<RevealWorkspaceAppPathResult>(
          "POST",
          `/api/apps/${encodeURIComponent(appId)}/reveal-path`,
          { path },
        );
        return res;
      } catch (err) {
        if (err instanceof WebApiError && typeof err.body === "string") {
          try {
            const parsed = JSON.parse(err.body) as Record<string, unknown>;
            if (typeof parsed.error === "string") {
              return {
                ok: false,
                error: parsed.error,
                message: typeof parsed.message === "string" ? parsed.message : "Unable to reveal path",
              };
            }
          } catch {
            // Fall through to generic refusal.
          }
        }
        return {
          ok: false,
          error: "reveal_failed",
          message: err instanceof Error ? err.message : "Unable to reveal path",
        };
      }
    },
    async dropFiles(appId, paths, options) {
      if (targetPeer) {
        return {
          ok: false,
          error: "drop_local_only",
          message: "OS file drops onto remote mesh apps are not supported",
        };
      }
      try {
        return await localJson<DropWorkspaceAppFilesResult>(
          "POST",
          `/api/apps/${encodeURIComponent(appId)}/drop-files`,
          {
            paths,
            ...(options?.dropId ? { drop_id: options.dropId } : {}),
            ...(typeof options?.maxBytes === "number" ? { max_bytes: options.maxBytes } : {}),
          },
        );
      } catch (err) {
        if (err instanceof WebApiError && typeof err.body === "string") {
          try {
            const parsed = JSON.parse(err.body) as Record<string, unknown>;
            if (typeof parsed.error === "string") {
              return {
                ok: false,
                drop_id: typeof parsed.drop_id === "string" ? parsed.drop_id : options?.dropId,
                error: parsed.error,
                message: typeof parsed.message === "string" ? parsed.message : "File drop failed",
                ...(typeof parsed.total_bytes === "number" ? { total_bytes: parsed.total_bytes } : {}),
                ...(typeof parsed.max_bytes === "number" ? { max_bytes: parsed.max_bytes } : {}),
              };
            }
          } catch {
            // Fall through to generic refusal.
          }
        }
        return {
          ok: false,
          drop_id: options?.dropId,
          error: "copy_failed",
          message: err instanceof Error ? err.message : "File drop failed",
        };
      }
    },
    async updateInspectFrame(appId, payload) {
      if (targetPeer) return;
      await localJson("POST", `/api/apps/${encodeURIComponent(appId)}/inspect-frame`, payload);
    },
    async submitInspectResult(appId, payload) {
      if (targetPeer) return;
      await localJson("POST", `/api/apps/${encodeURIComponent(appId)}/inspect-result`, payload);
    },
    updatePlacementHost(payload) {
      return requestVoid("POST", "/api/apps/placement-host", payload, targetPeer);
    },
    submitPlacementResult(appId, payload) {
      return requestJson<WorkspaceAppPlacementResultResponse>(
        "POST",
        `/api/apps/${encodeURIComponent(appId)}/placement-result`,
        payload,
        targetPeer,
      );
    },
    async releaseLocalOrigin(peerId, appId, frameId) {
      const query = new URLSearchParams({ peer: peerId, app: appId, frame: frameId });
      await localJson("DELETE", `/api/apps/local-origin?${query}`);
    },
    async localOrigin(peerId, appId, frameId) {
      const query = new URLSearchParams({ peer: peerId, app: appId });
      if (frameId) query.set("frame", frameId);
      const res = await localJson<{ origin: string }>("GET", `/api/apps/local-origin?${query}`);
      if (!res || typeof res.origin !== "string" || !res.origin) {
        throw new Error("Local daemon did not return an isolated workspace app origin");
      }
      return res.origin;
    },
    async requestRemoteFrame(appId, req = {}) {
      const res = await localJson<RemoteAppFrameResponse>(
        "POST",
        `/api/apps/${encodeURIComponent(appId)}/remote-frame`,
        req,
      );
      if (
        !res ||
        typeof res.ticket !== "string" ||
        !res.ticket ||
        typeof res.url !== "string" ||
        !res.url.startsWith("/app-frames/") ||
        typeof res.nonce !== "string" ||
        !res.nonce ||
        typeof res.expires_at !== "number" ||
        !Number.isFinite(res.expires_at)
      ) {
        throw new Error("Daemon did not return a valid remote app frame ticket");
      }
      return res;
    },
    async revokeRemoteFrame(appId, ticket) {
      if (!ticket) return;
      await localFetch(`/api/apps/${encodeURIComponent(appId)}/remote-frame/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticket }),
        keepalive: true,
      });
    },
  };
}

const defaultLocalClient = createWorkspaceAppsClient(null);
const peerClients = new Map<string, WorkspaceAppsClient>();
let clientOverride: WorkspaceAppsClientOverride | null = null;

export function setWorkspaceAppsClientOverride(override: WorkspaceAppsClientOverride | null): void {
  clientOverride = override;
}

export function resolveWorkspaceAppsClient(peerId?: string | null): WorkspaceAppsClient {
  const normalized = normalizeAppPeerId(peerId);
  let base = defaultLocalClient;
  if (normalized) {
    let cached = peerClients.get(normalized);
    if (!cached) {
      cached = createWorkspaceAppsClient(normalized);
      peerClients.set(normalized, cached);
    }
    base = cached;
  }
  if (!clientOverride) return base;
  const override = typeof clientOverride === "function" ? clientOverride(normalized) : clientOverride;
  return override ? { ...base, ...override } : base;
}

export function askWorkspaceApp(
  appId: string,
  req: AskWorkspaceAppRequest,
  peerId?: string | null,
): Promise<AskWorkspaceAppResponse> {
  const client = resolveWorkspaceAppsClient(peerId);
  if (!client.ask) {
    return Promise.reject(new Error("Workspace app ask API is unavailable"));
  }
  return client.ask(appId, req);
}

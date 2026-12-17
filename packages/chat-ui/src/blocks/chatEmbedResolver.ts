import {
  resolveEmbedHeightBounds,
  resolveEmbedThrottleMs,
  validateEmbedParams,
  validateEmbedParamsMemoized,
  type AppEmbedHeightBounds,
  type AppEmbedSpec,
} from "./chatEmbedParams";
import { formatHumanEmbedSummary } from "./chatEmbedPresentation";

export type EmbedAppScope =
  | { kind: "tab"; tab_id: string }
  | { kind: "team"; team_id: string }
  | { kind: "general" };

export interface EmbedTabScope {
  tabId: string;
  teamId?: string | null;
  workspaceId?: string | null;
  peerId?: string | null;
  readOnly?: boolean;
}

export interface EmbedActiveAppLike {
  app_id: string;
  slug?: string | null;
  title: string;
  description?: string | null;
  icon?: string | null;
  scope?: EmbedAppScope | null;
  controller_tab_id?: string | null;
  open_handles?: string[];
  embeds?: readonly AppEmbedSpec[] | null;
  serve_url: string;
  /** Browser-site URL of a locally served app; embeds frame this, never `serve_url`. */
  frame_url: string;
  revision: number;
  state?: unknown;
  backend_runtime?: { status: string; error?: string | null } | null;
}

export interface EmbedSavedAppLike {
  slug: string;
  title: string;
  description?: string | null;
  icon?: string | null;
  scope?: EmbedAppScope | null;
  installed_scopes?: readonly EmbedAppScope[] | null;
  bundled_by_team?: string | null;
  embeds?: readonly AppEmbedSpec[] | null;
}

export interface EmbedRemoteFrameSession {
  ticket: string;
  baseUrl: string;
  nonce: string;
  sessionKey: number;
}

export interface EmbedAppsCatalogSnapshot {
  active: readonly EmbedActiveAppLike[];
  saved: readonly EmbedSavedAppLike[];
  /** Daemon-issued local origin per remote (Mesh) app id; empty for local tabs. */
  remoteAppOrigins: Readonly<Record<string, string>>;
  /** True on remote non-loopback web clients, which load embeds via `/app-frames/<ticket>/...`. */
  remoteFrameMode?: boolean;
  loaded: boolean;
}

export type ResolvedChatEmbed =
  | {
      status: "loading";
      appSlug: string;
      viewId: string;
      title: string;
      paramSummary: string;
      bounds: AppEmbedHeightBounds;
    }
  | {
      status: "ready";
      appSlug: string;
      appTitle: string;
      view: AppEmbedSpec;
      instance: EmbedActiveAppLike;
      title: string;
      paramSummary: string;
      iframeUrl: string;
      targetOrigin: string;
      /** True when this embed must mint a `/app-frames/<ticket>/...` remote frame when live. */
      needsRemoteFrame?: boolean;
      isRemoteMesh: boolean;
      readOnly: boolean;
      bounds: AppEmbedHeightBounds;
      throttleMs: number;
      openObject: string | null;
    }
  | {
      status: "stopped";
      appSlug: string;
      appTitle: string;
      view: AppEmbedSpec;
      title: string;
      paramSummary: string;
      launchScope: EmbedAppScope;
      readOnly: boolean;
      bounds: AppEmbedHeightBounds;
      openObject: string | null;
    }
  | {
      status: "backend_unavailable";
      appSlug: string;
      appTitle: string;
      view: AppEmbedSpec;
      instance: EmbedActiveAppLike;
      title: string;
      paramSummary: string;
      reason: string;
      readOnly: boolean;
      bounds: AppEmbedHeightBounds;
    }
  | {
      status: "not_installed";
      appSlug: string;
      viewId: string;
      title: string;
      paramSummary: string;
      readOnly: boolean;
      bounds: AppEmbedHeightBounds;
    }
  | {
      status: "unknown_view";
      appSlug: string;
      appTitle: string;
      viewId: string;
      title: string;
      paramSummary: string;
      instance: EmbedActiveAppLike | null;
      readOnly: boolean;
      bounds: AppEmbedHeightBounds;
    }
  | {
      status: "invalid_params";
      appSlug: string;
      appTitle: string;
      view: AppEmbedSpec;
      title: string;
      paramSummary: string;
      errors: string[];
      instance: EmbedActiveAppLike | null;
      readOnly: boolean;
      bounds: AppEmbedHeightBounds;
    };

function scopeRank(scope: EmbedAppScope | null | undefined, tabScope: EmbedTabScope): number {
  if (!scope) return 1;
  if (scope.kind === "tab") return scope.tab_id === tabScope.tabId ? 3 : 0;
  if (scope.kind === "team") return tabScope.teamId && scope.team_id === tabScope.teamId ? 2 : 0;
  return 1; // general is visible to every tab
}

function savedAppVisibilityRank(app: EmbedSavedAppLike, tabScope: EmbedTabScope): number {
  let best = scopeRank(app.scope, tabScope);
  if (app.bundled_by_team && tabScope.teamId && app.bundled_by_team === tabScope.teamId) {
    best = Math.max(best, 2);
  }
  if (Array.isArray(app.installed_scopes)) {
    for (const scope of app.installed_scopes) {
      best = Math.max(best, scopeRank(scope, tabScope));
    }
  }
  return best;
}

function preferredLaunchScope(saved: EmbedSavedAppLike, tabScope: EmbedTabScope): EmbedAppScope {
  const scopes: EmbedAppScope[] = [];
  if (saved.scope) scopes.push(saved.scope);
  if (Array.isArray(saved.installed_scopes)) scopes.push(...saved.installed_scopes);
  if (tabScope.teamId && (saved.bundled_by_team === tabScope.teamId || scopes.some((s) => s.kind === "team" && s.team_id === tabScope.teamId))) {
    return { kind: "team", team_id: tabScope.teamId };
  }
  if (scopes.some((s) => s.kind === "tab" && s.tab_id === tabScope.tabId)) {
    return { kind: "tab", tab_id: tabScope.tabId };
  }
  return { kind: "general" };
}

function resolveOpenObject(view: AppEmbedSpec, params: Record<string, unknown>): string | null {
  const key = view.open_object?.trim();
  if (!key) return null;
  const raw = params[key];
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  return null;
}

/** The board a canvas board embed names; such an embed must run on that board's owner scope. */
export function embedBoardId(appSlug: string, viewId: string, params: Record<string, unknown>): string | null {
  const boardId = appSlug === "canvas" && viewId === "board" ? params.boardId : null;
  return typeof boardId === "string" && boardId.trim() ? boardId.trim() : null;
}

function sameScope(a: EmbedAppScope | null | undefined, b: EmbedAppScope): boolean {
  if (a?.kind === "tab") return b.kind === "tab" && a.tab_id === b.tab_id;
  if (a?.kind === "team") return b.kind === "team" && a.team_id === b.team_id;
  return a?.kind === "general" && b.kind === "general";
}

/**
 * Builds the isolated origin URL for a declared embed route, preserving any query params
 * declared on `route` and working identically locally and over Owner Mesh.
 */
export function buildChatEmbedUrl(
  instance: Pick<EmbedActiveAppLike, "app_id" | "frame_url" | "revision">,
  view: Pick<AppEmbedSpec, "id" | "route">,
  params: Record<string, unknown>,
  peerId: string | null | undefined,
  remoteAppOrigin: string | null,
  remoteFrame?: Pick<EmbedRemoteFrameSession, "baseUrl" | "nonce"> | null,
): { iframeUrl: string; targetOrigin: string; remoteFrameNonce?: string } | null {
  const cleanRoute = view.route.trim().replace(/^\/+/, "");
  const [routePathRaw, routeQueryRaw] = cleanRoute.split("?", 2);
  const routePath = (routePathRaw ?? "").split("#")[0] ?? "";
  const routeQuery = (routeQueryRaw ?? "").split("#")[0] ?? "";
  const encodedRoutePath = routePath
    ? routePath
        .split("/")
        .filter(Boolean)
        .map((segment) => encodeURIComponent(segment))
        .join("/")
    : "";

  if (remoteFrame) {
    const cleanBase = remoteFrame.baseUrl.replace(/\/+$/, "");
    if (!cleanBase.startsWith("/app-frames/")) return null;
    const fullPath = encodedRoutePath ? `${cleanBase}/${encodedRoutePath}` : `${cleanBase}/`;
    const search = new URLSearchParams(routeQuery);
    search.set("embed", view.id);
    if (Object.keys(params).length > 0) {
      search.set("params", JSON.stringify(params));
    }
    search.set("rev", String(instance.revision));
    return {
      iframeUrl: `${fullPath}?${search.toString()}`,
      targetOrigin: "",
      remoteFrameNonce: remoteFrame.nonce,
    };
  }

  let baseOrigin: string;
  let basePrefix: string;

  if (peerId) {
    if (!remoteAppOrigin) return null;
    baseOrigin = remoteAppOrigin;
    basePrefix = `/mesh-apps/${encodeURIComponent(peerId)}/${encodeURIComponent(instance.app_id)}`;
  } else {
    try {
      const parsed = new URL(instance.frame_url);
      baseOrigin = parsed.origin;
      const appPathMatch = /^(\/apps\/[^/]+)/.exec(parsed.pathname);
      basePrefix = appPathMatch ? appPathMatch[1] : "";
    } catch {
      return null;
    }
  }

  const fullPath = encodedRoutePath ? `${basePrefix}/${encodedRoutePath}` : `${basePrefix}/`;
  const url = new URL(`${baseOrigin}${fullPath}`);
  if (routeQuery) {
    const existing = new URLSearchParams(routeQuery);
    existing.forEach((value, key) => url.searchParams.set(key, value));
  }
  url.searchParams.set("embed", view.id);
  if (Object.keys(params).length > 0) {
    url.searchParams.set("params", JSON.stringify(params));
  }
  url.searchParams.set("rev", String(instance.revision));

  return { iframeUrl: url.toString(), targetOrigin: url.origin };
}

export function resolveChatEmbed(input: {
  appSlug: string;
  viewId: string;
  params: Record<string, unknown>;
  titleOverride?: string;
  cacheKey?: string;
  tabScope: EmbedTabScope;
  catalog: EmbedAppsCatalogSnapshot;
  /** The only scope whose instance may serve this embed; `null` while the host is still looking it up. */
  ownerScope?: EmbedAppScope | null;
}): ResolvedChatEmbed {
  const { appSlug, viewId, params, titleOverride, cacheKey, tabScope, catalog, ownerScope } = input;
  const readOnly = tabScope.readOnly === true;
  const fallbackSummary = formatHumanEmbedSummary(params);
  const defaultBounds = resolveEmbedHeightBounds(null);

  // Pick the most specific running instance matching slug + tab visibility (tab > team > general).
  let bestActive: EmbedActiveAppLike | null = null;
  let bestActiveRank = 0;
  for (const inst of catalog.active) {
    if (inst.slug !== appSlug) continue;
    const rank = ownerScope ? Number(sameScope(inst.scope, ownerScope)) : scopeRank(inst.scope, tabScope);
    if (rank > bestActiveRank) {
      bestActiveRank = rank;
      bestActive = inst;
    }
  }

  let bestSaved: EmbedSavedAppLike | null = null;
  let bestSavedRank = 0;
  for (const saved of catalog.saved) {
    if (saved.slug !== appSlug) continue;
    // The owner scope may be another tab's, which this tab's visibility ranking would hide.
    const rank = ownerScope ? 1 : savedAppVisibilityRank(saved, tabScope);
    if (rank > bestSavedRank) {
      bestSavedRank = rank;
      bestSaved = saved;
    }
  }

  if (ownerScope === null || (!bestActive && !bestSaved)) {
    if (ownerScope === null || !catalog.loaded) {
      return {
        status: "loading",
        appSlug,
        viewId,
        title: titleOverride ?? `${appSlug} · ${viewId}`,
        paramSummary: fallbackSummary,
        bounds: defaultBounds,
      };
    }
    return {
      status: "not_installed",
      appSlug,
      viewId,
      title: titleOverride ?? `${appSlug} · ${viewId}`,
      paramSummary: fallbackSummary,
      readOnly,
      bounds: defaultBounds,
    };
  }

  const appTitle = bestActive?.title ?? bestSaved?.title ?? appSlug;
  const declaredEmbeds = (bestActive?.embeds && bestActive.embeds.length > 0 ? bestActive.embeds : bestSaved?.embeds) ?? [];
  const view = declaredEmbeds.find((entry) => entry.id === viewId) ?? null;

  if (!view) {
    return {
      status: "unknown_view",
      appSlug,
      appTitle,
      viewId,
      title: titleOverride ?? `${appTitle} · ${viewId}`,
      paramSummary: fallbackSummary,
      instance: bestActive,
      readOnly,
      bounds: defaultBounds,
    };
  }

  const bounds = resolveEmbedHeightBounds(view.height);
  const title = titleOverride ?? `${appTitle} · ${view.title}`;
  const paramSummary = formatHumanEmbedSummary(params, view);
  const validation = cacheKey
    ? validateEmbedParamsMemoized(cacheKey, view.params ?? null, params)
    : validateEmbedParams(view.params ?? null, params);
  if (!validation.ok) {
    return {
      status: "invalid_params",
      appSlug,
      appTitle,
      view,
      title,
      paramSummary,
      errors: validation.errors,
      instance: bestActive,
      readOnly,
      bounds,
    };
  }

  const openObject = resolveOpenObject(view, params);
  if (!bestActive) {
    return {
      status: "stopped",
      appSlug,
      appTitle,
      view,
      title,
      paramSummary,
      launchScope: ownerScope ?? preferredLaunchScope(bestSaved!, tabScope),
      readOnly,
      bounds,
      openObject,
    };
  }

  const backendStatus = bestActive.backend_runtime?.status;
  if (backendStatus === "failed" || backendStatus === "exited") {
    return {
      status: "backend_unavailable",
      appSlug,
      appTitle,
      view,
      instance: bestActive,
      title,
      paramSummary,
      reason: bestActive.backend_runtime?.error?.trim() || `App backend ${backendStatus}`,
      readOnly,
      bounds,
    };
  }

  if (catalog.remoteFrameMode) {
    return {
      status: "ready",
      appSlug,
      appTitle,
      view,
      instance: bestActive,
      title,
      paramSummary,
      iframeUrl: "",
      targetOrigin: "",
      needsRemoteFrame: true,
      isRemoteMesh: Boolean(tabScope.peerId),
      readOnly,
      bounds,
      throttleMs: resolveEmbedThrottleMs(view.throttle_ms),
      openObject,
    };
  }

  const built = buildChatEmbedUrl(
    bestActive,
    view,
    params,
    tabScope.peerId,
    catalog.remoteAppOrigins[bestActive.app_id] ?? null,
  );
  if (!built) {
    return {
      status: "loading",
      appSlug,
      viewId,
      title,
      paramSummary,
      bounds,
    };
  }

  return {
    status: "ready",
    appSlug,
    appTitle,
    view,
    instance: bestActive,
    title,
    paramSummary,
    iframeUrl: built.iframeUrl,
    targetOrigin: built.targetOrigin,
    isRemoteMesh: Boolean(tabScope.peerId),
    readOnly,
    bounds,
    throttleMs: resolveEmbedThrottleMs(view.throttle_ms),
    openObject,
  };
}

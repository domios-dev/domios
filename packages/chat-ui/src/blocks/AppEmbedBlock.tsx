import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AppWindow, ExternalLink, Play, RefreshCw } from "lucide-react";
import { t } from "@codeterm/chat-core";
import { useChatBlockHost, observeBlockInteraction } from "./ChatBlockHost";
import { useLiveBinding } from "./liveBinding";
import {
  chatEmbedManager,
  DEFAULT_EMBED_READY_TIMEOUT_MS,
  type ChatEmbedManager,
  type EmbedSlotState,
} from "./chatEmbedManager";
import {
  collectEmbedTheme,
  EMBED_APP_PROTOCOL,
  embedBridgeRouter,
  type EmbedThemeSnapshot,
} from "./chatEmbedBridgeRouter";
import {
  createEmbedActionController,
  type EmbedOpenAppOutcome,
  type EmbedOpenAppRequest,
} from "./chatEmbedActionModel";
import {
  computeReservedEmbedHeight,
  type AppEmbedSnapshot,
} from "./chatEmbedParams";
import {
  resolveEmbedHeaderStatus,
  resolveEmbedPlaceholderContent,
  type EmbedHeaderStatus,
} from "./chatEmbedPresentation";
import {
  buildChatEmbedUrl,
  embedBoardId,
  resolveChatEmbed,
  type EmbedAppScope,
  type EmbedAppsCatalogSnapshot,
  type EmbedRemoteFrameSession,
  type EmbedTabScope,
  type ResolvedChatEmbed,
} from "./chatEmbedResolver";

const EMBED_SANDBOX = "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox";
const EMBED_OPAQUE_SANDBOX = "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox";

export interface EmbedRemoteFrameHookInput {
  enabled: boolean;
  appId: string;
  appTitle: string;
  peerId: string | null;
  entry: string | null;
  reloadNonce: number;
}

export interface EmbedRemoteFrameHookResult {
  session: EmbedRemoteFrameSession | null;
  error: string | null;
  loading: boolean;
}

const EMPTY_REMOTE_FRAME_STATE: EmbedRemoteFrameHookResult = {
  session: null,
  error: null,
  loading: false,
};

function RemoteEmbedTicketBridge({
  useRemoteFrame,
  enabled,
  appId,
  appTitle,
  peerId,
  entry,
  reloadNonce,
  onChange,
}: EmbedRemoteFrameHookInput & {
  useRemoteFrame: (input: EmbedRemoteFrameHookInput) => EmbedRemoteFrameHookResult;
  onChange: (state: EmbedRemoteFrameHookResult) => void;
}) {
  const state = useRemoteFrame({ enabled, appId, appTitle, peerId, entry, reloadNonce });
  const ticket = state.session?.ticket ?? null;
  const baseUrl = state.session?.baseUrl ?? null;
  const nonce = state.session?.nonce ?? null;
  const sessionKey = state.session?.sessionKey ?? 0;
  useEffect(() => {
    onChange({
      session: ticket && baseUrl && nonce ? { ticket, baseUrl, nonce, sessionKey } : null,
      error: state.error,
      loading: state.loading,
    });
  }, [onChange, ticket, baseUrl, nonce, sessionKey, state.error, state.loading]);
  useEffect(() => () => onChange(EMPTY_REMOTE_FRAME_STATE), [onChange]);
  return null;
}

export interface AppEmbedBlockHost {
  tabScope: EmbedTabScope;
  catalog: {
    subscribe(listener: () => void): () => void;
    read(): EmbedAppsCatalogSnapshot;
  };
  getScrollRoot?: () => Element | null;
  manager?: ChatEmbedManager;
  /** Failure bound for a mounted embed to call window.domios.ready(). Defaults to 10s. */
  readyTimeoutMs?: number;
  sendTrackedAction: (text: string) => Promise<void>;
  openAppLink?: (req: EmbedOpenAppRequest) => Promise<EmbedOpenAppOutcome>;
  launchApp?: (slug: string, scope: EmbedAppScope) => Promise<void>;
  focusApp?: (appId: string) => void;
  openAppsCatalog?: () => void;
  /** Owner-authority lookup of the scope that holds a canvas board. */
  resolveBoardScope?: (boardId: string) => Promise<EmbedAppScope>;
  /** Remote web clients mint a same-host `/app-frames/<ticket>/...` frame per live embed. */
  useRemoteAppFrame?: (input: EmbedRemoteFrameHookInput) => EmbedRemoteFrameHookResult;
}

/** `undefined`: no owner constraint (not a board embed, or the lookup failed); `null`: still looking. */
function useBoardOwnerScope(
  boardId: string | null,
  resolve: AppEmbedBlockHost["resolveBoardScope"],
): EmbedAppScope | null | undefined {
  const [found, setFound] = useState<{ boardId: string; resolve: unknown; scope?: EmbedAppScope } | null>(null);
  useEffect(() => {
    if (!boardId || !resolve) return;
    let cancelled = false;
    const settle = (scope?: EmbedAppScope) => {
      if (!cancelled) setFound({ boardId, resolve, scope });
    };
    resolve(boardId).then(settle, () => settle());
    return () => {
      cancelled = true;
    };
  }, [boardId, resolve]);
  if (!boardId || !resolve) return undefined;
  return found?.boardId === boardId && found.resolve === resolve ? found.scope : null;
}

export interface AppEmbedBlockProps {
  embedId: string;
  app: string;
  view: string;
  params: Record<string, unknown>;
  title?: string;
  height?: number;
  source: string;
}

function HeaderStatus({
  status,
  busy,
  onRetry,
  onLaunch,
}: {
  status: EmbedHeaderStatus;
  busy: boolean;
  onRetry: () => void;
  onLaunch: () => void;
}) {
  const color = status.tone === "warn" ? "var(--ct-warn)" : "var(--ct-muted-fg)";
  return (
    <span
      data-testid="ds-app-status"
      data-tone={status.tone}
      className="inline-flex shrink-0 items-center gap-1.5 text-[11px]"
      style={{ color }}
    >
      <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full" style={{ background: "currentColor" }} />
      <span>{status.label}</span>
      {status.action && (
        <>
          <span aria-hidden="true">·</span>
          <button
            type="button"
            data-testid={`ds-app-status-${status.action.kind}`}
            disabled={busy}
            onClick={status.action.kind === "retry" ? onRetry : onLaunch}
            className="cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium underline decoration-current/50 underline-offset-2 hover:decoration-current disabled:opacity-50"
            style={{ color: "inherit" }}
          >
            {status.action.kind === "launch" && busy ? t("Launching…") : status.action.label}
          </button>
        </>
      )}
    </span>
  );
}

function OverflowPlaceholder({
  viewTitle,
  snapshot,
  humanSummary,
  capped,
  onShow,
}: {
  viewTitle: string;
  snapshot: AppEmbedSnapshot | null;
  humanSummary: string;
  capped: boolean;
  onShow?: () => void;
}) {
  const content = resolveEmbedPlaceholderContent({
    viewTitle,
    snapshot,
    humanSummary,
    capped,
  });

  const inner = (
    <div className="flex min-h-0 min-w-0 flex-1 items-center gap-3 overflow-hidden">
      {content.thumbnailUrl && (
        <img
          src={content.thumbnailUrl}
          alt={content.status ?? content.title}
          className="h-full max-h-24 w-32 shrink-0 rounded border border-[var(--ct-border)] object-cover"
        />
      )}
      <div className="min-w-0 flex-1 space-y-1">
        {content.mode === "snapshot" ? (
          <>
            <p className="m-0 truncate text-[11px] text-[var(--ct-muted-fg)]">{content.title}</p>
            {content.status && (
              <p data-testid="ds-app-snapshot-status" className="m-0 truncate text-xs font-medium text-[var(--ct-fg)]">
                {content.status}
              </p>
            )}
            {content.progress !== null && (
              <div
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={content.progress}
                className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--ct-border)]"
              >
                <div
                  className="h-full rounded-full"
                  style={{ width: `${content.progress}%`, background: "var(--ct-accent)" }}
                />
              </div>
            )}
            {content.summary && (
              <p className="m-0 truncate text-[11px] text-[var(--ct-muted-fg)]">{content.summary}</p>
            )}
          </>
        ) : (
          <>
            <p className="m-0 truncate text-sm font-medium text-[var(--ct-fg)]">{content.title}</p>
            {content.summary && (
              <p className="m-0 truncate text-xs text-[var(--ct-muted-fg)]">{content.summary}</p>
            )}
          </>
        )}
      </div>
    </div>
  );

  return (
    <div
      data-testid="ds-app-placeholder"
      data-frozen={content.mode === "snapshot" ? "true" : "false"}
      className="h-full w-full text-xs text-[var(--ct-muted-fg)]"
      style={{ background: "var(--ct-bg)" }}
    >
      {content.showActionLabel && onShow ? (
        <button
          type="button"
          data-testid="ds-app-load-btn"
          aria-label={t("Show {title}", { title: content.title })}
          onClick={onShow}
          className="group flex h-full w-full cursor-pointer items-center justify-between gap-4 border-0 bg-transparent px-4 py-3 text-left transition-colors hover:bg-[var(--ct-bg-hover,var(--ct-hover))] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--ct-accent)]"
        >
          {inner}
          <span className="shrink-0 text-xs font-medium text-[var(--ct-muted-fg)] transition-colors group-hover:text-[var(--ct-fg)]">
            {content.showActionLabel}
          </span>
        </button>
      ) : (
        <div className="flex h-full w-full items-center gap-4 px-4 py-3">
          {inner}
        </div>
      )}
    </div>
  );
}

function buildEmbedInitPayload(
  resolved: Extract<ResolvedChatEmbed, { status: "ready" }>,
  embedId: string,
  sourceTabId: string,
  params: Record<string, unknown>,
  reservedHeight: number,
  theme: EmbedThemeSnapshot,
) {
  return {
    protocol: EMBED_APP_PROTOCOL,
    type: "domios:init",
    appId: resolved.instance.app_id,
    title: resolved.appTitle,
    controllerTabId: resolved.instance.controller_tab_id ?? null,
    openHandles: Array.isArray(resolved.instance.open_handles) ? [...resolved.instance.open_handles] : [],
    state: resolved.instance.state ?? null,
    isRemoteMesh: resolved.isRemoteMesh,
    isDesktop: typeof window !== "undefined" && "__TAURI_INTERNALS__" in window,
    theme,
    embed: {
      mode: "embed",
      embedId,
      view: resolved.view.id,
      params,
      readOnly: resolved.readOnly,
      sourceTabId,
      live: Boolean(resolved.view.live),
      throttleMs: resolved.throttleMs,
      height: {
        min: resolved.bounds.min,
        max: resolved.bounds.max,
        current: reservedHeight,
      },
    },
  };
}

export const AppEmbedBlock = React.memo(function AppEmbedBlock({
  embedId,
  app,
  view,
  params,
  title,
  height,
  source,
}: AppEmbedBlockProps) {
  const blockHost = useChatBlockHost();
  const embedHost = blockHost.appEmbed;
  const manager = embedHost?.manager ?? chatEmbedManager;
  const tabId = embedHost?.tabScope.tabId ?? "standalone";
  const slotKey = `${tabId}:${embedId}`;

  const catalog = useLiveBinding<EmbedAppsCatalogSnapshot>(
    embedHost
      ? {
          subscribe: embedHost.catalog.subscribe,
          read: () => embedHost.catalog.read(),
          refresh: () => {},
        }
      : undefined,
    slotKey,
    { active: [], saved: [], remoteAppOrigins: {}, loaded: !embedHost },
  );

  const boardId = embedBoardId(app, view, params);
  const ownerScope = useBoardOwnerScope(boardId, embedHost?.resolveBoardScope);

  const resolved = useMemo<ResolvedChatEmbed>(
    () =>
      resolveChatEmbed({
        ownerScope,
        appSlug: app,
        viewId: view,
        params,
        titleOverride: title,
        cacheKey: `${embedId}\0${source}`,
        tabScope: embedHost?.tabScope ?? { tabId: "standalone", readOnly: true },
        catalog,
      }),
    [app, view, params, title, embedId, source, embedHost?.tabScope, catalog, ownerScope],
  );

  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "info" | "warn"; text: string } | null>(null);
  const [frameLoaded, setFrameLoaded] = useState(false);
  const [bridgeReady, setBridgeReady] = useState(false);
  const [remoteFrameState, setRemoteFrameState] = useState<EmbedRemoteFrameHookResult>(EMPTY_REMOTE_FRAME_STATE);
  const [remoteReloadNonce, setRemoteReloadNonce] = useState(0);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const opaquePortRef = useRef<MessagePort | null>(null);

  const isReady = resolved.status === "ready";
  const isRemoteOpaque = isReady && resolved.needsRemoteFrame === true;
  const readyRef = useRef<Extract<ResolvedChatEmbed, { status: "ready" }> | null>(null);
  readyRef.current = isReady ? resolved : null;

  // Register slot with the global cross-tab embed manager only while resolved as ready.
  useEffect(() => {
    if (!isReady) return;
    manager.register({
      slotKey,
      tabId,
      bounds: resolved.bounds,
      requestedHeight: height ?? null,
      live: Boolean(resolved.view.live),
      throttleMs: resolved.throttleMs,
    });
    return () => {
      manager.unregister(slotKey);
    };
  }, [
    isReady,
    manager,
    slotKey,
    tabId,
    resolved.bounds.min,
    resolved.bounds.max,
    resolved.bounds.defaultHeight,
    height,
    isReady ? resolved.view.live : false,
    isReady ? resolved.throttleMs : 500,
  ]);

  const slotState = useSyncExternalStore<EmbedSlotState | null>(
    useCallback((listener) => manager.subscribeSlot(slotKey, listener), [manager, slotKey]),
    () => manager.getSlot(slotKey),
    () => manager.getSlot(slotKey),
  );

  // Observe visibility via the shared per-scroller IntersectionObserver pool.
  useEffect(() => {
    if (!isReady) return;
    const node = containerRef.current;
    if (!node) return;
    const root = embedHost?.getScrollRoot?.() ?? null;
    return embedBridgeRouter.observeVisibility(node, root, (visible) => {
      manager.setVisible(slotKey, visible);
    });
  }, [isReady, embedHost, manager, slotKey]);

  const reservedHeight = slotState?.reservedHeightPx
    ?? computeReservedEmbedHeight(resolved.bounds, height ?? null, manager.getRememberedHeight(slotKey));

  const actionController = useMemo(
    () =>
      createEmbedActionController({
        sendTrackedMessage: (text) =>
          embedHost ? embedHost.sendTrackedAction(text) : Promise.reject(new Error("Chat send unavailable")),
        openAppLink: embedHost?.openAppLink,
      }),
    [embedHost],
  );

  const isLive = isReady && slotState?.lifecycle === "live";
  const remoteBuilt = useMemo(() => {
    if (!isRemoteOpaque || !isReady || !remoteFrameState.session) return null;
    return buildChatEmbedUrl(
      resolved.instance,
      resolved.view,
      params,
      embedHost?.tabScope.peerId,
      null,
      remoteFrameState.session,
    );
  }, [isRemoteOpaque, isReady, remoteFrameState.session, resolved, params, embedHost?.tabScope.peerId]);
  const liveIframeUrl = isRemoteOpaque ? (remoteBuilt?.iframeUrl ?? null) : (isReady ? resolved.iframeUrl : null);
  const liveTargetOrigin = isReady ? resolved.targetOrigin : "";
  const liveRemoteNonce = isRemoteOpaque ? (remoteBuilt?.remoteFrameNonce ?? null) : null;
  const mountedIframeUrl = isLive && isReady && !(isRemoteOpaque && remoteFrameState.error) ? liveIframeUrl : null;
  const remoteEmbedEntry = useMemo(() => {
    if (!isReady) return null;
    const clean = resolved.view.route.trim().replace(/^\/+/, "").split(/[?#]/, 1)[0] ?? "";
    return clean || null;
  }, [isReady, resolved]);

  // Reset load/ready flags whenever iframe unmounts.
  useEffect(() => {
    if (!isLive || !liveIframeUrl) {
      opaquePortRef.current = null;
      setFrameLoaded(false);
      setBridgeReady(false);
    }
  }, [isLive, liveIframeUrl]);

  // Failure bound only: tear down a misbehaving embed that fails to call window.domios.ready() in time.
  const readyTimeoutMs = embedHost?.readyTimeoutMs ?? DEFAULT_EMBED_READY_TIMEOUT_MS;
  useEffect(() => {
    if (!isLive || !liveIframeUrl || bridgeReady || readyTimeoutMs <= 0) return;
    const handle = window.setTimeout(() => {
      manager.markReadyTimeout(slotKey);
    }, readyTimeoutMs);
    return () => {
      window.clearTimeout(handle);
    };
  }, [bridgeReady, isLive, liveIframeUrl, manager, readyTimeoutMs, slotKey]);

  const postToEmbedFrame = useCallback(
    (frame: HTMLIFrameElement, targetOrigin: string, message: unknown) => {
      if (isRemoteOpaque) {
        opaquePortRef.current?.postMessage(message);
        return;
      }
      if (!targetOrigin) return;
      frame.contentWindow?.postMessage(message, targetOrigin);
    },
    [isRemoteOpaque],
  );

  const postInitAndTheme = useCallback((frame: HTMLIFrameElement, current: Extract<ResolvedChatEmbed, { status: "ready" }>) => {
    const theme = collectEmbedTheme();
    postToEmbedFrame(frame, current.targetOrigin, {
      protocol: EMBED_APP_PROTOCOL,
      type: "theme",
      theme: theme.mode,
      vars: theme.vars,
    });
    postToEmbedFrame(
      frame,
      current.targetOrigin,
      buildEmbedInitPayload(current, embedId, tabId, params, reservedHeight, theme),
    );
  }, [embedId, params, postToEmbedFrame, reservedHeight, tabId]);

  // Keep volatile callbacks/state in refs so catalog refreshes, resizes, or visibility toggles
  // never re-run `registerFrame` and close an opaque iframe's one-shot MessagePort.
  const actionControllerRef = useRef(actionController);
  actionControllerRef.current = actionController;
  const blockHostRef = useRef(blockHost);
  blockHostRef.current = blockHost;
  const managerRef = useRef(manager);
  managerRef.current = manager;
  const slotKeyRef = useRef(slotKey);
  slotKeyRef.current = slotKey;
  const visibleRef = useRef(slotState?.visible);
  visibleRef.current = slotState?.visible;
  const postInitAndThemeRef = useRef(postInitAndTheme);
  postInitAndThemeRef.current = postInitAndTheme;
  const postToEmbedFrameRef = useRef(postToEmbedFrame);
  postToEmbedFrameRef.current = postToEmbedFrame;

  // Bind mounted iframe to the SINGLE global bridge message router + theme observer.
  // Keyed strictly on the mounted iframe's lifetime (URL + target origin + remote nonce).
  useEffect(() => {
    if (!mountedIframeUrl) return;
    const iframe = iframeRef.current;
    if (!iframe) return;
    const targetOrigin = liveTargetOrigin;
    const unregister = embedBridgeRouter.registerFrame({
      iframe,
      targetOrigin,
      remoteFrameNonce: liveRemoteNonce,
      onPortReady: (port) => {
        opaquePortRef.current = port;
        if (readyRef.current) postInitAndThemeRef.current(iframe, readyRef.current);
      },
      onTheme: (theme) => {
        postToEmbedFrameRef.current(iframe, targetOrigin, { protocol: EMBED_APP_PROTOCOL, type: "theme", theme: theme.mode, vars: theme.vars });
        postToEmbedFrameRef.current(iframe, targetOrigin, { protocol: EMBED_APP_PROTOCOL, type: "domios:theme", theme });
      },
      onMessage: (data) => {
        const current = readyRef.current;
        if (!current) return;
        const activeSlotKey = slotKeyRef.current;
        const activeManager = managerRef.current;
        const type = data.type;
        if (type === "domios:ready") {
          setBridgeReady(true);
          setFrameLoaded(true);
          activeManager.markReady(activeSlotKey);
          postInitAndThemeRef.current(iframe, current);
          return;
        }
        if (type === "domios:resize") {
          if (typeof data.height === "number" && Number.isFinite(data.height)) {
            activeManager.acceptResize(activeSlotKey, data.height);
          }
          return;
        }
        if (type === "domios:embed-state" || type === "domios:state") {
          const payload = type === "domios:embed-state" ? data.snapshot : data.state;
          activeManager.publishSnapshot(activeSlotKey, payload, current.targetOrigin);
          return;
        }
        if (type === "domios:action" || type === "domios:send") {
          activeManager.touch(activeSlotKey);
          const intent = {
            shown: Boolean(iframe.isConnected && visibleRef.current !== false),
            frameFocused: document.activeElement === iframe,
            activated: globalThis.navigator?.userActivation?.isActive === true,
          };
          void actionControllerRef.current
            .handleBridgeAction(
              {
                appSlug: current.appSlug,
                appTitle: current.appTitle,
                viewId: current.view.id,
                readOnly: current.readOnly,
              },
              data,
              intent,
            )
            .then((outcome) => {
              if (outcome.ok) {
                observeBlockInteraction(blockHostRef.current, "app", "submit");
                setNotice({ kind: "info", text: t("Sent to agent") });
              } else {
                setNotice({ kind: "warn", text: outcome.message });
              }
              postToEmbedFrameRef.current(iframe, current.targetOrigin, {
                protocol: EMBED_APP_PROTOCOL,
                type: "domios:action-result",
                ok: outcome.ok,
                ...(outcome.ok ? {} : { error: outcome.error, message: outcome.message }),
              });
            });
          return;
        }
        if (type === "domios:open-app") {
          const requestId = typeof data.id === "number" && Number.isSafeInteger(data.id) ? data.id : null;
          if (requestId === null) return;
          activeManager.touch(activeSlotKey);
          const intent = {
            shown: Boolean(iframe.isConnected && visibleRef.current !== false),
            frameFocused: document.activeElement === iframe,
            activated: globalThis.navigator?.userActivation?.isActive === true,
          };
          void actionControllerRef.current
            .handleBridgeOpenApp({ readOnly: current.readOnly }, data, intent)
            .then((outcome) => {
              if (outcome.ok) {
                observeBlockInteraction(blockHostRef.current, "app", "open");
              } else {
                setNotice({ kind: "warn", text: outcome.message });
              }
              postToEmbedFrameRef.current(
                iframe,
                current.targetOrigin,
                outcome.ok
                  ? {
                      protocol: EMBED_APP_PROTOCOL,
                      type: "domios:open-app-result",
                      id: requestId,
                      ok: true,
                      appId: outcome.appId,
                      slug: outcome.slug,
                      reused: outcome.reused === true,
                      handle: outcome.handle ?? "open",
                    }
                  : {
                      protocol: EMBED_APP_PROTOCOL,
                      type: "domios:open-app-result",
                      id: requestId,
                      ok: false,
                      error: outcome.error,
                      message: outcome.message,
                      ...(outcome.installHint ? { installHint: outcome.installHint } : {}),
                    },
              );
            });
          return;
        }
        if (type === "domios:reveal") {
          const requestId = typeof data.id === "number" && Number.isSafeInteger(data.id) ? data.id : null;
          if (requestId !== null) {
            postToEmbedFrameRef.current(iframe, current.targetOrigin, {
              protocol: EMBED_APP_PROTOCOL,
              type: "domios:reveal-result",
              id: requestId,
              ok: false,
              error: "reveal_unavailable",
              message: t("Open the full app to reveal files"),
            });
          }
        }
      },
    });
    return () => {
      opaquePortRef.current = null;
      unregister();
    };
  }, [mountedIframeUrl, liveTargetOrigin, liveRemoteNonce]);

  const handleOpenInApp = useCallback(async () => {
    if (!embedHost || busy) return;
    if (resolved.status === "ready") {
      if (resolved.openObject && embedHost.openAppLink && !resolved.readOnly) {
        setBusy(true);
        setNotice(null);
        try {
          const outcome = await embedHost.openAppLink({
            slug: resolved.appSlug,
            object: resolved.openObject,
            payload: { view: resolved.view.id, params },
            ...(ownerScope ? { scope: ownerScope } : {}),
          });
          if (outcome.ok) observeBlockInteraction(blockHost, "app", "open");
          else setNotice({ kind: "warn", text: outcome.message });
        } finally {
          setBusy(false);
        }
        return;
      }
      embedHost.focusApp?.(resolved.instance.app_id);
      observeBlockInteraction(blockHost, "app", "open");
      return;
    }
    if (resolved.status === "stopped" && embedHost.launchApp && !resolved.readOnly) {
      setBusy(true);
      setNotice(null);
      try {
        await embedHost.launchApp(resolved.appSlug, resolved.launchScope);
        observeBlockInteraction(blockHost, "app", "open");
      } catch (err) {
        setNotice({ kind: "warn", text: err instanceof Error ? err.message : t("Could not launch app") });
      } finally {
        setBusy(false);
      }
      return;
    }
    if ((resolved.status === "unknown_view" || resolved.status === "invalid_params" || resolved.status === "backend_unavailable") && resolved.instance) {
      embedHost.focusApp?.(resolved.instance.app_id);
      observeBlockInteraction(blockHost, "app", "open");
      return;
    }
    if (resolved.status === "not_installed" && !resolved.readOnly) {
      embedHost.openAppsCatalog?.();
    }
  }, [blockHost, busy, embedHost, ownerScope, params, resolved]);

  const headerStatus = resolveEmbedHeaderStatus({
    hasHost: Boolean(embedHost),
    resolvedStatus: resolved.status,
    readOnly: "readOnly" in resolved ? resolved.readOnly : true,
    canLaunch: Boolean(embedHost?.launchApp),
    isLive,
    bridgeReady,
    evictionReason: slotState?.evictionReason ?? null,
  });

  const canOpenHeader =
    Boolean(embedHost)
    && (resolved.status === "ready"
      || (resolved.status === "unknown_view" && Boolean(resolved.instance))
      || (resolved.status === "invalid_params" && Boolean(resolved.instance))
      || (resolved.status === "backend_unavailable"));

  return (
    <section
      data-testid="chat-block"
      data-chat-block="app"
      data-ds-app={app}
      data-ds-app-view={view}
      data-ds-app-status={resolved.status}
      data-ds-app-lifecycle={isLive ? "live" : "placeholder"}
      aria-label={resolved.title}
      className="ct-card my-2 w-full max-w-[42rem] min-w-0 overflow-hidden"
    >
      <header className="ct-card__head flex items-center justify-between gap-2 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span aria-hidden="true" className="ct-card__icon shrink-0">
            <AppWindow size={14} />
          </span>
          <h4 className="ct-card__title m-0 min-w-0 truncate text-xs font-medium" title={resolved.title}>
            {resolved.title}
          </h4>
          {headerStatus && (
            <HeaderStatus
              status={headerStatus}
              busy={busy}
              onRetry={() => {
                if (isRemoteOpaque) setRemoteReloadNonce((count) => count + 1);
                manager.retryLoad(slotKey);
              }}
              onLaunch={() => void handleOpenInApp()}
            />
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {notice && (
            <span
              role="status"
              data-testid="ds-app-notice"
              className="max-w-[14rem] truncate text-[11px]"
              style={{ color: notice.kind === "warn" ? "var(--ct-warn)" : "var(--ct-muted-fg)" }}
            >
              {notice.text}
            </span>
          )}
          {canOpenHeader && (
            <button
              type="button"
              data-testid="ds-app-open-btn"
              disabled={busy}
              onClick={() => void handleOpenInApp()}
              className="ct-bar-pill inline-flex items-center gap-1 text-[11px]"
              aria-label={t("Open {title} in app", { title: resolved.title })}
            >
              <ExternalLink size={11} aria-hidden="true" />
              <span>Open in app</span>
            </button>
          )}
        </div>
      </header>

      <div
        ref={containerRef}
        data-testid="ds-app-viewport"
        data-reserved-height={String(reservedHeight)}
        className="relative w-full border-t border-[var(--ct-border)]"
        style={{ height: `${reservedHeight}px`, contain: "strict", overflow: "hidden" }}
      >
        {!embedHost ? (
          <div
            data-testid="ds-app-fallback"
            className="flex h-full flex-col justify-center gap-1 p-3 text-xs text-[var(--ct-muted-fg)]"
          >
            <p className="m-0 font-medium text-[var(--ct-fg)]">{resolved.title}</p>
            {resolved.paramSummary && <p className="m-0 truncate">{resolved.paramSummary}</p>}
            <p className="m-0 text-[11px]">App embeds run inside an active tab chat.</p>
          </div>
        ) : resolved.status === "ready" ? (
          <>
            {isRemoteOpaque && embedHost?.useRemoteAppFrame && (
              <RemoteEmbedTicketBridge
                useRemoteFrame={embedHost.useRemoteAppFrame}
                enabled={isLive}
                appId={resolved.instance.app_id}
                appTitle={resolved.appTitle}
                peerId={embedHost.tabScope.peerId ?? null}
                entry={remoteEmbedEntry}
                reloadNonce={remoteReloadNonce}
                onChange={setRemoteFrameState}
              />
            )}
            {isLive ? (
              isRemoteOpaque && remoteFrameState.error ? (
                <div
                  role="alert"
                  data-testid="ds-app-remote-error"
                  className="flex h-full flex-col justify-between p-3 text-xs text-[var(--ct-muted-fg)]"
                >
                  <div className="space-y-1">
                    <p className="m-0 font-medium text-[var(--ct-fg)]">{t("Could not load {title}", { title: resolved.title })}</p>
                    <p className="m-0 text-[11px]">{remoteFrameState.error}</p>
                  </div>
                  <div className="flex justify-end">
                    <button
                      type="button"
                      data-testid="ds-app-retry-btn"
                      onClick={() => setRemoteReloadNonce((count) => count + 1)}
                      className="ct-bar-pill inline-flex items-center gap-1.5 text-xs"
                    >
                      <RefreshCw size={11} aria-hidden="true" />
                      <span>Reload</span>
                    </button>
                  </div>
                </div>
              ) : liveIframeUrl ? (
                <iframe
                  key={liveIframeUrl}
                  ref={iframeRef}
                  src={liveIframeUrl}
                  title={resolved.title}
                  data-ds-app-embed="true"
                  data-embed-slot={slotKey}
                  data-embed-loaded={frameLoaded ? "true" : "false"}
                  data-embed-ready={bridgeReady ? "true" : "false"}
                  sandbox={isRemoteOpaque ? EMBED_OPAQUE_SANDBOX : EMBED_SANDBOX}
                  referrerPolicy="no-referrer"
                  loading="lazy"
                  className="block h-full w-full border-0"
                  onLoad={() => {
                    setFrameLoaded(true);
                    if (iframeRef.current && readyRef.current) {
                      postInitAndTheme(iframeRef.current, readyRef.current);
                    }
                  }}
                  onError={() => {
                    manager.markReadyTimeout(slotKey);
                  }}
                />
              ) : (
                <div
                  role="status"
                  data-testid="ds-app-remote-loading"
                  className="flex h-full items-center justify-center p-3 text-xs text-[var(--ct-muted-fg)]"
                >
                  {t("Loading {title}…", { title: resolved.title })}
                </div>
              )
            ) : slotState?.evictionReason === "ready_timeout" ? (
              <div
                data-testid="ds-app-timeout-fallback"
                className="flex h-full flex-col justify-between p-3 text-xs text-[var(--ct-muted-fg)]"
              >
                <div className="space-y-1">
                  <p className="m-0 font-medium text-[var(--ct-fg)]">{resolved.title}</p>
                  {resolved.paramSummary && <p className="m-0 truncate">{resolved.paramSummary}</p>}
                  <p className="m-0 text-[11px]">
                    This view did not finish loading in time and was unloaded to keep chat responsive.
                  </p>
                </div>
                <div className="flex justify-end">
                  <button
                    type="button"
                    data-testid="ds-app-retry-btn"
                    onClick={() => {
                      if (isRemoteOpaque) setRemoteReloadNonce((count) => count + 1);
                      manager.retryLoad(slotKey);
                    }}
                    className="ct-bar-pill inline-flex items-center gap-1.5 text-xs"
                  >
                    <RefreshCw size={11} aria-hidden="true" />
                    <span>Retry</span>
                  </button>
                </div>
              </div>
            ) : (
              <OverflowPlaceholder
                viewTitle={title ?? resolved.view.title}
                snapshot={slotState?.snapshot ?? null}
                humanSummary={resolved.paramSummary}
                capped={slotState?.evictionReason === "cap_lru"}
                onShow={() => manager.requestLoad(slotKey)}
              />
            )}
          </>
        ) : resolved.status === "stopped" ? (
          <div
            data-testid="ds-app-fallback"
            className="flex h-full flex-col justify-between p-3 text-xs text-[var(--ct-muted-fg)]"
          >
            <div className="space-y-1">
              <p className="m-0 font-medium text-[var(--ct-fg)]">{resolved.title}</p>
              {resolved.paramSummary && <p className="m-0 truncate">{resolved.paramSummary}</p>}
              <p className="m-0 text-[11px]">
                {resolved.readOnly
                  ? t("Read-only view — app is not running.")
                  : t("App is stopped. Launch it to interact with this view.")}
              </p>
            </div>
            {!resolved.readOnly && embedHost.launchApp && (
              <div className="flex justify-end">
                <button
                  type="button"
                  data-testid="ds-app-launch-btn"
                  disabled={busy}
                  onClick={() => void handleOpenInApp()}
                  className="ct-bar-pill ct-bar-pill--primary inline-flex items-center gap-1.5 text-xs"
                >
                  <Play size={11} aria-hidden="true" />
                  <span>{busy ? t("Launching…") : t("Launch & load")}</span>
                </button>
              </div>
            )}
          </div>
        ) : resolved.status === "not_installed" ? (
          <div
            data-testid="ds-app-fallback"
            className="flex h-full flex-col justify-between p-3 text-xs text-[var(--ct-muted-fg)]"
          >
            <div className="space-y-1">
              <p className="m-0 font-medium text-[var(--ct-fg)]">{resolved.title}</p>
              {resolved.paramSummary && <p className="m-0 truncate">{resolved.paramSummary}</p>}
              <p className="m-0 text-[11px]">
                {t("App “{slug}” is not installed or visible in this scope.", { slug: resolved.appSlug })}
              </p>
            </div>
            {!resolved.readOnly && embedHost.openAppsCatalog && (
              <div className="flex justify-end">
                <button
                  type="button"
                  data-testid="ds-app-catalog-btn"
                  onClick={() => void handleOpenInApp()}
                  className="ct-bar-pill inline-flex items-center gap-1.5 text-xs"
                >
                  <AppWindow size={11} aria-hidden="true" />
                  <span>Open Apps</span>
                </button>
              </div>
            )}
          </div>
        ) : resolved.status === "invalid_params" ? (
          <div
            data-testid="ds-app-fallback"
            className="flex h-full flex-col gap-1.5 overflow-auto p-3 text-xs text-[var(--ct-muted-fg)]"
          >
            <p className="m-0 font-medium text-[var(--ct-fg)]">{resolved.title}</p>
            <p className="m-0 text-[11px]">Embed parameters did not match the declared schema.</p>
            <details className="text-[11px]">
              <summary className="cursor-pointer">Details</summary>
              <ul className="m-0 mt-1 list-disc space-y-0.5 pl-4 font-mono text-[10px]">
                {resolved.errors.map((err) => (
                  <li key={err}>{err}</li>
                ))}
              </ul>
            </details>
          </div>
        ) : resolved.status === "backend_unavailable" ? (
          <div
            data-testid="ds-app-fallback"
            className="flex h-full flex-col justify-between p-3 text-xs text-[var(--ct-muted-fg)]"
          >
            <div className="space-y-1">
              <p className="m-0 font-medium text-[var(--ct-fg)]">{resolved.title}</p>
              <p className="m-0 text-[11px]">{resolved.reason}</p>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                data-testid="ds-app-open-fallback-btn"
                onClick={() => void handleOpenInApp()}
                className="ct-bar-pill inline-flex items-center gap-1.5 text-xs"
              >
                <RefreshCw size={11} aria-hidden="true" />
                <span>Open in app</span>
              </button>
            </div>
          </div>
        ) : (
          <div
            data-testid="ds-app-fallback"
            className="flex h-full flex-col justify-center gap-1 p-3 text-xs text-[var(--ct-muted-fg)]"
          >
            <p className="m-0 font-medium text-[var(--ct-fg)]">{resolved.title}</p>
            {resolved.paramSummary && <p className="m-0 truncate">{resolved.paramSummary}</p>}
            <p className="m-0 text-[11px]">
              {resolved.status === "loading"
                ? t("Checking app availability…")
                : t("View “{viewId}” is not declared by {appTitle}.", { viewId: resolved.viewId, appTitle: resolved.appTitle })}
            </p>
          </div>
        )}
      </div>
      <span className="sr-only">{source}</span>
    </section>
  );
});

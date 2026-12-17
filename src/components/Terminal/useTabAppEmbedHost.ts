import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  chatEmbedManager,
  embedBridgeRouter,
  type AppEmbedBlockHost,
  type EmbedAppScope,
  type EmbedAppsCatalogSnapshot,
} from "@codeterm/chat-ui";
import { createValueFeed } from "../../lib/chatBlocks/valueFeed";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import {
  getLocalWorkspaceAppOrigin,
  nextRemoteFrameId,
  releaseLocalWorkspaceAppOrigin,
  launchWorkspaceApp,
  peekLocalWorkspaceAppOrigin,
  useAllApps,
  workspaceAppsSelectionStore,
} from "../../lib/workspaceApps";
import {
  buildLinkPayloadFromRequest,
  enqueuePendingAppLinkMessage,
  openWorkspaceAppLink,
} from "../../lib/workspaceAppsDeepLink";
import { relayTarget } from "../../lib/webApi";
import {
  admitAppFrameOrigin,
  isAppFrameOriginAdmitted,
  useAppFrameAdmissionVersion,
} from "../../lib/appFrameAdmission";
import { appTargetOrigin } from "../Apps/workspaceAppBridgeModel";
import { shouldUseRemoteAppFrame } from "../Apps/remoteAppFrameModel";
import { useRemoteAppFrame } from "../Apps/useRemoteAppFrame";
import { daemonTransportForPeer } from "../../lib/daemonBootstrap";
import { DEV_BUILD } from "../../lib/devBuild";
import { applyOpenAppPlacementAndFocus } from "../Apps/workspaceAppBridgeOpenApp";
import { sendTrackedChatMessage, type ChatSendStatus } from "./chatSendStatus";

declare global {
  interface Window {
    __domiosEmbedManagerStats?: () => ReturnType<typeof chatEmbedManager.getStats> &
      ReturnType<typeof embedBridgeRouter.getDiagnostics> & {
        liveSlotKeys: string[];
      };
  }
}

export interface TabAppEmbedHostInput {
  tabId: string;
  teamId?: string | null;
  workspaceId?: string | null;
  isActive: boolean;
  userScrolling: boolean;
  readOnly: boolean;
  scrollRef: RefObject<HTMLDivElement | null>;
  addOptimistic: (content: string) => string;
  followSentMessage: () => void;
  observeChatSendStatus: (status: ChatSendStatus) => void;
}

function readEmbedManagerStats() {
  return {
    ...chatEmbedManager.getStats(),
    ...embedBridgeRouter.getDiagnostics(),
    liveSlotKeys: chatEmbedManager.getLiveSlotKeys(),
  };
}

/**
 * Per-tab adapter connecting `<ds-app>` chat embeds to the global cross-tab `chatEmbedManager`,
 * workspace apps catalog (local or Owner Mesh), tracked owner sends, and `open-link` deep links.
 */
export function useTabAppEmbedHost(input: TabAppEmbedHostInput): AppEmbedBlockHost {
  const parsedComposite = parseCompositeTabId(input.tabId);
  const explicitPeerId = parsedComposite?.peerId ?? null;
  const effectivePeerId = explicitPeerId ?? relayTarget()?.id ?? null;

  // Keep global embed manager in sync with tab visibility and scroll-idle state (no timers).
  useLayoutEffect(() => {
    chatEmbedManager.setTabActive(input.tabId, input.isActive);
  }, [input.tabId, input.isActive]);

  useLayoutEffect(() => {
    chatEmbedManager.setTabScrolling(input.tabId, input.userScrolling);
  }, [input.tabId, input.userScrolling]);

  useEffect(() => {
    return () => {
      chatEmbedManager.setTabActive(input.tabId, false);
      chatEmbedManager.setTabScrolling(input.tabId, false);
    };
  }, [input.tabId]);

  // Expose lightweight telemetry hook in DEV / E2E builds without capturing per-tab closure scope.
  useEffect(() => {
    const isE2e = typeof window !== "undefined" && window.location.search.includes("e2e=1");
    if (!DEV_BUILD && !isE2e) return;
    window.__domiosEmbedManagerStats ??= readEmbedManagerStats;
  }, []);

  const apps = useAllApps(input.isActive, explicitPeerId);
  const useRemoteFrame = shouldUseRemoteAppFrame();
  const [remoteAppOrigins, setRemoteAppOrigins] = useState<Readonly<Record<string, string>>>({});

  useEffect(() => {
    if (useRemoteFrame || !effectivePeerId || !input.isActive) return;
    let cancelled = false;
    const record = (appId: string, origin: string) =>
      setRemoteAppOrigins((prev) => (prev[appId] === origin ? prev : { ...prev, [appId]: origin }));
    // Ask the daemon every time (sites can move) and hold each embedded app's site while shown.
    const frameId = nextRemoteFrameId();
    for (const instance of apps.active) {
      const cached = peekLocalWorkspaceAppOrigin(effectivePeerId, instance.app_id);
      if (cached) record(instance.app_id, cached);
      void getLocalWorkspaceAppOrigin(effectivePeerId, instance.app_id, frameId)
        .then((origin) => {
          if (!cancelled) record(instance.app_id, origin);
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
      for (const instance of apps.active) {
        releaseLocalWorkspaceAppOrigin(effectivePeerId, instance.app_id, frameId);
      }
    };
  }, [apps.active, effectivePeerId, input.isActive, useRemoteFrame]);

  const catalogFeed = useMemo(
    () =>
      createValueFeed<EmbedAppsCatalogSnapshot>({
        active: [],
        saved: [],
        remoteAppOrigins: {},
        loaded: false,
      }),
    [],
  );

  // An embed frames an app only once the native shell admits its origin (see appFrameAdmission).
  const admissionVersion = useAppFrameAdmissionVersion();
  useLayoutEffect(() => {
    if (useRemoteFrame) {
      catalogFeed.set({
        active: apps.active,
        saved: apps.saved,
        remoteAppOrigins: {},
        remoteFrameMode: true,
        loaded: apps.loaded,
      });
      return;
    }
    const frameable = (url: string, urlSource = false) => {
      const origin = appTargetOrigin(url);
      if (origin && !isAppFrameOriginAdmitted(origin)) void admitAppFrameOrigin(origin, urlSource);
      return origin !== null && isAppFrameOriginAdmitted(origin);
    };
    catalogFeed.set({
      active: apps.active.map((app) => (frameable(app.frame_url, app.source.kind === "url") ? app : { ...app, frame_url: "" })),
      saved: apps.saved,
      remoteAppOrigins: Object.fromEntries(Object.entries(remoteAppOrigins).filter(([, origin]) => frameable(origin))),
      remoteFrameMode: false,
      loaded: apps.loaded,
    });
  }, [admissionVersion, apps.active, apps.loaded, apps.saved, catalogFeed, remoteAppOrigins, useRemoteFrame]);

  const inputRef = useRef(input);
  inputRef.current = input;
  const peerRef = useRef(explicitPeerId);
  peerRef.current = explicitPeerId;

  const tabScope = useMemo(
    () => ({
      tabId: input.tabId,
      teamId: input.teamId ?? null,
      workspaceId: input.workspaceId ?? null,
      peerId: effectivePeerId,
      readOnly: input.readOnly,
    }),
    [effectivePeerId, input.readOnly, input.tabId, input.teamId, input.workspaceId],
  );

  // The owner-only daemon route, never the app's own API, which stays confined to its instance scope.
  const resolveBoardScope = useCallback(
    async (boardId: string) =>
      (await daemonTransportForPeer(explicitPeerId ?? undefined)
        .json<{ scope: EmbedAppScope }>("GET", `/api/canvas/boards/${encodeURIComponent(boardId)}`)).scope,
    [explicitPeerId],
  );

  return useMemo<AppEmbedBlockHost>(
    () => ({
      resolveBoardScope,
      ...(useRemoteFrame ? { useRemoteAppFrame } : {}),
      tabScope,
      manager: chatEmbedManager,
      catalog: {
        subscribe: catalogFeed.subscribe,
        read: catalogFeed.get,
      },
      getScrollRoot: () => inputRef.current.scrollRef.current,
      sendTrackedAction: async (text: string) => {
        const cur = inputRef.current;
        cur.followSentMessage();
        const messageId = cur.addOptimistic(text);
        cur.observeChatSendStatus(await sendTrackedChatMessage(cur.tabId, messageId, text));
      },
      openAppLink: async (req) => {
        const cur = inputRef.current;
        const targetPeer = peerRef.current;
        const scope: EmbedAppScope = req.scope ?? (cur.teamId
          ? { kind: "team", team_id: cur.teamId }
          : { kind: "general" });
        const result = await openWorkspaceAppLink(
          {
            slug: req.slug,
            object: req.object,
            ...(req.handle ? { handle: req.handle } : {}),
            ...(req.payload !== undefined ? { payload: req.payload } : {}),
            scope,
            ...(cur.workspaceId ? { workspace_id: cur.workspaceId } : {}),
          },
          targetPeer,
        );
        if (!result.ok) {
          return {
            ok: false,
            error: result.error,
            message: result.message,
            ...(result.install_hint ? { installHint: result.install_hint } : {}),
          };
        }
        enqueuePendingAppLinkMessage(targetPeer, {
          delivery_id: result.delivery_id,
          app_id: result.app_id,
          workspace_id: result.instance.workspace_id,
          handle: result.handle,
          sender_tab_id: null,
          sender_tab_title: null,
          payload: buildLinkPayloadFromRequest(result.object, req.payload),
        });
        applyOpenAppPlacementAndFocus(result.instance, targetPeer);
        return {
          ok: true,
          appId: result.app_id,
          slug: result.slug,
          reused: result.reused,
          handle: result.handle,
        };
      },
      launchApp: async (slug, scope) => {
        const cur = inputRef.current;
        await launchWorkspaceApp(slug, scope, cur.workspaceId ?? undefined, peerRef.current);
      },
      focusApp: (appId) => {
        const cur = inputRef.current;
        workspaceAppsSelectionStore.openApp(cur.workspaceId ?? "", appId, peerRef.current);
      },
      openAppsCatalog: () => {
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("codeterm:open-panel", { detail: { panel: "apps" } }));
        }
      },
    }),
    [catalogFeed, resolveBoardScope, tabScope, useRemoteFrame],
  );
}

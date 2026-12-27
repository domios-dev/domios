import { useMemo, useState } from "react";
import { surfaceTabIdOfApp, type ActiveAppInstance } from "../../lib/workspaceApps";
import { daemonAuthToken, daemonHttpBase } from "../../lib/webApi";
import { PluginView } from "../Extensions/PluginView";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { createHttpSseSurfaceTransport } from "../Surface/httpSseSurfaceTransport";
import { StreamSurfaceView } from "../Surface/StreamSurfaceView";
import type { SurfaceState } from "../Surface/surfaceChromeModel";
import { surfaceRenderPlan, type SurfaceDeclLookup } from "../Surface/surfaceRenderPlan";
import { useSurfaceDecl } from "../Surface/useSurfaceDecl";
import { openInSystemBrowser, type SurfaceTransportFactory } from "../Terminal/SurfaceTabView";
import { resolveSurfaceStreamOwner, stripSurfaceAskChrome } from "./workspaceAppHostModel";
import { t } from "../../i18n";

export interface SurfaceHostTestHooks {
  declOverride?: SurfaceDeclLookup;
  createTransport?: SurfaceTransportFactory;
}

export interface WorkspaceAppNativeSurfaceBodyProps {
  app: ActiveAppInstance;
  peerId?: string | null;
  controllerLabel: string | null;
  visible: boolean;
  pointerShieldActive: boolean;
  testHooks?: SurfaceHostTestHooks;
  onLiveStateChange?: (state: SurfaceState) => void;
}

function StreamSurfaceFrame({
  tabId,
  peerId,
  title,
  visible,
  ownerName,
  chrome,
  createTransport,
  onLiveStateChange,
}: {
  tabId: string;
  peerId: string | null;
  title: string;
  visible: boolean;
  ownerName: string;
  chrome: ReturnType<typeof stripSurfaceAskChrome>;
  createTransport: SurfaceTransportFactory;
  onLiveStateChange?: (state: SurfaceState) => void;
}) {
  const baseUrl = daemonHttpBase();
  const token = daemonAuthToken();
  const transport = useMemo(
    () => createTransport({ baseUrl, token, tabId, ...(peerId ? { peerId } : {}) }),
    [createTransport, baseUrl, token, tabId, peerId],
  );
  return (
    <StreamSurfaceView
      peerId={peerId}
      visible={visible}
      transport={transport}
      chrome={chrome}
      surfaceTitle={title}
      initialState={{ owner: ownerName }}
      ownerName={ownerName}
      surfaceTabId={tabId}
      openExternal={openInSystemBrowser}
      onStateChange={onLiveStateChange}
    />
  );
}

function LiveDeclaredSurfaceBody({
  pluginId,
  surfaceId,
  peerId,
  refreshGeneration,
  children,
}: {
  pluginId: string;
  surfaceId: string;
  peerId: string | null;
  refreshGeneration: number;
  children: (decl: SurfaceDeclLookup) => React.ReactNode;
}) {
  const decl = useSurfaceDecl(undefined, pluginId, surfaceId, refreshGeneration, peerId);
  return <>{children(decl)}</>;
}

export function WorkspaceAppNativeSurfaceBody({
  app,
  peerId = null,
  controllerLabel,
  visible,
  pointerShieldActive,
  testHooks,
  onLiveStateChange,
}: WorkspaceAppNativeSurfaceBodyProps) {
  const [refreshGeneration, setRefreshGeneration] = useState(0);
  const surfaceSource = app.source.kind === "surface" ? app.source : null;
  const tabId = surfaceTabIdOfApp(app);
  const createTransport = testHooks?.createTransport ?? createHttpSseSurfaceTransport;

  if (!surfaceSource || !tabId) {
    return (
      <div
        role="status"
        data-testid="workspace-app-surface-unavailable"
        className="flex h-full items-center justify-center p-4 text-sm text-[var(--ct-muted-fg)]"
      >
        Surface target unavailable
      </div>
    );
  }

  const streamOwner = resolveSurfaceStreamOwner(controllerLabel, app.controller_tab_id);

  const renderWithDecl = (decl: SurfaceDeclLookup) => {
    const plan = surfaceRenderPlan(decl, visible);
    const hostedChrome = plan.kind === "stream" ? stripSurfaceAskChrome(plan.chrome) : null;
    return (
      <div
        data-testid="workspace-app-native-surface"
        data-surface-tab-id={tabId}
        data-pointer-shielded={pointerShieldActive ? "true" : undefined}
        className="relative flex h-full w-full flex-col bg-[var(--ct-bg)]"
        style={pointerShieldActive ? { pointerEvents: "none" } : undefined}
        aria-busy={plan.kind === "pending"}
      >
        {plan.kind === "stream" && hostedChrome && (
          streamOwner ? (
            <StreamSurfaceFrame
              key={tabId}
              tabId={tabId}
              peerId={peerId}
              title={app.title}
              visible={plan.live}
              ownerName={streamOwner}
              chrome={hostedChrome}
              createTransport={createTransport}
              onLiveStateChange={onLiveStateChange}
            />
          ) : (
            <div
              role="status"
              className="flex h-full items-center justify-center p-4 text-sm text-[var(--ct-muted-fg)]"
            >
              Surface owner unavailable
            </div>
          )
        )}
        {plan.kind === "view" && (
          <PluginView
            pluginId={surfaceSource.plugin_id}
            api={undefined}
            active={visible}
            surface={{
              tabId,
              surfaceId: surfaceSource.surface_id,
              instanceId: tabId,
            }}
          />
        )}
        {plan.kind === "unavailable" && (
          <div
            role="status"
            data-testid="surface-unavailable"
            className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-sm text-[var(--ct-muted-fg)]"
          >
            <p>
              {plan.error
                ? t("{title}: could not reach the surface registry", { title: app.title })
                : t("{title}: no surface is registered", { title: app.title })}
            </p>
            <button
              type="button"
              onClick={() => setRefreshGeneration((count) => count + 1)}
            >
              Retry surface lookup
            </button>
            {plan.error && (
              <InlineErrorNotice error={plan.error} operation="looking up this surface" />
            )}
          </div>
        )}
        {plan.kind === "unsupported" && (
          <InlineErrorNotice error={plan.message} operation="opening this surface" blocking />
        )}
      </div>
    );
  };

  if (testHooks?.declOverride) {
    return <>{renderWithDecl(testHooks.declOverride)}</>;
  }

  return (
    <LiveDeclaredSurfaceBody
      pluginId={surfaceSource.plugin_id}
      surfaceId={surfaceSource.surface_id}
      peerId={peerId}
      refreshGeneration={refreshGeneration}
    >
      {renderWithDecl}
    </LiveDeclaredSurfaceBody>
  );
}

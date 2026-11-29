import { useCallback, useEffect, useMemo, useState } from "react";
import { Bot, Shield, Users } from "lucide-react";
import { listen } from "../../lib/bridge";
import { webFetch, webJson, WebApiError } from "../../lib/webApi";
import {
  parseAppAlreadyRunningError,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { useAgentDescriptors } from "../../lib/useAgentDescriptor";
import { AppIcon } from "../Apps/appIcons";
import { ProviderGlyph } from "../ProviderGlyph";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { HubCard } from "./HubCard";
import { HubDetailSheet, type SheetAction, type SheetUsedByRow } from "./HubDetailSheet";
import {
  buildStoreAppItems,
  filterAndGroupStoreApps,
  type AppOwnerKind,
  type AppsFilter,
  type StoreAppItem,
  type StoreAppsListResponse,
} from "./storeModel";
import { useOptionalMuxActions, useOptionalMuxSnapshot } from "./useOptionalMux";

const EMPTY_RESPONSE: StoreAppsListResponse = { active: [], saved: [] };

export interface StoreAppsData {
  response: StoreAppsListResponse;
  loading: boolean;
  loaded: boolean;
  error: string | null;
  refresh: () => Promise<void>;
}

export function useGlobalStoreApps(visible: boolean): StoreAppsData {
  const [response, setResponse] = useState<StoreAppsListResponse>(EMPTY_RESPONSE);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const data = await webJson<StoreAppsListResponse>(
        "GET",
        "/api/apps",
        undefined,
        signal ? { signal } : undefined,
      );
      if (signal?.aborted) return;
      setResponse({
        active: Array.isArray(data?.active) ? data.active : [],
        saved: Array.isArray(data?.saved) ? data.saved : [],
      });
      setError(null);
      setLoaded(true);
    } catch (err) {
      if (signal?.aborted) return;
      setError(err instanceof Error ? err.message : String(err));
      setLoaded(true);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    void load(controller.signal);

    let unlisten: (() => void) | null = null;
    let disposed = false;
    void listen("workspace-apps-changed", () => {
      if (!disposed) void load();
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);

    const onMuxRefresh = () => {
      if (!disposed) void load();
    };
    window.addEventListener("codeterm-refresh-mux-state", onMuxRefresh);

    return () => {
      disposed = true;
      controller.abort();
      unlisten?.();
      window.removeEventListener("codeterm-refresh-mux-state", onMuxRefresh);
    };
  }, [visible, load]);

  const refresh = useCallback(async () => {
    await load();
  }, [load]);

  return { response, loading, loaded, error, refresh };
}

function OwnerGlyph({
  kind,
  agentType,
}: {
  kind: AppOwnerKind;
  agentType?: string | null;
}) {
  const descriptors = useAgentDescriptors();
  if (kind === "general") return <Shield size={13} strokeWidth={1.8} aria-hidden="true" />;
  if (kind === "team") return <Users size={13} strokeWidth={1.8} aria-hidden="true" />;
  const descriptor = agentType ? descriptors.find((item) => item.id === agentType) : undefined;
  if (descriptor?.icon_svg) {
    return (
      <ProviderGlyph
        iconSvg={descriptor.icon_svg}
        iconColor={descriptor.icon_color}
        style={{ fontSize: 13 }}
      />
    );
  }
  return <Bot size={13} strokeWidth={1.8} aria-hidden="true" />;
}

export function StoreAppsTab({
  data,
  filter,
  query,
  onClearSearch,
  selectedId,
  onSelectId,
}: {
  data: StoreAppsData;
  filter: AppsFilter;
  query: string;
  onClearSearch: () => void;
  selectedId: string | null;
  onSelectId: (id: string | null) => void;
}) {
  const mux = useOptionalMuxSnapshot();
  const muxActions = useOptionalMuxActions();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [installPickerOpen, setInstallPickerOpen] = useState(false);
  const [installNotice, setInstallNotice] = useState<string | null>(null);

  const items = useMemo(() => buildStoreAppItems(data.response, mux), [data.response, mux]);
  const groups = useMemo(() => filterAndGroupStoreApps(items, filter, query), [items, filter, query]);
  const selected = useMemo(
    () => (selectedId ? items.find((item) => item.id === selectedId) ?? null : null),
    [items, selectedId],
  );

  useEffect(() => {
    setInstallPickerOpen(false);
    setInstallNotice(null);
    setActionError(null);
  }, [selectedId]);

  const openTeam = useCallback(
    (teamId: string | null, workspaceId: string | null) => {
      const targetTab = teamId
        ? Object.values(mux.tabs).find((tab) => tab.team_id === teamId)
        : null;
      const targetWorkspaceId = workspaceId ?? targetTab?.workspace_id ?? null;
      if (targetWorkspaceId) muxActions?.setActiveWorkspace(targetWorkspaceId);
      if (targetTab) {
        window.dispatchEvent(
          new CustomEvent("codeterm:focus-tab", {
            detail: { tabId: targetTab.id, workspaceId: targetWorkspaceId ?? undefined },
          }),
        );
      }
    },
    [mux.tabs, muxActions],
  );

  const openApp = useCallback(
    async (item: StoreAppItem) => {
      setBusyKey(`open:${item.id}`);
      setActionError(null);
      try {
        let appId = item.activeInstance?.app_id ?? null;
        if (!appId && item.slug) {
          try {
            const launched = await webJson<ActiveAppInstance>("POST", "/api/apps/launch", {
              workspace_id: item.workspaceId,
              slug: item.slug,
            });
            appId = launched.app_id;
          } catch (err) {
            const conflict = parseAppAlreadyRunningError(err);
            if (conflict) appId = conflict.app_id;
            else throw err;
          }
          await data.refresh();
        }
        if (appId) {
          if (item.workspaceId) muxActions?.setActiveWorkspace(item.workspaceId);
          workspaceAppsSelectionStore.openApp(item.workspaceId, appId);
        }
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyKey(null);
      }
    },
    [data, muxActions],
  );

  const removeApp = useCallback(
    async (item: StoreAppItem) => {
      if (item.bundledByTeam) return;
      setBusyKey(`remove:${item.id}`);
      setActionError(null);
      try {
        if (item.savedApp && item.slug) {
          const path = `/api/apps/saved/${encodeURIComponent(item.workspaceId)}/${encodeURIComponent(item.slug)}`;
          const res = await webFetch(path, { method: "DELETE" });
          if (!res.ok) throw new WebApiError(res.status, path, await res.text());
        } else if (item.activeInstance) {
          const path = `/api/apps/${encodeURIComponent(item.activeInstance.app_id)}`;
          const res = await webFetch(path, { method: "DELETE" });
          if (!res.ok) throw new WebApiError(res.status, path, await res.text());
        }
        onSelectId(null);
        await data.refresh();
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyKey(null);
      }
    },
    [data, onSelectId],
  );

  const installInTarget = useCallback(
    async (item: StoreAppItem, target: { kind: "general" | "team"; teamId?: string; workspaceId: string; label: string }) => {
      setBusyKey(`install:${item.id}:${target.teamId ?? target.workspaceId}`);
      setActionError(null);
      setInstallNotice(null);
      try {
        await webJson("POST", "/api/apps/install", {
          source_workspace_id: item.workspaceId,
          slug: item.slug,
          app_id: item.activeInstance?.app_id ?? item.id,
          target_workspace_id: target.workspaceId,
          target_team_id: target.teamId ?? null,
          target_scope: target.kind,
        });
        setInstallPickerOpen(false);
        setInstallNotice(`Installed in ${target.label}.`);
        await data.refresh();
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyKey(null);
      }
    },
    [data],
  );

  const installTargets = useMemo(() => {
    const generalWs = mux.workspaces.find((ws) => ws.protected);
    const targets: Array<{ key: string; kind: "general" | "team"; teamId?: string; workspaceId: string; label: string }> = [
      {
        key: "general",
        kind: "general",
        workspaceId: generalWs?.id ?? "general",
        label: "General",
      },
    ];
    for (const team of mux.teams) {
      targets.push({
        key: `team:${team.id}`,
        kind: "team",
        teamId: team.id,
        workspaceId: team.workspace_id,
        label: team.name?.trim() || team.id,
      });
    }
    return targets.filter((target) => {
      if (!selected) return true;
      if (target.kind === "general" && selected.ownerKind === "general") return false;
      if (target.teamId && selected.teamId === target.teamId) return false;
      return true;
    });
  }, [mux.teams, mux.workspaces, selected]);

  const error = actionError ?? data.error;

  const sheetSecondaryActions: SheetAction[] = useMemo(() => {
    if (!selected) return [];
    const list: SheetAction[] = [
      {
        label: "Install in another team",
        testId: "store-app-install-other",
        disabled: busyKey !== null,
        onClick: () => setInstallPickerOpen((open) => !open),
      },
    ];
    if (!selected.bundledByTeam) {
      list.push({
        label: "Remove",
        testId: "store-app-remove",
        danger: true,
        disabled: busyKey !== null,
        onClick: () => void removeApp(selected),
      });
    }
    return list;
  }, [busyKey, removeApp, selected]);

  const usedByRows: SheetUsedByRow[] = useMemo(() => {
    if (!selected) return [];
    return [
      {
        key: selected.ownerId,
        label: selected.ownerName,
        icon: <OwnerGlyph kind={selected.ownerKind} agentType={selected.agentType} />,
      },
    ];
  }, [selected]);

  return (
    <>
      {data.loading && !data.loaded && (
        <div className="store-empty-copy" data-testid="store-apps-loading">
          Loading apps…
        </div>
      )}
      {error && (
        <div data-testid="store-apps-error">
          <InlineErrorNotice
            error={error}
            operation="loading apps"
            role="alert"
            actions={[{ label: "Retry", onClick: () => { void data.refresh(); } }]}
          />
        </div>
      )}

      {groups.length === 0 ? (
        query.trim() ? (
          <div className="store-empty-search" data-testid="store-empty-search">
            <span>No apps match &quot;{query.trim()}&quot;.</span>
            <button type="button" className="store-btn-sec" onClick={onClearSearch}>
              Clear search
            </button>
          </div>
        ) : data.loaded ? (
          <p className="store-empty-copy" data-testid="store-apps-empty">
            No apps in this view yet.
          </p>
        ) : null
      ) : (
        groups.map((group, idx) => (
          <section key={group.key} data-testid="store-app-group" data-app-group-kind={group.kind}>
            <div className={`store-sec-head${idx === 0 ? " is-first" : ""}`}>
              <h3 className="store-sec-title">
                <OwnerGlyph kind={group.kind} agentType={group.agentType} />
                <span>{group.title}</span>
                <span className="store-sec-sub">· {group.countLabel}</span>
              </h3>
              {group.kind === "team" && (
                <button
                  type="button"
                  className="store-sec-link"
                  data-testid="store-open-team-link"
                  onClick={() => openTeam(group.teamId, group.workspaceId)}
                >
                  Open team ›
                </button>
              )}
            </div>
            <div className="store-card-grid">
              {group.items.map((item) => (
                <HubCard
                  key={item.key}
                  title={item.title}
                  description={item.description}
                  icon={<AppIcon icon={item.icon} size={19} />}
                  status={item.status}
                  selected={selectedId === item.id}
                  onSelect={() => onSelectId(selectedId === item.id ? null : item.id)}
                  dataAttributes={{
                    "data-testid": "store-app-card",
                    "data-app-id": item.id,
                    "data-app-owner-kind": item.ownerKind,
                    "data-app-bundled": item.bundledByTeam ? "true" : "false",
                  }}
                  meta={
                    <>
                      <OwnerGlyph kind={item.ownerKind} agentType={item.agentType} />
                      <span className="store-meta-text">
                        {item.ownerName}
                        {item.bundledByTeam ? " · bundled" : ""}
                      </span>
                    </>
                  }
                  action={{
                    label: "Open",
                    disabled: busyKey === `open:${item.id}`,
                    testId: "store-app-open-btn",
                    onClick: () => void openApp(item),
                  }}
                />
              ))}
            </div>
          </section>
        ))
      )}

      <HubDetailSheet
        open={selected !== null}
        title={selected?.title ?? ""}
        icon={selected ? <AppIcon icon={selected.icon} size={24} /> : undefined}
        subtitle={
          selected ? (
            <span className="store-meta-line">
              <OwnerGlyph kind={selected.ownerKind} agentType={selected.agentType} />
              <span>
                {selected.ownerName}
                {selected.bundledByTeamName ? ` · Bundled with ${selected.bundledByTeamName}` : ""}
              </span>
            </span>
          ) : null
        }
        status={selected?.status}
        onClose={() => onSelectId(null)}
        primaryAction={
          selected
            ? {
                label: "Open",
                testId: "store-sheet-app-open",
                disabled: busyKey === `open:${selected.id}`,
                onClick: () => void openApp(selected),
              }
            : null
        }
        secondaryActions={sheetSecondaryActions}
        note={
          selected?.bundledByTeam
            ? `Included with ${selected.bundledByTeamName ?? selected.ownerName}. Protected from deletion while that team is installed; other teams can still instantiate it.`
            : installNotice
        }
        description={selected?.description}
        capabilities={
          selected
            ? [
                selected.source.kind === "dir"
                  ? "Runs on an isolated loopback origin inside Domios"
                  : "Proxies its declared local app server inside Domios",
                ...(selected.openHandles.length > 0
                  ? [`Exposes Open Handles: ${selected.openHandles.join(", ")}`]
                  : ["Streams seamlessly across paired Mesh machines"]),
              ]
            : []
        }
        permissions={
          selected
            ? [
                "Own app bundle & explicitly granted data folder",
                selected.openHandles.length > 0
                  ? `Declared Open Handles within ${selected.ownerName}`
                  : `Scoped to ${selected.ownerName}`,
              ]
            : []
        }
        usedBy={usedByRows}
        versionSummary={
          selected
            ? `Protocol domios.app/${selected.protocolVersion}${selected.slug ? ` · ${selected.slug}` : ""}`
            : null
        }
        dataAttributes={selected ? { "data-app-id": selected.id } : undefined}
      >
        {selected && installPickerOpen && (
          <div className="store-install-picker" data-testid="store-install-team-picker">
            <h4 className="store-install-picker-title">Install in another team</h4>
            <div className="store-install-picker-list">
              {installTargets.map((target) => (
                <button
                  key={target.key}
                  type="button"
                  className="store-install-picker-option"
                  data-testid="store-install-target-option"
                  data-target-id={target.teamId ?? target.workspaceId}
                  disabled={busyKey !== null}
                  onClick={() => void installInTarget(selected, target)}
                >
                  <span className="store-meta-line">
                    <OwnerGlyph kind={target.kind} />
                    <span>{target.label}</span>
                  </span>
                  <span className="store-sec-sub">Install</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </HubDetailSheet>
    </>
  );
}

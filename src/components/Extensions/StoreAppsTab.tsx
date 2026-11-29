import { useCallback, useEffect, useMemo, useState } from "react";
import { Bot, Folder, Globe, Link2, Radio, Shield, Square, Users } from "lucide-react";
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
import { BusyState } from "../shared/BusyState";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { ConfirmDialog } from "./ConfirmDialog";
import { HubCard } from "./HubCard";
import { HubDetailSheet, type SheetAction } from "./HubDetailSheet";
import {
  appIconAccent,
  buildStoreAppItems,
  filterFlatStoreApps,
  formatInstanceStartTime,
  type AppOwnerKind,
  type AppsFilter,
  type StoreAppInstance,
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
  size = 13,
}: {
  kind: AppOwnerKind;
  agentType?: string | null;
  size?: number;
}) {
  const descriptors = useAgentDescriptors();
  if (kind === "general") return <Shield size={size} strokeWidth={1.8} aria-hidden="true" />;
  if (kind === "team") return <Users size={size} strokeWidth={1.8} aria-hidden="true" />;
  const descriptor = agentType ? descriptors.find((item) => item.id === agentType) : undefined;
  if (descriptor?.icon_svg) {
    return (
      <ProviderGlyph
        iconSvg={descriptor.icon_svg}
        iconColor={descriptor.icon_color}
        style={{ fontSize: size }}
      />
    );
  }
  return <Bot size={size} strokeWidth={1.8} aria-hidden="true" />;
}

function appOriginMeta(item: StoreAppItem) {
  if (item.bundledByTeam) {
    return (
      <>
        <Users size={13} strokeWidth={1.8} aria-hidden="true" />
        <span className="store-meta-text">Bundled with {item.bundledByTeamName ?? item.ownerName}</span>
      </>
    );
  }
  if (item.savedApp) {
    return <span className="store-meta-text">Saved app</span>;
  }
  return <span className="store-meta-text">Ephemeral</span>;
}

export function StoreAppsTab({
  data,
  filter,
  query,
  onClearSearch,
  onShowAll,
  selectedId,
  onSelectId,
}: {
  data: StoreAppsData;
  filter: AppsFilter;
  query: string;
  onClearSearch: () => void;
  onShowAll: () => void;
  selectedId: string | null;
  onSelectId: (id: string | null) => void;
}) {
  const mux = useOptionalMuxSnapshot();
  const muxActions = useOptionalMuxActions();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [installPickerOpen, setInstallPickerOpen] = useState(false);
  const [installNotice, setInstallNotice] = useState<string | null>(null);
  const [confirmRemoveApp, setConfirmRemoveApp] = useState<StoreAppItem | null>(null);
  const [stoppedSnapshots, setStoppedSnapshots] = useState<ReadonlyMap<string, StoreAppItem>>(() => new Map());
  const [stoppedInstanceIds, setStoppedInstanceIds] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    setStoppedSnapshots(new Map());
    setStoppedInstanceIds(new Set());
  }, [filter]);

  const baseItems = useMemo(() => buildStoreAppItems(data.response, mux), [data.response, mux]);

  // Keep transiently stopped single-instance cards in-place and immediately drop stopped rows from multi-instance lists.
  const items = useMemo(() => {
    const byId = new Map<string, StoreAppItem>();
    const merged: StoreAppItem[] = [];
    for (const item of baseItems) {
      const liveInstances = stoppedInstanceIds.size > 0
        ? item.instances.filter((inst) => !stoppedInstanceIds.has(inst.appId))
        : item.instances;
      const stoppedSnapshot = stoppedSnapshots.get(item.id);
      const nextStatus =
        liveInstances.length > 0
          ? ("running" as const)
          : stoppedSnapshot
            ? ("stopped" as const)
            : null;
      const nextItem: StoreAppItem = {
        ...item,
        status: nextStatus,
        instances: liveInstances,
        activeInstance: liveInstances[0]?.raw ?? null,
      };
      byId.set(item.id, nextItem);
      merged.push(nextItem);
    }
    for (const [id, snapshot] of stoppedSnapshots.entries()) {
      if (!byId.has(id)) {
        merged.push(snapshot);
      }
    }
    return merged;
  }, [baseItems, stoppedSnapshots, stoppedInstanceIds]);

  const flatItems = useMemo(
    () => filterFlatStoreApps(items, filter, query),
    [items, filter, query],
  );

  const selected = useMemo(
    () => (selectedId ? items.find((item) => item.id === selectedId) ?? null : null),
    [items, selectedId],
  );

  useEffect(() => {
    setInstallPickerOpen(false);
    setInstallNotice(null);
    setActionError(null);
    setConfirmRemoveApp(null);
  }, [selectedId]);

  const openInstance = useCallback(
    (workspaceId: string, appId: string) => {
      if (workspaceId) muxActions?.setActiveWorkspace(workspaceId);
      workspaceAppsSelectionStore.openApp(workspaceId, appId);
    },
    [muxActions],
  );

  const openApp = useCallback(
    async (item: StoreAppItem, fromCard: boolean) => {
      // Multi-instance cards open the Detail Sheet so the user picks the exact instance.
      if (fromCard && item.instances.length >= 2) {
        onSelectId(item.id);
        return;
      }
      setBusyKey(`open:${item.id}`);
      setActionError(null);
      try {
        let appId = item.instances[0]?.appId ?? null;
        let targetWorkspaceId = item.instances[0]?.workspaceId ?? item.workspaceId;
        if (!appId && item.slug) {
          try {
            const launched = await webJson<ActiveAppInstance>("POST", "/api/apps/launch", {
              workspace_id: item.workspaceId,
              slug: item.slug,
            });
            appId = launched.app_id;
            targetWorkspaceId = launched.workspace_id || item.workspaceId;
          } catch (err) {
            const conflict = parseAppAlreadyRunningError(err);
            if (conflict) appId = conflict.app_id;
            else throw err;
          }
          setStoppedSnapshots((prev) => {
            if (!prev.has(item.id)) return prev;
            const next = new Map(prev);
            next.delete(item.id);
            return next;
          });
          await data.refresh();
        }
        if (appId) {
          openInstance(targetWorkspaceId, appId);
        }
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyKey(null);
      }
    },
    [data, onSelectId, openInstance],
  );

  const stopInstance = useCallback(
    async (item: StoreAppItem, instance: StoreAppInstance, keepCardInPlace: boolean) => {
      setBusyKey(`stop:${instance.appId}`);
      setActionError(null);
      try {
        const path = `/api/apps/${encodeURIComponent(instance.appId)}`;
        const res = await webFetch(path, { method: "DELETE" });
        if (!res.ok) throw new WebApiError(res.status, path, await res.text());
        setStoppedInstanceIds((prev) => {
          const next = new Set(prev);
          next.add(instance.appId);
          return next;
        });
        if (keepCardInPlace && item.instances.length <= 1) {
          setStoppedSnapshots((prev) => {
            const next = new Map(prev);
            next.set(item.id, { ...item, status: "stopped", instances: [], activeInstance: null });
            return next;
          });
        }
        await data.refresh();
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyKey(null);
      }
    },
    [data],
  );

  const removeAppConfirmed = useCallback(
    async (item: StoreAppItem) => {
      if (item.bundledByTeam) return;
      setConfirmRemoveApp(null);
      setBusyKey(`remove:${item.id}`);
      setActionError(null);
      try {
        for (const inst of item.instances) {
          const stopPath = `/api/apps/${encodeURIComponent(inst.appId)}`;
          const stopRes = await webFetch(stopPath, { method: "DELETE" });
          if (!stopRes.ok && stopRes.status !== 404) {
            throw new WebApiError(stopRes.status, stopPath, await stopRes.text());
          }
        }
        if (item.savedApp && item.slug) {
          const path = `/api/apps/saved/${encodeURIComponent(item.slug)}`;
          const res = await webFetch(path, { method: "DELETE" });
          if (!res.ok) throw new WebApiError(res.status, path, await res.text());
        } else if (item.instances.length === 0 && item.activeInstance) {
          const path = `/api/apps/${encodeURIComponent(item.activeInstance.app_id)}`;
          const res = await webFetch(path, { method: "DELETE" });
          if (!res.ok && res.status !== 404) throw new WebApiError(res.status, path, await res.text());
        }
        setStoppedSnapshots((prev) => {
          if (!prev.has(item.id)) return prev;
          const next = new Map(prev);
          next.delete(item.id);
          return next;
        });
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
    if (!selected || selected.instances.length !== 1) return [];
    const only = selected.instances[0];
    return [
      {
        label: "Stop",
        testId: "store-sheet-app-stop",
        disabled: busyKey !== null,
        onClick: () => void stopInstance(selected, only, true),
      },
    ];
  }, [busyKey, selected, stopInstance]);

  const selectedStatusLabel = selected
    ? selected.instances.length >= 2
      ? `${selected.instances.length} running`
      : selected.status === "running"
        ? "running"
        : selected.status === "stopped"
          ? "stopped"
          : undefined
    : undefined;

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

      {flatItems.length === 0 ? (
        query.trim() ? (
          <div className="store-empty-search" data-testid="store-empty-search">
            <span>No apps match &quot;{query.trim()}&quot;.</span>
            <button type="button" className="store-btn-sec" onClick={onClearSearch}>
              Clear search
            </button>
          </div>
        ) : data.loaded ? (
          filter === "running" ? (
            <div className="store-empty-search" data-testid="store-apps-running-empty">
              <span>No apps are running.</span>
              <button type="button" className="store-btn-ghost" onClick={onShowAll}>
                Show all apps
              </button>
            </div>
          ) : (
            <p className="store-empty-copy" data-testid="store-apps-empty">
              No apps in this view yet.
            </p>
          )
        ) : null
      ) : (
        <div className="store-card-grid" data-testid="store-apps-grid">
          {flatItems.map((item) => {
            const runningCount = item.instances.length;
            const singleInstance = runningCount === 1 ? item.instances[0] : null;
            const canOpen = Boolean(runningCount > 0 || item.slug);
            const statusLabel =
              runningCount >= 2
                ? `${runningCount} running`
                : item.status === "running"
                  ? "running"
                  : item.status === "stopped"
                    ? "stopped"
                    : undefined;
            const tooltipLines =
              runningCount >= 1
                ? item.instances.map((inst) => inst.ownerName)
                : undefined;

            return (
              <HubCard
                key={item.key}
                title={item.title}
                description={item.description}
                icon={<AppIcon icon={item.icon} size={22} />}
                iconAccent={appIconAccent(item.icon)}
                status={item.status}
                statusLabel={statusLabel}
                statusTooltipLines={tooltipLines}
                selected={selectedId === item.id}
                onSelect={() => onSelectId(selectedId === item.id ? null : item.id)}
                dataAttributes={{
                  "data-testid": "store-app-card",
                  "data-app-id": item.id,
                  "data-app-owner-kind": item.ownerKind,
                  "data-app-bundled": item.bundledByTeam ? "true" : "false",
                  "data-app-status": item.status ?? "idle",
                  "data-app-running-count": String(runningCount),
                }}
                meta={appOriginMeta(item)}
                stopAction={
                  singleInstance
                    ? {
                        ariaLabel: `Stop ${item.title}`,
                        title: "Stop app",
                        testId: "store-app-stop-btn",
                        busy: busyKey === `stop:${singleInstance.appId}`,
                        disabled: busyKey !== null && busyKey !== `stop:${singleInstance.appId}`,
                        onClick: () => void stopInstance(item, singleInstance, true),
                      }
                    : null
                }
                action={
                  canOpen
                    ? {
                        label: "Open",
                        disabled: busyKey === `open:${item.id}` || (singleInstance ? busyKey === `stop:${singleInstance.appId}` : false),
                        testId: "store-app-open-btn",
                        onClick: () => void openApp(item, true),
                      }
                    : null
                }
              />
            );
          })}
        </div>
      )}

      <HubDetailSheet
        open={selected !== null}
        title={selected?.title ?? ""}
        icon={selected ? <AppIcon icon={selected.icon} size={28} /> : undefined}
        iconAccent={selected ? appIconAccent(selected.icon) : null}
        subtitle={
          selected ? (
            <span className="store-meta-line">{appOriginMeta(selected)}</span>
          ) : null
        }
        status={selected?.status}
        statusLabel={selectedStatusLabel}
        onClose={() => onSelectId(null)}
        primaryAction={
          selected && (selected.instances.length > 0 || selected.slug)
            ? {
                label: "Open",
                testId: "store-sheet-app-open",
                disabled: busyKey === `open:${selected.id}`,
                onClick: () => void openApp(selected, false),
              }
            : null
        }
        secondaryActions={sheetSecondaryActions}
        note={installNotice}
        description={selected?.description}
        capabilities={
          selected
            ? [
                {
                  key: "runtime",
                  label:
                    selected.source.kind === "dir"
                      ? "Runs on an isolated loopback origin inside Domios"
                      : "Proxies its declared local app server inside Domios",
                  icon: <Globe size={16} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" />,
                },
                {
                  key: "handles",
                  label:
                    selected.openHandles.length > 0
                      ? `Exposes Open Handles: ${selected.openHandles.join(", ")}`
                      : "Streams seamlessly across paired Mesh machines",
                  icon: <Radio size={16} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" />,
                },
              ]
            : []
        }
        accessRows={
          selected
            ? [
                {
                  key: "bundle",
                  label: "Own app bundle and explicitly granted data folder",
                  icon: <Folder size={16} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" />,
                },
                {
                  key: "scope",
                  label:
                    selected.openHandles.length > 0
                      ? `Declared Open Handles: ${selected.openHandles.join(", ")}`
                      : "Isolated per-instance runtime scope",
                  icon: <Link2 size={16} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" />,
                },
              ]
            : []
        }
        overviewExtra={
          selected ? (
            <>
              {selected.instances.length > 0 && (
                <section
                  className="store-sheet-sec"
                  aria-label="Running instances"
                  data-testid="store-sheet-running-instances"
                >
                  <h4 className="store-sheet-sec-title">Running instances</h4>
                  <div className="store-instance-list">
                    {selected.instances.map((inst) => {
                      const stopping = busyKey === `stop:${inst.appId}`;
                      const startedText = formatInstanceStartTime(inst.createdAt);
                      return (
                        <div
                          key={inst.appId}
                          className="store-instance-row"
                          data-testid="store-sheet-instance-row"
                          data-instance-id={inst.appId}
                        >
                          <span className="store-sheet-row-icon" aria-hidden="true">
                            <OwnerGlyph kind={inst.ownerKind} agentType={inst.agentType} size={15} />
                          </span>
                          <div className="store-instance-info">
                            <span className="store-instance-owner">{inst.ownerName}</span>
                            {startedText && <span className="store-instance-time">{startedText}</span>}
                          </div>
                          <div className="store-card-actions">
                            <button
                              type="button"
                              className="store-stop-btn"
                              data-testid="store-sheet-instance-stop"
                              aria-label={`Stop ${selected.title} in ${inst.ownerName}`}
                              title="Stop instance"
                              disabled={busyKey !== null}
                              onClick={() => void stopInstance(selected, inst, false)}
                            >
                              {stopping ? (
                                <BusyState inline hideLabel phase="work" aria-hidden="true" />
                              ) : (
                                <Square size={13} strokeWidth={2} aria-hidden="true" />
                              )}
                            </button>
                            <button
                              type="button"
                              className="store-btn-sec"
                              data-testid="store-sheet-instance-open"
                              disabled={stopping}
                              onClick={() => openInstance(inst.workspaceId, inst.appId)}
                            >
                              Open
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {installTargets.length > 0 && (
                <section className="store-sheet-sec" aria-label="Install in another team">
                  <div className="store-sheet-sec-head-row">
                    <h4 className="store-sheet-sec-title">Install in another team</h4>
                    <button
                      type="button"
                      className="store-btn-ghost"
                      data-testid="store-app-install-other"
                      disabled={busyKey !== null}
                      onClick={() => setInstallPickerOpen((open) => !open)}
                    >
                      {installPickerOpen ? "Hide" : "Choose team"}
                    </button>
                  </div>
                  {installPickerOpen && (
                    <div className="store-flat-picker-list" data-testid="store-install-team-picker">
                      {installTargets.map((target) => (
                        <button
                          key={target.key}
                          type="button"
                          className="store-flat-picker-row"
                          data-testid="store-install-target-option"
                          data-target-id={target.teamId ?? target.workspaceId}
                          disabled={busyKey !== null}
                          onClick={() => void installInTarget(selected, target)}
                        >
                          <span className="store-meta-line">
                            <OwnerGlyph kind={target.kind} />
                            <span className="store-flat-picker-label">{target.label}</span>
                          </span>
                          <span className="store-sec-count">Install</span>
                        </button>
                      ))}
                    </div>
                  )}
                </section>
              )}
            </>
          ) : null
        }
        versionSummary={
          selected
            ? `Protocol domios.app/${selected.protocolVersion}${selected.slug ? ` · ${selected.slug}` : ""}`
            : null
        }
        footerDangerAction={
          selected && !selected.bundledByTeam
            ? {
                label: "Remove",
                testId: "store-app-remove",
                danger: true,
                disabled: busyKey !== null,
                onClick: () => setConfirmRemoveApp(selected),
              }
            : null
        }
        footerNote={
          selected?.bundledByTeam
            ? `Bundled with ${selected.bundledByTeamName ?? selected.ownerName} — cannot be removed separately.`
            : null
        }
        dataAttributes={selected ? { "data-app-id": selected.id } : undefined}
      />

      {confirmRemoveApp && (
        <ConfirmDialog
          title={`Remove ${confirmRemoveApp.title}?`}
          message={
            confirmRemoveApp.instances.length > 0
              ? `This permanently deletes the app and all of its saved data. ${confirmRemoveApp.instances.length === 1 ? "Its running instance" : `All ${confirmRemoveApp.instances.length} running instances`} will also be stopped.`
              : "This permanently deletes the app and all of its saved data."
          }
          confirmLabel="Remove"
          cancelLabel="Cancel"
          destructive
          testId="store-app-remove-confirm"
          onConfirm={() => void removeAppConfirmed(confirmRemoveApp)}
          onCancel={() => setConfirmRemoveApp(null)}
        />
      )}
    </>
  );
}

import type { ErrorContext } from "../../lib/describeError";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type DragEvent, type MutableRefObject } from "react";
import { Bot, Download, Folder, GitFork, Link2, Play, Plus, Puzzle, Shield, Trash2, Upload, Users } from "lucide-react";
import { ensurePluginSnapshot } from "../../lib/pluginSnapshotStore";
import { webFetch, webJson, WebApiError } from "../../lib/webApi";
import {
  installOfficialChannelApp,
  installWorkspaceApp,
  parseAppAlreadyRunningError,
  SURFACE_APP_ID_PREFIX,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { decideSurfaceAppClickFromSnapshot, surfaceAppTargetOf } from "../../lib/surfaceAppOpenDecision";
import { normalizeAppPeerId, resolveWorkspaceAppsClient } from "../../lib/workspaceAppsClient";
import { triggerBlobDownload } from "../../lib/workspaceAppsDomapp";
import type { AppScope, AvailableChannelApp, DomappImportPreview } from "../../lib/workspaceAppsTypes";
import { useAgentDescriptors } from "../../lib/useAgentDescriptor";
import { AppIcon } from "../Apps/appIcons";
import { useAppCardDrag } from "../Apps/AppDragCard";
import { storeAppCardSource } from "../Apps/appCardDropModel";
import { ProviderGlyph } from "../ProviderGlyph";
import { DropdownSelect, type DropdownMenuEntry } from "../shared/DropdownMenu";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { HubCard, StopAppButton } from "./HubCard";
import { HubDetailSheet, type SheetAction } from "./HubDetailSheet";
import { StoreAppImportSheet, type ImportScopeOption } from "./StoreAppImportSheet";
import { StoreChannelAppSection } from "./StoreChannelAppSection";
import { filterAvailableChannelApps } from "./storeChannelAppsModel";
import {
  canAddStoreAppToGeneral,
  generalStoreInstallTarget,
  isStoreAppHiddenFromAllScopes,
  shouldShowAddToGeneralCardAction,
  storeAppInstallTargets,
  type StoreInstallTarget,
} from "./storeAppScopeModel";
import { canDeleteStoreApp, forkUpstreamUpdated, groupStoreAppsByOrigin, isBundledFork } from "./storeAppOriginModel";
import { useStoreAppDelete } from "./useStoreAppDelete";
import { useStoreAppFork } from "./useStoreAppFork";
import {
  appIconAccent,
  buildStoreAppItems,
  disambiguateInstanceOwnerNames,
  filterFlatStoreApps,
  formatInstanceStartTime,
  type AppOwnerKind,
  type AppsFilter,
  type StoreAppInstance,
  type StoreAppItem,
} from "./storeModel";
import { useOptionalMuxActions, useStoreMuxSnapshot } from "./useOptionalMux";
import { useGlobalStoreApps, type StoreAppsData } from "./useGlobalStoreApps";
import { t, tp } from "../../i18n";

export { useGlobalStoreApps, type StoreAppsData };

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
  if (item.core) {
    return (
      <>
        <Shield size={13} strokeWidth={1.8} aria-hidden="true" />
        <span className="store-meta-text" data-testid="store-app-core-badge">
          {item.savedApp?.channel_version
            ? t("Updated from channel {version}", { version: item.savedApp.channel_version })
            : t("Built-in")}
        </span>
      </>
    );
  }
  const source = item.bundledByPlugin
    ? item.bundledByPluginName ?? item.bundledByPlugin
    : item.bundledByTeam ? item.bundledByTeamName ?? item.ownerName : null;
  if (source !== null) {
    // A source named like the app says nothing the card title doesn't.
    if (source.trim().toLowerCase() === item.title.trim().toLowerCase()) return null;
    const Icon = item.bundledByPlugin ? Puzzle : Users;
    return (
      <>
        <Icon size={13} strokeWidth={1.8} aria-hidden="true" />
        <span className="store-meta-text" data-testid="store-app-origin">
          {t("Bundled with {source}", { source })}
        </span>
      </>
    );
  }
  if (isBundledFork(item)) {
    return (
      <>
        <GitFork size={13} strokeWidth={1.8} aria-hidden="true" />
        <span className="store-meta-text" data-testid="store-app-fork-origin">Fork</span>
        {forkUpstreamUpdated(item) ? (
          <span className="store-meta-text" data-testid="store-app-upstream-updated">
            {`· ${t("Upstream updated")}`}
          </span>
        ) : null}
      </>
    );
  }
  if (item.savedApp) return null;
  return <span className="store-meta-text">Ephemeral</span>;
}

function StoreAppCard({
  item,
  workspaceId,
  peerId,
  onDragError,
  ...cardProps
}: Omit<ComponentProps<typeof HubCard>, "drag"> & {
  item: StoreAppItem;
  workspaceId: string;
  peerId?: string | null;
  onDragError: (message: string | null) => void;
}) {
  const source = useMemo(() => storeAppCardSource(item), [item]);
  const drag = useAppCardDrag({
    dragId: peerId ? `${peerId}:${item.key}` : item.key,
    source,
    workspaceId,
    peerId,
    onError: onDragError,
  });
  return <HubCard {...cardProps} drag={drag} />;
}

function canExportDomapp(item: StoreAppItem): boolean {
  return Boolean(item.slug) && (item.source.kind === "dir" || item.source.kind === "core");
}

function hasFileTransfer(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;
  if (dataTransfer.files && dataTransfer.files.length > 0) return true;
  return Array.from(dataTransfer.types ?? []).includes("Files");
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof WebApiError) {
    try {
      const parsed = JSON.parse(err.body) as { message?: string };
      if (parsed && typeof parsed.message === "string" && parsed.message.trim()) {
        return parsed.message.trim();
      }
    } catch {
      // fall through
    }
  }
  return err instanceof Error ? err.message : String(err);
}

export function StoreAppsTab({
  data,
  peerId,
  filter,
  query,
  onClearSearch,
  onShowAll,
  selectedId,
  onSelectId,
  importPickerRef,
  importDropHandlerRef,
  channelRefreshNotice = null,
}: {
  data: StoreAppsData;
  peerId?: string | null;
  filter: AppsFilter;
  query: string;
  onClearSearch: () => void;
  onShowAll: () => void;
  selectedId: string | null;
  onSelectId: (id: string | null) => void;
  importPickerRef?: MutableRefObject<(() => void) | null>;
  importDropHandlerRef?: MutableRefObject<((file: File) => void) | null>;
  channelRefreshNotice?: string | null;
}) {
  const explicitPeerId = normalizeAppPeerId(peerId);
  const mux = useStoreMuxSnapshot(explicitPeerId);
  const muxActions = useOptionalMuxActions();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [selectedAvailableSlug, setSelectedAvailableSlug] = useState<string | null>(null);
  const [actionError, setActionError] = useState<(ErrorContext & { error: unknown }) | null>(null);
  const [dragError, setDragError] = useState<string | null>(null);
  const [installNotice, setInstallNotice] = useState<string | null>(null);
  const [stoppedSnapshots, setStoppedSnapshots] = useState<ReadonlyMap<string, StoreAppItem>>(() => new Map());
  const [stoppedInstanceIds, setStoppedInstanceIds] = useState<ReadonlySet<string>>(() => new Set());

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const [dropActive, setDropActive] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importLoading, setImportLoading] = useState(false);
  const [importPreview, setImportPreview] = useState<DomappImportPreview | null>(null);
  const [importInstalling, setImportInstalling] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importScopeKey, setImportScopeKey] = useState("general");

  useEffect(() => {
    setStoppedSnapshots(new Map());
    setStoppedInstanceIds(new Set());
  }, [filter, explicitPeerId]);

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

  const availableChannelApps = useMemo(
    () => filterAvailableChannelApps(data.response.available, filter, query),
    [data.response.available, filter, query],
  );

  const installChannelApp = useCallback(
    async (app: AvailableChannelApp, acceptConsent: boolean) => {
      setBusyKey(`channel-install:${app.slug}`);
      setActionError(null);
      setDragError(null);
      try {
        await installOfficialChannelApp(app.slug, { acceptConsent }, explicitPeerId);
        setSelectedAvailableSlug(null);
        await data.refresh();
        if (!explicitPeerId) {
          void ensurePluginSnapshot({ force: true, background: true }).catch(() => undefined);
        }
      } catch (err) {
        setActionError({ error: extractErrorMessage(err), operation: "installing {title}", operationParams: { title: app.title } });
      } finally {
        setBusyKey(null);
      }
    },
    [data, explicitPeerId],
  );

  const selected = useMemo(
    () => (selectedId ? items.find((item) => item.id === selectedId) ?? null : null),
    [items, selectedId],
  );

  const reportDeleteError = useCallback((error: unknown) => {
    setDragError(null);
    setActionError(error == null ? null : { error, operation: "deleting this app" });
  }, []);

  const reportForkError = useCallback((message: string | null) => {
    setDragError(null);
    setActionError(message ? { error: message, operation: "updating this app fork" } : null);
  }, []);

  const handleDragError = useCallback((message: string | null) => {
    if (message) setActionError(null);
    setDragError(message);
  }, []);

  const { requestDelete, cancelDelete, dialog: deleteDialog } = useStoreAppDelete({
    peerId: explicitPeerId,
    setBusyKey,
    setActionError: reportDeleteError,
    onDeleted: async (item) => {
      setStoppedSnapshots((prev) => {
        if (!prev.has(item.id)) return prev;
        const next = new Map(prev);
        next.delete(item.id);
        return next;
      });
      onSelectId(null);
      await data.refresh();
    },
  });

  const { forkMenuItems, requestUnfork, cancelForkAction, dialog: forkDialog } = useStoreAppFork({
    peerId: explicitPeerId,
    setBusyKey,
    setActionError: reportForkError,
    onChanged: async () => {
      await data.refresh();
    },
  });

  useEffect(() => {
    setInstallNotice(null);
    setActionError(null);
    setDragError(null);
    cancelDelete();
    cancelForkAction();
  }, [cancelDelete, cancelForkAction, selectedId]);

  const openInstance = useCallback(
    (workspaceId: string, appId: string) => {
      if (!explicitPeerId && workspaceId) muxActions?.setActiveWorkspace(workspaceId);
      workspaceAppsSelectionStore.openApp(workspaceId, appId, explicitPeerId);
    },
    [explicitPeerId, muxActions],
  );

  const openApp = useCallback(
    async (item: StoreAppItem, fromCard: boolean) => {
      const surfaceTarget = surfaceAppTargetOf(item);
      // Multi-instance cards open the Detail Sheet so the user picks the exact instance.
      if (!surfaceTarget && fromCard && item.instances.length >= 2) {
        onSelectId(item.id);
        return;
      }
      const generalWsId = mux.workspaces.find((ws) => ws.protected)?.id ?? "";
      if (surfaceTarget) {
        const surfaceWorkspaceId = mux.activeWorkspaceId || item.workspaceId || generalWsId;
        const decision = decideSurfaceAppClickFromSnapshot({
          target: surfaceTarget,
          workspaceId: surfaceWorkspaceId,
          tabs: mux.tabs,
          workspaces: mux.workspaces,
          activeApps: data.response.active,
          stoppedAppIds: stoppedInstanceIds,
          remote: Boolean(explicitPeerId),
        });
        if (decision.action === "focus") {
          openInstance(decision.workspaceId || surfaceWorkspaceId, `${SURFACE_APP_ID_PREFIX}${decision.tabId}`);
          return;
        }
      }
      setBusyKey(`open:${item.id}`);
      setActionError(null);
      setDragError(null);
      try {
        const launchWorkspaceId = surfaceTarget
          ? mux.activeWorkspaceId || item.workspaceId || generalWsId
          : item.workspaceId;
        let appId = surfaceTarget ? null : (item.instances[0]?.appId ?? null);
        let targetWorkspaceId = surfaceTarget
          ? launchWorkspaceId
          : (item.instances[0]?.workspaceId ?? item.workspaceId);
        if (!appId && item.slug) {
          try {
            const generalWs = mux.workspaces.find((ws) => ws.protected);
            const activeWorkspace = mux.workspaces.find(
              (ws) => ws.id === (mux.activeWorkspaceId || generalWsId),
            );
            const fallbackTabId =
              (item.ownerKind === "agent" && item.ownerId && mux.tabs[item.ownerId]
                ? item.ownerId
                : null) ??
              generalWs?.active_tab_id ??
              Object.values(mux.tabs).find((t) => t.workspace_id === generalWsId)?.id ??
              activeWorkspace?.active_tab_id ??
              Object.values(mux.tabs).find(
                (t) => t.workspace_id === (activeWorkspace?.id ?? generalWsId),
              )?.id ??
              Object.keys(mux.tabs)[0] ??
              null;
            const launchScope =
              (item.slug === "live-transcript" || item.ownerKind === "agent") && fallbackTabId
                ? ({ kind: "tab", tab_id: fallbackTabId } as const)
                : item.bundledByPlugin || item.core
                  ? ({ kind: "general" } as const)
                  : undefined;
            let launched: ActiveAppInstance;
            if (explicitPeerId) {
              launched = await resolveWorkspaceAppsClient(explicitPeerId).launch(
                item.slug,
                launchScope,
                launchWorkspaceId || undefined,
              );
            } else {
              const launchBody: Record<string, unknown> = {
                slug: item.slug,
              };
              if (launchScope) {
                launchBody.scope = launchScope;
                if (launchWorkspaceId) launchBody.workspace_id = launchWorkspaceId;
              } else {
                launchBody.workspace_id = item.workspaceId;
              }
              launched = await webJson<ActiveAppInstance>("POST", "/api/apps/launch", launchBody);
            }
            appId = launched.app_id;
            targetWorkspaceId = launched.workspace_id || launchWorkspaceId || generalWsId;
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
        setActionError({ error: err, operation: "launching {title}", operationParams: { title: item.title } });
      } finally {
        setBusyKey(null);
      }
    },
    [data, explicitPeerId, mux.activeWorkspaceId, mux.tabs, mux.workspaces, onSelectId, openInstance, stoppedInstanceIds],
  );

  const stopInstance = useCallback(
    async (item: StoreAppItem, instance: StoreAppInstance, keepCardInPlace: boolean) => {
      setBusyKey(`stop:${instance.appId}`);
      setActionError(null);
      setDragError(null);
      try {
        if (explicitPeerId) {
          await resolveWorkspaceAppsClient(explicitPeerId).close(instance.appId);
        } else {
          const path = `/api/apps/${encodeURIComponent(instance.appId)}`;
          const res = await webFetch(path, { method: "DELETE" });
          if (!res.ok) throw new WebApiError(res.status, path, await res.text());
        }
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
        setActionError({ error: err, operation: "stopping {title}", operationParams: { title: item.title } });
      } finally {
        setBusyKey(null);
      }
    },
    [data, explicitPeerId],
  );

  const installInTarget = useCallback(
    async (item: StoreAppItem, target: StoreInstallTarget) => {
      setBusyKey(`install:${item.id}:${target.teamId ?? target.workspaceId}`);
      setActionError(null);
      setDragError(null);
      setInstallNotice(null);
      try {
        const scope: AppScope =
          target.kind === "team" && target.teamId
            ? { kind: "team", team_id: target.teamId }
            : { kind: "general" };
        await installWorkspaceApp(item.slug ?? item.id, scope, explicitPeerId);
        setInstallNotice(t("Added to {label}.", { label: target.label }));
        await data.refresh();
      } catch (err) {
        setActionError({ error: err, operation: "adding {title}", operationParams: { title: item.title } });
      } finally {
        setBusyKey(null);
      }
    },
    [data, explicitPeerId],
  );

  const generalTarget = useMemo(() => generalStoreInstallTarget(mux), [mux]);
  const installTargets = useMemo(() => storeAppInstallTargets(selected, mux), [mux, selected]);

  const generalWorkspaceId = useMemo(
    () => mux.workspaces.find((ws) => ws.protected)?.id ?? "",
    [mux.workspaces],
  );

  const importScopeOptions: ImportScopeOption[] = useMemo(() => {
    const options: ImportScopeOption[] = [{ value: "general", label: t("General", undefined, "workspace") }];
    for (const team of mux.teams) {
      options.push({
        value: `team:${team.id}`,
        label: team.name?.trim() || team.id,
      });
    }
    return options;
  }, [mux.teams]);

  const exportApp = useCallback(
    async (item: StoreAppItem) => {
      if (!item.slug || !canExportDomapp(item)) return;
      setBusyKey(`export:${item.id}`);
      setActionError(null);
      setDragError(null);
      try {
        const client = resolveWorkspaceAppsClient(explicitPeerId);
        if (!client.exportDomapp) {
          throw new Error(t("Export is not available in this client"));
        }
        const { blob, filename } = await client.exportDomapp(item.slug);
        triggerBlobDownload(blob, filename);
      } catch (err) {
        setActionError({ error: extractErrorMessage(err), operation: "exporting {title}", operationParams: { title: item.title } });
      } finally {
        setBusyKey(null);
      }
    },
    [explicitPeerId],
  );

  const startImportFile = useCallback(
    async (file: File) => {
      onSelectId(null);
      setImportFile(file);
      setImportPreview(null);
      setImportError(null);
      setImportLoading(true);
      setImportScopeKey("general");
      try {
        const client = resolveWorkspaceAppsClient(explicitPeerId);
        if (!client.previewDomappImport) {
          throw new Error(t("Import is not available in this client"));
        }
        const preview = await client.previewDomappImport(file);
        setImportPreview(preview);
      } catch (err) {
        setImportError(extractErrorMessage(err));
      } finally {
        setImportLoading(false);
      }
    },
    [explicitPeerId, onSelectId],
  );

  const cancelImport = useCallback(() => {
    if (importInstalling) return;
    setImportFile(null);
    setImportPreview(null);
    setImportError(null);
    setImportLoading(false);
  }, [importInstalling]);

  const confirmImport = useCallback(async () => {
    if (!importFile || !importPreview || importInstalling) return;
    setImportInstalling(true);
    setImportError(null);
    try {
      const client = resolveWorkspaceAppsClient(explicitPeerId);
      if (!client.importDomapp) {
        throw new Error(t("Import is not available in this client"));
      }
      let scope: AppScope = { kind: "general" };
      let workspaceId: string | undefined = generalWorkspaceId || undefined;
      if (importScopeKey.startsWith("team:")) {
        const teamId = importScopeKey.slice("team:".length);
        scope = { kind: "team", team_id: teamId };
        const team = mux.teams.find((t) => t.id === teamId);
        workspaceId = team?.workspace_id || undefined;
      }
      const res = await client.importDomapp(importFile, {
        scope,
        workspaceId,
        decisionId: importPreview.consent.decision_id ?? undefined,
      });
      setImportFile(null);
      setImportPreview(null);
      setImportError(null);
      await data.refresh();
      if (res.saved_app?.id) {
        onSelectId(res.saved_app.id);
      }
    } catch (err) {
      setImportError(extractErrorMessage(err));
    } finally {
      setImportInstalling(false);
    }
  }, [
    data,
    explicitPeerId,
    generalWorkspaceId,
    importFile,
    importInstalling,
    importPreview,
    importScopeKey,
    mux.teams,
    onSelectId,
  ]);

  const openImportPicker = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  useEffect(() => {
    if (importPickerRef) importPickerRef.current = openImportPicker;
    return () => {
      if (importPickerRef) importPickerRef.current = null;
    };
  }, [importPickerRef, openImportPicker]);

  useEffect(() => {
    if (importDropHandlerRef) {
      importDropHandlerRef.current = (file: File) => {
        void startImportFile(file);
      };
    }
    return () => {
      if (importDropHandlerRef) importDropHandlerRef.current = null;
    };
  }, [importDropHandlerRef, startImportFile]);

  const handleDragEnter = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!hasFileTransfer(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDropActive(true);
  }, []);

  const handleDragOver = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!hasFileTransfer(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }, []);

  const handleDragLeave = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!hasFileTransfer(event.dataTransfer)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDropActive(false);
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (!hasFileTransfer(event.dataTransfer)) return;
      event.preventDefault();
      dragDepthRef.current = 0;
      setDropActive(false);
      const files = Array.from(event.dataTransfer.files ?? []);
      const target = files.find((f) => f.name.toLowerCase().endsWith(".domapp")) ?? files[0];
      if (target) {
        void startImportFile(target);
      }
    },
    [startImportFile],
  );

  const sheetSecondaryActions: SheetAction[] = useMemo(() => {
    if (!selected) return [];
    const actions: SheetAction[] = [];
    if (canAddStoreAppToGeneral(selected) && isStoreAppHiddenFromAllScopes(selected)) {
      actions.push({
        label: t("Add to General"),
        testId: "store-sheet-app-add-general",
        disabled: busyKey !== null,
        onClick: () => void installInTarget(selected, generalTarget),
      });
    }
    if (selected.instances.length === 1) {
      const only = selected.instances[0];
      actions.push({
        label: t("Stop"),
        testId: "store-sheet-app-stop",
        disabled: busyKey !== null,
        onClick: () => void stopInstance(selected, only, true),
      });
    }
    return actions;
  }, [busyKey, generalTarget, installInTarget, selected, stopInstance]);

  const sheetOverflowActions: SheetAction[] = selected && canExportDomapp(selected)
    ? [{
        label: busyKey === `export:${selected.id}` ? t("Exporting…") : t("Export .domapp"),
        testId: "store-sheet-app-export",
        disabled: busyKey !== null,
        onClick: () => void exportApp(selected),
      }]
    : [];

  const selectedStatusLabel = selected
    ? selected.instances.length >= 2
      ? tp("{count} running", "{count} running", selected.instances.length, { count: selected.instances.length })
      : selected.status === "running"
        ? t("running")
        : selected.status === "stopped"
          ? t("stopped")
          : undefined
    : undefined;

  return (
    <div
      className="store-apps-drop-zone"
      data-testid="store-apps-drop-zone"
      data-drop-active={dropActive ? "true" : undefined}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept=".domapp,application/zip"
        className="store-hidden-file-input"
        data-testid="store-apps-import-input"
        aria-label="Import .domapp file"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void startImportFile(file);
        }}
      />
      {dropActive && (
        <div className="store-drop-overlay" data-testid="store-apps-drop-overlay" role="status">
          <Upload size={18} strokeWidth={1.75} aria-hidden="true" />
          <span>Drop .domapp to preview and install</span>
        </div>
      )}
      {data.loading && !data.loaded && (
        <div className="store-empty-copy" data-testid="store-apps-loading">
          Loading apps…
        </div>
      )}
      {dragError && (
        <div className="store-notice-slot" data-testid="store-apps-drag-error">
          <InlineErrorNotice
            role="alert"
            description={{ title: dragError, cause: "", actions: [], raw: "" }}
            actions={[{ label: t("Dismiss"), onClick: () => setDragError(null) }]}
          />
        </div>
      )}
      {(actionError || data.error) && (
        <div className="store-notice-slot" data-testid="store-apps-error">
          {actionError ? (
            <InlineErrorNotice
              error={actionError.error}
              operation={actionError.operation} operationParams={actionError.operationParams}
              role="alert"
              actions={[{ label: t("Dismiss"), onClick: () => setActionError(null) }]}
            />
          ) : (
            <InlineErrorNotice
              error={data.error}
              operation="loading apps"
              role="alert"
              actions={[{ label: t("Retry"), onClick: () => { void data.refresh(); } }]}
            />
          )}
        </div>
      )}

      {flatItems.length === 0 && availableChannelApps.length === 0 ? (
        query.trim() ? (
          <div className="store-empty-search" data-testid="store-empty-search">
            <span>{t('No apps match "{query}".', { query: query.trim() })}</span>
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
            <>
              <StoreChannelAppSection
                apps={availableChannelApps}
                channelStatus={data.response.channel_status}
                refreshNotice={channelRefreshNotice}
                filter={filter}
                selectedSlug={selectedAvailableSlug}
                installingSlug={busyKey?.startsWith("channel-install:") ? busyKey.slice("channel-install:".length) : null}
                busy={busyKey !== null}
                onSelectSlug={(slug) => {
                  setSelectedAvailableSlug(slug);
                  if (slug) onSelectId(null);
                }}
                onInstall={(app, acceptConsent) => void installChannelApp(app, acceptConsent)}
              />
              <p className="store-empty-copy" data-testid="store-apps-empty">
                No apps in this view yet.
              </p>
            </>
          )
        ) : null
      ) : (
        <div className="store-app-sections" data-testid="store-apps-grid">
          {groupStoreAppsByOrigin(flatItems).map((section) => (
            <section key={section.origin} data-testid="store-apps-section" data-app-origin={section.origin} aria-label={t("{title} apps", { title: section.title })}>
              <h3 className="store-sheet-sec-title">{section.title}</h3>
              <div className="store-card-grid">
                {section.items.map((item) => {
                  const runningCount = item.instances.length;
                  const singleInstance = runningCount === 1 ? item.instances[0] : null;
                  const canOpen = Boolean(runningCount > 0 || item.slug);
                  const showAddToGeneralOnCard = shouldShowAddToGeneralCardAction(item);
                  const cardMenuItems: DropdownMenuEntry[] = [];
                  if (showAddToGeneralOnCard && canOpen) {
                    cardMenuItems.push({
                      label: t("Open", undefined, "action"),
                      icon: <Play size={14} strokeWidth={1.75} aria-hidden="true" />,
                      "data-testid": "store-app-open-item",
                      disabled: busyKey !== null,
                      onClick: () => void openApp(item, true),
                    });
                  } else if (canAddStoreAppToGeneral(item)) {
                    cardMenuItems.push({
                      label: t("Add to General"),
                      icon: <Plus size={14} strokeWidth={1.75} aria-hidden="true" />,
                      "data-testid": "store-app-add-general-item",
                      disabled: busyKey !== null,
                      onClick: () => void installInTarget(item, generalTarget),
                    });
                  }
                  if (canExportDomapp(item)) {
                    cardMenuItems.push({
                      label: t("Export .domapp"),
                      icon: <Download size={14} strokeWidth={1.75} aria-hidden="true" />,
                      "data-testid": "store-app-export-item",
                      disabled: busyKey !== null,
                      onClick: () => void exportApp(item),
                    });
                  }
                  cardMenuItems.push(...forkMenuItems(item, busyKey !== null));
                  if (canDeleteStoreApp(item)) {
                    cardMenuItems.push({
                      label: t("Delete…"),
                      icon: <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />,
                      "data-testid": "store-app-delete-item",
                      danger: true,
                      disabled: busyKey !== null,
                      onClick: () => requestDelete(item),
                    });
                  }
                  const statusLabel =
                    runningCount >= 2
                      ? tp("{count} running", "{count} running", runningCount, { count: runningCount })
                      : item.status === "running"
                        ? t("running")
                        : item.status === "stopped"
                          ? t("stopped")
                          : undefined;
                  const ownerLabels = runningCount >= 1 ? disambiguateInstanceOwnerNames(item.instances) : [];
                  const tooltipItems =
                    runningCount >= 1
                      ? item.instances.map((inst, index) => ({
                          label: ownerLabels[index] ?? inst.ownerName,
                          icon: <OwnerGlyph kind={inst.ownerKind} agentType={inst.agentType} size={13} />,
                        }))
                      : undefined;

                  return (
                    <StoreAppCard
                      key={item.key}
                      item={item}
                      workspaceId={item.workspaceId || generalWorkspaceId}
                      peerId={explicitPeerId}
                      onDragError={handleDragError}
                      title={item.title}
                      description={item.description}
                      icon={<AppIcon icon={item.icon} size={22} />}
                      iconAccent={appIconAccent(item.icon)}
                      status={item.status}
                      statusLabel={statusLabel}
                      statusTooltipItems={tooltipItems}
                      selected={selectedId === item.id}
                      onSelect={() => onSelectId(selectedId === item.id ? null : item.id)}
                      dataAttributes={{
                        "data-testid": "store-app-card",
                        "data-app-id": item.id,
                        "data-app-owner-kind": item.ownerKind,
                        "data-app-core": item.core ? "true" : "false",
                        "data-app-bundled": item.bundledByTeam || item.bundledByPlugin ? "true" : "false",
                        "data-app-bundled-plugin": item.bundledByPlugin ?? undefined,
                        "data-app-status": item.status ?? "idle",
                        "data-app-running-count": String(runningCount),
                      }}
                      meta={appOriginMeta(item)}
                      stopAction={
                        singleInstance
                          ? {
                              ariaLabel: t("Stop {title}", { title: item.title }),
                              title: t("Stop app"),
                              testId: "store-app-stop-btn",
                              busy: busyKey === `stop:${singleInstance.appId}`,
                              disabled: busyKey !== null && busyKey !== `stop:${singleInstance.appId}`,
                              onClick: () => void stopInstance(item, singleInstance, true),
                            }
                          : null
                      }
                      menuItems={cardMenuItems.length > 0 ? cardMenuItems : undefined}
                      menuLabel={t("More actions for {title}", { title: item.title })}
                      menuButtonTestId="store-app-menu-btn"
                      menuTestId="store-app-menu"
                      action={
                        showAddToGeneralOnCard
                          ? {
                              label: t("Add to General"),
                              disabled: busyKey !== null,
                              testId: "store-app-add-general-btn",
                              onClick: () => void installInTarget(item, generalTarget),
                            }
                          : canOpen
                            ? {
                                label: t("Open", undefined, "action"),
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
            </section>
          ))}
          <StoreChannelAppSection
            apps={availableChannelApps}
            channelStatus={data.response.channel_status}
            refreshNotice={channelRefreshNotice}
            filter={filter}
            selectedSlug={selectedAvailableSlug}
            installingSlug={busyKey?.startsWith("channel-install:") ? busyKey.slice("channel-install:".length) : null}
            busy={busyKey !== null}
            onSelectSlug={(slug) => {
              setSelectedAvailableSlug(slug);
              if (slug) onSelectId(null);
            }}
            onInstall={(app, acceptConsent) => void installChannelApp(app, acceptConsent)}
          />
        </div>
      )}

      <HubDetailSheet
        open={selected !== null}
        title={selected?.title ?? ""}
        icon={selected ? <AppIcon icon={selected.icon} size={28} /> : undefined}
        iconAccent={selected ? appIconAccent(selected.icon) : null}
        subtitle={
          selected && appOriginMeta(selected) ? (
            <span className="store-meta-line">{appOriginMeta(selected)}</span>
          ) : null
        }
        status={selected?.status}
        statusLabel={selectedStatusLabel}
        onClose={() => onSelectId(null)}
        primaryAction={
          selected && selected.instances.length < 2 && (selected.instances.length > 0 || selected.slug)
            ? {
                label: t("Open", undefined, "action"),
                testId: "store-sheet-app-open",
                disabled: busyKey === `open:${selected.id}`,
                onClick: () => void openApp(selected, false),
              }
            : null
        }
        secondaryActions={sheetSecondaryActions}
        overflowActions={sheetOverflowActions}
        note={installNotice}
        description={selected?.description}
        capabilities={[]}
        accessRows={
          selected
            ? [
                {
                  key: "files",
                  label: t("Uses its own files and the folder you share with it"),
                  icon: <Folder size={16} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" />,
                },
                ...(selected.openHandles.length > 0
                  ? [
                      {
                        key: "handles",
                        label: t("Exposes handles: {handles}", { handles: selected.openHandles.join(", ") }),
                        icon: <Link2 size={16} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" />,
                      },
                    ]
                  : []),
              ]
            : []
        }
        overviewExtra={
          selected ? (
            <>
              {selected.instances.length >= 2 && (
                <section
                  className="store-sheet-sec"
                  aria-label="Running instances"
                  data-testid="store-sheet-running-instances"
                >
                  <h4 className="store-sheet-sec-title">Running instances</h4>
                  <div className="store-instance-list">
                    {(() => {
                      const instanceLabels = disambiguateInstanceOwnerNames(selected.instances);
                      return selected.instances.map((inst, index) => {
                        const displayOwner = instanceLabels[index] ?? inst.ownerName;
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
                              <span className="store-instance-owner">{displayOwner}</span>
                              {startedText && <span className="store-instance-time">{startedText}</span>}
                            </div>
                            <div className="store-card-actions">
                              <StopAppButton
                                testId="store-sheet-instance-stop"
                                ariaLabel={t("Stop {title} in {owner}", { title: selected.title, owner: displayOwner })}
                                title={t("Stop app")}
                                busy={stopping}
                                disabled={busyKey !== null}
                                onClick={() => void stopInstance(selected, inst, false)}
                              />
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
                      });
                    })()}
                  </div>
                </section>
              )}

              {installTargets.length > 0 && (
                <section className="store-sheet-sec" aria-label="Add to team">
                  <div className="store-sheet-inline-action-row">
                    <span className="store-inspector-label">Add to team</span>
                    <div className="store-inspector-select-wrap">
                      <DropdownSelect
                        data-testid="store-app-install-other"
                        aria-label={t("Add to team")}
                        placeholder={t("Choose team…")}
                        value=""
                        disabled={busyKey !== null}
                        className="store-inspector-select"
                        options={installTargets.map((target) => ({
                          value: target.key,
                          label: target.label,
                        }))}
                        onChange={(targetKey) => {
                          const target = installTargets.find((candidate) => candidate.key === targetKey);
                          if (target) void installInTarget(selected, target);
                        }}
                      />
                    </div>
                  </div>
                </section>
              )}
            </>
          ) : null
        }
        versionSummary={
          selected
            ? `${t("Protocol domios.app/{version}", { version: selected.protocolVersion })}${selected.slug ? ` · ${selected.slug}` : ""}`
            : null
        }
        footerDangerAction={
          selected && isBundledFork(selected)
            ? {
                label: t("Unfork"),
                testId: "store-app-unfork",
                danger: true,
                disabled: busyKey !== null,
                onClick: () => requestUnfork(selected),
              }
            : selected && canDeleteStoreApp(selected)
            ? {
                label: t("Delete"),
                testId: "store-app-delete",
                danger: true,
                disabled: busyKey !== null,
                onClick: () => requestDelete(selected),
              }
            : null
        }
        footerNote={
          selected && isBundledFork(selected)
            ? t("Your fork replaces the bundled app everywhere — Unfork to return to it.")
            : selected?.core
            ? t("Core app shipped with Domios — Fork it from the card menu (`domios app fork`) to customize.")
            : selected?.bundledByPlugin
              ? t("Bundled with {source} — uninstall the plugin to remove.", {
                  source: selected.bundledByPluginName ?? selected.bundledByPlugin,
                })
              : selected?.bundledByTeam
                ? t("Bundled with {source} — cannot be removed separately.", {
                    source: selected.bundledByTeamName ?? selected.ownerName,
                  })
                : null
        }
        dataAttributes={selected ? { "data-app-id": selected.id } : undefined}
      />

      <StoreAppImportSheet
        open={importFile !== null}
        fileName={importFile?.name ?? null}
        loading={importLoading}
        preview={importPreview}
        installing={importInstalling}
        error={importError}
        scopeOptions={importScopeOptions}
        selectedScopeKey={importScopeKey}
        onScopeKeyChange={setImportScopeKey}
        onConfirm={() => void confirmImport()}
        onCancel={cancelImport}
      />

      {deleteDialog}
      {forkDialog}
    </div>
  );
}

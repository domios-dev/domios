import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { RefreshCw, Search, Upload } from "lucide-react";
import { useOptionalUpdatePanel } from "../../hooks/useUpdatePanel";
import { invoke } from "../../lib/bridge";
import { DEV_BUILD } from "../../lib/devBuild";
import {
  ensurePluginSnapshot,
  runPluginSnapshotAction,
  usePluginSnapshotStore,
} from "../../lib/pluginSnapshotStore";
import type { AppConfig, PluginActivity } from "../../lib/types";
import type { PluginActivityDisplayMap } from "../../lib/usePluginActivity";
import { relayTarget, WebApiError } from "../../lib/webApi";
import {
  exportDomplForTarget,
  importDomplForTarget,
  previewDomplImportForTarget,
  triggerBlobDownload,
} from "../../lib/workspaceAppsDomapp";
import type { DomplImportPreview } from "../../lib/workspaceAppsTypes";
import { useWorkspaceBrowseTarget } from "../../lib/workspaceBrowseTarget";
import { channelFormError } from "../Channels/channelForm";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { BusySpinner } from "../shared/BusyState";
import { Segmented, type SegmentedOption } from "../shared/Segmented";
import { SELECT_EXTENSION_EVENT, takePendingExtensionSelection } from "../Titlebar/extensionsTrayLogic";
import { PeerPluginList } from "./PeerPluginList";
import { pluginActionPayload } from "./pluginActions";
import {
  buildCatalog,
  filterCatalog,
  updateCount,
  type CatalogEntry,
  type CatalogFilter,
} from "./pluginCatalog";
import type { ActionKind, ActionOptions } from "./PluginDetailPanel";
import { loadPluginSettings, savePluginSettings, type PluginSettings } from "./pluginSettingsApi";
import type { AppConfigShape } from "./shared";
import { StoreAppImportSheet } from "./StoreAppImportSheet";
import { StoreAppsTab, useGlobalStoreApps } from "./StoreAppsTab";
import { StoreSheetHostContext } from "./HubDetailSheet";
import {
  sectionSearchPlaceholder,
  type AppsFilter,
  type StoreSection,
  type TeamsFilter,
} from "./storeModel";
import { StorePluginsTab } from "./StorePluginsTab";
import { StoreTeamsTab } from "./StoreTeamsTab";
import { PluginUpdateStatusBar } from "./PluginUpdateStatusBar";
import { usePluginUpdates } from "./usePluginUpdates";
import { msg, t, tp } from "../../i18n";
import "./storeView.css";
import "./storeSheet.css";

const SECTION_OPTIONS: readonly SegmentedOption<StoreSection>[] = [
  { value: "apps", label: msg("Apps") },
  { value: "teams", label: msg("Teams") },
  { value: "plugins", label: msg("Plugins") },
];

const APPS_FILTERS: readonly AppsFilter[] = ["all", "running", "general", "teams", "agents"];

function appsFilterLabel(key: AppsFilter): string {
  switch (key) {
    case "all": return t("All");
    case "running": return t("Running");
    case "general": return t("General", undefined, "workspace");
    case "teams": return t("Teams");
    case "agents": return t("Agents");
  }
}

const TEAMS_FILTERS: ReadonlyArray<{ key: TeamsFilter; label: string }> = [
  { key: "all", label: msg("All") },
  { key: "yours", label: msg("Your teams") },
  { key: "templates", label: msg("Templates") },
];

export const OPEN_STORE_SECTION_EVENT = "codeterm:open-store-section";

let pendingStoreSection: StoreSection | null = null;

export function requestStoreSection(section: StoreSection): void {
  pendingStoreSection = section;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(OPEN_STORE_SECTION_EVENT, { detail: { section } }));
  }
}

function consumePendingStoreSection(): StoreSection | null {
  const next = pendingStoreSection;
  pendingStoreSection = null;
  return next;
}

function isStoreSection(value: unknown): value is StoreSection {
  return value === "apps" || value === "teams" || value === "plugins";
}

export function ExtensionsView({
  visible,
  pluginActivities,
  pluginActivityDisplayMap,
  initialSection = "plugins",
}: {
  visible: boolean;
  pluginActivities: Map<string, PluginActivity>;
  pluginActivityDisplayMap: PluginActivityDisplayMap;
  initialSection?: StoreSection;
}) {
  const updatePanel = useOptionalUpdatePanel();
  const snapshotState = usePluginSnapshotStore();
  const snapshot = snapshotState.snapshot;
  const hasCachedSnapshot = useRef(snapshotState.lastSuccessfulSnapshot !== null);
  hasCachedSnapshot.current = snapshotState.lastSuccessfulSnapshot !== null;

  const [initialSelection] = useState(() => takePendingExtensionSelection() ?? null);
  const [section, setSection] = useState<StoreSection>(() =>
    initialSelection !== null ? "plugins" : consumePendingStoreSection() ?? initialSection,
  );
  const [query, setQuery] = useState("");
  const [pluginFilter, setPluginFilter] = useState<CatalogFilter>("all");
  const [appsFilter, setAppsFilter] = useState<AppsFilter>("all");
  const [teamsFilter, setTeamsFilter] = useState<TeamsFilter>("all");

  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(initialSelection);
  const [selectedChannel, setSelectedChannel] = useState<string | null>(null);
  const [selectedAppId, setSelectedAppId] = useState<string | null>(null);
  const [selectedTeamId, setSelectedTeamId] = useState<string | null>(null);

  const [config, setConfig] = useState<AppConfigShape | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [appsChannelNotice, setAppsChannelNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [addChannelOpen, setAddChannelOpen] = useState(false);
  const [pluginSettings, setPluginSettings] = useState<{ pluginId: string; values: PluginSettings } | null>(null);
  const [sheetHost, setSheetHost] = useState<HTMLDivElement | null>(null);
  const [scrolled, setScrolled] = useState(false);
  const [teamsRefreshNonce, setTeamsRefreshNonce] = useState(0);
  const [peerPluginsNonce, setPeerPluginsNonce] = useState(0);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const scrollSentinelRef = useRef<HTMLDivElement | null>(null);
  const appImportDropRef = useRef<((file: File) => void) | null>(null);
  const pluginImportInputRef = useRef<HTMLInputElement | null>(null);
  const [pendingDroppedApp, setPendingDroppedApp] = useState<File | null>(null);
  const [pluginImportFile, setPluginImportFile] = useState<File | null>(null);
  const [pluginImportLoading, setPluginImportLoading] = useState(false);
  const [pluginImportPreview, setPluginImportPreview] = useState<DomplImportPreview | null>(null);
  const [pluginImportInstalling, setPluginImportInstalling] = useState(false);
  const [pluginImportError, setPluginImportError] = useState<string | null>(null);
  const [exportingPluginId, setExportingPluginId] = useState<string | null>(null);

  const browseTarget = useWorkspaceBrowseTarget();
  const relayPeerId = relayTarget()?.id ?? null;
  const storePeerId = browseTarget && browseTarget.id !== relayPeerId ? browseTarget.id : null;

  const extractPackageError = useCallback((err: unknown): string => {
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
  }, []);

  const startPluginImportFile = useCallback(
    async (file: File) => {
      setSelectedPluginId(null);
      setSelectedChannel(null);
      setPluginImportFile(file);
      setPluginImportPreview(null);
      setPluginImportError(null);
      setPluginImportLoading(true);
      try {
        const preview = await previewDomplImportForTarget(file, storePeerId);
        setPluginImportPreview(preview);
      } catch (err) {
        setPluginImportError(extractPackageError(err));
      } finally {
        setPluginImportLoading(false);
      }
    },
    [extractPackageError, storePeerId],
  );

  const cancelPluginImport = useCallback(() => {
    if (pluginImportInstalling) return;
    setPluginImportFile(null);
    setPluginImportPreview(null);
    setPluginImportError(null);
    setPluginImportLoading(false);
  }, [pluginImportInstalling]);

  useEffect(() => {
    if (section === "apps" && pendingDroppedApp && appImportDropRef.current) {
      const next = pendingDroppedApp;
      setPendingDroppedApp(null);
      appImportDropRef.current(next);
    }
  }, [section, pendingDroppedApp]);

  const handleStoreDrop = useCallback((event: DragEvent<HTMLDivElement>) => {
    const files = Array.from(event.dataTransfer?.files ?? []);
    const dompl = files.find((f) => f.name.toLowerCase().endsWith(".dompl"));
    if (dompl) {
      event.preventDefault();
      setSection("plugins");
      void startPluginImportFile(dompl);
      return;
    }
    const domapp = files.find((f) => f.name.toLowerCase().endsWith(".domapp"));
    if (!domapp) return;
    if (section === "apps") return;
    event.preventDefault();
    setSection("apps");
    setPendingDroppedApp(domapp);
  }, [section, startPluginImportFile]);

  const handleStoreDragOver = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (section === "apps") return;
    const hasFiles = Array.from(event.dataTransfer?.types ?? []).includes("Files");
    if (!hasFiles) return;
    event.preventDefault();
  }, [section]);

  useEffect(() => {
    const root = scrollContainerRef.current;
    const sentinel = scrollSentinelRef.current;
    if (!visible || !root || !sentinel || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        setScrolled(!entry.isIntersecting);
      },
      { root, threshold: 0 },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    setSelectedAppId(null);
  }, [storePeerId]);

  const appsData = useGlobalStoreApps(
    visible && (section === "apps" || section === "teams" || selectedPluginId !== null),
    storePeerId,
  );

  const confirmPluginImport = useCallback(async () => {
    if (!pluginImportFile || !pluginImportPreview || pluginImportInstalling) return;
    setPluginImportInstalling(true);
    setPluginImportError(null);
    try {
      const res = await importDomplForTarget(
        pluginImportFile,
        { decisionId: pluginImportPreview.consent.decision_id ?? undefined },
        storePeerId,
      );
      setPluginImportFile(null);
      setPluginImportPreview(null);
      setPluginImportError(null);
      await ensurePluginSnapshot({ force: true });
      setPeerPluginsNonce((n) => n + 1);
      await appsData.refresh();
      if (res.id) {
        setSelectedPluginId(res.id);
      }
    } catch (err) {
      setPluginImportError(extractPackageError(err));
    } finally {
      setPluginImportInstalling(false);
    }
  }, [
    appsData,
    extractPackageError,
    pluginImportFile,
    pluginImportInstalling,
    pluginImportPreview,
    storePeerId,
  ]);

  const handleExportPlugin = useCallback(
    async (entry: Pick<CatalogEntry, "id">) => {
      setExportingPluginId(entry.id);
      setLocalError(null);
      try {
        const { blob, filename } = await exportDomplForTarget(entry.id, storePeerId);
        triggerBlobDownload(blob, filename);
      } catch (err) {
        setLocalError(extractPackageError(err));
      } finally {
        setExportingPluginId(null);
      }
    },
    [extractPackageError, storePeerId],
  );

  const refreshConfig = useCallback(async () => {
    try {
      const cfg = await invoke<AppConfigShape>("get_config");
      setConfig(cfg ?? {});
      setLocalError(null);
    } catch (e) {
      if (DEV_BUILD) console.debug("Background plugin settings read failed", e);
    }
  }, []);

  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    void ensurePluginSnapshot({ force: true, background: hasCachedSnapshot.current, signal: controller.signal }).catch(() => undefined);
    void refreshConfig();
    return () => controller.abort();
  }, [visible, refreshConfig]);

  useEffect(() => {
    const onSelect = (e: Event) => {
      takePendingExtensionSelection();
      const detail = (e as CustomEvent<{ id?: string | null; section?: StoreSection }>).detail;
      if (isStoreSection(detail?.section)) {
        setSection(detail.section);
      } else {
        setSection("plugins");
      }
      const id = detail?.id ?? null;
      setSelectedPluginId(id);
      setSelectedChannel(null);
    };
    const onOpenSection = (e: Event) => {
      const next = (e as CustomEvent<{ section?: unknown }>).detail?.section;
      if (isStoreSection(next)) {
        pendingStoreSection = null;
        setSection(next);
        setQuery("");
        setSelectedPluginId(null);
        setSelectedChannel(null);
        setSelectedAppId(null);
        setSelectedTeamId(null);
      }
    };
    window.addEventListener(SELECT_EXTENSION_EVENT, onSelect);
    window.addEventListener(OPEN_STORE_SECTION_EVENT, onOpenSection);
    return () => {
      window.removeEventListener(SELECT_EXTENSION_EVENT, onSelect);
      window.removeEventListener(OPEN_STORE_SECTION_EVENT, onOpenSection);
    };
  }, []);

  const catalog = useMemo(
    () =>
      buildCatalog(snapshot).map((entry) =>
        updatePanel ? { ...entry, updateAvailable: updatePanel.pluginHasUpdate(entry.id) } : entry,
      ),
    [snapshot, updatePanel],
  );
  const visibleEntries = useMemo(
    () => filterCatalog(catalog, query, pluginFilter),
    [catalog, query, pluginFilter],
  );
  const updates = useMemo(() => updateCount(catalog), [catalog]);
  const selectedPlugin = selectedPluginId
    ? catalog.find((entry) => entry.id === selectedPluginId) ?? null
    : null;
  const clearLocalError = useCallback(() => setLocalError(null), []);
  const pluginUpdates = usePluginUpdates({
    catalog,
    storePeerId,
    updatePanel,
    setBusy,
    clearLocalError,
  });
  const clearCheckError = pluginUpdates.clearCheckError;

  const saveSetting = useCallback(async (pluginId: string, values: PluginSettings) => {
    setPluginSettings((prev) =>
      prev?.pluginId === pluginId ? { pluginId, values: { ...prev.values, ...values } } : prev,
    );
    try {
      const saved = await savePluginSettings(pluginId, values);
      setPluginSettings({ pluginId, values: saved });
      setLocalError(null);
    } catch (e) {
      const message = t("Couldn't save {plugin} setting: {error}", { plugin: pluginId, error: String(e) });
      setLocalError(message);
      throw new Error(message);
    }
  }, []);

  const settingsPluginId =
    visible && selectedPlugin?.installed && (selectedPlugin.settingsSchema?.length ?? 0) > 0
      ? selectedPlugin.id
      : null;

  useEffect(() => {
    if (!settingsPluginId) return;
    let current = true;
    loadPluginSettings(settingsPluginId).then(
      (values) => {
        if (current) setPluginSettings({ pluginId: settingsPluginId, values });
      },
      (e: unknown) => {
        if (current) setLocalError(t("Couldn't load {plugin} settings: {error}", { plugin: settingsPluginId, error: String(e) }));
      },
    );
    return () => {
      current = false;
    };
  }, [settingsPluginId]);

  const runAction = useCallback(
    async (key: string, action: Record<string, unknown>): Promise<boolean> => {
      clearCheckError();
      setBusy(key);
      setLocalError(null);
      try {
        await runPluginSnapshotAction(action);
        return true;
      } catch (e) {
        setLocalError(String(e));
        return false;
      } finally {
        setBusy(null);
      }
    },
    [clearCheckError],
  );

  const onPluginAction = useCallback(
    (kind: ActionKind, entry: CatalogEntry, options?: ActionOptions) => {
      void runAction(`${kind}:${entry.id}`, pluginActionPayload(kind, entry, options));
    },
    [runAction],
  );

  const onRemoveChannel = useCallback(
    (channel: string, installedCount: number) => {
      const pluginText = tp("{count} installed plugin", "{count} installed plugins", installedCount);
      if (!window.confirm(t("Delete channel \"{channel}\" and remove {plugins} from it?", { channel, plugins: pluginText }))) return;
      void runAction(`remove-channel:${channel}`, { kind: "remove-channel", channel, force: true });
      if (selectedChannel === channel) setSelectedChannel(null);
    },
    [runAction, selectedChannel],
  );

  const channelPluginCounts = useMemo(() => {
    const byChannel = new Map<string, Set<string>>();
    for (const entry of catalog) {
      if (!entry.channel) continue;
      const ids = byChannel.get(entry.channel) ?? new Set<string>();
      ids.add(entry.id);
      byChannel.set(entry.channel, ids);
    }
    return new Map([...byChannel.entries()].map(([channel, ids]) => [channel, ids.size]));
  }, [catalog]);

  const addChannel = useCallback(
    async ({ name, url }: { name: string; url: string }): Promise<boolean> => {
      const trimmedName = name.trim();
      const trimmedUrl = url.trim();
      const invalid = channelFormError({ name, url }, { nameRequired: true });
      if (invalid) {
        setLocalError(invalid);
        return false;
      }
      const added = await runAction("add-channel", { kind: "add-channel", url: trimmedUrl, name: trimmedName });
      if (!added) return false;
      const refreshed = await runAction("refresh-channel", { kind: "refresh-channel", channel: trimmedName });
      if (!refreshed) return false;
      setSelectedChannel(trimmedName);
      setAddChannelOpen(false);
      return true;
    },
    [runAction],
  );

  const handleSectionChange = useCallback((next: StoreSection) => {
    setSection(next);
    setQuery("");
    setSelectedPluginId(null);
    setSelectedChannel(null);
    setSelectedAppId(null);
    setSelectedTeamId(null);
  }, []);

  const checkForPluginUpdates = pluginUpdates.checkForUpdates;

  const handleRefresh = useCallback(() => {
    if (section === "plugins" && storePeerId) {
      setPeerPluginsNonce((n) => n + 1);
      return;
    }
    if (section === "plugins") {
      void checkForPluginUpdates();
      return;
    }
    if (section === "apps") {
      if (storePeerId) {
        void appsData.refresh();
        return;
      }
      setBusy("refresh-apps-channel");
      setAppsChannelNotice(null);
      void runPluginSnapshotAction({ kind: "refresh-channel", channel: "codeterm-plugins" })
        .then(() => {
          setAppsChannelNotice(null);
        })
        .catch(() => {
          const hasCached = (appsData.response.available?.length ?? 0) > 0;
          setAppsChannelNotice(
            hasCached
              ? t("Offline — showing cached official apps.")
              : t("Offline — official app catalog could not be refreshed."),
          );
        })
        .finally(() => {
          void appsData.refresh();
          setBusy(null);
        });
      return;
    }
    void appsData.refresh();
    setTeamsRefreshNonce((n) => n + 1);
  }, [appsData, checkForPluginUpdates, section, storePeerId]);

  const pluginFilters: ReadonlyArray<{ key: CatalogFilter; label: string }> = useMemo(
    () => [
      { key: "all", label: t("All") },
      { key: "installed", label: t("Installed") },
      { key: "marketplace", label: t("Marketplace") },
      { key: "updates", label: updates > 0 ? t("Updates {count}", { count: updates }) : t("Updates") },
      { key: "channels", label: t("Channels") },
    ],
    [updates],
  );

  const pluginError = localError ?? snapshotState.error;
  const refreshBusy =
    section === "plugins"
      ? storePeerId
        ? false
        : busy === "refresh-channel" || snapshotState.refreshing || pluginUpdates.checking || pluginUpdates.updating
      : busy === "refresh-apps-channel" || appsData.loading;

  return (
    <div
      className="store-pane"
      data-testid="extensions-view"
      data-store-section={section}
      onDragOver={handleStoreDragOver}
      onDrop={handleStoreDrop}
    >
      <StoreSheetHostContext.Provider value={sheetHost}>
        <div
          ref={scrollContainerRef}
          className="store-scroll"
          onScroll={(event) => {
            const next = event.currentTarget.scrollTop > 0;
            if (next !== scrolled) setScrolled(next);
          }}
        >
          <div ref={scrollSentinelRef} className="store-scroll-sentinel" aria-hidden="true" />
          <div className="store-sticky-header" data-scrolled={scrolled ? "true" : undefined}>
            <div className="store-inner">
              <div className="store-top">
                <div className="store-row-1">
                  <div className="store-switcher-area">
                    <Segmented
                      value={section}
                      options={SECTION_OPTIONS.map((opt) => ({ ...opt, label: t(opt.label) }))}
                      onChange={handleSectionChange}
                      height={32}
                      aria-label={t("Store section")}
                      data-testid="store-section-switcher"
                    />
                  </div>

                  <div className="store-search-area">
                    <span className="store-search-wrap">
                      <span className="store-search-icon" aria-hidden="true">
                        <Search size={13} strokeWidth={2} />
                      </span>
                      <input
                        type="search"
                        className="store-search-input"
                        data-testid="extensions-search"
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        placeholder={sectionSearchPlaceholder(section)}
                        aria-label={sectionSearchPlaceholder(section)}
                      />
                    </span>
                    {section === "plugins" ? (
                      <button
                        type="button"
                        className="store-btn-sec store-refresh-btn"
                        data-testid="extensions-refresh"
                        aria-busy={!storePeerId && pluginUpdates.checking ? true : undefined}
                        disabled={refreshBusy}
                        onClick={handleRefresh}
                      >
                        <span aria-hidden="true" className="store-btn-icon">
                          <BusySpinner icon={RefreshCw} size={13} spinning={!storePeerId && pluginUpdates.checking} />
                        </span>
                        <span>
                          {storePeerId
                            ? t("Refresh plugins")
                            : pluginUpdates.checking
                              ? t("Checking…")
                              : t("Check for updates")}
                        </span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="store-icon-btn"
                        data-testid="extensions-refresh"
                        title={section === "apps" ? t("Refresh apps") : t("Refresh teams")}
                        aria-label={section === "apps" ? t("Refresh apps") : t("Refresh teams")}
                        disabled={refreshBusy}
                        onClick={handleRefresh}
                      >
                        <RefreshCw size={14} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>

                <div className="store-row-2">
                  {section === "plugins" && (
                    <>
                      {!storePeerId && <div className="store-filter-row" role="tablist" aria-label="Plugin filters">
                        {pluginFilters.map((item) => (
                          <button
                            key={item.key}
                            type="button"
                            role="tab"
                            className="store-filter-tab"
                            data-testid="extensions-filter"
                            data-extension-filter={item.key}
                            aria-selected={pluginFilter === item.key}
                            onClick={() => {
                              setPluginFilter(item.key);
                              setSelectedPluginId(null);
                              setSelectedChannel(null);
                            }}
                          >
                            {item.label}
                          </button>
                        ))}
                      </div>}
                      <button
                        type="button"
                        className="store-btn-sec store-import-btn"
                        data-testid="store-plugins-import-btn"
                        onClick={() => pluginImportInputRef.current?.click()}
                      >
                        <Upload size={13} strokeWidth={2} aria-hidden="true" />
                        <span>Import plugin…</span>
                      </button>
                    </>
                  )}

                  {section === "apps" && (
                    <div className="store-filter-row" role="tablist" aria-label="App filters">
                      {APPS_FILTERS.map((key) => (
                        <button
                          key={key}
                          type="button"
                          role="tab"
                          className="store-filter-tab"
                          data-testid="store-apps-filter"
                          data-app-filter={key}
                          aria-selected={appsFilter === key}
                          onClick={() => {
                            setAppsFilter(key);
                            setSelectedAppId(null);
                          }}
                        >
                          {appsFilterLabel(key)}
                        </button>
                      ))}
                    </div>
                  )}

                  {section === "teams" && (
                    <div className="store-filter-row" role="tablist" aria-label="Team filters">
                      {TEAMS_FILTERS.map((item) => (
                        <button
                          key={item.key}
                          type="button"
                          role="tab"
                          className="store-filter-tab"
                          data-testid="store-teams-filter"
                          data-team-filter={item.key}
                          aria-selected={teamsFilter === item.key}
                          onClick={() => {
                            setTeamsFilter(item.key);
                            setSelectedTeamId(null);
                          }}
                        >
                          {t(item.label)}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {section === "plugins" && !storePeerId && (
                  <PluginUpdateStatusBar
                    state={pluginUpdates.state}
                    updatableCount={pluginUpdates.updatable.length}
                    onCheckForUpdates={() => void pluginUpdates.checkForUpdates()}
                    onUpdateAll={() => void pluginUpdates.updateAll()}
                    onDismiss={pluginUpdates.dismiss}
                  />
                )}
              </div>
            </div>
          </div>

          <div className="store-inner store-content">
            {section === "plugins" && browseTarget && storePeerId && (
              <>
                {localError && (
                  <div className="store-notice-slot">
                    <InlineErrorNotice
                      error={localError}
                      operation="managing plugins"
                      role="alert"
                      actions={[{ label: t("Dismiss"), onClick: () => setLocalError(null) }]}
                    />
                  </div>
                )}
                <PeerPluginList
                  peerId={storePeerId}
                  peerName={browseTarget.name}
                  query={query}
                  refreshNonce={peerPluginsNonce}
                  exportingId={exportingPluginId}
                  onExport={(id) => void handleExportPlugin({ id })}
                  visible={visible}
                />
              </>
            )}

            {section === "plugins" && !storePeerId && (
              <>
                {snapshotState.loading && (
                  <div className="store-empty-copy" data-testid="extensions-loading">
                    Loading plugins…
                  </div>
                )}
                {pluginError && (localError !== null || pluginUpdates.state.phase !== "check_error") && (
                  <div className="store-notice-slot" data-testid="extensions-error">
                    {localError ? (
                      <InlineErrorNotice
                        error={localError}
                        operation="managing plugins"
                        role="alert"
                        actions={[{ label: t("Dismiss"), onClick: () => setLocalError(null) }]}
                      />
                    ) : (
                      <InlineErrorNotice
                        error={snapshotState.error}
                        operation="loading plugins"
                        role="alert"
                        actions={[
                          {
                            label: t("Retry"),
                            onClick: () => {
                              void ensurePluginSnapshot({ force: true }).catch(() => undefined);
                            },
                          },
                        ]}
                      />
                    )}
                  </div>
                )}
                {snapshotState.refreshing && snapshotState.lastSuccessfulSnapshot && (
                  <div className="store-empty-copy" data-testid="extensions-stale-refresh">
                    Refreshing cached plugins…
                  </div>
                )}
                <StorePluginsTab
                  entries={visibleEntries}
                  filter={pluginFilter}
                  query={query}
                  onClearSearch={() => setQuery("")}
                  selectedId={selectedPluginId}
                  onSelectId={(id) => {
                    setSelectedPluginId(id);
                    setSelectedChannel(null);
                  }}
                  selectedEntry={selectedPlugin}
                  snapshotError={snapshotState.error}
                  onRetrySnapshot={() => {
                    void ensurePluginSnapshot({ force: true }).catch(() => undefined);
                  }}
                  config={config}
                  settings={selectedPlugin && pluginSettings?.pluginId === selectedPlugin.id ? pluginSettings.values : null}
                  busy={busy}
                  pluginActivities={pluginActivities}
                  pluginActivityDisplayMap={pluginActivityDisplayMap}
                  onPluginAction={onPluginAction}
                  onHostGrant={(pluginId, host, allow) => {
                    void runAction(`settings:${pluginId}`, {
                      kind: "settings",
                      pluginId,
                      allowHosts: allow ? [host] : [],
                      disallowHosts: allow ? [] : [host],
                    });
                  }}
                  onSaveSetting={saveSetting}
                  onUpdateFullConfig={async (next: AppConfig) => {
                    try {
                      await invoke("update_config", { config: next });
                      setConfig(next as unknown as AppConfigShape);
                      setLocalError(null);
                    } catch (e) {
                      setLocalError(t("Couldn't save settings: {error}", { error: String(e) }));
                    }
                  }}
                  onPluginGone={() => {
                    setSelectedPluginId(null);
                    void ensurePluginSnapshot({ force: true });
                  }}
                  channels={snapshot.channels}
                  selectedChannel={selectedChannel}
                  onSelectChannel={(name) => {
                    setSelectedChannel(name);
                    setSelectedPluginId(null);
                  }}
                  channelPluginCounts={channelPluginCounts}
                  onRemoveChannel={onRemoveChannel}
                  addChannelOpen={addChannelOpen}
                  onAddChannelOpenChange={setAddChannelOpen}
                  onAddChannel={addChannel}
                  appsData={appsData}
                  onExportPlugin={(entry) => void handleExportPlugin(entry)}
                  exportingPluginId={exportingPluginId}
                />
              </>
            )}

            {section === "apps" && (
              <StoreAppsTab
                data={appsData}
                peerId={storePeerId}
                filter={appsFilter}
                query={query}
                onClearSearch={() => setQuery("")}
                onShowAll={() => setAppsFilter("all")}
                selectedId={selectedAppId}
                onSelectId={setSelectedAppId}
                importDropHandlerRef={appImportDropRef}
                channelRefreshNotice={appsChannelNotice}
              />
            )}

            {section === "teams" && (
              <StoreTeamsTab
                visible={visible && section === "teams"}
                refreshNonce={teamsRefreshNonce}
                appsData={appsData}
                filter={teamsFilter}
                query={query}
                onClearSearch={() => setQuery("")}
                selectedId={selectedTeamId}
                onSelectId={setSelectedTeamId}
              />
            )}
          </div>
        </div>
        <input
          ref={pluginImportInputRef}
          type="file"
          accept=".dompl,application/zip"
          className="store-hidden-file-input"
          data-testid="store-plugins-import-input"
          aria-label="Import .dompl file"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void startPluginImportFile(file);
          }}
        />
        <StoreAppImportSheet
          open={pluginImportFile !== null}
          fileName={pluginImportFile?.name ?? null}
          loading={pluginImportLoading}
          pluginPreview={pluginImportPreview}
          installing={pluginImportInstalling}
          error={pluginImportError}
          onConfirm={() => void confirmPluginImport()}
          onCancel={cancelPluginImport}
        />
      </StoreSheetHostContext.Provider>
      <div ref={setSheetHost} />
    </div>
  );
}

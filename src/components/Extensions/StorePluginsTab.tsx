import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Activity,
  BadgeCheck,
  Bot,
  ChevronRight,
  FolderGit2,
  Globe,
  KeyRound,
  LayoutGrid,
  MessageSquare,
  Mic,
  Radio,
  Shield,
  ShieldCheck,
  Sparkles,
  Terminal,
  Workflow,
} from "lucide-react";
import { invoke } from "../../lib/bridge";
import type { AppConfig, PluginActivity, ProviderDescriptor } from "../../lib/types";
import { useAgentDescriptors } from "../../lib/useAgentDescriptor";
import { resolvePluginActivityDisplay, type PluginActivityDisplayMap } from "../../lib/usePluginActivity";
import { openBundledPluginApp } from "./storePluginAppOpen";
import { useOptionalUpdatePanel } from "../../hooks/useUpdatePanel";
import { useProviderAccounts } from "../../hooks/useProviderAccounts";
import { ChannelAddForm } from "../Channels/ChannelParts";
import { AgentProviderScreen } from "../Settings/AgentsTab";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { capabilityLabel, pluginCapabilityLabel } from "./CapabilityChip";
import { ChatPreprocessorPresetManager } from "./ChatPreprocessorPresetManager";
import { ConfigureWithAiButton } from "./ConfigureWithAiButton";
import {
  HubAgentTile,
  HubCard,
  HubFeaturedCard,
  HubSystemRow,
  StatusInline,
  type CardAction,
} from "./HubCard";
import { GlancePopover } from "./GlancePopover";
import { HubDetailSheet, type DetailSheetTab, type SheetAction, type SheetRowItem } from "./HubDetailSheet";
import {
  canUninstall,
  capabilityKeys,
  primaryAction,
  type CatalogEntry,
  type CatalogFilter,
} from "./pluginCatalog";
import type { ActionKind, ActionOptions } from "./PluginDetailPanel";
import { PluginIcon } from "./PluginIcon";
import { PluginNetworkAccess } from "./PluginNetworkAccess";
import { PluginPermissions } from "./PluginPermissions";
import { PresetManager } from "./PresetManager";
import { SecretBackendDetail } from "./SecretBackendDetail";
import { iconOf, type AppConfigShape } from "./shared";
import {
  filterChannels,
  groupPluginsByCapability,
  isOfficialPlugin,
  partitionPluginsForAll,
  pluginAddsSummary,
  pluginBrandAccent,
  pluginDescription,
  pluginOverviewDescription,
  pluginPublisherName,
  pluginVersionText,
  PROTECTED_CHANNELS,
  type CardStatusKind,
} from "./storeModel";
import { StoreSettingsInspector } from "./StoreSettingsInspector";
import type { StoreAppsData } from "./StoreAppsTab";
import { useOptionalMuxActions, useOptionalMuxSnapshot } from "./useOptionalMux";
import type { ChannelRecord } from "./types";
import { t, tp } from "../../i18n";

function PluginMeta({
  entry,
  updateAvailable,
}: {
  entry: CatalogEntry;
  updateAvailable: boolean;
}) {
  const publisher = pluginPublisherName(entry);
  const official = isOfficialPlugin(entry);
  const version = pluginVersionText(entry, updateAvailable);
  return (
    <>
      <span className="store-meta-text">{t("by {publisher}", { publisher })}</span>
      {official && (
        <span className="store-verified-icon" title="Official Domios plugin" aria-label="Official Domios plugin">
          <BadgeCheck size={12} strokeWidth={2.2} aria-hidden="true" />
        </span>
      )}
      {version && <span className="store-meta-text store-tabular shrink-0">· {version}</span>}
    </>
  );
}

function capabilityRowIcon(key: string) {
  const props = { size: 16, strokeWidth: 1.75, className: "store-sheet-row-icon", "aria-hidden": true as const };
  switch (key) {
    case "agent_provider":
      return <Bot {...props} />;
    case "secret_backend":
      return <KeyRound {...props} />;
    case "transcriber":
    case "local_recording_trigger":
      return <Mic {...props} />;
    case "chat_backend":
    case "chat_preprocessor":
      return <MessageSquare {...props} />;
    case "graph_nodes":
      return <Workflow {...props} />;
    case "status_bubble":
      return <Activity {...props} />;
    case "glance_view":
    case "view":
      return <LayoutGrid {...props} />;
    default:
      return <Sparkles {...props} />;
  }
}

function accessRowIcon(key: string) {
  const props = { size: 16, strokeWidth: 1.75, className: "store-sheet-row-icon", "aria-hidden": true as const };
  switch (key) {
    case "network":
      return <Globe {...props} />;
    case "local_recording":
    case "read_audio":
      return <Mic {...props} />;
    case "subprocess":
    case "agent_commands":
    case "write_tabs":
    case "send_input":
      return <Terminal {...props} />;
    case "secrets":
      return <KeyRound {...props} />;
    case "surfaces":
      return <Radio {...props} />;
    default:
      return <Shield {...props} />;
  }
}

function pluginCardStatus(
  entry: CatalogEntry,
  needsSetup: boolean,
  activity?: PluginActivity,
): { status: CardStatusKind | null; label?: string; title?: string; testId?: string } {
  const loadFailure = entry.loadError && !entry.loadError.keptPrevious ? entry.loadError : null;
  if (loadFailure) {
    return {
      status: "error",
      label: t("error"),
      title: t("{name} failed to load; select for details", { name: entry.displayName }),
    };
  }
  if (activity?.status === "running") {
    return {
      status: "running",
      label: t("running"),
      title: activity.label,
      testId: "extensions-plugin-activity",
    };
  }
  if (entry.installed && needsSetup) {
    return {
      status: "needs_setup",
      label: t("needs setup"),
      title: t("{name} needs setup", { name: entry.displayName }),
    };
  }
  return { status: null };
}

function ProviderOverviewStatus({
  descriptor,
  onOpenSettings,
}: {
  descriptor: ProviderDescriptor;
  onOpenSettings: () => void;
}) {
  const accountsState = useProviderAccounts(descriptor.accounts ? descriptor.id : null);
  const [signingIn, setSigningIn] = useState(false);

  const accounts = accountsState.snapshot?.accounts ?? [];
  const hasAccounts = accounts.length > 0;
  const unavailable = descriptor.availability === "unavailable";
  const needsSetup = unavailable || (Boolean(descriptor.accounts) && !accountsState.loading && !hasAccounts);

  const handleSignIn = () => {
    if (descriptor.accounts && accountsState.snapshot && !unavailable) {
      setSigningIn(true);
      void accountsState
        .onAction({ action: "add" })
        .catch(() => undefined)
        .finally(() => {
          setSigningIn(false);
          onOpenSettings();
        });
      return;
    }
    onOpenSettings();
  };

  return (
    <section className="store-sheet-sec" aria-label="Providers" data-testid="store-sheet-providers">
      <h4 className="store-sheet-sec-title">Providers</h4>
      <div className="store-sheet-provider-row">
        <div className="store-sheet-provider-state">
          <StatusInline
            status={needsSetup ? "needs_setup" : "running"}
            label={needsSetup ? t("needs setup") : t("signed in")}
          />
          {hasAccounts && accounts[0]?.identity && (
            <span className="store-meta-text">{accounts[0].identity}</span>
          )}
        </div>
        {needsSetup && (
          <button
            type="button"
            className="store-btn-sec is-sheet"
            disabled={signingIn}
            onClick={handleSignIn}
          >
            Sign in
          </button>
        )}
      </div>
    </section>
  );
}

export function StorePluginsTab({
  entries,
  filter,
  query,
  onClearSearch,
  selectedId,
  onSelectId,
  selectedEntry,
  snapshotError,
  onRetrySnapshot,
  config,
  settings,
  busy,
  pluginActivities,
  pluginActivityDisplayMap,
  onPluginAction,
  onHostGrant,
  onSaveSetting,
  onUpdateFullConfig,
  onPluginGone,
  channels,
  selectedChannel,
  onSelectChannel,
  channelPluginCounts,
  onRemoveChannel,
  addChannelOpen,
  onAddChannelOpenChange,
  onAddChannel,
  appsData,
  onExportPlugin,
  exportingPluginId,
}: {
  entries: readonly CatalogEntry[];
  filter: CatalogFilter;
  query: string;
  onClearSearch: () => void;
  selectedId: string | null;
  onSelectId: (id: string | null) => void;
  selectedEntry: CatalogEntry | null;
  snapshotError: unknown;
  onRetrySnapshot: () => void;
  config: AppConfigShape | null;
  settings: Record<string, unknown> | null;
  busy: string | null;
  pluginActivities: Map<string, PluginActivity>;
  pluginActivityDisplayMap: PluginActivityDisplayMap;
  onPluginAction: (kind: ActionKind, entry: CatalogEntry, options?: ActionOptions) => void;
  onHostGrant: (pluginId: string, host: string, allow: boolean) => void;
  onSaveSetting: (pluginId: string, values: Record<string, unknown>) => Promise<void>;
  onUpdateFullConfig: (next: AppConfig) => void | Promise<void>;
  onPluginGone: () => void;
  channels: readonly ChannelRecord[];
  selectedChannel: string | null;
  onSelectChannel: (name: string | null) => void;
  channelPluginCounts: ReadonlyMap<string, number>;
  onRemoveChannel: (channel: string, installedCount: number) => void;
  addChannelOpen: boolean;
  onAddChannelOpenChange: (open: boolean) => void;
  onAddChannel: (input: { name: string; url: string }) => Promise<boolean>;
  appsData?: StoreAppsData;
  onExportPlugin?: (entry: CatalogEntry) => void;
  exportingPluginId?: string | null;
}) {
  const updatePanel = useOptionalUpdatePanel();
  const descriptors = useAgentDescriptors();
  const mux = useOptionalMuxSnapshot();
  const muxActions = useOptionalMuxActions();
  const [openingBundledApp, setOpeningBundledApp] = useState(false);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [systemExpanded, setSystemExpanded] = useState(false);
  const [sheetTab, setSheetTab] = useState<DetailSheetTab>("overview");
  const [glanceOpenId, setGlanceOpenId] = useState<string | null>(null);
  const glanceAnchorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setConfirmRemoveId(null);
    setSheetTab("overview");
    setGlanceOpenId(null);
  }, [selectedId]);

  const descriptorById = useMemo(
    () => new Map(descriptors.map((desc) => [desc.id, desc])),
    [descriptors],
  );

  const hasUpdate = (entry: CatalogEntry) =>
    updatePanel ? updatePanel.pluginHasUpdate(entry.id) : entry.updateAvailable;

  const pluginNeedsSetup = (entry: CatalogEntry): boolean => {
    if (!entry.installed) return false;
    const desc = descriptorById.get(entry.id);
    return desc?.availability === "unavailable";
  };

  const isAllUnfiltered = filter === "all" && !query.trim();
  const partition = useMemo(
    () =>
      isAllUnfiltered
        ? partitionPluginsForAll(entries, {
            hasUpdate,
            needsSetup: pluginNeedsSetup,
          })
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [entries, isAllUnfiltered, descriptorById, updatePanel],
  );

  const flatGroups = useMemo(
    () => (isAllUnfiltered ? [] : groupPluginsByCapability(entries)),
    [entries, isAllUnfiltered],
  );

  const visibleChannels = useMemo(() => filterChannels(channels, query), [channels, query]);
  const selectedChannelRecord = useMemo(
    () => (selectedChannel ? channels.find((item) => item.name === selectedChannel) ?? null : null),
    [channels, selectedChannel],
  );

  const cardActionFor = (entry: CatalogEntry): CardAction | null => {
    const updatable = hasUpdate(entry);
    const anyBusy = busy?.endsWith(`:${entry.id}`) ?? false;
    if (!entry.installed) {
      const action = primaryAction(entry);
      return {
        label: t("Install"),
        disabled: action.disabled || anyBusy,
        title: action.reason,
        testId: "store-plugin-card-install",
        pluginId: entry.id,
        onClick: () => onPluginAction("install", entry),
      };
    }
    if (updatable) {
      const action = primaryAction({ ...entry, updateAvailable: true });
      return {
        label: t("Update"),
        disabled: action.disabled || anyBusy,
        title: action.reason,
        testId: "store-plugin-card-update",
        pluginId: entry.id,
        onClick: () => onPluginAction("update", entry),
      };
    }
    return null;
  };

  const renderPluginCard = (entry: CatalogEntry, extraAttrs?: Record<string, string | undefined>) => {
    const updatable = hasUpdate(entry);
    const activity = pluginActivities.get(entry.id);
    const display = resolvePluginActivityDisplay(entry.id, pluginActivityDisplayMap);
    const st = pluginCardStatus(entry, pluginNeedsSetup(entry), activity);
    return (
      <HubCard
        key={entry.id}
        title={entry.displayName}
        description={pluginDescription(entry)}
        icon={<PluginIcon plugin={iconOf(entry)} size={22} />}
        iconAccent={pluginBrandAccent(entry)}
        status={st.status}
        statusLabel={st.label}
        statusTitle={activity?.status === "running" ? `${display.displayName}: ${activity.label}` : st.title}
        statusTestId={st.testId}
        selected={selectedId === entry.id}
        onSelect={() => onSelectId(selectedId === entry.id ? null : entry.id)}
        dataAttributes={{
          "data-testid": "extensions-plugin-row",
          "data-plugin-id": entry.id,
          "data-plugin-installed": entry.installed ? "true" : "false",
          "data-plugin-update-available": updatable ? "true" : "false",
          "data-plugin-version": entry.version ?? "",
          "data-plugin-channel": entry.channel ?? "",
          "data-channel-name": entry.channel ?? undefined,
          "data-plugin-verified": entry.verified ? "true" : "false",
          "data-plugin-load-error": entry.loadError ? "true" : "false",
          ...extraAttrs,
        }}
        meta={<PluginMeta entry={entry} updateAvailable={updatable} />}
        action={cardActionFor(entry)}
      />
    );
  };

  const renderChannelsBody = () => (
    <div data-testid="extensions-channel-list">
      {visibleChannels.length === 0 ? (
        query.trim() ? (
          <div className="store-empty-search" data-testid="store-empty-search">
            <span>{t('No channels match "{query}".', { query: query.trim() })}</span>
            <button type="button" className="store-btn-sec" onClick={onClearSearch}>
              Clear search
            </button>
          </div>
        ) : (
          <p className="store-empty-copy" data-testid="extensions-channel-list-empty">
            No channels registered yet.
          </p>
        )
      ) : (
        <div className="store-card-grid">
          {visibleChannels.map((channel) => {
            const count = channelPluginCounts.get(channel.name) ?? 0;
            const official = channel.system === true || PROTECTED_CHANNELS.has(channel.name);
            return (
              <HubCard
                key={channel.name}
                title={channel.name}
                description={official ? t("Official channel") : t("Custom channel")}
                icon={official ? <ShieldCheck size={22} aria-hidden="true" /> : <FolderGit2 size={22} aria-hidden="true" />}
                iconAccent={official ? "#60a5fa" : null}
                status={null}
                selected={selectedChannel === channel.name}
                onSelect={() => onSelectChannel(selectedChannel === channel.name ? null : channel.name)}
                dataAttributes={{
                  "data-testid": "extensions-channel-row",
                  "data-channel-name": channel.name,
                }}
                meta={
                  <span className="store-meta-text">
                    {`${tp("{count} plugin", "{count} plugins", count, { count })} · ${channel.kind}`}
                  </span>
                }
                action={null}
              />
            );
          })}
        </div>
      )}

      <div className="store-channels-footer">
        <ChannelAddForm
          testIdPrefix="extensions-channel"
          nameRequired
          busy={busy !== null}
          open={addChannelOpen}
          onOpenChange={onAddChannelOpenChange}
          onAdd={onAddChannel}
        />
      </div>

      <HubDetailSheet
        open={selectedChannelRecord !== null}
        title={selectedChannelRecord?.name ?? ""}
        icon={
          selectedChannelRecord?.system
            ? <ShieldCheck size={28} aria-hidden="true" />
            : <FolderGit2 size={28} aria-hidden="true" />
        }
        iconAccent={selectedChannelRecord?.system ? "#60a5fa" : null}
        subtitle={
          selectedChannelRecord ? (
            <span>{selectedChannelRecord.system ? t("Official channel") : t("Custom channel")}</span>
          ) : null
        }
        onClose={() => onSelectChannel(null)}
        testId="extensions-channel-detail"
        footerDangerAction={
          selectedChannelRecord && !PROTECTED_CHANNELS.has(selectedChannelRecord.name)
            ? {
                label: t("Remove channel"),
                danger: true,
                disabled: busy !== null,
                testId: "extensions-channel-remove",
                onClick: () => {
                  const installedInChannel = entries.filter(
                    (entry) => entry.channel === selectedChannelRecord.name && entry.installed,
                  ).length;
                  onRemoveChannel(selectedChannelRecord.name, installedInChannel);
                },
              }
            : null
        }
      >
        {selectedChannelRecord && (
          <section className="store-sheet-sec" aria-label="Channel details">
            <h4 className="store-sheet-sec-title">Details</h4>
            <dl className="store-flat-dl" data-testid="extensions-channel-attributes">
              <ChannelAttrRow label={t("URL")} value={selectedChannelRecord.url} />
              <ChannelAttrRow label={t("Type")} value={selectedChannelRecord.kind} />
              <ChannelAttrRow label={t("Trust")} value={selectedChannelRecord.system ? t("verified") : t("unverified")} />
              <ChannelAttrRow label={t("Plugins")} value={String(channelPluginCounts.get(selectedChannelRecord.name) ?? 0)} />
              <ChannelAttrRow label={t("Source")} value={selectedChannelRecord.system ? t("official") : t("custom")} />
              <ChannelAttrRow label={t("Cache path")} value={selectedChannelRecord.path ?? null} />
            </dl>
          </section>
        )}
      </HubDetailSheet>
    </div>
  );

  if (filter === "channels") {
    return renderChannelsBody();
  }

  const selectedUpdatable = selectedEntry ? hasUpdate(selectedEntry) : false;
  const selectedNeedsSetup = selectedEntry ? pluginNeedsSetup(selectedEntry) : false;
  const selectedStatus = selectedEntry
    ? pluginCardStatus(selectedEntry, selectedNeedsSetup, pluginActivities.get(selectedEntry.id))
    : { status: null };
  const selectedSheetStatus = selectedUpdatable
    ? { status: "needs_setup" as CardStatusKind, label: t("update available") }
    : selectedStatus;
  const selectedBusy = selectedEntry ? busy?.endsWith(`:${selectedEntry.id}`) ?? false : false;
  const selectedDescriptor = selectedEntry ? descriptorById.get(selectedEntry.id) ?? null : null;

  const selectedPrimaryAction = ((): SheetAction | null => {
    if (!selectedEntry) return null;
    if (!selectedEntry.installed) {
      const action = primaryAction(selectedEntry);
      return {
        label: t("Install"),
        disabled: action.disabled || selectedBusy,
        title: action.reason,
        testId: "extensions-plugin-install",
        pluginId: selectedEntry.id,
        onClick: () => onPluginAction("install", selectedEntry),
      };
    }
    if (selectedUpdatable) {
      const action = primaryAction({ ...selectedEntry, updateAvailable: true });
      return {
        label: t("Update"),
        disabled: action.disabled || selectedBusy,
        title: action.reason,
        testId: "extensions-plugin-update",
        pluginId: selectedEntry.id,
        onClick: () => onPluginAction("update", selectedEntry),
      };
    }
    if (selectedEntry.capabilities?.chat_backend && !selectedEntry.pendingReload) {
      return {
        label: t("Open", undefined, "action"),
        testId: "extensions-open-chat",
        pluginId: selectedEntry.id,
        onClick: () => {
          void invoke("open_chat_backend_tab", { pluginId: selectedEntry.id }).catch(() => undefined);
        },
      };
    }
    if (selectedEntry.capabilities?.view && !selectedEntry.pendingReload) {
      return {
        label: t("Open", undefined, "action"),
        testId: "store-plugin-open-interface",
        pluginId: selectedEntry.id,
        onClick: () => {
          window.dispatchEvent(
            new CustomEvent("codeterm:open-panel", {
              detail: { panel: `view:${selectedEntry.id}` },
            }),
          );
        },
      };
    }
    if (selectedEntry.capabilities?.glance_view && !selectedEntry.pendingReload) {
      return {
        label: t("Open", undefined, "action"),
        testId: "store-plugin-open-glance",
        pluginId: selectedEntry.id,
        onClick: () => {
          setGlanceOpenId((cur) => (cur === selectedEntry.id ? null : selectedEntry.id));
        },
      };
    }
    const bundledSaved = appsData?.response.saved.find(
      (app) => app.bundled_by_plugin === selectedEntry.id,
    );
    const bundledActive = appsData?.response.active.find(
      (app) => app.bundled_by_plugin === selectedEntry.id || (bundledSaved && app.slug === bundledSaved.slug),
    );
    if ((bundledSaved || bundledActive) && !selectedEntry.pendingReload) {
      return {
        label: t("Open", undefined, "action"),
        testId: "store-plugin-open-app",
        pluginId: selectedEntry.id,
        disabled: openingBundledApp,
        onClick: () => {
          setOpeningBundledApp(true);
          void openBundledPluginApp({
            bundledSaved,
            bundledActive,
            allActiveApps: appsData?.response.active ?? [],
            mux,
            selectTabByTab: muxActions?.selectTabByTab,
            setActiveWorkspace: muxActions?.setActiveWorkspace,
            refreshApps: appsData?.refresh,
          })
            .catch(() => undefined)
            .finally(() => setOpeningBundledApp(false));
        },
      };
    }
    return null;
  })();

  const selectedCapabilities: SheetRowItem[] = selectedEntry
    ? capabilityKeys(selectedEntry.capabilities).map((key) => ({
        key,
        label: pluginCapabilityLabel(key),
        icon: capabilityRowIcon(key),
      }))
    : [];

  const sensitiveKeys = new Set((selectedEntry?.sensitivePermissions ?? []).map((p) => p.key));
  const selectedAccessRows: SheetRowItem[] = selectedEntry
    ? (selectedEntry.grantedPermissions ?? [])
        .filter((key) => !sensitiveKeys.has(key))
        .map((key) => ({
          key,
          label: capabilityLabel(key),
          icon: accessRowIcon(key),
        }))
    : [];

  const supportsPresets = selectedDescriptor?.behavior_config?.model === "presets_and_system_prompt";
  const hasSettingsTab = Boolean(
    selectedEntry?.installed &&
      ((selectedEntry.settingsSchema?.length ?? 0) > 0 ||
        (selectedEntry.capabilities?.agent_provider && config) ||
        (selectedEntry.capabilities?.secret_backend && config) ||
        (supportsPresets && !selectedEntry.pendingReload) ||
        (selectedEntry.capabilities?.chat_preprocessor && !selectedEntry.pendingReload) ||
        (!selectedEntry.pendingReload && Boolean(selectedEntry.configHelp))),
  );

  const networkConfig = selectedEntry ? settings ?? config?.plugins?.[selectedEntry.id] : undefined;
  const networkBaseUrl = networkConfig?.baseUrl ?? networkConfig?.serverUrl;

  const renderSettingsTab = () => {
    if (!selectedEntry || !hasSettingsTab) return null;
    const aiHeaderAction = <ConfigureWithAiButton entry={selectedEntry} />;

    if (selectedEntry.capabilities?.agent_provider && config) {
      return (
        <div className="store-sheet-settings-flat">
          {selectedEntry.configHelp && (
            <div className="store-inspector-group-head is-first">
              <h4 className="store-inspector-group-title">Agent settings</h4>
              {aiHeaderAction}
            </div>
          )}
          <AgentProviderScreen
            providerId={selectedEntry.id}
            fullConfig={config as unknown as AppConfig}
            onUpdateFullConfig={(next) => void onUpdateFullConfig(next)}
            onProviderGone={onPluginGone}
          />
        </div>
      );
    }

    if (selectedEntry.capabilities?.secret_backend && config) {
      return (
        <div className="store-sheet-settings-flat">
          <div className="store-inspector-group-head is-first">
            <h4 className="store-inspector-group-title">Secret store</h4>
            {aiHeaderAction}
          </div>
          <SecretBackendDetail
            embedded
            entry={selectedEntry}
            config={config}
            onAction={onPluginAction}
            actionBusy={busy}
            activity={pluginActivities.get(selectedEntry.id)}
            activityDisplayMap={pluginActivityDisplayMap}
          />
        </div>
      );
    }

    const schema = selectedEntry.settingsSchema ?? [];
    return (
      <div className="store-sheet-settings-flat">
        {schema.length > 0 && settings ? (
          <StoreSettingsInspector
            entry={selectedEntry}
            schema={schema}
            values={settings}
            onSave={onSaveSetting}
            headerAction={aiHeaderAction}
          />
        ) : selectedEntry.configHelp ? (
          <div className="store-inspector-group-head is-first">
            <h4 className="store-inspector-group-title">Configuration</h4>
            {aiHeaderAction}
          </div>
        ) : null}

        {!selectedEntry.pendingReload && supportsPresets && (
          <PresetManager pluginId={selectedEntry.id} models={selectedDescriptor?.available_models ?? []} />
        )}

        {!selectedEntry.pendingReload && selectedEntry.capabilities?.chat_preprocessor && (
          <ChatPreprocessorPresetManager pluginId={selectedEntry.id} />
        )}
      </div>
    );
  };

  let hasRenderedSection = false;
  const nextSectionHeadClass = () => {
    const cls = hasRenderedSection ? "store-sec-head" : "store-sec-head is-first";
    hasRenderedSection = true;
    return cls;
  };

  const hasAnyContent = isAllUnfiltered
    ? Boolean(
        partition &&
          (partition.needsAttention.length > 0 ||
            partition.featured.length > 0 ||
            partition.agents.length > 0 ||
            partition.capabilityGroups.length > 0 ||
            partition.system.length > 0),
      )
    : flatGroups.length > 0;

  return (
    <div data-testid="extensions-list">
      {!hasAnyContent ? (
        query.trim() ? (
          <div className="store-empty-search" data-testid="store-empty-search">
            <span>{t('No plugins match "{query}".', { query: query.trim() })}</span>
            <button type="button" className="store-btn-sec" onClick={onClearSearch}>
              Clear search
            </button>
          </div>
        ) : (
          <p className="store-empty-copy" data-testid="extensions-list-empty">
            No plugins in this view.
          </p>
        )
      ) : isAllUnfiltered && partition ? (
        <>
          {partition.needsAttention.length > 0 && (
            <section data-testid="store-attention-section">
              <div className={nextSectionHeadClass()}>
                <h3 className="store-sec-title">
                  <span>Needs attention</span>
                  <span className="store-sec-count">· {partition.needsAttention.length}</span>
                </h3>
              </div>
              <div className="store-card-grid">
                {partition.needsAttention.map((entry) =>
                  renderPluginCard(entry, { "data-attention": "true" }),
                )}
              </div>
            </section>
          )}

          {partition.featured.length > 0 && (
            <section data-testid="store-featured-section">
              <div className={nextSectionHeadClass()}>
                <h3 className="store-sec-title">Featured</h3>
              </div>
              <div className="store-featured-grid">
                {partition.featured.map((entry) => (
                  <HubFeaturedCard
                    key={entry.id}
                    title={entry.displayName}
                    description={pluginDescription(entry)}
                    adds={pluginAddsSummary(entry)}
                    icon={<PluginIcon plugin={iconOf(entry)} size={28} />}
                    iconAccent={pluginBrandAccent(entry)}
                    selected={selectedId === entry.id}
                    onSelect={() => onSelectId(selectedId === entry.id ? null : entry.id)}
                    dataAttributes={{
                      "data-testid": "extensions-plugin-row",
                      "data-plugin-id": entry.id,
                      "data-plugin-installed": "false",
                      "data-plugin-update-available": "false",
                      "data-channel-name": entry.channel ?? undefined,
                      "data-featured": "true",
                    }}
                    meta={<PluginMeta entry={entry} updateAvailable={false} />}
                    action={cardActionFor(entry)}
                  />
                ))}
              </div>
            </section>
          )}

          {partition.agents.length > 0 && (
            <section data-testid="store-agents-section">
              <div className={nextSectionHeadClass()}>
                <h3 className="store-sec-title">Agents</h3>
              </div>
              <div className="store-agent-strip" role="list" aria-label="Agent harnesses">
                {partition.agents.map((entry) => (
                  <HubAgentTile
                    key={entry.id}
                    title={entry.displayName}
                    icon={<PluginIcon plugin={iconOf(entry)} size={28} />}
                    iconAccent={pluginBrandAccent(entry)}
                    needsSetup={pluginNeedsSetup(entry)}
                    selected={selectedId === entry.id}
                    onSelect={() => onSelectId(selectedId === entry.id ? null : entry.id)}
                    dataAttributes={{
                      "data-testid": "extensions-plugin-row",
                      "data-plugin-id": entry.id,
                      "data-plugin-installed": entry.installed ? "true" : "false",
                      "data-channel-name": entry.channel ?? undefined,
                      "data-agent-tile": "true",
                    }}
                  />
                ))}
              </div>
            </section>
          )}

          {partition.capabilityGroups.map((group) => (
            <section key={group.key} data-testid="extensions-section" data-extension-section={group.key}>
              <div className={nextSectionHeadClass()}>
                <h3 className="store-sec-title">
                  <span>{group.label}</span>
                  <span className="store-sec-count">· {group.entries.length}</span>
                </h3>
              </div>
              <div className="store-card-grid">
                {group.entries.map((entry) => renderPluginCard(entry))}
              </div>
            </section>
          ))}

          {partition.system.length > 0 && (
            <section className="store-system-section" data-testid="store-system-section">
              <div className={nextSectionHeadClass()}>
                <button
                  type="button"
                  className="store-sec-collapse-btn"
                  aria-expanded={systemExpanded}
                  data-testid="store-system-toggle"
                  onClick={() => setSystemExpanded((open) => !open)}
                >
                  <span className="store-sec-title">
                    <span>System</span>
                    <span className="store-sec-count">· {partition.system.length}</span>
                  </span>
                  <ChevronRight
                    size={15}
                    aria-hidden="true"
                    className={`store-sec-chevron${systemExpanded ? " is-open" : ""}`}
                  />
                </button>
              </div>
              {systemExpanded && (
                <div className="store-system-list" data-testid="store-system-list">
                  {partition.system.map((entry) => (
                    <HubSystemRow
                      key={entry.id}
                      title={entry.displayName}
                      summary={pluginDescription(entry)}
                      version={pluginVersionText(entry, hasUpdate(entry))}
                      icon={<PluginIcon plugin={iconOf(entry)} size={15} />}
                      iconAccent={pluginBrandAccent(entry)}
                      selected={selectedId === entry.id}
                      onSelect={() => onSelectId(selectedId === entry.id ? null : entry.id)}
                      dataAttributes={{
                        "data-testid": "extensions-plugin-row",
                        "data-plugin-id": entry.id,
                        "data-plugin-installed": entry.installed ? "true" : "false",
                        "data-channel-name": entry.channel ?? undefined,
                        "data-system-row": "true",
                      }}
                    />
                  ))}
                </div>
              )}
            </section>
          )}
        </>
      ) : (
        flatGroups.map((group) => (
          <section key={group.key} data-testid="extensions-section" data-extension-section={group.key}>
            <div className={nextSectionHeadClass()}>
              <h3 className="store-sec-title">
                <span>{group.label}</span>
                <span className="store-sec-count">· {group.entries.length}</span>
              </h3>
            </div>
            <div className="store-card-grid">
              {group.entries.map((entry) => renderPluginCard(entry))}
            </div>
          </section>
        ))
      )}

      <HubDetailSheet
        open={Boolean(selectedEntry || selectedId)}
        title={selectedEntry ? selectedEntry.displayName : selectedId ?? ""}
        titleTestId={selectedEntry ? "extensions-plugin-name" : undefined}
        icon={selectedEntry ? <PluginIcon plugin={iconOf(selectedEntry)} size={28} /> : undefined}
        iconAccent={selectedEntry ? pluginBrandAccent(selectedEntry) : null}
        subtitle={
          selectedEntry ? (
            <span className="store-meta-line">
              <PluginMeta entry={selectedEntry} updateAvailable={selectedUpdatable} />
            </span>
          ) : selectedId ? (
            <span>Unavailable</span>
          ) : null
        }
        status={selectedEntry ? selectedSheetStatus.status : null}
        statusLabel={selectedEntry ? selectedSheetStatus.label : undefined}
        onClose={() => onSelectId(null)}
        testId={selectedEntry ? "extensions-plugin-detail" : "extensions-detail-error"}
        dataAttributes={selectedEntry ? { "data-plugin-id": selectedEntry.id } : undefined}
        primaryAction={selectedEntry ? selectedPrimaryAction : null}
        overflowActions={
          selectedEntry?.installed && !selectedEntry.dev && onExportPlugin
            ? [{
                label: exportingPluginId === selectedEntry.id ? t("Exporting…") : t("Export .dompl"),
                testId: "store-sheet-plugin-export",
                disabled: selectedBusy || exportingPluginId !== null,
                onClick: () => onExportPlugin(selectedEntry),
              }]
            : undefined
        }
        activeTab={selectedEntry ? sheetTab : undefined}
        onActiveTabChange={selectedEntry ? setSheetTab : undefined}
        description={selectedEntry ? pluginOverviewDescription(selectedEntry) : null}
        descriptionTestId={selectedEntry ? "extensions-description" : undefined}
        capabilities={selectedEntry ? selectedCapabilities : []}
        accessRows={selectedEntry ? selectedAccessRows : []}
        accessExtra={
          selectedEntry ? (
            <>
              {selectedEntry.installed && (
                <PluginPermissions
                  flat
                  pluginId={selectedEntry.id}
                  permissions={selectedEntry.sensitivePermissions}
                />
              )}
              {selectedEntry.installed && selectedEntry.networkRequested && (
                <li className="store-sheet-network-item">
                  <PluginNetworkAccess
                    flat
                    entry={selectedEntry}
                    baseUrl={typeof networkBaseUrl === "string" ? networkBaseUrl : ""}
                    busy={busy === `settings:${selectedEntry.id}`}
                    onChange={(host, allow) => onHostGrant(selectedEntry.id, host, allow)}
                  />
                </li>
              )}
            </>
          ) : undefined
        }
        usedBy={[]}
        overviewExtra={
          selectedEntry ? (
            <>
              {selectedEntry.pendingReload && (
                <section className="store-sheet-sec">
                  <div role="status" data-testid="extensions-reload-required" className="store-sheet-warn-text">
                    Reload Domios to activate this plugin.
                  </div>
                </section>
              )}
              {selectedEntry.loadError && !selectedEntry.loadError.keptPrevious && (
                <section className="store-sheet-sec" data-testid="extensions-plugin-load-error">
                  <InlineErrorNotice
                    error={{
                      code: "plugin_load_failed",
                      raw: `${selectedEntry.loadError.message}\n${selectedEntry.loadError.path}`,
                    }}
                  />
                </section>
              )}
              {selectedEntry.fallback && (
                <section className="store-sheet-sec">
                  <div role="status" data-testid="extensions-plugin-fallback" className="store-sheet-warn-text">
                    {t("Running the bundled version {runningVersion}. This Domios version cannot load the installed {installedVersion}: {reason}", {
                      runningVersion: selectedEntry.fallback.running_version,
                      installedVersion: selectedEntry.fallback.installed_version ?? t("copy"),
                      reason: selectedEntry.fallback.reason,
                    })}
                  </div>
                </section>
              )}
              {selectedEntry.installed && selectedEntry.capabilities?.agent_provider && selectedDescriptor && (
                <ProviderOverviewStatus
                  descriptor={selectedDescriptor}
                  onOpenSettings={() => setSheetTab("settings")}
                />
              )}
              {(selectedEntry.readmeMarkdown || selectedEntry.homepage) && (
                <section className="store-sheet-sec">
                  {selectedEntry.homepage ? (
                    <a
                      data-testid="extensions-homepage-link"
                      href={selectedEntry.homepage}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="store-sheet-link"
                    >
                      Learn more
                    </a>
                  ) : (
                    <button
                      type="button"
                      data-testid="extensions-learn-more-link"
                      className="store-sheet-link-btn"
                      onClick={() => {
                        window.dispatchEvent(
                          new CustomEvent("codeterm:open-panel", { detail: { panel: "settings:guide" } }),
                        );
                      }}
                    >
                      Learn more
                    </button>
                  )}
                </section>
              )}
              {confirmRemoveId === selectedEntry.id && (
                <PluginUninstallConfirm
                  entry={selectedEntry}
                  disabled={selectedBusy}
                  onCancel={() => setConfirmRemoveId(null)}
                  onConfirm={(removeData) => {
                    setConfirmRemoveId(null);
                    onPluginAction("remove", selectedEntry, { removeData });
                  }}
                />
              )}
            </>
          ) : undefined
        }
        settingsTab={selectedEntry && hasSettingsTab ? renderSettingsTab() : undefined}
        versionSummary={
          selectedEntry
            ? [
                pluginVersionText(selectedEntry, selectedUpdatable) || t("Unversioned"),
                selectedEntry.dev
                  ? t("Workspace source")
                  : selectedEntry.channel
                    ? t("Channel: {channel}", { channel: selectedEntry.channel })
                    : null,
                selectedEntry.system ? t("Core Domios plugin") : null,
              ]
                .filter(Boolean)
                .join(" · ")
            : null
        }
        footerDangerAction={
          selectedEntry && canUninstall(selectedEntry) && confirmRemoveId !== selectedEntry.id
            ? {
                label: t("Uninstall"),
                danger: true,
                disabled: selectedBusy,
                testId: "extensions-plugin-uninstall",
                pluginId: selectedEntry.id,
                onClick: () => setConfirmRemoveId(selectedEntry.id),
              }
            : null
        }
      >
        {!selectedEntry && selectedId ? (
          <div className="store-sheet-sec">
            <InlineErrorNotice
              error={snapshotError ?? new Error(t("Plugin details for {id} are unavailable.", { id: selectedId }))}
              operation={t("loading plugin details")}
              role="alert"
              actions={[{ label: t("Retry"), onClick: onRetrySnapshot }]}
            />
          </div>
        ) : null}
      </HubDetailSheet>
      <div ref={glanceAnchorRef} className="store-glance-anchor" aria-hidden="true" />
      {selectedEntry && glanceOpenId === selectedEntry.id && (
        <GlancePopover
          pluginId={selectedEntry.id}
          displayName={selectedEntry.displayName}
          anchor={glanceAnchorRef}
          onClose={() => setGlanceOpenId(null)}
          onOpenSettings={() => {
            setGlanceOpenId(null);
            setSheetTab("settings");
          }}
        />
      )}
    </div>
  );
}

function PluginUninstallConfirm({
  entry,
  disabled,
  onCancel,
  onConfirm,
}: {
  entry: CatalogEntry;
  disabled: boolean;
  onCancel: () => void;
  onConfirm: (removeData: boolean) => void;
}) {
  const [removeData, setRemoveData] = useState(true);
  const titleId = useId();
  return (
    <section
      role="alertdialog"
      aria-labelledby={titleId}
      data-testid="extensions-uninstall-confirm"
      data-plugin-id={entry.id}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onCancel();
        }
      }}
      className="store-sheet-sec store-sheet-confirm"
    >
      <div id={titleId} className="store-sheet-sec-title">
        {t("Uninstall {name}?", { name: entry.displayName })}
      </div>
      <label className="store-meta-line" style={{ color: "var(--ct-fg)", cursor: "pointer" }}>
        <input
          type="checkbox"
          data-testid="extensions-uninstall-remove-data"
          checked={removeData}
          onChange={(event) => setRemoveData(event.currentTarget.checked)}
        />
        <span>Also remove downloaded data</span>
      </label>
      <div className="store-sheet-actions">
        <button
          type="button"
          className="store-btn-sec is-sheet is-danger"
          data-testid="extensions-uninstall-confirm-submit"
          disabled={disabled}
          onClick={() => onConfirm(removeData)}
        >
          Uninstall
        </button>
        <button
          type="button"
          className="store-btn-sec is-sheet"
          data-testid="extensions-uninstall-confirm-cancel"
          disabled={disabled}
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>
    </section>
  );
}

function ChannelAttrRow({
  label,
  value,
}: {
  label: string;
  value: string | number | null | undefined;
}) {
  if (value === null || value === undefined || value === "") return null;
  return (
    <div className="store-flat-dl-row">
      <dt className="store-flat-dl-label">{label}</dt>
      <dd className="store-flat-dl-value" title={String(value)}>
        {value}
      </dd>
    </div>
  );
}

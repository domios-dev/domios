import { useEffect, useId, useMemo, useRef, useState } from "react";
import { BadgeCheck, FolderGit2, ShieldCheck, Trash2 } from "lucide-react";
import { invoke } from "../../lib/bridge";
import type { AppConfig, PluginActivity } from "../../lib/types";
import { resolvePluginActivityDisplay, type PluginActivityDisplayMap } from "../../lib/usePluginActivity";
import { useOptionalUpdatePanel } from "../../hooks/useUpdatePanel";
import { ChannelAddForm } from "../Channels/ChannelParts";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { capabilityLabel, pluginCapabilityLabel } from "./CapabilityChip";
import { ConfigureWithAiButton } from "./ConfigureWithAiButton";
import { HubCard, HubFeaturedCard, type CardAction } from "./HubCard";
import { HubDetailSheet, type SheetAction } from "./HubDetailSheet";
import {
  canUninstall,
  capabilityKeys,
  primaryAction,
  type CatalogEntry,
  type CatalogFilter,
} from "./pluginCatalog";
import { PluginDetailPanel, type ActionKind, type ActionOptions } from "./PluginDetailPanel";
import { PluginIcon } from "./PluginIcon";
import { iconOf, type AppConfigShape } from "./shared";
import {
  filterChannels,
  groupPlugins,
  isOfficialPlugin,
  pluginAddsSummary,
  pluginDescription,
  pluginPublisherName,
  pluginVersionText,
  PROTECTED_CHANNELS,
  selectFeaturedPlugins,
  type CardStatusKind,
} from "./storeModel";
import type { ChannelRecord } from "./types";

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
      <span className="store-meta-text">by {publisher}</span>
      {official && (
        <span className="store-verified-icon" title="Official Domios plugin" aria-label="Official Domios plugin">
          <BadgeCheck size={12} strokeWidth={2.2} aria-hidden="true" />
        </span>
      )}
      {version && <span className="store-meta-text">· {version}</span>}
    </>
  );
}

function pluginCardStatus(
  entry: CatalogEntry,
  activity?: PluginActivity,
): { status: CardStatusKind | null; label?: string; title?: string; testId?: string } {
  const loadFailure = entry.loadError && !entry.loadError.keptPrevious ? entry.loadError : null;
  if (activity?.status === "running") {
    return {
      status: "running",
      label: "running",
      title: activity.label,
      testId: "extensions-plugin-activity",
    };
  }
  if (loadFailure) {
    return {
      status: "error",
      label: "failed",
      title: `${entry.displayName} failed to load; select for details`,
    };
  }
  if (entry.installed) {
    return { status: "installed", label: "installed" };
  }
  return { status: null };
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
}) {
  const updatePanel = useOptionalUpdatePanel();
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [configHighlighted, setConfigHighlighted] = useState(false);
  const configSectionRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setConfirmRemoveId(null);
    setConfigHighlighted(false);
  }, [selectedId]);

  const showFeatured = filter === "all" && !query.trim();
  const featured = useMemo(
    () => (showFeatured ? selectFeaturedPlugins(entries, 3) : []),
    [entries, showFeatured],
  );
  const featuredIds = useMemo(() => new Set(featured.map((entry) => entry.id)), [featured]);
  const groups = useMemo(
    () => groupPlugins(entries, showFeatured && featured.length > 0 ? featuredIds : undefined),
    [entries, featured.length, featuredIds, showFeatured],
  );
  const visibleChannels = useMemo(() => filterChannels(channels, query), [channels, query]);
  const selectedChannelRecord = useMemo(
    () => (selectedChannel ? channels.find((item) => item.name === selectedChannel) ?? null : null),
    [channels, selectedChannel],
  );

  const hasUpdate = (entry: CatalogEntry) =>
    updatePanel ? updatePanel.pluginHasUpdate(entry.id) : entry.updateAvailable;

  const cardActionFor = (entry: CatalogEntry): CardAction | null => {
    const updatable = hasUpdate(entry);
    const anyBusy = busy?.endsWith(`:${entry.id}`) ?? false;
    if (!entry.installed) {
      const action = primaryAction(entry);
      return {
        label: "Install",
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
        label: "Update",
        disabled: action.disabled || anyBusy,
        title: action.reason,
        testId: "store-plugin-card-update",
        pluginId: entry.id,
        onClick: () => onPluginAction("update", entry),
      };
    }
    return null;
  };

  const scrollToConfig = () => {
    setConfigHighlighted(true);
    configSectionRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
  };

  const renderChannelsBody = () => (
    <div data-testid="extensions-channel-list">
      {visibleChannels.length === 0 ? (
        query.trim() ? (
          <div className="store-empty-search" data-testid="store-empty-search">
            <span>No channels match &quot;{query.trim()}&quot;.</span>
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
                description={official ? "Official channel" : "Custom channel"}
                icon={official ? <ShieldCheck size={19} aria-hidden="true" /> : <FolderGit2 size={19} aria-hidden="true" />}
                status={null}
                selected={selectedChannel === channel.name}
                onSelect={() => onSelectChannel(selectedChannel === channel.name ? null : channel.name)}
                dataAttributes={{
                  "data-testid": "extensions-channel-row",
                  "data-channel-name": channel.name,
                }}
                meta={
                  <span className="store-meta-text">
                    {count} {count === 1 ? "plugin" : "plugins"} · {channel.kind}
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
            ? <ShieldCheck size={24} aria-hidden="true" />
            : <FolderGit2 size={24} aria-hidden="true" />
        }
        subtitle={
          selectedChannelRecord ? (
            <span>{selectedChannelRecord.system ? "Official channel" : "Custom channel"}</span>
          ) : null
        }
        onClose={() => onSelectChannel(null)}
        testId="extensions-channel-detail"
        secondaryActions={
          selectedChannelRecord && !PROTECTED_CHANNELS.has(selectedChannelRecord.name)
            ? [
                {
                  label: "Remove channel",
                  danger: true,
                  disabled: busy !== null,
                  testId: "extensions-channel-remove",
                  onClick: () => {
                    const installedInChannel = entries.filter(
                      (entry) => entry.channel === selectedChannelRecord.name && entry.installed,
                    ).length;
                    onRemoveChannel(selectedChannelRecord.name, installedInChannel);
                  },
                },
              ]
            : []
        }
      >
        {selectedChannelRecord && (
          <section className="store-sheet-sec" aria-label="Channel details">
            <div className="store-attr-grid" data-testid="extensions-channel-attributes">
              <ChannelAttribute label="URL" value={selectedChannelRecord.url} wide />
              <ChannelAttribute label="Type" value={selectedChannelRecord.kind} />
              <ChannelAttribute label="Trust" value={selectedChannelRecord.system ? "verified" : "unverified"} />
              <ChannelAttribute label="Plugins" value={String(channelPluginCounts.get(selectedChannelRecord.name) ?? 0)} />
              <ChannelAttribute label="Source" value={selectedChannelRecord.system ? "official" : "custom"} />
              <ChannelAttribute label="Cache path" value={selectedChannelRecord.path ?? null} wide />
            </div>
          </section>
        )}
      </HubDetailSheet>
    </div>
  );

  if (filter === "channels") {
    return renderChannelsBody();
  }

  const selectedUpdatable = selectedEntry ? hasUpdate(selectedEntry) : false;
  const selectedStatus = selectedEntry
    ? pluginCardStatus(selectedEntry, pluginActivities.get(selectedEntry.id))
    : { status: null };
  const selectedBusy = selectedEntry ? busy?.endsWith(`:${selectedEntry.id}`) ?? false : false;

  const selectedPrimaryAction = ((): SheetAction | null => {
    if (!selectedEntry) return null;
    if (!selectedEntry.installed) {
      const action = primaryAction(selectedEntry);
      return {
        label: "Install",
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
        label: "Update",
        disabled: action.disabled || selectedBusy,
        title: action.reason,
        testId: "extensions-plugin-update",
        pluginId: selectedEntry.id,
        onClick: () => onPluginAction("update", selectedEntry),
      };
    }
    if (selectedEntry.capabilities?.chat_backend && !selectedEntry.pendingReload) {
      return {
        label: "Open chat",
        testId: "extensions-open-chat",
        pluginId: selectedEntry.id,
        onClick: () => {
          void invoke("open_chat_backend_tab", { pluginId: selectedEntry.id }).catch(() => undefined);
        },
      };
    }
    if (selectedEntry.capabilities?.view && !selectedEntry.pendingReload) {
      return {
        label: "Open interface",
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
    return {
      label: "Configure",
      testId: "store-plugin-configure-btn",
      pluginId: selectedEntry.id,
      onClick: scrollToConfig,
    };
  })();

  const selectedSecondaryActions: SheetAction[] = (() => {
    if (!selectedEntry || !selectedEntry.installed) return [];
    const actions: SheetAction[] = [];
    if (selectedPrimaryAction?.label !== "Configure") {
      actions.push({
        label: "Configure",
        testId: "store-plugin-configure-btn",
        pluginId: selectedEntry.id,
        onClick: scrollToConfig,
      });
    }
    if (canUninstall(selectedEntry)) {
      actions.push({
        label: "Uninstall",
        danger: true,
        disabled: selectedBusy,
        testId: "extensions-plugin-uninstall",
        pluginId: selectedEntry.id,
        onClick: () => setConfirmRemoveId(selectedEntry.id),
      });
    }
    return actions;
  })();

  const selectedCapabilities = selectedEntry
    ? capabilityKeys(selectedEntry.capabilities).map((key) => pluginCapabilityLabel(key))
    : [];
  const selectedPermissions = selectedEntry
    ? (selectedEntry.grantedPermissions ?? []).map((key) => capabilityLabel(key))
    : [];

  return (
    <div data-testid="extensions-list">
      {showFeatured && featured.length > 0 && (
        <section data-testid="store-featured-section">
          <div className="store-sec-head is-first">
            <h3 className="store-sec-title">Featured</h3>
          </div>
          <div className="store-featured-grid">
            {featured.map((entry) => (
              <HubFeaturedCard
                key={entry.id}
                title={entry.displayName}
                description={pluginDescription(entry)}
                adds={pluginAddsSummary(entry)}
                icon={<PluginIcon plugin={iconOf(entry)} size={24} />}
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

      {groups.length === 0 && featured.length === 0 ? (
        query.trim() ? (
          <div className="store-empty-search" data-testid="store-empty-search">
            <span>No plugins match &quot;{query.trim()}&quot;.</span>
            <button type="button" className="store-btn-sec" onClick={onClearSearch}>
              Clear search
            </button>
          </div>
        ) : (
          <p className="store-empty-copy" data-testid="extensions-list-empty">
            No plugins in this view.
          </p>
        )
      ) : (
        groups.map((group, idx) => (
          <section key={group.key} data-testid="extensions-section" data-extension-section={group.key}>
            <div className={`store-sec-head${(!showFeatured || featured.length === 0) && idx === 0 ? " is-first" : ""}`}>
              <h3 className="store-sec-title">{group.label}</h3>
              {group.channel && !PROTECTED_CHANNELS.has(group.channel) && (
                <button
                  type="button"
                  className="store-sec-link"
                  data-testid="extensions-channel-actions"
                  data-channel-name={group.channel}
                  onClick={() => onRemoveChannel(group.channel ?? "", group.installedCount)}
                >
                  <Trash2 size={12} aria-hidden="true" style={{ verticalAlign: -2, marginRight: 4 }} />
                  Delete channel
                </button>
              )}
            </div>
            <div className="store-card-grid">
              {group.entries.map((entry) => {
                const updatable = hasUpdate(entry);
                const activity = pluginActivities.get(entry.id);
                const display = resolvePluginActivityDisplay(entry.id, pluginActivityDisplayMap);
                const st = pluginCardStatus(entry, activity);
                return (
                  <HubCard
                    key={entry.id}
                    title={entry.displayName}
                    description={pluginDescription(entry)}
                    icon={<PluginIcon plugin={iconOf(entry)} size={19} />}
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
                    }}
                    meta={<PluginMeta entry={entry} updateAvailable={updatable} />}
                    action={cardActionFor(entry)}
                  />
                );
              })}
            </div>
          </section>
        ))
      )}

      {selectedEntry ? (
        <HubDetailSheet
          open
          title={selectedEntry.displayName}
          titleTestId="extensions-plugin-name"
          icon={<PluginIcon plugin={iconOf(selectedEntry)} size={24} />}
          subtitle={
            <span className="store-meta-line">
              <PluginMeta entry={selectedEntry} updateAvailable={selectedUpdatable} />
            </span>
          }
          status={selectedStatus.status}
          statusLabel={selectedStatus.label}
          onClose={() => onSelectId(null)}
          testId="extensions-plugin-detail"
          dataAttributes={{ "data-plugin-id": selectedEntry.id }}
          primaryAction={selectedPrimaryAction}
          secondaryActions={selectedSecondaryActions}
          extraActions={<ConfigureWithAiButton entry={selectedEntry} />}
          description={selectedEntry.description ?? selectedEntry.pitch ?? null}
          descriptionTestId="extensions-description"
          capabilities={selectedCapabilities}
          permissions={selectedPermissions}
          usedBy={[]}
          versionSummary={
            [
              pluginVersionText(selectedEntry, selectedUpdatable) || "Unversioned",
              selectedEntry.dev ? "Workspace source" : selectedEntry.channel ? `Channel: ${selectedEntry.channel}` : null,
              selectedEntry.system ? "Core Domios plugin" : null,
            ]
              .filter(Boolean)
              .join(" · ")
          }
        >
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

          {(selectedEntry.installed || selectedEntry.loadError || selectedEntry.pendingReload || !selectedEntry.compatible || selectedEntry.readmeMarkdown || selectedEntry.homepage) && (
            <div
              ref={configSectionRef}
              className="store-sheet-sec"
              data-testid="store-plugin-config-section"
              data-highlighted={configHighlighted ? "true" : undefined}
            >
              <PluginDetailPanel
                embedded
                entry={selectedEntry}
                config={config}
                settings={settings}
                busy={busy}
                activity={pluginActivities.get(selectedEntry.id)}
                activityDisplayMap={pluginActivityDisplayMap}
                onAction={onPluginAction}
                onHostGrant={onHostGrant}
                onSave={onSaveSetting}
                onUpdateFullConfig={onUpdateFullConfig}
                onGone={onPluginGone}
              />
            </div>
          )}
        </HubDetailSheet>
      ) : selectedId ? (
        <HubDetailSheet
          open
          title={selectedId}
          subtitle={<span>Unavailable</span>}
          onClose={() => onSelectId(null)}
          testId="extensions-detail-error"
        >
          <div className="store-sheet-sec">
            <InlineErrorNotice
              error={snapshotError ?? new Error(`Plugin details for ${selectedId} are unavailable.`)}
              operation="loading plugin details"
              role="alert"
              actions={[{ label: "Retry", onClick: onRetrySnapshot }]}
            />
          </div>
        </HubDetailSheet>
      ) : null}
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
    <div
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
      className="store-install-picker"
    >
      <div id={titleId} className="store-install-picker-title">
        Uninstall {entry.displayName}?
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
      <div className="store-sheet-actions" style={{ margin: 0 }}>
        <button
          type="button"
          className="store-btn-sec is-danger"
          data-testid="extensions-uninstall-confirm-submit"
          disabled={disabled}
          onClick={() => onConfirm(removeData)}
        >
          Uninstall
        </button>
        <button
          type="button"
          className="store-btn-sec"
          data-testid="extensions-uninstall-confirm-cancel"
          disabled={disabled}
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

function ChannelAttribute({
  label,
  value,
  wide = false,
}: {
  label: string;
  value: string | number | null | undefined;
  wide?: boolean;
}) {
  if (value === null || value === undefined || value === "") return null;
  return (
    <div className={`store-attr${wide ? " is-wide" : ""}`}>
      <div className="store-attr-label">{label}</div>
      <div className="store-attr-value" title={String(value)}>
        {value}
      </div>
    </div>
  );
}

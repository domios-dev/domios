import { BadgeCheck, CloudOff, Puzzle, ShieldAlert, Terminal } from "lucide-react";
import type { AppChannelCatalogStatus, AvailableChannelApp } from "../../lib/workspaceAppsTypes";
import { AppIcon } from "../Apps/appIcons";
import { HubCard } from "./HubCard";
import { HubDetailSheet } from "./HubDetailSheet";
import {
  channelAppRequiresConsentReview,
  resolveChannelCatalogNotice,
  shouldShowOfficialChannelSection,
} from "./storeChannelAppsModel";
import { appIconAccent, type AppsFilter } from "./storeModel";
import { t } from "../../i18n";

function AvailableAppMeta({ app }: { app: AvailableChannelApp }) {
  return (
    <>
      <span className="store-meta-text" data-testid="store-available-app-badge">
        Not installed
      </span>
      <span className="store-meta-text">{`· ${t("Official channel")}`}</span>
      <span className="store-verified-icon" title="Official Domios app" aria-label="Official Domios app">
        <BadgeCheck size={12} strokeWidth={2.2} aria-hidden="true" />
      </span>
      {app.version && <span className="store-meta-text store-tabular">{`· v${app.version}`}</span>}
      {app.has_backend && <span className="store-meta-text">{`· ${t("Runs backend")}`}</span>}
      {!app.has_backend && (app.sensitive_permissions?.length ?? 0) > 0 && (
        <span className="store-meta-text">{`· ${t("Requests host permissions")}`}</span>
      )}
    </>
  );
}

export function StoreChannelAppSection({
  apps,
  channelStatus,
  refreshNotice,
  filter,
  selectedSlug,
  installingSlug,
  busy,
  onSelectSlug,
  onInstall,
}: {
  apps: readonly AvailableChannelApp[];
  channelStatus: AppChannelCatalogStatus | null | undefined;
  refreshNotice?: string | null;
  filter: AppsFilter;
  selectedSlug: string | null;
  installingSlug: string | null;
  busy: boolean;
  onSelectSlug: (slug: string | null) => void;
  onInstall: (app: AvailableChannelApp, acceptConsent: boolean) => void;
}) {
  const showSection = shouldShowOfficialChannelSection(filter);
  const notice = showSection
    ? resolveChannelCatalogNotice(channelStatus, refreshNotice, apps.length > 0)
    : null;
  const selected = selectedSlug ? apps.find((app) => app.slug === selectedSlug) ?? null : null;
  const selectedRequiresConsent = selected ? channelAppRequiresConsentReview(selected) : false;
  const selectedSensitivePermissions = selected?.sensitive_permissions ?? [];

  if (!showSection || (apps.length === 0 && !notice)) {
    return null;
  }

  return (
    <>
      {notice && (
        <div
          className="store-channel-notice"
          role="status"
          data-testid="store-apps-channel-status"
          data-channel-state={notice.state}
        >
          <CloudOff size={14} strokeWidth={1.8} aria-hidden="true" />
          <span>{notice.message}</span>
        </div>
      )}

      {apps.length > 0 && (
        <section
          className="store-apps-available"
          data-testid="store-apps-available-section"
          aria-label="Official channel apps"
        >
          <h3 className="store-sheet-sec-title">Available from official channel</h3>
          <div className="store-card-grid">
            {apps.map((app) => {
              const installing = installingSlug === app.slug;
              const requiresConsent = channelAppRequiresConsentReview(app);
              return (
                <HubCard
                  key={`channel:${app.channel}:${app.slug}`}
                  title={app.title}
                  description={app.description}
                  icon={<AppIcon icon={app.icon} size={22} />}
                  iconAccent={appIconAccent(app.icon)}
                  status={app.compatible ? null : "error"}
                  statusLabel={app.compatible ? undefined : t("incompatible")}
                  selected={selectedSlug === app.slug}
                  onSelect={() => onSelectSlug(selectedSlug === app.slug ? null : app.slug)}
                  dataAttributes={{
                    "data-testid": "store-available-app-card",
                    "data-app-slug": app.slug,
                    "data-app-installed": "false",
                    "data-app-plugin-id": app.plugin_id,
                    "data-app-channel": app.channel,
                    "data-app-has-backend": app.has_backend ? "true" : "false",
                  }}
                  meta={<AvailableAppMeta app={app} />}
                  action={{
                    label: installing ? t("Installing…") : t("Install"),
                    disabled: !app.compatible || busy,
                    title: !app.compatible
                      ? app.blocked_reason ?? t("Incompatible with this Domios version")
                      : requiresConsent
                        ? t("Review permissions and approve install")
                        : t("Install {title}", { title: app.title }),
                    testId: "store-available-app-install",
                    onClick: () => {
                      if (requiresConsent) {
                        onSelectSlug(app.slug);
                      } else {
                        onInstall(app, false);
                      }
                    },
                  }}
                />
              );
            })}
          </div>
        </section>
      )}

      <HubDetailSheet
        open={selected !== null}
        testId="store-available-app-sheet"
        title={selected?.title ?? ""}
        icon={selected ? <AppIcon icon={selected.icon} size={28} /> : undefined}
        iconAccent={selected ? appIconAccent(selected.icon) : null}
        subtitle={
          selected ? (
            <span className="store-meta-line">
              <AvailableAppMeta app={selected} />
            </span>
          ) : null
        }
        status={
          selected && !selected.compatible ? "error" : selectedRequiresConsent ? "needs_setup" : null
        }
        statusLabel={
          selected && !selected.compatible
            ? t("incompatible")
            : selected?.has_backend
              ? t("runs backend")
              : selectedRequiresConsent
                ? t("requires consent")
                : undefined
        }
        onClose={() => onSelectSlug(null)}
        primaryAction={
          selected
            ? {
                label:
                  installingSlug === selected.slug
                    ? t("Installing…")
                    : selectedRequiresConsent
                      ? t("Approve & install")
                      : t("Install"),
                testId: "store-available-sheet-install",
                disabled: !selected.compatible || busy,
                title: !selected.compatible
                  ? selected.blocked_reason ?? t("Incompatible with this Domios version")
                  : undefined,
                onClick: () => onInstall(selected, selectedRequiresConsent),
              }
            : null
        }
        description={selected?.description}
        accessRows={
          selected
            ? [
                {
                  key: "plugin",
                  label: t("Provided by official plugin {pluginId} ({channel})", {
                    pluginId: selected.plugin_id,
                    channel: selected.channel,
                  }),
                  icon: <Puzzle size={16} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" />,
                },
              ]
            : []
        }
        overviewExtra={
          selected ? (
            <>
              {!selected.compatible && (
                <p className="store-sheet-warn-text" data-testid="store-available-app-incompatible">
                  {selected.blocked_reason ?? t("Requires a newer version of Domios.")}
                </p>
              )}

              {selectedRequiresConsent && (
                <section
                  className="store-sheet-sec"
                  aria-label="Owner consent"
                  data-testid="store-available-app-backend-consent"
                >
                  <h4 className="store-sheet-sec-title">
                    {selected.has_backend ? t("Commands that will run") : t("Permissions requested")}
                  </h4>
                  <p className="store-sheet-desc">
                    {selected.has_backend && selectedSensitivePermissions.length > 0
                      ? t("This official app runs a managed local backend and requests host permissions. Approve to install its providing plugin.")
                      : selected.has_backend
                        ? t("This official app runs a managed local backend when launched. Approve to install its providing plugin.")
                        : t("This official app's providing plugin requests sensitive host permissions. Approve to install it.")}
                  </p>
                  <ul className="store-sheet-list">
                    {selected.has_backend && (
                      <li className="store-import-cmd-row" data-testid="store-available-app-backend-cmd">
                        <span className="store-import-cmd-head">
                          <Terminal size={14} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" />
                          <span className="store-inspector-label">Backend (runs on launch)</span>
                        </span>
                        <code className="store-import-cmd-code">
                          {selected.backend_command ?? t("Managed local backend")}
                        </code>
                      </li>
                    )}
                    {selectedSensitivePermissions.map((perm) => (
                      <li
                        key={perm}
                        className="store-import-cmd-row"
                        data-testid="store-available-app-permission"
                      >
                        <span className="store-import-cmd-head">
                          <ShieldAlert size={14} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" />
                          <span className="store-inspector-label">Host permission</span>
                        </span>
                        <code className="store-import-cmd-code">{perm}</code>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {selected.when && selected.when.length > 0 && (
                <section className="store-sheet-sec" aria-label="When to use">
                  <h4 className="store-sheet-sec-title">Good for</h4>
                  <p className="store-sheet-desc">{selected.when.join(" · ")}</p>
                </section>
              )}
            </>
          ) : null
        }
        versionSummary={
          selected
            ? t("{slug} · plugin {pluginId}{version}", {
                slug: selected.slug,
                pluginId: selected.plugin_id,
                version: selected.version ? ` · v${selected.version}` : "",
              })
            : null
        }
        footerNote={
          selected
            ? t("Installing adds the providing official plugin and makes this app launchable right away.")
            : null
        }
      />
    </>
  );
}

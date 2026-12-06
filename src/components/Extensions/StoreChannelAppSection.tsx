import { BadgeCheck, CloudOff, Puzzle, Terminal } from "lucide-react";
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

function AvailableAppMeta({ app }: { app: AvailableChannelApp }) {
  return (
    <>
      <span className="store-meta-text" data-testid="store-available-app-badge">
        Not installed
      </span>
      <span className="store-meta-text">· Official channel</span>
      <span className="store-verified-icon" title="Official Domios app" aria-label="Official Domios app">
        <BadgeCheck size={12} strokeWidth={2.2} aria-hidden="true" />
      </span>
      {app.version && <span className="store-meta-text store-tabular">· v{app.version}</span>}
      {app.has_backend && <span className="store-meta-text">· Runs backend</span>}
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
                  statusLabel={app.compatible ? undefined : "incompatible"}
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
                    label: installing ? "Installing…" : "Install",
                    disabled: !app.compatible || busy,
                    title: !app.compatible
                      ? app.blocked_reason ?? "Incompatible with this Domios version"
                      : requiresConsent
                        ? "Review backend command and approve install"
                        : `Install ${app.title}`,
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
        status={selected && !selected.compatible ? "error" : selected?.has_backend ? "needs_setup" : null}
        statusLabel={
          selected && !selected.compatible
            ? "incompatible"
            : selected?.has_backend
              ? "runs backend"
              : undefined
        }
        onClose={() => onSelectSlug(null)}
        primaryAction={
          selected
            ? {
                label:
                  installingSlug === selected.slug
                    ? "Installing…"
                    : selected.has_backend
                      ? "Approve & install"
                      : "Install",
                testId: "store-available-sheet-install",
                disabled: !selected.compatible || busy,
                title: !selected.compatible
                  ? selected.blocked_reason ?? "Incompatible with this Domios version"
                  : undefined,
                onClick: () => onInstall(selected, selected.has_backend),
              }
            : null
        }
        description={selected?.description}
        accessRows={
          selected
            ? [
                {
                  key: "plugin",
                  label: `Provided by official plugin ${selected.plugin_id} (${selected.channel})`,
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
                  {selected.blocked_reason ?? "Requires a newer version of Domios."}
                </p>
              )}

              {selected.has_backend && (
                <section
                  className="store-sheet-sec"
                  aria-label="Backend consent"
                  data-testid="store-available-app-backend-consent"
                >
                  <h4 className="store-sheet-sec-title">Commands that will run</h4>
                  <p className="store-sheet-desc">
                    This official app runs a managed local backend when launched. Approve to install its providing plugin.
                  </p>
                  <ul className="store-sheet-list">
                    <li className="store-import-cmd-row" data-testid="store-available-app-backend-cmd">
                      <span className="store-import-cmd-head">
                        <Terminal size={14} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" />
                        <span className="store-inspector-label">Backend (runs on launch)</span>
                      </span>
                      <code className="store-import-cmd-code">
                        {selected.backend_command ?? "Managed local backend"}
                      </code>
                    </li>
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
            ? `${selected.slug} · plugin ${selected.plugin_id}${selected.version ? ` · v${selected.version}` : ""}`
            : null
        }
        footerNote={
          selected
            ? "Installing adds the providing official plugin and makes this app launchable right away."
            : null
        }
      />
    </>
  );
}

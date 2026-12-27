import { Bot, Globe, KeyRound, Package, Puzzle, Radio, Shield, Terminal } from "lucide-react";
import type {
  DomappImportPreview,
  DomplImportPreview,
  PluginPermissionSummary,
} from "../../lib/workspaceAppsTypes";
import { AppIcon } from "../Apps/appIcons";
import { DropdownSelect } from "../shared/DropdownMenu";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { HubDetailSheet } from "./HubDetailSheet";
import { appIconAccent } from "./storeModel";
import { t, tp } from "../../i18n";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function pluginPermissionIcon(category: string) {
  const props = { size: 15, strokeWidth: 1.75, className: "store-sheet-row-icon", "aria-hidden": true as const };
  switch (category) {
    case "network":
      return <Globe {...props} />;
    case "secrets":
      return <KeyRound {...props} />;
    case "receivers":
      return <Radio {...props} />;
    case "agent_runtime":
      return <Bot {...props} />;
    case "host_io":
      return <Terminal {...props} />;
    default:
      return <Shield {...props} />;
  }
}

export interface ImportScopeOption {
  value: string;
  label: string;
}

export function StoreAppImportSheet({
  open,
  fileName,
  loading,
  preview = null,
  pluginPreview = null,
  installing,
  error,
  scopeOptions = [],
  selectedScopeKey = "general",
  onScopeKeyChange,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  fileName: string | null;
  loading: boolean;
  preview?: DomappImportPreview | null;
  pluginPreview?: DomplImportPreview | null;
  installing: boolean;
  error: string | null;
  scopeOptions?: readonly ImportScopeOption[];
  selectedScopeKey?: string;
  onScopeKeyChange?: (key: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const isPlugin = pluginPreview !== null || Boolean(fileName?.toLowerCase().endsWith(".dompl"));
  const hasPreview = Boolean(preview || pluginPreview);
  const hasCommands = Boolean(preview?.setup_command || preview?.backend_command);
  const secrets = preview?.secrets ?? [];
  const pluginPerms: PluginPermissionSummary[] = pluginPreview?.sensitive_permissions ?? [];
  const bundledApps = pluginPreview?.bundled_apps ?? [];

  const title = pluginPreview
    ? pluginPreview.display_name
    : preview
      ? preview.title
      : fileName ?? (isPlugin ? t("Import plugin") : t("Import app"));

  const fileCountLabel = (count: number) => tp("{count} file", "{count} files", count, { count });
  const subtitle = pluginPreview
    // i18n-ignore: product name and version
    ? `${pluginPreview.id} · v${pluginPreview.version} · ${fileCountLabel(pluginPreview.file_count)} · ${formatBytes(pluginPreview.total_bytes)}${pluginPreview.exported_by && pluginPreview.exported_by !== "unknown" ? ` · Domios ${pluginPreview.exported_by}` : ""}`
    : preview
      // i18n-ignore: product name and version
      ? `${preview.resolved_slug} · ${fileCountLabel(preview.file_count)} · ${formatBytes(preview.total_bytes)}${preview.exported_by && preview.exported_by !== "unknown" ? ` · Domios ${preview.exported_by}` : ""}`
      : loading
        ? t("Checking package…")
        : fileName ?? (isPlugin ? t(".dompl package") : t(".domapp package"));

  const status = pluginPreview
    ? pluginPreview.compatible
      ? ("needs_setup" as const)
      : ("error" as const)
    : preview
      ? hasCommands
        ? ("needs_setup" as const)
        : ("idle" as const)
      : null;

  const statusLabel = pluginPreview
    ? pluginPreview.compatible
      ? t("unsigned third-party plugin")
      : t("incompatible")
    : preview
      ? hasCommands
        ? t("runs host commands")
        : t("static app")
      : undefined;

  const consentBlocked = pluginPreview
    ? !pluginPreview.compatible ||
      (pluginPreview.consent.required && !pluginPreview.consent.accepted && !pluginPreview.consent.decision_id)
    : Boolean(preview?.consent.required && !preview.consent.accepted && !preview.consent.decision_id);

  const versionParts: string[] = [];
  if (pluginPreview) {
    versionParts.push(t("Format {format}", { format: pluginPreview.format }));
    if (pluginPreview.host_api != null) {
      versionParts.push(t("Host API {version}", { version: pluginPreview.host_api }));
    }
    if (pluginPreview.license) {
      versionParts.push(pluginPreview.license);
    }
    versionParts.push(t("Hash {hash}", { hash: pluginPreview.content_hash }));
  } else if (preview) {
    versionParts.push(t("Format {format}", { format: preview.format }));
    versionParts.push(t("Protocol domios.app/{version}", { version: preview.protocol_version }));
    if (preview.forked_from) {
      versionParts.push(t("Forked from {slug}@r{revision}", { slug: preview.forked_from.slug, revision: preview.forked_from.revision }));
    }
    versionParts.push(t("Hash {hash}", { hash: preview.content_hash }));
  }

  const docPreview = pluginPreview ? pluginPreview.doc_preview : preview?.skill_md_preview;
  const docSource = pluginPreview ? pluginPreview.doc_source ?? "SKILL.md" : "SKILL.md";

  return (
    <HubDetailSheet
      open={open}
      testId="store-app-import-sheet"
      title={title}
      icon={
        pluginPreview ? (
          <Puzzle size={24} strokeWidth={1.75} aria-hidden="true" />
        ) : preview ? (
          <AppIcon icon={preview.icon} size={28} />
        ) : isPlugin ? (
          <Puzzle size={24} strokeWidth={1.75} aria-hidden="true" />
        ) : (
          <Package size={24} strokeWidth={1.75} aria-hidden="true" />
        )
      }
      iconAccent={preview ? appIconAccent(preview.icon) : null}
      subtitle={<span className="store-meta-text">{subtitle}</span>}
      status={status}
      statusLabel={statusLabel}
      onClose={onCancel}
      primaryAction={
        hasPreview
          ? {
              label: installing ? t("Installing…") : t("Install"),
              testId: "store-import-confirm",
              disabled: loading || installing || consentBlocked,
              onClick: onConfirm,
            }
          : null
      }
      secondaryActions={[
        {
          label: t("Cancel"),
          testId: "store-import-cancel",
          disabled: installing,
          onClick: onCancel,
        },
      ]}
      description={pluginPreview ? pluginPreview.description ?? undefined : preview?.description}
      overviewExtra={
        <>
          {loading && !hasPreview && (
            <p className="store-sheet-desc" data-testid="store-import-loading">
              Validating archive and checking integrity…
            </p>
          )}

          {error && (
            <div className="store-import-error" data-testid="store-import-error">
              <InlineErrorNotice
                role="alert"
                description={{ title: error, cause: "", actions: [], raw: "" }}
              />
            </div>
          )}

          {preview?.slug_collision && (
            <p className="store-sheet-warn-text" data-testid="store-import-collision">
              {t('"{slug}" is already installed. This package will install as {resolvedSlug}.', {
                slug: preview.slug,
                resolvedSlug: preview.resolved_slug,
              })}
            </p>
          )}

          {pluginPreview?.already_installed && (
            <p className="store-sheet-warn-text" data-testid="store-import-replace-warning">
              {pluginPreview.installed_version
                ? t('"{id}" is already installed (v{version}). Installing replaces the bundle while keeping your config and grants.', {
                    id: pluginPreview.id,
                    version: pluginPreview.installed_version,
                  })
                : t('"{id}" is already installed. Installing replaces the bundle while keeping your config and grants.', {
                    id: pluginPreview.id,
                  })}
            </p>
          )}

          {pluginPreview && (
            <section
              className="store-sheet-sec"
              aria-label="Compatibility"
              data-testid="store-import-compatibility"
            >
              <h4 className="store-sheet-sec-title">Compatibility</h4>
              {pluginPreview.compatible ? (
                <p className="store-sheet-desc">
                  {pluginPreview.min_codeterm
                    ? t("Compatible with Domios {hostVersion} (requires ≥ {minVersion}).", {
                        hostVersion: pluginPreview.host_version,
                        minVersion: pluginPreview.min_codeterm,
                      })
                    : t("Compatible with Domios {hostVersion} (no minimum version declared).", {
                        hostVersion: pluginPreview.host_version,
                      })}
                </p>
              ) : (
                <p className="store-sheet-warn-text" data-testid="store-import-incompatible">
                  {pluginPreview.compatibility_error ??
                    t("Requires Domios ≥ {minVersion}, but this is {hostVersion}.", {
                      minVersion: pluginPreview.min_codeterm ?? t("newer"),
                      hostVersion: pluginPreview.host_version,
                    })}
                </p>
              )}
            </section>
          )}

          {pluginPreview && (
            <section
              className="store-sheet-sec"
              aria-label="Sensitive permissions"
              data-testid="store-import-permissions"
            >
              <h4 className="store-sheet-sec-title">Sensitive permissions</h4>
              <p className="store-sheet-desc">
                {pluginPerms.length > 0
                  ? t("This unsigned third-party plugin runs inside the plugin sandbox and requests the capabilities below. Review before installing.")
                  : t("This unsigned third-party plugin runs inside the plugin sandbox with no sensitive host permissions declared.")}
              </p>
              {pluginPerms.length > 0 && (
                <ul className="store-sheet-list">
                  {pluginPerms.map((perm) => (
                    <li
                      key={`${perm.category}:${perm.key}`}
                      className="store-sheet-row"
                      data-testid="store-import-permission-row"
                      data-permission-category={perm.category}
                    >
                      {pluginPermissionIcon(perm.category)}
                      <span className="store-sheet-row-text">
                        <span>{perm.label}</span>
                        {perm.details && perm.details.length > 0 ? (
                          <>
                            {" — "}
                            <code className="store-import-code">{perm.details.join(", ")}</code>
                          </>
                        ) : null}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {pluginPreview && bundledApps.length > 0 && (
            <section
              className="store-sheet-sec"
              aria-label="Bundled apps"
              data-testid="store-import-bundled-apps"
            >
              <h4 className="store-sheet-sec-title">Bundled apps</h4>
              <p className="store-sheet-desc">
                Installs as read-only plugin-bundled apps removed automatically when the plugin is uninstalled.
              </p>
              <ul className="store-sheet-list">
                {bundledApps.map((app) => (
                  <li key={app.slug} className="store-sheet-row" data-testid="store-import-bundled-app-row">
                    <AppIcon icon={app.icon} size={15} />
                    <span className="store-sheet-row-text">
                      <strong>{app.title}</strong> (<code className="store-import-code">{app.slug}</code>) — {app.description}
                      {app.backend_command ? (
                        <>
                          {` · ${t("backend")}: `}
                          <code className="store-import-code">{app.backend_command}</code>
                        </>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {preview && hasCommands && (
            <section
              className="store-sheet-sec"
              aria-label="Host commands"
              data-testid="store-import-commands"
            >
              <h4 className="store-sheet-sec-title">Commands that will run</h4>
              <p className="store-sheet-desc">
                Review these host commands before installing. Installing grants permission to run them.
              </p>
              <ul className="store-sheet-list">
                {preview.setup_command && (
                  <li className="store-import-cmd-row" data-testid="store-import-setup-cmd">
                    <span className="store-import-cmd-head">
                      <Terminal size={14} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" />
                      <span className="store-inspector-label">Setup (runs during install)</span>
                    </span>
                    <code className="store-import-cmd-code">{preview.setup_command}</code>
                  </li>
                )}
                {preview.backend_command && (
                  <li className="store-import-cmd-row" data-testid="store-import-backend-cmd">
                    <span className="store-import-cmd-head">
                      <Terminal size={14} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" />
                      <span className="store-inspector-label">
                        {preview.backend?.mount
                          ? t("Backend (runs on launch at {mount})", { mount: preview.backend.mount })
                          : t("Backend (runs on launch)")}
                      </span>
                    </span>
                    <code className="store-import-cmd-code">{preview.backend_command}</code>
                  </li>
                )}
              </ul>
            </section>
          )}

          {preview && secrets.length > 0 && (
            <section
              className="store-sheet-sec"
              aria-label="Secrets requested"
              data-testid="store-import-secrets"
            >
              <h4 className="store-sheet-sec-title">Secrets requested</h4>
              <p className="store-sheet-desc">
                Secret values are stripped on export. Configure these keys after installing.
              </p>
              <ul className="store-sheet-list">
                {secrets.map((secret) => (
                  <li key={secret.name} className="store-sheet-row" data-testid="store-import-secret-row">
                    <KeyRound size={15} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" />
                    <span className="store-sheet-row-text">
                      <code className="store-import-code">{secret.name}</code>
                      {secret.purpose ? ` — ${secret.purpose}` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {docPreview && (
            <section
              className="store-sheet-sec"
              aria-label="Package documentation"
              data-testid="store-import-skill-preview"
            >
              <h4 className="store-sheet-sec-title">{t("Documentation ({source})", { source: docSource })}</h4>
              <pre className="store-import-skill-pre">{docPreview}</pre>
            </section>
          )}

          {preview && scopeOptions.length > 0 && onScopeKeyChange && (
            <section className="store-sheet-sec" aria-label="Install destination">
              <div className="store-sheet-inline-action-row">
                <span className="store-inspector-label">Install to</span>
                <div className="store-inspector-select-wrap">
                  <DropdownSelect
                    data-testid="store-import-scope"
                    aria-label={t("Install to")}
                    value={selectedScopeKey}
                    disabled={installing}
                    className="store-inspector-select"
                    options={scopeOptions.map((opt) => ({
                      value: opt.value,
                      label: opt.label,
                    }))}
                    onChange={onScopeKeyChange}
                  />
                </div>
              </div>
            </section>
          )}
        </>
      }
      versionSummary={versionParts.length > 0 ? versionParts.join(" · ") : null}
    />
  );
}

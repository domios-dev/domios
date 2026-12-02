import { KeyRound, Package, Terminal } from "lucide-react";
import type { DomappImportPreview } from "../../lib/workspaceAppsTypes";
import { AppIcon } from "../Apps/appIcons";
import { DropdownSelect } from "../shared/DropdownMenu";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { HubDetailSheet } from "./HubDetailSheet";
import { appIconAccent } from "./storeModel";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export interface ImportScopeOption {
  value: string;
  label: string;
}

export function StoreAppImportSheet({
  open,
  fileName,
  loading,
  preview,
  installing,
  error,
  scopeOptions,
  selectedScopeKey,
  onScopeKeyChange,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  fileName: string | null;
  loading: boolean;
  preview: DomappImportPreview | null;
  installing: boolean;
  error: string | null;
  scopeOptions: readonly ImportScopeOption[];
  selectedScopeKey: string;
  onScopeKeyChange: (key: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const hasCommands = Boolean(preview?.setup_command || preview?.backend_command);
  const secrets = preview?.secrets ?? [];
  const subtitle = preview
    ? `${preview.resolved_slug} · ${preview.file_count} ${preview.file_count === 1 ? "file" : "files"} · ${formatBytes(preview.total_bytes)}${preview.exported_by && preview.exported_by !== "unknown" ? ` · Domios ${preview.exported_by}` : ""}`
    : loading
      ? "Checking package…"
      : fileName ?? ".domapp package";

  const versionParts: string[] = [];
  if (preview) {
    versionParts.push(`Format ${preview.format}`);
    versionParts.push(`Protocol domios.app/${preview.protocol_version}`);
    if (preview.forked_from) {
      versionParts.push(`Forked from ${preview.forked_from.slug}@r${preview.forked_from.revision}`);
    }
    versionParts.push(`Hash ${preview.content_hash}`);
  }

  return (
    <HubDetailSheet
      open={open}
      testId="store-app-import-sheet"
      title={preview?.title ?? fileName ?? "Import app"}
      icon={
        preview ? (
          <AppIcon icon={preview.icon} size={28} />
        ) : (
          <Package size={24} strokeWidth={1.75} aria-hidden="true" />
        )
      }
      iconAccent={preview ? appIconAccent(preview.icon) : null}
      subtitle={<span className="store-meta-text">{subtitle}</span>}
      status={preview ? (hasCommands ? "needs_setup" : "idle") : null}
      statusLabel={preview ? (hasCommands ? "runs host commands" : "static app") : undefined}
      onClose={onCancel}
      primaryAction={
        preview
          ? {
              label: installing ? "Installing…" : "Install",
              testId: "store-import-confirm",
              disabled: loading || installing,
              onClick: onConfirm,
            }
          : null
      }
      secondaryActions={[
        {
          label: "Cancel",
          testId: "store-import-cancel",
          disabled: installing,
          onClick: onCancel,
        },
      ]}
      description={preview?.description}
      overviewExtra={
        <>
          {loading && !preview && (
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
              &ldquo;{preview.slug}&rdquo; is already installed. This package will install as{" "}
              <code className="store-import-code">{preview.resolved_slug}</code>.
            </p>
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
                        Backend (runs on launch{preview.backend?.mount ? ` at ${preview.backend.mount}` : ""})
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

          {preview?.skill_md_preview && (
            <section
              className="store-sheet-sec"
              aria-label="App documentation"
              data-testid="store-import-skill-preview"
            >
              <h4 className="store-sheet-sec-title">Documentation (SKILL.md)</h4>
              <pre className="store-import-skill-pre">{preview.skill_md_preview}</pre>
            </section>
          )}

          {preview && scopeOptions.length > 0 && (
            <section className="store-sheet-sec" aria-label="Install destination">
              <div className="store-sheet-inline-action-row">
                <span className="store-inspector-label">Install to</span>
                <div className="store-inspector-select-wrap">
                  <DropdownSelect
                    data-testid="store-import-scope"
                    aria-label="Install to"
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

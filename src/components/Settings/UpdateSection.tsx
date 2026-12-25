import { InlineErrorNotice } from "../shared/ErrorNotice";
import { t } from "../../i18n";
import { UpdatePanel } from "../UpdatePanel";
import { useOptionalUpdatePanel } from "../../hooks/useUpdatePanel";
import { useEffect } from "react";
import { CheckCircle2, Download, ExternalLink, RefreshCw } from "lucide-react";
import { useUpdate } from "../../hooks/useUpdate";
import { BusySpinner } from "../shared/BusyState";
import { UI_BUTTON } from "../shared/design";
import type { AppConfig } from "../../lib/types";
import { RemoteLocalOnlyNotice, SettingsCard, SettingsPill, Toggle } from "./shared";
import { useSettingsRemoteTarget } from "./useSettingsTarget";

export function UpdateSection({ config, onUpdate }: {
  config: AppConfig;
  onUpdate: <K extends keyof AppConfig>(section: K, patch: Partial<AppConfig[K]>) => void;
}) {
  const remoteTarget = useSettingsRemoteTarget();
  const providerToggle = <Toggle label={t("Update harness CLIs automatically")}
    toggleKey="update-harness-clis-automatically"
    checked={config.updater?.auto_update_provider_clis ?? true}
    onChange={(enabled) => onUpdate("updater", { auto_update_provider_clis: enabled })}
  />;
  if (remoteTarget) {
    return (
      <SettingsCard icon={<Download size={16} />} title={t("Updates")}>
        <div className="flex flex-col gap-3">
          {providerToggle}
          <RemoteLocalOnlyNotice machineName={remoteTarget.name} subject={t("Domios app updates")} />
        </div>
      </SettingsCard>
    );
  }
  return <LocalUpdateSection providerToggle={providerToggle} />;
}

function LocalUpdateSection({ providerToggle }: { providerToggle: React.ReactNode }) {
  const unified = useOptionalUpdatePanel();
  const {
    status,
    currentVersion,
    latestVersion,
    releaseNotes,
    releaseUrl,
    refresh,
    applyUpdate,
    installing,
    downloadedBytes,
    downloadTotalBytes,
    error,
  } = useUpdate();

  const hasUnifiedPanel = Boolean(unified);
  useEffect(() => {
    if (!hasUnifiedPanel) void refresh(false, { silent: true });
  }, [refresh, hasUnifiedPanel]);

  const checking = status === "checking" && !installing;
  const updateAvailable = status === "available" && latestVersion && latestVersion !== currentVersion;
  const notes = updateAvailable && releaseNotes?.trim() ? <ReleaseNotes notes={releaseNotes} url={releaseUrl} /> : null;

  if (unified) return <UpdatePanel waves={false}>{providerToggle}{notes}</UpdatePanel>;

  const statusTone: "red" | "accent" | "green" | "muted" = error
    ? "red"
    : updateAvailable
      ? "accent"
      : status === "up-to-date"
        ? "green"
        : "muted";
  const statusText = error
    ? t("failed")
    : installing
      ? t("updating")
      : checking
        ? t("checking")
        : updateAvailable
          ? t("available")
          : status === "up-to-date"
            ? t("up to date")
            : t("idle");

  const measuredProgress = status === "downloading" && downloadTotalBytes && downloadTotalBytes > 0
    ? Math.min(100, Math.max(0, downloadedBytes / downloadTotalBytes * 100)) : null;

  return (
    <SettingsCard
      icon={<Download size={16} />}
      title={t("Updates")}
      headerRight={<SettingsPill tone={statusTone}>{statusText}</SettingsPill>}
    >
      <div className="flex flex-col gap-3">
        {providerToggle}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <div className="text-sm font-medium text-[var(--ct-fg)]">
              {updateAvailable ? t("Version {version} is ready", { version: latestVersion ?? "" }) : t("Domios updates")}
            </div>
            <div className="mt-1 text-xs text-[var(--ct-muted-fg)]">
              {t("Current version: {version}", { version: currentVersion ?? __APP_VERSION__ })}
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap gap-2">
            {updateAvailable && (
              <button
                type="button"
                onClick={() => void applyUpdate({ failureSurface: "inline" })}
                disabled={installing}
                className={`${UI_BUTTON.primary} ${UI_BUTTON.sm} gap-1.5 disabled:opacity-50`}
              >
                <Download size={13} />
                <span>{installing ? t("Updating...") : t("Update now")}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => void refresh(true)}
              disabled={installing || checking}
              className={`${UI_BUTTON.ghost} ${UI_BUTTON.sm} gap-1.5 disabled:opacity-50`}
            >
              <BusySpinner icon={RefreshCw} size={13} spinning={checking} />
              <span>{checking ? t("Checking...") : t("Check again")}</span>
            </button>
          </div>
        </div>

        {installing && (
          <div className="rounded-md border border-[var(--ct-accent)]/30 bg-[var(--ct-accent)]/10 px-3 py-2">
            <div className="flex items-center justify-between gap-2 text-xs text-[var(--ct-accent)]">
              <span>{installLabel(status)}</span>
              {measuredProgress !== null && <span>{Math.round(measuredProgress)}%</span>}
            </div>
            <progress aria-label="Domios update progress" max={100} value={measuredProgress ?? undefined}
              className="ct-progress mt-2" />
            {downloadTotalBytes && downloadTotalBytes > 0 && (
              <div className="mt-1.5 text-[10px] text-[var(--ct-muted-fg)]">
                {formatBytes(downloadedBytes)} / {formatBytes(downloadTotalBytes)}
              </div>
            )}
          </div>
        )}

        {status === "up-to-date" && !installing && (
          <div className="flex items-center gap-2 text-xs text-[var(--ct-green)]">
            <CheckCircle2 size={14} />
            <span>You are running the latest version.</span>
          </div>
        )}

        {error && (
          <InlineErrorNotice description={{ title: t("Update could not complete"), cause: error, actions: ["retry"], raw: error }} blocking />
        )}

        {notes}
      </div>
    </SettingsCard>
  );
}

function ReleaseNotes({ notes, url }: { notes: string; url: string | null | undefined }) {
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <div className="text-[10px] uppercase text-[var(--ct-muted)]">Release notes</div>
        {url && (
          <a
            href={url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-[10px] text-[var(--ct-accent)] hover:underline"
          >
            <ExternalLink size={11} />
            <span>GitHub</span>
          </a>
        )}
      </div>
      <div className="max-h-[200px] overflow-y-auto rounded-md border border-[var(--ct-border)] bg-[var(--ct-surface)] p-3 font-mono text-[11px] leading-relaxed text-[var(--ct-fg)] whitespace-pre-wrap">
        {notes}
      </div>
    </div>
  );
}

function installLabel(status: string): string {
  switch (status) {
    case "checking":
      return t("Preparing update");
    case "downloading":
      return t("Downloading update");
    case "applying":
      return t("Finishing update");
    case "restarting":
      return t("Restarting Domios");
    default:
      return t("Updating Domios");
  }
}

function formatBytes(value: number): string {
  if (value <= 0) return "0 MB";
  const mb = value / 1024 / 1024;
  if (mb < 10) return `${mb.toFixed(1)} MB`;
  return `${Math.round(mb)} MB`;
}

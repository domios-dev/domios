import { InlineErrorNotice } from "../shared/ErrorNotice";
import { useState } from "react";
import { CodeBlock } from "@codeterm/chat-ui/CodeBlock";
import type { ProviderDescriptor } from "../../lib/types";
import { Button } from "../shared/Button";
import { Card } from "../shared/Card";
import { ProviderPrerequisitesNotice } from "../shared/ProviderPrerequisitesNotice";
import { launchProviderInstaller } from "../../lib/providerInstall";
import { providerCliView, type ProviderCliState } from "../../lib/providerCli";
import { useWorkspaceBrowseTarget } from "../../lib/workspaceBrowseTarget";
import { useProviderCliStatus } from "../../hooks/useProviderCliStatus";
import { ProviderUpdateBubble } from "../Terminal/ProviderUpdateBubble";
import { t } from "../../i18n";

const STATE_DOT: Record<ProviderCliState, string> = {
  checking: "var(--ct-muted)",
  none: "var(--ct-muted)",
  installed: "var(--ct-green)",
  missing: "var(--ct-yellow, #d97706)",
  unknown: "var(--ct-muted)",
};

export function ProviderCliControls({ providerId, compact = false, peerId }: {
  providerId: string; compact?: boolean; peerId?: string | null;
}) {
  const browseTarget = useWorkspaceBrowseTarget();
  const targetPeerId = peerId !== undefined ? peerId : browseTarget?.id;
  const { status, error, probeFailed, summary, refresh } = useProviderCliStatus(providerId, targetPeerId);
  const [busy, setBusy] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const view = providerCliView(status, error);
  const hasProfiles = Boolean(status?.launch_profiles);
  const canRecheck = view.canRecheck || probeFailed;
  const showUpdate = Boolean(status?.latest_version || status?.update_job);
  const install = async () => {
    setBusy(true);
    setLaunchError(null);
    try { await launchProviderInstaller(providerId, targetPeerId); }
    catch (error) { setLaunchError(String(error)); }
    finally { setBusy(false); }
  };
  if (view.state === "none") return null;
  const body = (
    <div
      role="group"
      aria-label={hasProfiles ? t("{provider} launch profiles", { provider: providerId }) : t("{provider} CLI", { provider: providerId })}
      data-cli-state={view.state}
      className={compact ? "flex flex-col gap-1.5" : "flex flex-col gap-3"}
    >
      <div className="flex min-h-7 min-w-0 items-center gap-2">
        <span aria-hidden className="h-1.5 w-1.5 flex-none rounded-full" style={{ background: STATE_DOT[view.state] }} />
        <span
          role="status"
          title={view.pathHint ?? undefined}
          className={compact ? "min-w-0 truncate text-[11px] text-[var(--ct-muted-fg)]" : "min-w-0 truncate text-xs font-medium text-[var(--ct-fg)]"}
        >
          {view.label}
          {view.version && <span className="ct-text-mono font-normal text-[var(--ct-muted-fg)]"> · {view.version}</span>}
        </span>
        {(canRecheck || view.canInstall) && (
          <div className="ml-auto flex flex-none items-center gap-1.5">
            {canRecheck && (
              <Button
                size="compact"
                variant="ghost"
                aria-label={hasProfiles ? t("Re-check launch profiles for {provider}", { provider: providerId }) : t("Re-check CLI for {provider}", { provider: providerId })}
                onClick={() => void refresh()}
              >
                Re-check
              </Button>
            )}
            {view.canInstall && (
              <Button size="compact" variant="primary" loading={busy} aria-label={t("Install CLI for {provider}", { provider: providerId })} onClick={() => void install()}>
                Install
              </Button>
            )}
          </div>
        )}
      </div>
      {view.compatibilityHint && <p role="status" aria-label="CLI compatibility" className="m-0 text-[11px] text-[var(--ct-muted-fg)]">{view.compatibilityHint}</p>}
      {showUpdate && <ProviderUpdateBubble providerId={providerId} peerId={targetPeerId} />}
      {!showUpdate && status?.update_refusal && (
        <p role="status" className="m-0 text-[11px] text-[var(--ct-muted-fg)]">{status.update_refusal}</p>
      )}
      {!compact && view.installCommand && (
        <div aria-label="Install command" role="region">
          <CodeBlock text={view.installCommand} language={view.installLanguage} wrapLines />
        </div>
      )}
      {!compact && view.prerequisites.length > 0 && (
        <ProviderPrerequisitesNotice
          prerequisites={view.prerequisites}
          onRetry={() => { void refresh(); }}
          retryLabel={t("Re-check")}
          compact
        />
      )}
      {error && <InlineErrorNotice error={error} operation={t("detecting the provider program")} />}
      {launchError && <InlineErrorNotice error={launchError} operation={t("installing this provider")} blocking />}
      {summary && <p role="status" className="m-0 text-[11px] text-[var(--ct-muted-fg)]">{summary}</p>}
    </div>
  );
  return compact ? body : <Card className="p-4" data-testid="provider-cli-card">{body}</Card>;
}

export function ProviderInstallCard({ provider }: { provider: ProviderDescriptor }) {
  return <ProviderCliControls providerId={provider.id} />;
}

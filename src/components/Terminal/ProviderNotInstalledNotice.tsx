import { useEffect, useRef, useState } from "react";
import { CodeBlock } from "@codeterm/chat-ui/CodeBlock";
import type { ProviderNotInstalledInfo } from "../../lib/providerNotInstalled";
import { installerShellLanguage, missingInstallerPrerequisites } from "../../lib/providerCli";
import { resolveProviderCliTarget } from "../../lib/providerCliTarget";
import { installAndWait } from "../../lib/firstRunInstall";
import { useProviderCliStatus } from "../../hooks/useProviderCliStatus";
import { Button } from "../shared/Button";
import { ProviderPrerequisitesNotice } from "../shared/ProviderPrerequisitesNotice";
import { BrandState } from "../brand/BrandState";
import { brandStateModel } from "../brand/brandStateModel";
import { RecoveryNotice, type RecoveryAction } from "./recovery/RecoveryNotice";
import { t } from "../../i18n";

export function ProviderNotInstalledNotice({
  tabId,
  info,
  rawReason,
  onRetry,
  onClose,
  inline = false,
}: {
  tabId?: string;
  info: ProviderNotInstalledInfo;
  rawReason: string;
  onRetry?: () => void | Promise<void>;
  onClose?: () => void;
  inline?: boolean;
}) {
  const { peerId } = resolveProviderCliTarget({ callerTabId: tabId });
  const { status, refresh, error: statusError } = useProviderCliStatus(info.providerId, peerId);
  const [installing, setInstalling] = useState(false);
  const [manualCheck, setManualCheck] = useState<"dispatched" | "missing" | "unknown" | "installed" | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    controllerRef.current?.abort();
    controllerRef.current = null;
  }, []);

  const installCommand = status?.installer ?? info.installCommand;
  const prerequisites = missingInstallerPrerequisites(status);
  const busy = installing || retrying;

  const handleInstall = async () => {
    if (busy || !installCommand) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    setInstalling(true);
    setInstallError(null);
    try {
      const result = await installAndWait(info.providerId, controller.signal, peerId);
      if (controllerRef.current !== controller) return;
      if (result === "dispatched") {
        setManualCheck("dispatched");
        return;
      }
      setManualCheck(null);
      await refresh();
      await onRetry?.();
    } catch (error) {
      if (controllerRef.current !== controller) return;
      setInstallError(error instanceof Error ? error.message : String(error));
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
        setInstalling(false);
      }
    }
  };

  const handleRetry = async () => {
    if (busy) return;
    setRetrying(true);
    try {
      const checked = await refresh();
      if (manualCheck) {
        if (checked?.installed !== true) {
          setManualCheck(checked?.installed === false ? "missing" : "unknown");
          return;
        }
        setManualCheck("installed");
      }
      await onRetry?.();
    } finally {
      setRetrying(false);
    }
  };

  const manualMessage = manualCheck && {
    dispatched: t("The installer opened on the remote machine. Retry when it finishes."),
    missing: t("The remote machine still reports the CLI is missing."),
    unknown: statusError ?? t("The remote machine could not confirm whether the CLI is installed."),
    installed: t("The remote machine confirmed the CLI is installed."),
  }[manualCheck];
  const title = manualCheck ? t("{provider} installation", { provider: info.displayName }) : t("{provider} isn't installed", { provider: info.displayName });
  const sentence = installError
    ? t("{provider} could not be installed automatically. Run the command below manually or retry.", { provider: info.displayName })
    : manualMessage ?? t("{provider} ({binary}) is not installed on this machine. Install it, then retry.", { provider: info.displayName, binary: info.binary });

  const body = (
    <div
      data-testid="provider-not-installed-notice"
      className="flex w-full min-w-0 max-w-lg flex-col gap-3 text-left"
    >
      {installing && (
        <p role="status" aria-live="polite" className="m-0 text-xs text-[var(--ct-muted-fg)]">
          {t("Installing {provider}…", { provider: info.displayName })}
        </p>
      )}
      {installError && (
        <div
          role="alert"
          data-testid="provider-install-error"
          className="rounded-md border border-[var(--ct-danger)]/40 bg-[var(--ct-surface)] px-3 py-2 text-xs text-[var(--ct-fg)]"
        >
          <pre className="m-0 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px]">{installError}</pre>
        </div>
      )}
      {installCommand && (
        <div aria-label="Install command" role="region" className="w-full min-w-0">
          <CodeBlock text={installCommand} language={installerShellLanguage(installCommand)} wrapLines />
        </div>
      )}
      <ProviderPrerequisitesNotice prerequisites={prerequisites} />
      <div className="flex flex-wrap items-center justify-center gap-2">
        {installCommand && manualCheck !== "installed" && manualCheck !== "dispatched" && (
          <Button
            variant="primary"
            loading={installing}
            disabled={busy}
            data-testid="provider-install-action"
            onClick={() => { void handleInstall(); }}
          >
            {installError || manualCheck ? t("Retry install") : t("Install {provider}", { provider: info.displayName })}
          </Button>
        )}
        {(onRetry || prerequisites.length > 0 || (manualCheck && manualCheck !== "installed")) && (
          <Button
            variant={installCommand ? "ghost" : "primary"}
            loading={retrying}
            disabled={busy}
            data-testid="provider-retry-action"
            onClick={() => { void handleRetry(); }}
          >
            {manualCheck ? t("Retry once installed") : t("Retry")}
          </Button>
        )}
        {onClose && (
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            Close tab
          </Button>
        )}
      </div>
      {rawReason && (
        <details className="w-full min-w-0 text-xs text-[var(--ct-muted-fg)]">
          <summary className="cursor-pointer">Details</summary>
          <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px]">{rawReason}</pre>
        </details>
      )}
    </div>
  );

  if (inline) {
    const install: RecoveryAction | undefined = installCommand && manualCheck !== "installed" && manualCheck !== "dispatched"
      ? { label: installError || manualCheck ? t("Retry install") : t("Install"), ariaLabel: t("Install {provider}", { provider: info.displayName }), loading: installing, disabled: busy, testId: "provider-install-action", run: () => { void handleInstall(); } }
      : undefined;
    const retry: RecoveryAction | undefined = onRetry || prerequisites.length > 0 || (manualCheck && manualCheck !== "installed")
      ? { label: t("Try again"), loading: retrying, disabled: busy, testId: "provider-retry-action", run: () => { void handleRetry(); } }
      : undefined;
    return <RecoveryNotice needsAttention={!busy} cause="runtime" severity="red" rank={4} testId="provider-not-installed-notice" busy={busy}
      title={installing ? t("Installing {provider}…", { provider: info.displayName }) : title} detail={sentence}
      details={[installCommand, installError, rawReason].filter(Boolean).join("\n\n")}
      primary={install ?? retry} secondary={install ? retry : undefined}
      body={prerequisites.length > 0 ? <ProviderPrerequisitesNotice prerequisites={prerequisites} /> : undefined} />;
  }

  return (
    <BrandState model={brandStateModel({ error: { title, sentence } })} className="h-full">
      {body}
    </BrandState>
  );
}

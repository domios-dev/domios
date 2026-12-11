import { InlineErrorNotice } from "../shared/ErrorNotice";
import { ProviderPrerequisitesNotice } from "../shared/ProviderPrerequisitesNotice";
import { CodeBlock } from "@codeterm/chat-ui/CodeBlock";
import { ChartColumn } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { ProviderDescriptor } from "../../lib/types";
import { installerShellLanguage } from "../../lib/providerCli";
import { AgentProviderPicker } from "./AgentProviderPicker";
import { ClaudeFirstRunConsent } from "./ClaudeFirstRunConsent";
import { generalAgentProviders } from "./preselectProvider";
import { usePickerNavigation, type TabRef } from "./pickerNavigation";
import { useFirstRunStart } from "./useFirstRunStart";
import { FirstRunSetupProgress } from "./FirstRunSetupProgress";
import { useAnalyticsConsent } from "../Settings/useAnalyticsConsent";

export function FirstRunGeneralPicker({ providers, providersLoading = false, providersError, home }: {
  providers: ProviderDescriptor[];
  providersLoading?: boolean;
  providersError?: string | null;
  home?: TabRef;
}) {
  const eligibleProviders = useMemo(() => generalAgentProviders(providers), [providers]);
  const navigation = usePickerNavigation();
  const { enabled: analyticsOn } = useAnalyticsConsent();

  const { busy, phase, error, failedInstallProviderId, failedInstallPrerequisites, progress, onConfirm, onInstall } = useFirstRunStart(navigation.show);
  const [claudeConsent, setClaudeConsent] = useState<{ providerId: string; present: boolean; nonce: string; epoch: number } | null>(null);
  const consentEpoch = useRef(0);
  const failedProvider = failedInstallProviderId
    ? eligibleProviders.find((provider) => provider.id === failedInstallProviderId) ?? null
    : null;

  const handleConfirm = (providerId: string) => {
    if (providerId === "claude") {
      const descriptor = eligibleProviders.find((p) => p.id === providerId);
      consentEpoch.current += 1;
      setClaudeConsent({
        providerId,
        present: Boolean(descriptor?.available),
        nonce: `claude-consent-${consentEpoch.current}`,
        epoch: consentEpoch.current,
      });
      return;
    }
    void onConfirm(providerId);
  };

  return (
    <div className="h-full w-full bg-[var(--ct-bg)]" data-testid="first-run-general-picker">
      <AgentProviderPicker
        headline="Welcome to Domios"
        subhead="Pick the agent that runs your General tab. You can change it later in Settings."
        providers={eligibleProviders}
        providersLoading={providersLoading}
        confirmLabel="Start General agent"
        busy={busy}
        retry={Boolean(error)}
        onConfirm={handleConfirm}
        onInstall={onInstall}
        progress={progress}
        navigation={navigation}
        home={home}
        belowConfirm={analyticsOn && <AnalyticsNote />}
      >
        {providersError && !providersLoading && <InlineErrorNotice error={providersError} operation="loading agent providers" blocking />}
        {claudeConsent && (
          <ClaudeFirstRunConsent
            key={`${claudeConsent.nonce}:${claudeConsent.epoch}`}
            binding={{
              tabId: home?.tabId ?? "first-run",
              nonce: claudeConsent.nonce,
              epoch: claudeConsent.epoch,
            }}
            providerPresent={claudeConsent.present}
            busy={busy}
            onCancel={() => setClaudeConsent(null)}
            onComplete={() => {
              const targetProvider = claudeConsent.providerId;
              setClaudeConsent(null);
              void onConfirm(targetProvider);
            }}
          />
        )}
        <FirstRunSetupProgress phase={phase} />
        {error && <FirstRunErrorBlock error={error} failedProvider={failedProvider} installFailed={Boolean(failedInstallProviderId)} prerequisites={failedInstallPrerequisites} />}
      </AgentProviderPicker>
    </div>
  );
}

/** "Product analytics is on" under the confirm button, with a link to its setting. */
export function AnalyticsNote() {
  return <p className="inline-flex items-center gap-1.5 text-[11px] text-[color-mix(in_srgb,var(--ct-muted-fg)_70%,transparent)]"><ChartColumn size={12} aria-hidden="true" /><span>Product analytics is on. Turn off in <a className="underline" href="#settings/general" onClick={event => {
    event.preventDefault();
    window.dispatchEvent(new CustomEvent("codeterm:open-panel", { detail: { panel: "settings:general" } }));
  }}>Settings</a>.</span></p>;
}

/** A failed first start or install: the reason, any missing prerequisite and the manual command, framed as one
 *  problem in the danger tone so it never reads as ordinary copy. */
export function FirstRunErrorBlock({ error, failedProvider, installFailed, prerequisites }: {
  error: string;
  failedProvider: ProviderDescriptor | null;
  installFailed: boolean;
  prerequisites: Array<{ binary: string; hint: string }>;
}) {
  return <div data-testid="first-run-error" role="group" aria-label="Setup problem" className="flex w-full max-w-lg flex-col gap-2.5 rounded-xl border border-[color-mix(in_srgb,var(--ct-red)_28%,transparent)] bg-[color-mix(in_srgb,var(--ct-red)_6%,transparent)] p-3.5 text-left">
    <InlineErrorNotice
      error={error}
      description={installFailed ? {
        title: `${failedProvider?.display_name ?? "Provider"} could not be installed`,
        cause: error,
        actions: ["retry"],
        raw: error,
      } : undefined}
      operation="setting up the General agent"
      blocking
    />
    <ProviderPrerequisitesNotice prerequisites={prerequisites} />
    {installFailed && failedProvider?.install_command && (
      <div aria-label="Manual install command" role="region" className="w-full min-w-0 text-left">
        <p className="mb-1 text-xs text-[var(--ct-muted-fg)]">Install manually, then click Retry or Re-check:</p>
        <CodeBlock
          text={failedProvider.install_command}
          language={installerShellLanguage(failedProvider.install_command)}
          wrapLines
        />
      </div>
    )}
  </div>;
}

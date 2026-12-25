import { InlineErrorNotice } from "../shared/ErrorNotice";
import { ProviderPrerequisitesNotice } from "../shared/ProviderPrerequisitesNotice";
import { CodeBlock } from "@codeterm/chat-ui/CodeBlock";
import { ChartColumn } from "lucide-react";
import { useMemo, useState } from "react";
import { invoke } from "../../lib/bridge";
import { authoredCause, describeError, isAuthoredCause } from "../../lib/describeError";
import type { FirstRunConsentContext, FirstRunConsentDecision } from "../../lib/claudeOnboardingFlow";
import type { ProviderDescriptor } from "../../lib/types";
import { installerShellLanguage } from "../../lib/providerCli";
import { AgentProviderPicker } from "./AgentProviderPicker";
import { ClaudeFirstRunConsent } from "./ClaudeFirstRunConsent";
import { generalAgentProviders, providerAvailability } from "./preselectProvider";
import { usePickerNavigation, type TabRef } from "./pickerNavigation";
import { useFirstRunStart } from "./useFirstRunStart";
import { FirstRunSetupProgress } from "./FirstRunSetupProgress";
import { useAnalyticsConsent } from "../Settings/useAnalyticsConsent";
import { t } from "../../i18n";

interface PendingOnboardingPrompt {
  providerId: string;
  providerName: string;
  present: boolean;
  install: boolean;
  context: FirstRunConsentContext;
}

export function FirstRunGeneralPicker({ providers, providersLoading = false, providersError, home }: {
  providers: ProviderDescriptor[];
  providersLoading?: boolean;
  providersError?: string | null;
  home?: TabRef;
}) {
  const eligibleProviders = useMemo(() => generalAgentProviders(providers), [providers]);
  const navigation = usePickerNavigation();
  const { enabled: analyticsOn } = useAnalyticsConsent();

  const { busy, phase, error, failedInstallProviderId, failedInstallPrerequisites, progress, onConfirm } = useFirstRunStart(navigation.show);
  const [onboardingPrompt, setOnboardingPrompt] = useState<PendingOnboardingPrompt | null>(null);
  const [preparingConsent, setPreparingConsent] = useState(false);
  const [consentPrepError, setConsentPrepError] = useState<string | null>(null);
  const failedProvider = failedInstallProviderId
    ? eligibleProviders.find((provider) => provider.id === failedInstallProviderId) ?? null
    : null;

  const handleConfirm = async (providerId: string, install = false) => {
    const descriptor = eligibleProviders.find((p) => p.id === providerId);
    setConsentPrepError(null);
    // Core drives onboarding strictly from provider-declared capability, never provider IDs.
    if (!descriptor?.first_run_onboarding) {
      setOnboardingPrompt(null);
      void onConfirm(providerId, install);
      return;
    }
    setPreparingConsent(true);
    try {
      const context = await invoke<FirstRunConsentContext>("prepare_general_agent_first_run", {
        providerId,
      });
      if (!context.requiredSteps || context.requiredSteps.length === 0) {
        setOnboardingPrompt(null);
        void onConfirm(providerId, install);
        return;
      }
      setOnboardingPrompt({
        providerId,
        providerName: descriptor.display_name,
        present: providerAvailability(descriptor) === "available",
        install,
        context,
      });
    } catch (failure) {
      setOnboardingPrompt(null);
      setConsentPrepError(
        failure instanceof Error
          ? failure.message
          : typeof failure === "string"
            ? failure
            : authoredCause(t("The setup could not be prepared. Try again.")),
      );
    } finally {
      setPreparingConsent(false);
    }
  };

  const handleOnboardingComplete = (decision: FirstRunConsentDecision) => {
    if (!onboardingPrompt) return;
    const { providerId: targetProvider, install } = onboardingPrompt;
    setOnboardingPrompt(null);
    void onConfirm(targetProvider, install, decision);
  };

  const combinedError = error ?? consentPrepError;

  return (
    <div className="h-full w-full bg-[var(--ct-bg)]" data-testid="first-run-general-picker">
      <AgentProviderPicker
        presentation="welcome"
        headline={t("Welcome to Domios")}
        subhead={t("Pick the agent that runs your General tab. You can change it later in Settings.")}
        providers={eligibleProviders}
        providersLoading={providersLoading}
        confirmLabel={t("Start General agent")}
        busy={busy || preparingConsent}
        installing={phase === "installing"}
        retry={Boolean(combinedError)}
        onConfirm={(providerId) => { void handleConfirm(providerId, false); }}
        onInstall={(providerId) => { void handleConfirm(providerId, true); }}
        progress={progress}
        navigation={navigation}
        home={home}
        belowConfirm={analyticsOn && <AnalyticsNote />}
      >
        {providersError && !providersLoading && <InlineErrorNotice error={providersError} operation="loading agent providers" blocking />}
        {onboardingPrompt && (
          <ClaudeFirstRunConsent
            key={`${onboardingPrompt.context.binding.nonce}:${onboardingPrompt.context.binding.epoch}`}
            providerName={onboardingPrompt.providerName}
            binding={onboardingPrompt.context.binding}
            requiredSteps={onboardingPrompt.context.requiredSteps}
            providerPresent={onboardingPrompt.present}
            busy={busy}
            onCancel={() => setOnboardingPrompt(null)}
            onComplete={handleOnboardingComplete}
          />
        )}
        <FirstRunSetupProgress phase={phase} quiet />
        {combinedError && (
          <FirstRunErrorBlock
            error={combinedError}
            failedProvider={failedProvider}
            installFailed={Boolean(failedInstallProviderId)}
            prerequisites={failedInstallPrerequisites}
          />
        )}
      </AgentProviderPicker>
    </div>
  );
}

/** "Product analytics is on" under the confirm button, with a link to its setting. */
export function AnalyticsNote() {
  const openSettings = (event: React.MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    window.dispatchEvent(new CustomEvent("codeterm:open-panel", { detail: { panel: "settings:general" } }));
  };
  const [before, after = ""] = t("Product analytics is on. Turn off in {settings}.").split("{settings}");
  return <p className="inline-flex items-center gap-1.5 text-[11px] text-[color-mix(in_srgb,var(--ct-muted-fg)_70%,transparent)]"><ChartColumn size={12} aria-hidden="true" /><span>{before}<a className="underline" href="#settings/general" onClick={openSettings}>{t("Settings", undefined, "analytics-note-link")}</a>{after}</span></p>;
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
        title: t("{provider} could not be installed", { provider: failedProvider?.display_name ?? t("Provider") }),
        cause: isAuthoredCause(error) ? describeError(error).title : error,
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

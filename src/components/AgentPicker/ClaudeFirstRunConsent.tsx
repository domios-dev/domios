import { useState } from "react";
import { Button } from "../shared/Button";
import {
  applyOnboardingDecision,
  createClaudeOnboardingState,
  nextRequiredOnboardingStep,
  onboardingReadyForInference,
  retryDeclinedOnboarding,
  toFirstRunConsentDecision,
  type ClaudeOnboardingState,
  type ClaudeOnboardingStep,
  type FirstRunConsentDecision,
  type OnboardingBinding,
  type OnboardingOption,
} from "../../lib/claudeOnboardingFlow";

const STEP_COPY: Record<
  ClaudeOnboardingStep,
  { title: string; body: string; options: readonly OnboardingOption[] }
> = {
  theme: {
    title: "Choose appearance",
    body: "Select your theme preference before initializing your workspace.",
    options: [
      { id: "dark", label: "Dark" },
      { id: "light", label: "Light" },
      { id: "system", label: "Match system" },
    ],
  },
  security_acknowledgement: {
    title: "Review security notice",
    body: "This agent can inspect files and propose edits or commands in your workspace. Review tool actions before approving them.",
    options: [
      { id: "accept", label: "I understand" },
      { id: "decline", label: "Decline" },
    ],
  },
  directory_trust: {
    title: "Trust this workspace directory?",
    body: "Explicit directory trust is required before accessing files or project settings. Declining keeps unsafe actions blocked.",
    options: [
      { id: "trust", label: "Yes, trust this directory" },
      { id: "decline", label: "No, do not trust" },
    ],
  },
  environment_setup: {
    title: "Configure environment helpers?",
    body: "Configure shell and hook integration now, or choose Not now to continue without modifying your provider settings.",
    options: [
      { id: "not_now", label: "Not now" },
      { id: "configure", label: "Configure environment" },
    ],
  },
  bypass_warning: {
    title: "Confirm permission mode warning",
    body: "Bypassing permission prompts allows unattended tool execution. Confirm only if you accept that risk for this workspace.",
    options: [
      { id: "accept", label: "Acknowledge warning and continue" },
      { id: "decline", label: "Decline" },
    ],
  },
};

export interface ClaudeFirstRunConsentProps {
  providerName?: string;
  binding: OnboardingBinding;
  requiredSteps: readonly ClaudeOnboardingStep[];
  providerPresent: boolean;
  busy?: boolean;
  onComplete: (decision: FirstRunConsentDecision) => void;
  onCancel: () => void;
}

export function ClaudeFirstRunConsent({
  providerName = "Agent",
  binding,
  requiredSteps,
  providerPresent,
  busy = false,
  onComplete,
  onCancel,
}: ClaudeFirstRunConsentProps) {
  const [flowState, setFlowState] = useState<ClaudeOnboardingState>(() =>
    createClaudeOnboardingState({
      binding,
      providerPresent,
      requiredSteps,
    }),
  );
  const [error, setError] = useState<string | null>(null);

  const step = nextRequiredOnboardingStep(flowState);

  const choose = (selectedOptionId: string) => {
    if (!step || busy) return;
    const result = applyOnboardingDecision(flowState, {
      binding,
      step,
      selectedOptionId,
      presentedOptions: STEP_COPY[step].options,
    });
    if (!result.ok) {
      setError(result.error ?? "Choice rejected");
      return;
    }
    setError(null);
    setFlowState(result.state);
    if (onboardingReadyForInference(result.state)) {
      onComplete(toFirstRunConsentDecision(result.state));
    }
  };

  const retry = () => {
    const result = retryDeclinedOnboarding(flowState, binding);
    if (!result.ok) {
      setError(result.error ?? "Retry rejected");
      return;
    }
    setError(null);
    setFlowState(result.state);
  };

  if (flowState.declined) {
    return (
      <section
        role="region"
        aria-label={`${providerName} setup declined`}
        data-testid="claude-first-run-consent"
        className="flex w-full max-w-lg flex-col gap-3 rounded-xl border border-[var(--ct-border)] bg-[var(--ct-surface)] p-4 text-left"
      >
        <h2 className="m-0 text-sm font-semibold text-[var(--ct-fg)]">
          Consent declined — {providerName} setup paused
        </h2>
        <p className="m-0 text-xs text-[var(--ct-muted-fg)]">
          No directory trust or permission consent was saved, and unsafe actions remain deferred.
        </p>
        {error && <p role="alert" className="m-0 text-xs text-[var(--ct-red)]">{error}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" size="sm" disabled={busy} onClick={retry}>
            Retry setup
          </Button>
          <Button variant="ghost" size="sm" disabled={busy} onClick={onCancel}>
            Back to providers
          </Button>
        </div>
      </section>
    );
  }

  if (!step) return null;
  const copy = STEP_COPY[step];

  return (
    <section
      role="region"
      aria-label={`${providerName} first-run setup`}
      data-testid="claude-first-run-consent"
      data-onboarding-step={step}
      className="flex w-full max-w-lg flex-col gap-3 rounded-xl border border-[var(--ct-border)] bg-[var(--ct-surface)] p-4 text-left"
    >
      <h2 className="m-0 text-sm font-semibold text-[var(--ct-fg)]">{copy.title}</h2>
      <p className="m-0 text-xs text-[var(--ct-muted-fg)]">{copy.body}</p>
      {step === "directory_trust" && (
        <p className="m-0 break-all font-mono text-[11px] text-[var(--ct-muted-fg)]">
          Workspace: {binding.workspaceCwd}
        </p>
      )}
      {error && <p role="alert" className="m-0 text-xs text-[var(--ct-red)]">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {copy.options.map((opt, idx) => (
          <Button
            key={opt.id}
            variant={idx === 0 ? "primary" : "ghost"}
            size="sm"
            disabled={busy}
            onClick={() => choose(opt.id)}
          >
            {opt.label}
          </Button>
        ))}
        <Button variant="ghost" size="sm" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </section>
  );
}

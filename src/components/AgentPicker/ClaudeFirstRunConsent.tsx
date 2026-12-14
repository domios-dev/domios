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

const RESTART_QUESTIONS = "That answer could not be used. Press Cancel and start again.";

interface StepCopy {
  title: string;
  body: readonly string[];
  options: readonly OnboardingOption[];
}

function stepCopy(step: ClaudeOnboardingStep, providerName: string): StepCopy {
  switch (step) {
    case "theme":
      return {
        title: `Which colors should ${providerName} use?`,
        body: [`This sets the theme ${providerName} uses in a terminal. Domios keeps its own colors.`],
        options: [
          { id: "dark", label: "Dark" },
          { id: "light", label: "Light" },
          { id: "system", label: "Match system" },
        ],
      };
    case "security_acknowledgement":
      return {
        title: `What ${providerName} can do`,
        body: [`${providerName} can read and change files and run commands on this computer. It can make mistakes, so check what it does.`],
        options: [
          { id: "accept", label: "Continue" },
          { id: "decline", label: "Not now" },
        ],
      };
    case "environment_setup":
      return {
        title: `Let Domios follow ${providerName} in terminal tabs?`,
        body: [
          `Domios would add a few small hooks to your ${providerName} settings file. They tell Domios when a session starts, stops or waits for your permission, so a terminal tab shows the right status and can notify you.`,
          "Your own settings and hooks stay as they are. Chat works either way. You can add or remove the hooks later in Settings, Agents, ${providerName}, Harness integration.",
        ],
        options: [
          { id: "not_now", label: "Not now" },
          { id: "configure", label: "Add the hooks" },
        ],
      };
    case "bypass_warning":
      return {
        title: `Start ${providerName} without permission questions?`,
        body: [`${providerName} is set to run commands and change files without asking you first.`],
        options: [
          { id: "accept", label: "Start without questions" },
          { id: "decline", label: "Not now" },
        ],
      };
  }
}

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
      presentedOptions: stepCopy(step, providerName).options,
    });
    if (!result.ok) {
      setError(RESTART_QUESTIONS);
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
      setError(RESTART_QUESTIONS);
      return;
    }
    setError(null);
    setFlowState(result.state);
  };

  if (flowState.declined) {
    return (
      <section
        role="region"
        aria-label={`${providerName} not started`}
        data-testid="claude-first-run-consent"
        className="flex w-full max-w-lg flex-col gap-3 rounded-xl border border-[var(--ct-border)] bg-[var(--ct-surface)] p-4 text-left"
      >
        <h2 className="m-0 text-sm font-semibold text-[var(--ct-fg)]">
          {providerName} was not started
        </h2>
        <p className="m-0 text-xs text-[var(--ct-muted-fg)]">
          Nothing was changed on this computer. You can go through the questions again or pick another harness.
        </p>
        {error && <p role="alert" className="m-0 text-xs text-[var(--ct-red)]">{error}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" size="sm" disabled={busy} onClick={retry}>
            Ask me again
          </Button>
          <Button variant="ghost" size="sm" disabled={busy} onClick={onCancel}>
            Back to the list
          </Button>
        </div>
      </section>
    );
  }

  if (!step) return null;
  const copy = stepCopy(step, providerName);

  return (
    <section
      role="region"
      aria-label={`${providerName} first-run setup`}
      data-testid="claude-first-run-consent"
      data-onboarding-step={step}
      className="flex w-full max-w-lg flex-col gap-3 rounded-xl border border-[var(--ct-border)] bg-[var(--ct-surface)] p-4 text-left"
    >
      <h2 className="m-0 text-sm font-semibold text-[var(--ct-fg)]">{copy.title}</h2>
      {copy.body.map((text) => (
        <p key={text} className="m-0 text-xs text-[var(--ct-muted-fg)]">{text}</p>
      ))}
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

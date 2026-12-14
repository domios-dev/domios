export type ClaudeOnboardingStep =
  | "theme"
  | "security_acknowledgement"
  | "directory_trust"
  | "environment_setup"
  | "bypass_warning";

export interface OnboardingBinding {
  tabId: string;
  nonce: string;
  epoch: number;
}

export interface OnboardingOption {
  id: string;
  label: string;
}

export interface ClaudeOnboardingState {
  binding: OnboardingBinding;
  providerPresent: boolean;
  offerWhenAbsent: boolean;
  requiresBypassWarning: boolean;
  theme: string | null;
  securityAcknowledged: boolean;
  directoryTrusted: boolean | null;
  environmentChoice: "configure" | "not_now" | null;
  bypassAcknowledged: boolean;
  declined: boolean;
  unsafeActionsDeferred: boolean;
}

export interface OnboardingStepResult {
  ok: boolean;
  state: ClaudeOnboardingState;
  error?: string;
  persistedConsent: boolean;
}

export function createClaudeOnboardingState(params: {
  binding: OnboardingBinding;
  providerPresent: boolean;
  requiresBypassWarning: boolean;
}): ClaudeOnboardingState {
  return {
    binding: { ...params.binding },
    providerPresent: params.providerPresent,
    offerWhenAbsent: true,
    requiresBypassWarning: params.requiresBypassWarning,
    theme: null,
    securityAcknowledged: false,
    directoryTrusted: null,
    environmentChoice: null,
    bypassAcknowledged: false,
    declined: false,
    unsafeActionsDeferred: true,
  };
}

export function nextRequiredOnboardingStep(
  state: ClaudeOnboardingState,
): ClaudeOnboardingStep | null {
  if (!state.theme) return "theme";
  if (!state.securityAcknowledged) return "security_acknowledgement";
  if (state.directoryTrusted !== true) return "directory_trust";
  if (!state.environmentChoice) return "environment_setup";
  if (state.requiresBypassWarning && !state.bypassAcknowledged) return "bypass_warning";
  return null;
}

export function onboardingReadyForInference(state: ClaudeOnboardingState): boolean {
  return (
    !state.declined
    && !state.unsafeActionsDeferred
    && nextRequiredOnboardingStep(state) === null
  );
}

/**
 * Pure structured-UI transition for Claude first-run onboarding.
 * Never guesses on unknown steps, never accepts reordered/ambiguous option indices,
 * rejects stale `(tabId, nonce, epoch)` bindings, and keeps unsafe actions deferred until consent.
 */
export function applyOnboardingDecision(
  current: ClaudeOnboardingState,
  decision: {
    binding: OnboardingBinding;
    step: string;
    selectedOptionId: string;
    presentedOptions: readonly OnboardingOption[];
  },
): OnboardingStepResult {
  if (
    decision.binding.tabId !== current.binding.tabId
    || decision.binding.nonce !== current.binding.nonce
    || decision.binding.epoch !== current.binding.epoch
  ) {
    return {
      ok: false,
      state: current,
      error: "Stale onboarding binding rejected; consent not granted",
      persistedConsent: false,
    };
  }

  const expectedStep = nextRequiredOnboardingStep(current);
  if (!expectedStep || decision.step !== expectedStep) {
    return {
      ok: false,
      state: current,
      error: `Unexpected or out-of-order onboarding step '${decision.step}' (expected '${expectedStep ?? "none"}')`,
      persistedConsent: false,
    };
  }

  const optionIds = decision.presentedOptions.map((o) => o.id);
  const uniqueIds = new Set(optionIds);
  if (uniqueIds.size !== optionIds.length || !uniqueIds.has(decision.selectedOptionId)) {
    return {
      ok: false,
      state: current,
      error: "Ambiguous or unknown onboarding choice rejected",
      persistedConsent: false,
    };
  }

  const next: ClaudeOnboardingState = { ...current, declined: false };
  switch (expectedStep) {
    case "theme": {
      if (!["dark", "light", "system"].includes(decision.selectedOptionId)) {
        return {
          ok: false,
          state: current,
          error: "Unsupported theme choice",
          persistedConsent: false,
        };
      }
      next.theme = decision.selectedOptionId;
      return { ok: true, state: next, persistedConsent: false };
    }
    case "security_acknowledgement": {
      if (decision.selectedOptionId === "decline") {
        next.securityAcknowledged = false;
        next.declined = true;
        next.unsafeActionsDeferred = true;
        return { ok: true, state: next, persistedConsent: false };
      }
      if (decision.selectedOptionId !== "accept") {
        return {
          ok: false,
          state: current,
          error: "Unknown security acknowledgement choice",
          persistedConsent: false,
        };
      }
      next.securityAcknowledged = true;
      return { ok: true, state: next, persistedConsent: false };
    }
    case "directory_trust": {
      if (decision.selectedOptionId === "decline") {
        next.directoryTrusted = false;
        next.declined = true;
        next.unsafeActionsDeferred = true;
        return { ok: true, state: next, persistedConsent: false };
      }
      if (decision.selectedOptionId !== "trust") {
        return {
          ok: false,
          state: current,
          error: "Unknown directory trust choice",
          persistedConsent: false,
        };
      }
      next.directoryTrusted = true;
      return { ok: true, state: next, persistedConsent: true };
    }
    case "environment_setup": {
      if (decision.selectedOptionId !== "not_now" && decision.selectedOptionId !== "configure") {
        return {
          ok: false,
          state: current,
          error: "Unknown environment setup choice",
          persistedConsent: false,
        };
      }
      next.environmentChoice = decision.selectedOptionId;
      if (!next.requiresBypassWarning) {
        next.unsafeActionsDeferred = false;
      }
      return { ok: true, state: next, persistedConsent: false };
    }
    case "bypass_warning": {
      if (decision.selectedOptionId === "decline") {
        next.bypassAcknowledged = false;
        next.declined = true;
        next.unsafeActionsDeferred = true;
        return { ok: true, state: next, persistedConsent: false };
      }
      if (decision.selectedOptionId !== "accept") {
        return {
          ok: false,
          state: current,
          error: "Unknown bypass warning choice",
          persistedConsent: false,
        };
      }
      next.bypassAcknowledged = true;
      next.unsafeActionsDeferred = false;
      return { ok: true, state: next, persistedConsent: true };
    }
  }
}

export function retryDeclinedOnboarding(
  current: ClaudeOnboardingState,
  binding: OnboardingBinding,
): OnboardingStepResult {
  if (
    binding.tabId !== current.binding.tabId
    || binding.nonce !== current.binding.nonce
    || binding.epoch !== current.binding.epoch
  ) {
    return {
      ok: false,
      state: current,
      error: "Stale onboarding retry binding rejected",
      persistedConsent: false,
    };
  }
  return {
    ok: true,
    state: {
      ...current,
      declined: false,
      unsafeActionsDeferred: true,
    },
    persistedConsent: false,
  };
}

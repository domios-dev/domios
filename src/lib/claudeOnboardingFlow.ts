export type ClaudeOnboardingStep =
  | "theme"
  | "security_acknowledgement"
  | "directory_trust"
  | "environment_setup"
  | "bypass_warning";

export interface OnboardingBinding {
  tabId: string;
  nonce: string;
  workspaceCwd: string;
  epoch: number;
}

export interface FirstRunConsentContext {
  providerId: string;
  binding: OnboardingBinding;
  requiredSteps: ClaudeOnboardingStep[];
}

export interface FirstRunConsentDecision {
  binding: OnboardingBinding;
  theme?: "dark" | "light" | "system" | null;
  securityAcknowledged: boolean;
  directoryTrusted: boolean;
  environmentChoice?: "configure" | "not_now" | null;
  bypassAcknowledged: boolean;
}

export interface OnboardingOption {
  id: string;
  label: string;
}

export interface ClaudeOnboardingState {
  binding: OnboardingBinding;
  providerPresent: boolean;
  offerWhenAbsent: boolean;
  requiredSteps: readonly ClaudeOnboardingStep[];
  requiresBypassWarning: boolean;
  theme: "dark" | "light" | "system" | null;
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

const VALID_STEPS: ReadonlySet<string> = new Set([
  "theme",
  "security_acknowledgement",
  "directory_trust",
  "environment_setup",
  "bypass_warning",
]);

function bindingsEqual(a: OnboardingBinding, b: OnboardingBinding): boolean {
  return (
    a.tabId === b.tabId
    && a.nonce === b.nonce
    && a.workspaceCwd === b.workspaceCwd
    && a.epoch === b.epoch
  );
}

export function createClaudeOnboardingState(params: {
  binding: OnboardingBinding;
  providerPresent: boolean;
  requiredSteps?: readonly ClaudeOnboardingStep[];
  requiresBypassWarning?: boolean;
}): ClaudeOnboardingState {
  const requiredSteps: ClaudeOnboardingStep[] = params.requiredSteps
    ? params.requiredSteps.filter((step): step is ClaudeOnboardingStep => VALID_STEPS.has(step))
    : [
        "theme",
        "security_acknowledgement",
        "directory_trust",
        "environment_setup",
        ...(params.requiresBypassWarning ? (["bypass_warning"] as const) : []),
      ];
  return {
    binding: { ...params.binding },
    providerPresent: params.providerPresent,
    offerWhenAbsent: true,
    requiredSteps,
    requiresBypassWarning: requiredSteps.includes("bypass_warning"),
    theme: null,
    securityAcknowledged: false,
    directoryTrusted: null,
    environmentChoice: null,
    bypassAcknowledged: false,
    declined: false,
    unsafeActionsDeferred: requiredSteps.length > 0,
  };
}

function isStepSatisfied(state: ClaudeOnboardingState, step: ClaudeOnboardingStep): boolean {
  switch (step) {
    case "theme":
      return state.theme !== null;
    case "security_acknowledgement":
      return state.securityAcknowledged;
    case "directory_trust":
      return state.directoryTrusted === true;
    case "environment_setup":
      return state.environmentChoice !== null;
    case "bypass_warning":
      return state.bypassAcknowledged;
  }
}

export function nextRequiredOnboardingStep(
  state: ClaudeOnboardingState,
): ClaudeOnboardingStep | null {
  for (const step of state.requiredSteps) {
    if (!isStepSatisfied(state, step)) return step;
  }
  return null;
}

export function onboardingReadyForInference(state: ClaudeOnboardingState): boolean {
  return (
    !state.declined
    && !state.unsafeActionsDeferred
    && nextRequiredOnboardingStep(state) === null
  );
}

export function toFirstRunConsentDecision(
  state: ClaudeOnboardingState,
): FirstRunConsentDecision {
  return {
    binding: { ...state.binding },
    theme: state.theme,
    securityAcknowledged: state.securityAcknowledged,
    directoryTrusted: state.directoryTrusted === true,
    environmentChoice: state.environmentChoice,
    bypassAcknowledged: state.bypassAcknowledged,
  };
}

export function applyOnboardingDecision(
  current: ClaudeOnboardingState,
  decision: {
    binding: OnboardingBinding;
    step: string;
    selectedOptionId: string;
    presentedOptions: readonly OnboardingOption[];
  },
): OnboardingStepResult {
  if (!bindingsEqual(decision.binding, current.binding)) {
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
  let persistedConsent = false;
  switch (expectedStep) {
    case "theme": {
      if (
        decision.selectedOptionId !== "dark"
        && decision.selectedOptionId !== "light"
        && decision.selectedOptionId !== "system"
      ) {
        return { ok: false, state: current, error: "Unsupported theme choice", persistedConsent: false };
      }
      next.theme = decision.selectedOptionId;
      break;
    }
    case "security_acknowledgement": {
      if (decision.selectedOptionId === "decline") {
        next.securityAcknowledged = false;
        next.declined = true;
        next.unsafeActionsDeferred = true;
        return { ok: true, state: next, persistedConsent: false };
      }
      if (decision.selectedOptionId !== "accept") {
        return { ok: false, state: current, error: "Unknown security acknowledgement choice", persistedConsent: false };
      }
      next.securityAcknowledged = true;
      break;
    }
    case "directory_trust": {
      if (decision.selectedOptionId === "decline") {
        next.directoryTrusted = false;
        next.declined = true;
        next.unsafeActionsDeferred = true;
        return { ok: true, state: next, persistedConsent: false };
      }
      if (decision.selectedOptionId !== "trust") {
        return { ok: false, state: current, error: "Unknown directory trust choice", persistedConsent: false };
      }
      next.directoryTrusted = true;
      persistedConsent = true;
      break;
    }
    case "environment_setup": {
      if (decision.selectedOptionId !== "not_now" && decision.selectedOptionId !== "configure") {
        return { ok: false, state: current, error: "Unknown environment setup choice", persistedConsent: false };
      }
      next.environmentChoice = decision.selectedOptionId;
      break;
    }
    case "bypass_warning": {
      if (decision.selectedOptionId === "decline") {
        next.bypassAcknowledged = false;
        next.declined = true;
        next.unsafeActionsDeferred = true;
        return { ok: true, state: next, persistedConsent: false };
      }
      if (decision.selectedOptionId !== "accept") {
        return { ok: false, state: current, error: "Unknown bypass warning choice", persistedConsent: false };
      }
      next.bypassAcknowledged = true;
      persistedConsent = true;
      break;
    }
  }

  if (nextRequiredOnboardingStep(next) === null) {
    next.unsafeActionsDeferred = false;
  }
  return { ok: true, state: next, persistedConsent };
}

export function retryDeclinedOnboarding(
  current: ClaudeOnboardingState,
  binding: OnboardingBinding,
): OnboardingStepResult {
  if (!bindingsEqual(binding, current.binding)) {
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

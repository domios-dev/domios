import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import {
  applyOnboardingDecision,
  createClaudeOnboardingState,
} from "../../lib/claudeOnboardingFlow";
import { ClaudeFirstRunConsent } from "./ClaudeFirstRunConsent";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function clickButton(host: HTMLElement, label: string) {
  const btn = Array.from(host.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === label,
  );
  expect(btn, `expected button "${label}"`).toBeTruthy();
  btn!.click();
}

describe("ClaudeFirstRunConsent", () => {
  it("omits irrelevant bypass warning, pauses on a declined notice, retries, and forwards exact host-bound consent decision", async () => {
    const onComplete = vi.fn();
    const onCancel = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const binding = {
      tabId: "first-run-tab",
      nonce: "host-nonce-1",
      workspaceCwd: "C:/Users/User/.domios-dev/general",
      epoch: 3,
    };
    try {
      await act(async () => {
        root.render(
          <ClaudeFirstRunConsent
            providerName="Claude Code"
            binding={binding}
            requiredSteps={[
              "theme",
              "security_acknowledgement",
              "environment_setup",
            ]}
            providerPresent={true}
            onComplete={onComplete}
            onCancel={onCancel}
          />,
        );
      });

      await act(async () => clickButton(host, "Dark"));
      await act(async () => clickButton(host, "Not now"));
      expect(onComplete).not.toHaveBeenCalled();

      await act(async () => clickButton(host, "Ask me again"));
      await act(async () => clickButton(host, "Continue"));
      await act(async () => clickButton(host, "Add the hooks"));

      // Completes directly without showing an irrelevant bypass warning step.
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(onComplete.mock.calls[0][0]).toEqual({
        binding,
        theme: "dark",
        securityAcknowledged: true,
        environmentChoice: "configure",
        bypassAcknowledged: false,
      });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("refuses stale workspace/epoch bindings without persisting consent", () => {
    const binding = {
      tabId: "first-run-tab",
      nonce: "host-nonce-2",
      workspaceCwd: "/home/user/.domios/general",
      epoch: 5,
    };
    const state = createClaudeOnboardingState({
      binding,
      providerPresent: true,
      requiredSteps: ["security_acknowledgement"],
    });
    const staleWorkspace = applyOnboardingDecision(state, {
      binding: { ...binding, workspaceCwd: "/other/dir" },
      step: "security_acknowledgement",
      selectedOptionId: "accept",
      presentedOptions: [
        { id: "accept", label: "Yes" },
        { id: "decline", label: "No" },
      ],
    });
    expect(staleWorkspace.ok).toBe(false);
    expect(staleWorkspace.persistedConsent).toBe(false);
    expect(staleWorkspace.state.securityAcknowledged).toBe(false);
  });
});

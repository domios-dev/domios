import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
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
  it("defers completion when directory trust is declined, then completes after retry and full consent", async () => {
    const onComplete = vi.fn();
    const onCancel = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <ClaudeFirstRunConsent
            binding={{ tabId: "first-run", nonce: "n-1", epoch: 1 }}
            providerPresent={true}
            onComplete={onComplete}
            onCancel={onCancel}
          />,
        );
      });

      await act(async () => clickButton(host, "Dark"));
      await act(async () => clickButton(host, "I understand"));
      await act(async () => clickButton(host, "No, do not trust"));

      expect(onComplete).not.toHaveBeenCalled();
      expect(host.textContent).toContain("Consent declined");

      await act(async () => clickButton(host, "Retry setup"));
      await act(async () => clickButton(host, "Yes, trust this directory"));
      await act(async () => clickButton(host, "Not now"));
      expect(onComplete).not.toHaveBeenCalled();

      await act(async () => clickButton(host, "Acknowledge warning and continue"));
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(onComplete.mock.calls[0][0]).toMatchObject({
        theme: "dark",
        securityAcknowledged: true,
        directoryTrusted: true,
        environmentChoice: "not_now",
        bypassAcknowledged: true,
        unsafeActionsDeferred: false,
      });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

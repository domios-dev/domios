import { act, memo, useCallback, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../lib/daemonRuntime", () => ({
  selectedDaemonTransport: { localJson: vi.fn(async () => ({ requests: [] })) },
}));
vi.mock("../../lib/bridge", () => ({ listen: vi.fn(async () => () => {}) }));

import {
  SecureInputContext,
  SecureInputDockedTabsContext,
  SecureInputProvider,
  useTabSecureInput,
  type SecureInputContextValue,
} from "./SecureInputContext";
import type { SecureInputRequestView } from "./SecureInputRequestCard";
import { SecureInputRequestHost } from "./SecureInputRequestHost";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function sampleRequest(
  overrides: Partial<SecureInputRequestView> = {},
): SecureInputRequestView {
  return {
    requestId: "sir_dock_1",
    targetInstallationId: "inst-local",
    targetMachineName: "local",
    isRemote: false,
    consumer: { type: "provider_login", tab_id: "tab-active" },
    targetLabel: "provider-login:tab-active",
    kind: "code",
    reason: "Enter the one-time sign-in code",
    status: "pending",
    requesterTabId: "tab-active",
    createdAtMs: 1_000,
    expiresAtMs: 301_000,
    ...overrides,
  };
}

function ComposerHarness({
  tabId,
  isActive = true,
  onPlainSend,
}: {
  tabId: string;
  isActive?: boolean;
  onPlainSend: (text: string) => void;
}) {
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const returnFocus = useCallback(() => composerRef.current?.focus(), []);
  const secureInput = useTabSecureInput(tabId, isActive, returnFocus);
  const [draft, setDraft] = useState("");
  return (
    <div>
      {secureInput.dock}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          secureInput.notePlainChatSubmitted();
          onPlainSend(draft);
          setDraft("");
        }}
      >
        <textarea
          ref={composerRef}
          aria-label="Chat composer"
          placeholder={secureInput.composerPlaceholder ?? "Ask anything"}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <button type="submit">Send chat</button>
      </form>
    </div>
  );
}

function ProviderHarness({
  requests,
  children,
}: {
  requests: SecureInputRequestView[];
  children: React.ReactNode;
}) {
  const [dockedTabIds, setDockedTabIds] = useState<Set<string>>(() => new Set());
  const setTabDocked = useCallback((tabId: string, docked: boolean) => {
    setDockedTabIds((prev) => {
      if (prev.has(tabId) === docked) return prev;
      const next = new Set(prev);
      if (docked) next.add(tabId);
      else next.delete(tabId);
      return next;
    });
  }, []);
  const ctx: SecureInputContextValue = {
    requests,
    dismissedIds: new Set(),
    submit: vi.fn(
      async (
        _requestId: string,
        _value: string,
        _expectedInstallationId: string,
      ): Promise<SecureInputRequestView> => sampleRequest({ status: "delivered" }),
    ),
    refuse: vi.fn(async (_requestId: string) => {}),
    refreshBrowserAction: vi.fn(
      async (_requestId: string): Promise<SecureInputRequestView | null> => null,
    ),
    authorizeProviderLoginStart: vi.fn(
      async (
        _requestId: string,
        _expectedInstallationId: string,
        _methodId: string,
      ): Promise<SecureInputRequestView | null> => null,
    ),
    retry: vi.fn(async (_requestId: string) => {}),
    dismiss: vi.fn((_requestId: string) => {}),
    setTabDocked,
  };
  return (
    <SecureInputContext.Provider value={ctx}>
      <SecureInputDockedTabsContext.Provider value={dockedTabIds}>
        {children}
        <SecureInputRequestHost />
      </SecureInputDockedTabsContext.Provider>
    </SecureInputContext.Provider>
  );
}

const composerRenders = new Map<string, number>();
const CountingComposer = memo(function CountingComposer({ tabId, isActive }: { tabId: string; isActive: boolean }) {
  composerRenders.set(tabId, (composerRenders.get(tabId) ?? 0) + 1);
  useTabSecureInput(tabId, isActive);
  return null;
});

describe("SecureInputProvider render fan-out", () => {
  it("a tab switch re-renders only the composers whose activity changed", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const tabs = ["tab-a", "tab-b", "tab-c"];
    const render = (active: string) => root.render(
      <SecureInputProvider>
        {tabs.map((tabId) => <CountingComposer key={tabId} tabId={tabId} isActive={tabId === active} />)}
      </SecureInputProvider>,
    );
    try {
      await act(async () => render("tab-a"));
      composerRenders.clear();
      await act(async () => render("tab-b"));
      expect(composerRenders.get("tab-c") ?? 0).toBe(0);
      expect(composerRenders.get("tab-a")).toBeGreaterThan(0);
      expect(composerRenders.get("tab-b")).toBeGreaterThan(0);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("TabSecureInputDock and composer wiring", () => {
  it("docks the card above the composer without taking focus, updates composer placeholder, deduplicates the global host, and returns focus on settle", async () => {
    const onPlainSend = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      const activeReq = sampleRequest({
        requestId: "sir_active_code",
        kind: "code",
        requesterTabId: "tab-active",
      });
      const backgroundReq = sampleRequest({
        requestId: "sir_bg_token",
        kind: "token",
        consumer: { type: "vault_slot", name: "deploy-token" },
        targetLabel: "vault:deploy-token",
        requesterTabId: "tab-background",
      });

      await act(async () => {
        root.render(
          <ProviderHarness requests={[activeReq, backgroundReq]}>
            <ComposerHarness tabId="tab-active" isActive onPlainSend={onPlainSend} />
          </ProviderHarness>,
        );
      });

      const dock = host.querySelector('[data-testid="tab-secure-input-dock"]');
      expect(dock).not.toBeNull();
      const dockedCards = dock!.querySelectorAll("section[data-request-id]");
      expect(dockedCards).toHaveLength(1);
      expect(dockedCards[0].getAttribute("data-request-id")).toBe("sir_active_code");

      // The masked input never takes focus when the card appears; the composer keeps it.
      const maskedInput = dock!.querySelector(
        'input[type="password"]',
      ) as HTMLInputElement;
      expect(maskedInput).not.toBeNull();
      expect(document.activeElement).not.toBe(maskedInput);

      // Composer placeholder reflects the pending request kind.
      const composer = host.querySelector(
        'textarea[aria-label="Chat composer"]',
      ) as HTMLTextAreaElement;
      expect(composer.placeholder).toBe(
        "Enter the code in the secure field above. Don't paste it here.",
      );

      // Floating global host renders only the non-docked background request, never duplicating the active tab's card.
      const floatingAside = host.querySelector(
        'aside[aria-label="Pending secure input requests"]',
      );
      expect(floatingAside).not.toBeNull();
      const floatingCards = floatingAside!.querySelectorAll("section[data-request-id]");
      expect(floatingCards).toHaveLength(1);
      expect(floatingCards[0].getAttribute("data-request-id")).toBe("sir_bg_token");

      // Submitting a plain chat message while a code request is pending is NOT blocked and shows a one-line hint.
      expect(host.querySelector('[data-testid="secure-input-plain-chat-hint"]')).toBeNull();
      const chatForm = composer.closest("form")!;
      await act(async () => {
        chatForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      expect(onPlainSend).toHaveBeenCalledTimes(1);
      const hint = host.querySelector('[data-testid="secure-input-plain-chat-hint"]');
      expect(hint).not.toBeNull();
      expect(hint!.textContent).toMatch(/secure field/i);

      // Settling the request clears both placeholder override and plain-chat code hint,
      // and focus that was inside the card goes back to the composer.
      await act(async () => maskedInput.focus());
      expect(document.activeElement).toBe(maskedInput);
      await act(async () => {
        root.render(
          <ProviderHarness
            requests={[{ ...activeReq, status: "delivered" }, backgroundReq]}
          >
            <ComposerHarness tabId="tab-active" isActive onPlainSend={onPlainSend} />
          </ProviderHarness>,
        );
      });
      expect(composer.placeholder).toBe("Ask anything");
      expect(document.activeElement).toBe(composer);
      expect(host.querySelector('[data-testid="secure-input-plain-chat-hint"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

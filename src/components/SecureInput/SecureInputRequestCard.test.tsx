import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import {
  SecureInputRequestCard,
  type SecureInputRequestView,
} from "./SecureInputRequestCard";

const nativeBridgeMock = vi.hoisted(() => ({ openUrl: vi.fn() }));
vi.mock("../../lib/nativeBridge", () => ({ nativeBridge: nativeBridgeMock }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function sampleRequest(
  overrides: Partial<SecureInputRequestView> = {},
): SecureInputRequestView {
  return {
    requestId: "sir_ui_test_1",
    targetInstallationId: "inst-cloud-rollacodebot",
    targetMachineName: "rollacodebot",
    isRemote: true,
    consumer: { type: "vault_slot", name: "github-release-pat", overwrite: true },
    targetLabel: "vault:github-release-pat",
    kind: "token",
    reason: "Push release tags from cloud worker",
    status: "pending",
    createdAtMs: 1_000,
    expiresAtMs: 301_000,
    ...overrides,
  };
}

function makeDeliveredSubmit(
  request: SecureInputRequestView,
  overrides: Partial<SecureInputRequestView> = {},
) {
  return vi.fn(
    async (
      _requestId: string,
      _value: string,
      _expectedInstallationId: string,
    ): Promise<SecureInputRequestView> => ({
      ...request,
      status: "delivered",
      ...overrides,
    }),
  );
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("SecureInputRequestCard", () => {
  it("shows the overwrite modifier, wipes value immediately, transitions through submitting, and locks after delivery", async () => {
    const secret = "ghp_SUPER_SECRET_UI_TOKEN_771";
    let resolveSubmit!: (value: SecureInputRequestView) => void;
    const onSubmit = vi.fn(
      (id: string, value: string, inst: string) =>
        new Promise<SecureInputRequestView>((resolve) => {
          expect(id).toBe("sir_ui_test_1");
          expect(value).toBe(secret);
          expect(inst).toBe("inst-cloud-rollacodebot");
          resolveSubmit = resolve;
        }),
    );
    const onRefuse = vi.fn(async () => {});

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <SecureInputRequestCard
            request={sampleRequest()}
            onSubmit={onSubmit}
            onRefuse={onRefuse}
          />,
        );
      });

      // Overwrite modifier is shown explicitly to the owner (P1-7).
      expect(host.textContent).toContain(
        "Replaces github-release-pat in Secrets · on rollacodebot",
      );

      const input = host.querySelector(
        'input[type="password"]',
      ) as HTMLInputElement;
      expect(input).not.toBeNull();
      expect(input.getAttribute("aria-label")).toBe("Access token");
      expect(input.getAttribute("autocomplete")).toBe("off");
      expect(input.getAttribute("spellcheck")).toBe("false");
      expect(document.activeElement).not.toBe(input);

      // Escape clears the field only; it never refuses.
      await act(async () => {
        setInputValue(input, "draft");
      });
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(input.value).toBe("");
      expect(onRefuse).not.toHaveBeenCalled();

      await act(async () => {
        setInputValue(input, secret);
      });
      const form = host.querySelector("form")!;
      await act(async () => {
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });

      // Field wiped immediately and card transitions to submitting (P1-5).
      expect(input.value).toBe("");
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(host.querySelector('[role="status"]')?.textContent).toMatch(/saving…/i);

      await act(async () => {
        resolveSubmit(sampleRequest({ status: "delivered" }));
      });

      expect(host.querySelector('[role="status"]')?.textContent).toBe(
        "Saved to Secrets as github-release-pat.",
      );
      expect(host.textContent).not.toContain(secret);
      expect(host.querySelector('input[type="password"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("never downgrades uncertain back to pending on refresh and scrubs whitespace-trimmed secret variants", async () => {
    const rawSecret = "  sk-ant-SECRET-UNCERTAIN-994  ";
    const trimmedSecret = rawSecret.trim();
    const onSubmit = vi.fn(async () => {
      // Backend error echoes the trimmed secret (P2-10).
      throw new Error(`transport failed for ${trimmedSecret}`);
    });
    const onRefuse = vi.fn(async () => {});

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      const req = sampleRequest({
        consumer: {
          type: "provider_key",
          provider_id: "anthropic",
          tab_id: "tab-42",
          method_id: "api_key_primary",
        },
        targetLabel: "provider-key:anthropic",
        kind: "key",
      });
      await act(async () => {
        root.render(
          <SecureInputRequestCard
            request={req}
            onSubmit={onSubmit}
            onRefuse={onRefuse}
          />,
        );
      });

      expect(host.textContent).toContain("For anthropic · on rollacodebot");

      const input = host.querySelector(
        'input[type="password"]',
      ) as HTMLInputElement;
      await act(async () => {
        setInputValue(input, rawSecret);
      });
      const form = host.querySelector("form")!;
      await act(async () => {
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });

      expect(host.querySelector('[role="status"]')?.textContent).toMatch(/not sure it arrived/i);
      expect(host.textContent).not.toContain(trimmedSecret);
      expect(host.querySelector('input[type="password"]')).toBeNull();

      // Re-rendering with a stale `pending` refresh MUST NOT downgrade `uncertain` (P1-5).
      await act(async () => {
        root.render(
          <SecureInputRequestCard
            request={{ ...req, status: "pending" }}
            onSubmit={onSubmit}
            onRefuse={onRefuse}
          />,
        );
      });
      expect(host.querySelector('[role="status"]')?.textContent).toMatch(/not sure it arrived/i);
      expect(host.querySelector('input[type="password"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("allows owner to refuse a pending request without submitting any secret", async () => {
    const onSubmit = vi.fn(async () => sampleRequest({ status: "delivered" }));
    const onRefuse = vi.fn(async () => {});

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <SecureInputRequestCard
            request={sampleRequest()}
            onSubmit={onSubmit}
            onRefuse={onRefuse}
          />,
        );
      });

      const input = host.querySelector('input[type="password"]') as HTMLInputElement;
      await act(async () => {
        setInputValue(input, "not-to-be-sent");
      });
      const refuseBtn = Array.from(host.querySelectorAll("button")).find(
        (btn) => btn.textContent === "Refuse",
      )!;
      await act(async () => {
        refuseBtn.click();
      });

      expect(input.value).toBe("");
      expect(onRefuse).toHaveBeenCalledWith("sir_ui_test_1");
      expect(onSubmit).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("renders truthful one-shot and persistent plugin-input copy without claiming plugin logging guarantees", async () => {
    const onSubmit = vi.fn(async () => sampleRequest({ status: "delivered" }));
    const onRefuse = vi.fn(async () => {});

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      const oneShot = sampleRequest({
        isRemote: false,
        targetMachineName: "local",
        consumer: {
          type: "plugin_input",
          plugin_id: "telegram-client",
          slot: "login_password",
        },
        targetLabel: "plugin-input:telegram-client:login_password",
        kind: "password",
        reason: "Enter your Telegram 2FA password",
        pluginInput: {
          pluginId: "telegram-client",
          displayName: "Telegram Client",
          slot: "login_password",
          mode: "one_shot",
          reason: "Telegram 2FA cloud password for sign-in",
        },
      });
      await act(async () => {
        root.render(
          <SecureInputRequestCard
            request={oneShot}
            onSubmit={onSubmit}
            onRefuse={onRefuse}
          />,
        );
      });

      expect(host.textContent).toContain(
        "The agent never sees it. Goes straight to Telegram Client.",
      );
      expect(host.textContent).toContain("For Telegram Client · not saved");
      expect(host.textContent).not.toMatch(/or logged/i);
      expect(host.querySelector('button[type="submit"]')?.textContent).toBe("Send");

      const persistent = sampleRequest({
        requestId: "sir_ui_test_2",
        isRemote: false,
        targetMachineName: "local",
        consumer: {
          type: "plugin_input",
          plugin_id: "telegram-client",
          slot: "api_hash",
        },
        targetLabel: "plugin-input:telegram-client:api_hash",
        kind: "key",
        reason: "Configure Telegram API hash",
        pluginInput: {
          pluginId: "telegram-client",
          displayName: "Telegram Client",
          slot: "api_hash",
          mode: "persistent",
          reason: "Telegram API hash",
          vaultName: "domios:plugin:telegram-client:api_hash",
        },
      });
      await act(async () => {
        root.render(
          <SecureInputRequestCard
            request={persistent}
            onSubmit={onSubmit}
            onRefuse={onRefuse}
          />,
        );
      });

      expect(host.textContent).toContain(
        "The agent never sees it. Goes straight to Telegram Client.",
      );
      expect(host.textContent).toContain(
        "For Telegram Client · saved to Secrets as domios:plugin:telegram-client:api_hash",
      );
      expect(host.textContent).not.toMatch(/or logged/i);
      expect(host.querySelector('button[type="submit"]')?.textContent).toBe("Save");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("collapses a settled request to one quiet status row with a dismiss control", async () => {
    const onDismiss = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <SecureInputRequestCard
            request={sampleRequest({ status: "delivered" })}
            onSubmit={vi.fn(async () => sampleRequest({ status: "delivered" }))}
            onRefuse={vi.fn(async () => {})}
            onDismiss={onDismiss}
          />,
        );
      });

      const section = host.querySelector("section[data-request-id]")!;
      expect(section.querySelector("form, input")).toBeNull();
      const rows = section.querySelectorAll('[role="status"]');
      expect(rows).toHaveLength(1);
      expect(rows[0].textContent).toBe("Saved to Secrets as github-release-pat.");
      const buttons = section.querySelectorAll("button");
      expect(buttons).toHaveLength(1);
      expect(buttons[0].getAttribute("aria-label")).toBe("Dismiss");
      await act(async () => buttons[0].click());
      expect(onDismiss).toHaveBeenCalledWith("sir_ui_test_1");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("tells a failed save from the person's own refusal and an uncertain one, and offers Try again only for the failure", async () => {
    const onRetry = vi.fn(async (_requestId: string) => {});
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const show = async (overrides: Partial<SecureInputRequestView>) => {
      await act(async () => {
        root.render(
          <SecureInputRequestCard
            request={sampleRequest(overrides)}
            onSubmit={vi.fn(async () => sampleRequest())}
            onRefuse={vi.fn(async () => {})}
            onRetry={onRetry}
          />,
        );
      });
      return {
        line: host.querySelector('[role="status"]')?.textContent,
        button: host.querySelector("button"),
      };
    };
    try {
      const failed = await show({ status: "refused", reasonDetail: "The vault needs a folder" });
      expect(failed.line).toBe("Not saved. The vault needs a folder.");
      expect(failed.button?.textContent).toBe("Try again");
      await act(async () => failed.button!.click());
      expect(onRetry).toHaveBeenCalledExactlyOnceWith("sir_ui_test_1");

      const refused = await show({
        status: "refused",
        refusalCode: "owner_refused",
        reasonDetail: "Refused by owner",
      });
      expect(refused.line).toBe("You refused this request.");
      expect(refused.button).toBeNull();

      const uncertain = await show({ status: "uncertain", reasonDetail: "Timed out" });
      expect(uncertain.line).not.toMatch(/not saved|refused/i);
      expect(uncertain.button).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("renders one owner-only browser action for verified HTTPS destinations without exposing raw OAuth URL in DOM text", async () => {
    nativeBridgeMock.openUrl.mockReset();
    nativeBridgeMock.openUrl.mockResolvedValue(undefined);
    const officialUrl = "https://claude.ai/oauth/authorize?client_id=abc&state=hidden-oauth-state-99";
    const req = sampleRequest({
      isRemote: false,
      targetMachineName: "local-dev",
      consumer: {
        type: "provider_login",
        tab_id: "tab-claude-1",
        provider_id: "claude",
        account: "work",
        login_id: "login-1",
        nonce: "nonce-1",
        epoch: 3,
      },
      targetLabel: "provider-login:tab-claude-1",
      kind: "code",
      reason: "Complete Claude sign-in for work account",
      browserAction: {
        url: officialUrl,
        destinationHost: "claude.ai",
        accountLabel: "owner@example.test",
        billingMode: "subscription",
        cliAuthState: "signed_out",
        sdkAuthState: "missing",
        entitlementState: "blocked_unverified",
        nextAction: "Open official Claude sign-in page and paste the single-use code",
        callbackSupported: true,
      },
    });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <SecureInputRequestCard
            request={req}
            onSubmit={makeDeliveredSubmit(req, { browserAction: null })}
            onRefuse={vi.fn(async () => {})}
          />,
        );
      });

      expect(host.textContent).toContain("Destination: claude.ai");
      expect(host.textContent).toContain("Target: local-dev");
      expect(host.textContent).toContain("Account: owner@example.test");
      expect(host.textContent).toContain("Billing: subscription");
      expect(host.textContent).toContain("CLI: signed_out");
      expect(host.textContent).toContain("SDK: missing");
      expect(host.textContent).toContain("Entitlement: blocked_unverified");
      expect(host.textContent).not.toContain("hidden-oauth-state-99");
      expect(host.innerHTML).not.toContain("hidden-oauth-state-99");

      const openButtons = Array.from(host.querySelectorAll("button")).filter((b) =>
        b.textContent?.includes("Open sign-in page"),
      );
      expect(openButtons).toHaveLength(1);
      await act(async () => openButtons[0].click());
      expect(nativeBridgeMock.openUrl).toHaveBeenCalledExactlyOnceWith(officialUrl);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("refuses spoofed browser action host and hides code form when callback is unsupported", async () => {
    nativeBridgeMock.openUrl.mockReset();
    const req = sampleRequest({
      consumer: { type: "provider_login", tab_id: "tab-claude-2", provider_id: "claude" },
      kind: "code",
      reason: "Browser sign-in without code callback",
      browserAction: {
        url: "https://evil.example/oauth/authorize?state=spoof",
        destinationHost: "claude.ai",
        callbackSupported: false,
      },
    });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <SecureInputRequestCard
            request={req}
            onSubmit={makeDeliveredSubmit(req)}
            onRefuse={vi.fn(async () => {})}
          />,
        );
      });
      const openButtons = Array.from(host.querySelectorAll("button")).filter((b) =>
        b.textContent?.includes("Open sign-in page"),
      );
      expect(openButtons).toHaveLength(0);

      // Valid host with callbackSupported=false shows browser action without guessing code input.
      await act(async () => {
        root.render(
          <SecureInputRequestCard
            request={{
              ...req,
              browserAction: {
                url: "https://claude.ai/oauth/authorize?state=ok",
                destinationHost: "claude.ai",
                callbackSupported: false,
              },
            }}
            onSubmit={makeDeliveredSubmit(req)}
            onRefuse={vi.fn(async () => {})}
          />,
        );
      });
      expect(host.querySelector('input[type="password"]')).toBeNull();
      expect(
        Array.from(host.querySelectorAll("button")).filter((b) =>
          b.textContent?.includes("Open sign-in page"),
        ),
      ).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("updates a pending remote ProviderLogin card in place when the sign-in link arrives late and clears it on cancel", async () => {
    const baseReq = sampleRequest({
      requestId: "sir_late_remote_1",
      isRemote: true,
      targetMachineName: "peer-work",
      consumer: {
        type: "provider_login",
        tab_id: "tab-remote-7",
        provider_id: "claude",
        account: "default",
        login_id: "login-late-1",
        nonce: "nonce-late-1",
        epoch: 2,
      },
      targetLabel: "provider-login:tab-remote-7",
      kind: "code",
      reason: "Sign in on peer-work",
      browserAction: null,
    });
    const refreshedReq: SecureInputRequestView = {
      ...baseReq,
      browserAction: {
        url: "https://claude.ai/oauth/authorize?state=late-verified",
        destinationHost: "claude.ai",
        accountLabel: "owner@example.test",
        billingMode: "subscription",
        callbackSupported: true,
      },
    };
    const onRefresh = vi.fn(async () => refreshedReq);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <SecureInputRequestCard
            request={baseReq}
            onSubmit={makeDeliveredSubmit(baseReq)}
            onRefuse={vi.fn(async () => {})}
            onRefreshBrowserAction={onRefresh}
          />,
        );
      });
      // Initially waiting: no stale or premature sign-in link button.
      expect(host.textContent).toContain("Waiting for verified sign-in link from peer-work");
      expect(host.textContent).not.toContain("Open sign-in page");

      // Owner-triggered refresh updates the SAME request card in place once URL appears.
      const checkBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Check sign-in link"),
      )!;
      await act(async () => {
        checkBtn.click();
      });
      expect(onRefresh).toHaveBeenCalledWith("sir_late_remote_1");
      expect(host.textContent).toContain("Open sign-in page");
      expect(host.textContent).toContain("Destination: claude.ai");

      // Target cancellation or cleared browserAction removes stale action immediately.
      await act(async () => {
        root.render(
          <SecureInputRequestCard
            request={{ ...baseReq, browserAction: null }}
            onSubmit={makeDeliveredSubmit(baseReq)}
            onRefuse={vi.fn(async () => {})}
            onRefreshBrowserAction={onRefresh}
          />,
        );
      });
      expect(host.textContent).not.toContain("Open sign-in page");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("requires explicit owner start authorization for unstarted remote assisted login without auto-starting", async () => {
    const baseReq = sampleRequest({
      requestId: "sir_o3a_unstarted_1",
      targetInstallationId: "inst-peer-b",
      targetMachineName: "peer-b",
      isRemote: true,
      requesterPeerId: "inst-peer-b",
      requesterTabId: "helper-tab-b",
      targetProfile: "corp",
      awaitingOwnerStart: true,
      ownerStartMethods: [
        { id: "subscription", label: "Subscription", paidBilling: false },
        { id: "console", label: "Console", paidBilling: true },
        { id: "sso", label: "SSO", paidBilling: false },
      ],
      consumer: {
        type: "provider_login",
        tab_id: "claude-tab-b",
        provider_id: "claude",
        account: "default",
      },
      targetLabel: "provider-login:claude-tab-b",
      kind: "code",
      reason: "Authenticate Claude on peer-b",
      browserAction: null,
    });
    const startedReq: SecureInputRequestView = {
      ...baseReq,
      awaitingOwnerStart: false,
      ownerStartMethods: null,
      consumer: {
        type: "provider_login",
        tab_id: "claude-tab-b",
        provider_id: "claude",
        account: "default",
        login_id: "fresh-login-1",
        nonce: "fresh-nonce-1",
        epoch: 1,
        method_id: "subscription",
      },
      browserAction: {
        url: "https://claude.ai/oauth/authorize?state=owner-started",
        destinationHost: "claude.ai",
        callbackSupported: true,
      },
    };
    const onAuthorizeStart = vi.fn(async () => startedReq);
    const onRefuse = vi.fn(async () => {});
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <SecureInputRequestCard
            request={baseReq}
            onSubmit={makeDeliveredSubmit(baseReq)}
            onRefuse={onRefuse}
            onAuthorizeProviderLoginStart={onAuthorizeStart}
          />,
        );
      });
      // Must NOT auto-start or show a premature code input or open link; marks paid billing clearly.
      expect(onAuthorizeStart).not.toHaveBeenCalled();
      expect(host.querySelector('input[type="password"]')).toBeNull();
      expect(host.textContent).not.toContain("Open sign-in page");
      expect(host.textContent).toContain("Nothing has started on peer-b yet");
      expect(host.textContent).toContain("Account: default");
      expect(host.textContent).toContain("Profile: corp");
      expect(host.textContent).toContain("Console (API billing)");

      const startBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Authorize & start sign-in"),
      )!;
      await act(async () => {
        startBtn.click();
      });
      expect(onAuthorizeStart).toHaveBeenCalledWith(
        "sir_o3a_unstarted_1",
        "inst-peer-b",
        "subscription",
      );
      expect(host.textContent).toContain("Open sign-in page");
      expect(host.querySelector('input[type="password"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("shows the agent-access switch ON by default on vault cards, sends the owner choice, and hides it on reserved/non-vault cards", async () => {
    const localVault = sampleRequest({
      requestId: "sir_vault_toggle_1",
      isRemote: false,
      targetMachineName: "local",
      consumer: { type: "vault_slot", name: "demo-api-key", overwrite: false },
      targetLabel: "vault:demo-api-key",
      kind: "key",
      allowAgentAccessToggle: true,
    });
    const submittedChoices: boolean[] = [];
    const onSubmit = vi.fn(
      async (
        _id: string,
        _value: string,
        _inst: string,
        allowAgentAccess?: boolean,
      ): Promise<SecureInputRequestView> => {
        submittedChoices.push(Boolean(allowAgentAccess));
        return {
          ...localVault,
          status: "delivered",
          agentUsable: Boolean(allowAgentAccess),
        };
      },
    );
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      // 1. Default ON -> submits allowAgentAccess=true and says agents can use it.
      await act(async () => {
        root.render(
          <SecureInputRequestCard
            request={localVault}
            onSubmit={onSubmit}
            onRefuse={async () => {}}
          />,
        );
      });
      const toggle = host.querySelector<HTMLInputElement>(
        '[data-testid="secure-input-allow-agent-access"]',
      )!;
      expect(toggle).not.toBeNull();
      expect(toggle.checked).toBe(true);
      expect(host.textContent).toContain("Agents on this computer can use this key");
      expect(host.textContent).toContain("Agents on this computer can use it.");

      const input = host.querySelector<HTMLInputElement>('input[type="password"]')!;
      await act(async () => setInputValue(input, "FAKE-KEY-1"));
      await act(async () => {
        host.querySelector("form")!.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
      });
      expect(submittedChoices).toEqual([true]);
      expect(host.textContent).toContain("Saved as demo-api-key. Agents on this computer can use it.");

      // 2. Owner turns switch OFF -> submits allowAgentAccess=false and says Protected.
      const secondVault = { ...localVault, requestId: "sir_vault_toggle_2" };
      await act(async () => {
        root.render(
          <SecureInputRequestCard
            request={secondVault}
            onSubmit={onSubmit}
            onRefuse={async () => {}}
          />,
        );
      });
      const toggle2 = host.querySelector<HTMLInputElement>(
        '[data-testid="secure-input-allow-agent-access"]',
      )!;
      await act(async () => {
        toggle2.click();
      });
      expect(toggle2.checked).toBe(false);
      expect(host.textContent).toContain("Protected — agents cannot use it.");
      const input2 = host.querySelector<HTMLInputElement>('input[type="password"]')!;
      await act(async () => setInputValue(input2, "FAKE-KEY-2"));
      await act(async () => {
        host.querySelector("form")!.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
      });
      expect(submittedChoices).toEqual([true, false]);
      expect(host.textContent).toContain("Saved as demo-api-key. Protected — agents cannot use it.");

      // 3. Reserved vault slot (allowAgentAccessToggle=false) and provider_key show NO switch.
      for (const req of [
        sampleRequest({
          requestId: "sir_reserved_tg",
          isRemote: false,
          consumer: { type: "vault_slot", name: "telegram_bot_token", overwrite: false },
          allowAgentAccessToggle: false,
        }),
        sampleRequest({
          requestId: "sir_provider_key",
          isRemote: false,
          consumer: { type: "provider_key", provider_id: "anthropic" },
          allowAgentAccessToggle: false,
        }),
      ]) {
        await act(async () => {
          root.render(
            <SecureInputRequestCard
              request={req}
              onSubmit={onSubmit}
              onRefuse={async () => {}}
            />,
          );
        });
        expect(host.querySelector('[data-testid="secure-input-allow-agent-access"]')).toBeNull();
      }
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("opens switch OFF when overwriting an already-protected key and shows default destination before and after saving", async () => {
    const submittedChoices: boolean[] = [];
    const protectedOverwrite = sampleRequest({
      requestId: "sir_protected_overwrite",
      isRemote: false,
      targetMachineName: "local",
      consumer: { type: "vault_slot", name: "existing-secret", overwrite: true },
      targetLabel: "vault:existing-secret",
      allowAgentAccessToggle: true,
      defaultAgentAccess: false,
      vaultDestination: "Bitwarden: Acme / Shared",
    });
    const onSubmit = vi.fn(
      async (
        _id: string,
        _value: string,
        _inst: string,
        allowAgentAccess?: boolean,
      ): Promise<SecureInputRequestView> => {
        submittedChoices.push(Boolean(allowAgentAccess));
        return {
          ...protectedOverwrite,
          status: "delivered",
          agentUsable: Boolean(allowAgentAccess),
        };
      },
    );
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <SecureInputRequestCard
            request={protectedOverwrite}
            onSubmit={onSubmit}
            onRefuse={async () => {}}
          />,
        );
      });
      const toggle = host.querySelector<HTMLInputElement>(
        '[data-testid="secure-input-allow-agent-access"]',
      )!;
      expect(toggle).not.toBeNull();
      expect(toggle.checked).toBe(false);
      expect(host.textContent).toContain("Will be saved in Bitwarden: Acme / Shared.");
      expect(host.textContent).toContain("Protected — agents cannot use it.");

      // Submitting without flipping the switch preserves protection.
      const input = host.querySelector<HTMLInputElement>('input[type="password"]')!;
      await act(async () => setInputValue(input, "FAKE-ROTATED-KEY"));
      await act(async () => {
        host.querySelector("form")!.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
      });
      expect(submittedChoices).toEqual([false]);
      expect(host.textContent).toContain(
        "Saved as existing-secret in Bitwarden: Acme / Shared. Protected — agents cannot use it.",
      );

      // Owner can still explicitly turn the switch ON on another protected-default card.
      const reopenReq = { ...protectedOverwrite, requestId: "sir_protected_overwrite_2" };
      await act(async () => {
        root.render(
          <SecureInputRequestCard
            request={reopenReq}
            onSubmit={onSubmit}
            onRefuse={async () => {}}
          />,
        );
      });
      const toggle2 = host.querySelector<HTMLInputElement>(
        '[data-testid="secure-input-allow-agent-access"]',
      )!;
      expect(toggle2.checked).toBe(false);
      await act(async () => toggle2.click());
      expect(toggle2.checked).toBe(true);
      const input2 = host.querySelector<HTMLInputElement>('input[type="password"]')!;
      await act(async () => setInputValue(input2, "FAKE-OPENED-KEY"));
      await act(async () => {
        host.querySelector("form")!.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
      });
      expect(submittedChoices).toEqual([false, true]);
      expect(host.textContent).toContain(
        "Saved as existing-secret in Bitwarden: Acme / Shared. Agents on this computer can use it.",
      );
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

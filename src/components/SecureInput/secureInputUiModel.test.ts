import { describe, expect, it } from "vitest";
import type { SecureInputRequestView } from "./SecureInputRequestCard";
import {
  canRetrySecureInput,
  isVerifiedOfficialHttpsUrl,
  primaryPendingSecureInputForTab,
  requestBelongsToTab,
  secureInputComposerPlaceholder,
  selectGlobalFloatingSecureInputRequests,
  selectTabSecureInputRequests,
  shouldShowPlainChatCodeHint,
} from "./secureInputUiModel";

function makeRequest(
  overrides: Partial<SecureInputRequestView> = {},
): SecureInputRequestView {
  return {
    requestId: "sir_model_1",
    targetInstallationId: "inst-local",
    targetMachineName: "local",
    isRemote: false,
    consumer: { type: "plugin_input", plugin_id: "telegram-client", slot: "login_password" },
    targetLabel: "plugin-input:telegram-client:login_password",
    kind: "password",
    reason: "Enter Telegram 2FA password",
    status: "pending",
    requesterTabId: "tab-a",
    createdAtMs: 1_000,
    expiresAtMs: 301_000,
    ...overrides,
  };
}

describe("secureInputUiModel", () => {
  it("matches requests belonging to a tab via requesterTabId or provider consumer tab_id", () => {
    const byRequester = makeRequest({ requesterTabId: "tab-a" });
    expect(requestBelongsToTab(byRequester, "tab-a")).toBe(true);
    expect(requestBelongsToTab(byRequester, "tab-b")).toBe(false);

    const byLoginTab = makeRequest({
      requesterTabId: null,
      consumer: { type: "provider_login", tab_id: "tab-login" },
    });
    expect(requestBelongsToTab(byLoginTab, "tab-login")).toBe(true);
    expect(requestBelongsToTab(byLoginTab, "tab-other")).toBe(false);

    const byKeyTab = makeRequest({
      requesterTabId: null,
      consumer: { type: "provider_key", provider_id: "anthropic", tab_id: "tab-key" },
    });
    expect(requestBelongsToTab(byKeyTab, "tab-key")).toBe(true);
    expect(requestBelongsToTab(byKeyTab, "tab-other")).toBe(false);

    const ownerOnly = makeRequest({ requesterTabId: null });
    expect(requestBelongsToTab(ownerOnly, "tab-a")).toBe(false);
  });

  it("produces exact kind-specific composer placeholders when pending and null otherwise", () => {
    expect(secureInputComposerPlaceholder(makeRequest({ kind: "code" }))).toBe(
      "Enter the code in the secure field above. Don't paste it here.",
    );
    expect(secureInputComposerPlaceholder(makeRequest({ kind: "password" }))).toBe(
      "Enter the password in the secure field above. Don't paste it here.",
    );
    expect(secureInputComposerPlaceholder(makeRequest({
      kind: "token",
      consumer: { type: "vault_slot", name: "bot" },
    }))).toBe("Enter the token in the secure field above. Don't paste it here.");
    expect(secureInputComposerPlaceholder(makeRequest({ kind: "token" }))).toBe(
      "Enter the value in the secure field above. Don't paste it here.",
    );
    expect(secureInputComposerPlaceholder(makeRequest({ kind: "key" }))).toBe(
      "Enter the key in the secure field above. Don't paste it here.",
    );

    expect(secureInputComposerPlaceholder(null)).toBeNull();
    expect(
      secureInputComposerPlaceholder(makeRequest({ kind: "code", status: "submitting" })),
    ).toBeNull();
    expect(
      secureInputComposerPlaceholder(makeRequest({ kind: "code", status: "delivered" })),
    ).toBeNull();
    expect(
      secureInputComposerPlaceholder(makeRequest({ kind: "code", status: "refused" })),
    ).toBeNull();
    expect(
      secureInputComposerPlaceholder(makeRequest({ kind: "code", status: "expired" })),
    ).toBeNull();
  });

  it("shows plain-chat code hint only for a pending code request", () => {
    expect(shouldShowPlainChatCodeHint(makeRequest({ kind: "code", status: "pending" }))).toBe(
      true,
    );
    expect(shouldShowPlainChatCodeHint(makeRequest({ kind: "password", status: "pending" }))).toBe(
      false,
    );
    expect(shouldShowPlainChatCodeHint(makeRequest({ kind: "token", status: "pending" }))).toBe(
      false,
    );
    expect(shouldShowPlainChatCodeHint(makeRequest({ kind: "key", status: "pending" }))).toBe(
      false,
    );
    expect(shouldShowPlainChatCodeHint(makeRequest({ kind: "code", status: "delivered" }))).toBe(
      false,
    );
    expect(shouldShowPlainChatCodeHint(null)).toBe(false);
  });

  it("partitions docked active-tab requests from global floating requests without duplication", () => {
    const tabPending = makeRequest({ requestId: "sir_tab", requesterTabId: "tab-a" });
    const otherTabPending = makeRequest({ requestId: "sir_other", requesterTabId: "tab-b" });
    const ownerCliPending = makeRequest({ requestId: "sir_owner", requesterTabId: null });
    const deliveredDismissed = makeRequest({
      requestId: "sir_done",
      requesterTabId: "tab-a",
      status: "delivered",
    });

    const all = [tabPending, otherTabPending, ownerCliPending, deliveredDismissed];
    const dismissed = new Set(["sir_done"]);
    const docked = new Set(["tab-a"]);

    expect(selectTabSecureInputRequests(all, "tab-a", dismissed).map((r) => r.requestId)).toEqual([
      "sir_tab",
    ]);
    expect(
      selectGlobalFloatingSecureInputRequests(all, docked, dismissed).map((r) => r.requestId),
    ).toEqual(["sir_other", "sir_owner"]);

    // When tab-a is no longer docked (e.g. switched to terminal/settings), its request resurfaces globally.
    expect(
      selectGlobalFloatingSecureInputRequests(all, new Set(), dismissed).map((r) => r.requestId),
    ).toEqual(["sir_tab", "sir_other", "sir_owner"]);
  });

  it("keeps a failed delivery visible until it is dismissed or tried again, and hides a refusal", () => {
    const failed = makeRequest({ status: "refused", reasonDetail: "The vault is locked" });
    const visible = (request: SecureInputRequestView, dismissed: string[] = []) =>
      selectTabSecureInputRequests([request], "tab-a", new Set(dismissed)).length === 1;

    expect(visible(failed)).toBe(true);
    expect(visible(failed, ["sir_model_1"])).toBe(false);
    expect(visible({ ...failed, retriedAs: "sir_model_2" })).toBe(false);
    expect(visible({ ...failed, refusalCode: "owner_refused" })).toBe(false);
    expect(visible({ ...failed, refusalCode: "requester_cancelled" })).toBe(false);

    expect(canRetrySecureInput(failed)).toBe(true);
    expect(canRetrySecureInput({ ...failed, refusalCode: "already_exists" })).toBe(false);
    expect(canRetrySecureInput({ ...failed, refusalCode: "owner_refused" })).toBe(false);
    expect(canRetrySecureInput({ ...failed, status: "uncertain" })).toBe(false);
  });

  it("selects the first pending request for a tab and ignores settled entries", () => {
    const settled = makeRequest({
      requestId: "sir_old",
      requesterTabId: "tab-a",
      status: "delivered",
    });
    const pending = makeRequest({
      requestId: "sir_live",
      requesterTabId: "tab-a",
      kind: "code",
      status: "pending",
    });
    expect(primaryPendingSecureInputForTab([settled, pending], "tab-a")?.requestId).toBe(
      "sir_live",
    );
    expect(primaryPendingSecureInputForTab([settled], "tab-a")).toBeNull();
  });

  it("verifies official HTTPS browser action URLs and rejects spoofed/non-HTTPS/userinfo URLs", () => {
    expect(
      isVerifiedOfficialHttpsUrl(
        "https://claude.ai/oauth/authorize?client_id=abc&state=secret",
        "claude.ai",
      ),
    ).toBe(true);
    expect(
      isVerifiedOfficialHttpsUrl("http://claude.ai/oauth/authorize?a=1", "claude.ai"),
    ).toBe(false);
    expect(
      isVerifiedOfficialHttpsUrl("https://evil.example/oauth/authorize?a=1", "claude.ai"),
    ).toBe(false);
    expect(
      isVerifiedOfficialHttpsUrl("https://user:pass@claude.ai/oauth/authorize?a=1", "claude.ai"),
    ).toBe(false);
    expect(
      isVerifiedOfficialHttpsUrl("javascript:alert(1)", "claude.ai"),
    ).toBe(false);
    expect(
      isVerifiedOfficialHttpsUrl("https://claude.ai/oauth/authorize?a=1 bad", "claude.ai"),
    ).toBe(false);
  });
});

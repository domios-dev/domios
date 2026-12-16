import { canRetryChatSend } from "./chatDeliveryModel";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { __setInvokeForTest } from "../../lib/bridge";
import { tabActivity } from "../../lib/tabActivity";
import { runtimeAuthBlockedAfterSignIn, type AgentRuntimeState } from "../../lib/agentRuntimeState";
import { ChatTabRecovery } from "./ChatTabRecovery";
import { runtimeSignInRequired } from "./RuntimeLoginActions";
import { accountAccessKind, formatPrewriteAuthRefusal, isProvenPrewriteAuthRefusal, recoverTemporaryAccess } from "./prewriteAuthRefusal";
import {
  bindPrewriteSendId,
  createPrewriteDraftTracker,
  markPrewriteDraftRestored,
  resolvePrewriteRefusalDraft,
  shouldRestoreRefusedDraft,
  syncPrewriteDraftInput,
  trackPrewriteSend,
  useComposerPrewriteRefusal,
} from "./useComposerPrewriteRefusal";
import { isProvenAdmissionRefusal } from "./chatSendStatus";
import * as chatSendStore from "./chatSendStore";
import {
  addChatSend,
  forgetChatSendsInMemory,
  observeDeliveryStatus,
  readChatSends,
  reconcileDeliveryStatuses,
  subscribePrewriteAuthRefusal,
} from "./chatSendStore";

const draft = { text: "hello", attachments: ["/opaque/photo.png"], recordedVoiceAttachments: [], capsules: {},
  reply: { label: "Quote", excerpt: "quoted", ref: "row", path: "/opaque/quote.txt" } };

describe("prewrite auth refusal and local-owner subscription readiness", () => {
  beforeEach(() => {
    forgetChatSendsInMemory();
  });

  it("only retries typed transient access with bounded delays and no send operation", async () => {
    vi.useFakeTimers();
    try {
      expect(accountAccessKind("runtime_auth_refused: access_sign_in: missing")).toBe("signIn");
      expect(accountAccessKind("runtime_auth_refused: access_settings: wrong account")).toBe("settings");
      expect(accountAccessKind("admission_unknown: runtime_auth_refused: access_temporary: unknown")).toBeUndefined();
      const start = Date.now();
      const attempts: number[] = [];
      const clock = {
        now: Date.now,
        schedule: (action: () => void, delay: number) => {
          const handle = setTimeout(action, delay);
          return () => clearTimeout(handle);
        },
      };
      const check = async () => { attempts.push(Date.now() - start); return "temporary" as const; };
      const exhausted = recoverTemporaryAccess(start, new AbortController().signal, check, vi.fn(), clock);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await exhausted).toBe("temporary");
      expect(attempts.map((time, index) => time - (attempts[index - 1] ?? 0)))
        .toEqual([250, 500, 1000, 2000, ...Array(10).fill(4000)]);
      for (const result of ["ready", "settings", "signIn"] as const) {
        const probe = vi.fn(async () => result);
        const checking = vi.fn();
        const episode = recoverTemporaryAccess(Date.now(), new AbortController().signal, probe, checking, clock);
        await vi.advanceTimersByTimeAsync(250);
        expect(await episode).toBe(result);
        expect(probe).toHaveBeenCalledTimes(1);
        expect(checking).not.toHaveBeenCalled();
      }
    } finally { vi.useRealTimers(); }
  });

  it("cancels the next access-only check and bounds an in-flight check by the original deadline", async () => {
    vi.useFakeTimers();
    try {
      const clock = {
        now: Date.now,
        schedule: (action: () => void, delay: number) => {
          const handle = setTimeout(action, delay);
          return () => clearTimeout(handle);
        },
      };
      const owner = new AbortController();
      const check = vi.fn(() => new Promise<"ready">(() => {}));
      const canceled = recoverTemporaryAccess(Date.now(), owner.signal, check, vi.fn(), clock);
      owner.abort();
      expect(await canceled).toBe("stopped");
      expect(check).not.toHaveBeenCalled();
      const hung = recoverTemporaryAccess(Date.now() - 59_000, new AbortController().signal, check, vi.fn(), clock);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await hung).toBe("temporary");
      expect(check).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("renders quiet transient access, then keeps trying by itself while the tab is open and says when it works again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
    const reactEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
    reactEnv.IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement("div");
    const root = createRoot(host);
    const binding = { tabId: "own", providerId: "fixture", account: "default", sessionId: "thread", nonce: "nonce", epoch: 1 };
    const state: AgentRuntimeState = { state: "loaded", epoch: 1, auth: "signedIn", loginBinding: binding };
    const calls: string[] = [];
    let response: "ready" | "temporary" = "temporary";
    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      const request = args?.request as { action?: string; binding?: unknown };
      expect(command).toBe("agent_runtime_login");
      expect(request.action).toBe("recheck_send_access");
      expect(request.binding).toEqual(binding);
      calls.push(command);
      return { access: response } as T;
    });
    const onDismissError = vi.fn();
    const startedAt = new Map<string, number>();
    const render = (key: string, active = true) => act(async () => root.render(createElement(ChatTabRecovery, {
      tabId: "own", tab: null, activity: tabActivity(null), restartable: false, onDismissError,
      composerError: { title: "", detail: "", raw: "", access: { key, kind: "temporary", startedAt: startedAt.get(key) ?? (startedAt.set(key, performance.now()), performance.now()) } },
      accountRecovery: { active, providerId: "fixture", state },
      bindingSessionId: null, canRepair: false, heldElsewhere: 0, messages: [], providerName: "Fixture",
    })));
    try {
      await render("quiet");
      expect(host.textContent).toBe("");
      response = "ready";
      await act(async () => vi.advanceTimersByTimeAsync(250));
      expect(calls).toHaveLength(1);
      expect(host.textContent).toContain("Press Enter to send your message.");

      response = "temporary";
      await render("exhausted");
      await act(async () => vi.advanceTimersByTimeAsync(750));
      expect(host.textContent).toContain("Checking your account");
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      const retry = [...host.querySelectorAll("button")].filter(button => button.textContent === "Try again");
      expect(retry).toHaveLength(1);
      expect(host.textContent).not.toContain("Checking your account");
      expect(calls).toHaveLength(15);
      response = "ready";
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(calls).toHaveLength(16);
      expect(host.textContent).toContain("Fixture is available again");
      expect(onDismissError).not.toHaveBeenCalled();

      response = "temporary";
      await render("hidden");
      await act(async () => vi.advanceTimersByTimeAsync(61_000));
      await render("hidden", false);
      const before = calls.length;
      await act(async () => vi.advanceTimersByTimeAsync(120_000));
      expect(calls).toHaveLength(before);
      response = "ready";
      await render("hidden");
      expect(calls).toHaveLength(before + 1);
      expect(host.textContent).toContain("Fixture is available again");
    } finally {
      await act(async () => root.unmount());
      __setInvokeForTest(null);
      delete reactEnv.IS_REACT_ACT_ENVIRONMENT;
      vi.useRealTimers();
    }
  });

  it("classifies proven zero-write auth refusals without treating admission_unknown as prewrite", () => {
    expect(isProvenPrewriteAuthRefusal("runtime_auth_refused: Confirm Subscription billing")).toBe(true);
    expect(isProvenPrewriteAuthRefusal(new Error("auth_authority_blocked"))).toBe(true);
    expect(isProvenPrewriteAuthRefusal("admission_unknown: runtime_auth_refused: ambiguous")).toBe(false);
    expect(isProvenAdmissionRefusal("runtime_auth_refused: scope changed")).toBe(true);
    expect(formatPrewriteAuthRefusal("runtime_auth_refused: Scope changed")).toBe("Scope changed");
    expect(formatPrewriteAuthRefusal("auth_authority_blocked")).toContain("wasn't sent");
  });

  it("keeps the refused message with all its parts until the composer takes it back", () => {
    const tabId = "general-tab";
    addChatSend(tabId, {
      id: "corr-1",
      correlationId: "corr-1",
      content: "hello claude",
      draft,
      sentAtMs: 1000,
    });
    const onRefusal = vi.fn();
    const unsub = subscribePrewriteAuthRefusal(tabId, onRefusal);

    observeDeliveryStatus({
      send_id: "srv-1",
      tab_id: tabId,
      state: "failed",
      error: "runtime_auth_refused: Subscription billing confirmation is missing or stale",
      ledger_id: "ledger-1",
      sequence: 1,
      retained_from: 0,
      correlationId: "corr-1",
    });

    expect(readChatSends(tabId)).toEqual([expect.objectContaining({ draft, requestFailed: true })]);
    expect(canRetryChatSend(readChatSends(tabId)[0])).toBe(true);
    expect(onRefusal).toHaveBeenCalledTimes(1);
    expect(onRefusal.mock.calls[0][0].error).toContain("Subscription billing confirmation");
    unsub();
  });

  it("also keeps a refused message that is only learned from a status read", () => {
    const tabId = "general-tab-reconcile";
    addChatSend(tabId, {
      id: "corr-2",
      correlationId: "corr-2",
      content: "draft text",
      draft,
      sentAtMs: 1000,
    });
    const onRefusal = vi.fn();
    const unsub = subscribePrewriteAuthRefusal(tabId, onRefusal);

    reconcileDeliveryStatuses(tabId, [
      {
        send_id: "srv-2",
        tab_id: tabId,
        state: "failed",
        error: "auth_authority_blocked",
        ledger_id: "ledger-1",
        sequence: 2,
        retained_from: 0,
        correlationId: "corr-2",
      },
    ]);

    expect(readChatSends(tabId)).toEqual([expect.objectContaining({ draft, requestFailed: true })]);
    expect(canRetryChatSend(readChatSends(tabId)[0])).toBe(true);
    expect(onRefusal).toHaveBeenCalledTimes(1);
    unsub();
  });

  it("shows one plain sentence, never codes or pieces of a transport reply", () => {
    for (const reason of [
      'HTTP 409: {"ok":false,"error":{"message":"runtime_auth_refused: {\\"cliAuth\\":\\"unknown',
      "runtime_auth_refused: blocked_unverified",
      'HTTP 409: {"error":{"message":"runtime_auth_refused: access_temporary: Plain sentence. Next step."}}',
    ]) expect(formatPrewriteAuthRefusal(reason)).not.toMatch(/[{}"\\]|\w_\w/);
    expect(formatPrewriteAuthRefusal('HTTP 409: {"error":{"message":"runtime_auth_refused: access_temporary: Plain sentence. Next step."}}'))
      .toBe("Plain sentence. Next step.");
  });

  it("restores refused draft only when the composer stayed empty and unedited, preserving newer edits", () => {
    expect(shouldRestoreRefusedDraft({ portable: "first draft", editSeq: 3 }, "", 3)).toBe(true);
    expect(shouldRestoreRefusedDraft({ portable: "first draft", editSeq: 3 }, "newer text", 4)).toBe(false);
    expect(shouldRestoreRefusedDraft({ portable: "first draft", editSeq: 3 }, "", 4)).toBe(false);
    expect(shouldRestoreRefusedDraft(undefined, "", 0)).toBe(false);
  });

  it("retains the submitted draft when a refusal arrives before React commits the submit clear", () => {
    const tracker = createPrewriteDraftTracker("existing draft");
    trackPrewriteSend(tracker, "opt-fast", "existing draft", "existing draft");

    // Stale pre-commit render still sees the submitted text while setInput("") is queued.
    syncPrewriteDraftInput(tracker, "existing draft");
    const refusal = resolvePrewriteRefusalDraft(tracker, "opt-fast");
    expect(refusal.restorePortable).toBe("existing draft");

    // Restoring marks the value restored; a later genuine edit still advances editSeq.
    markPrewriteDraftRestored(tracker, "existing draft");
    syncPrewriteDraftInput(tracker, "existing draft");
    trackPrewriteSend(tracker, "opt-second", "existing draft", "existing draft");
    syncPrewriteDraftInput(tracker, "");
    syncPrewriteDraftInput(tracker, "newer user edit");
    expect(resolvePrewriteRefusalDraft(tracker, "opt-second").restorePortable).toBeNull();
  });

  it("matches late prewrite refusals by bound server send_id when correlationId is omitted", () => {
    const tracker = createPrewriteDraftTracker("hello claude");
    trackPrewriteSend(tracker, "opt-late", "hello claude", "hello claude");
    syncPrewriteDraftInput(tracker, "");
    bindPrewriteSendId(tracker, "opt-late", "srv-uuid-99");

    const refusal = resolvePrewriteRefusalDraft(tracker, "srv-uuid-99", "srv-uuid-99");
    expect(refusal.resolvedKey).toBe("opt-late");
    expect(refusal.restorePortable).toBe("hello claude");
  });

  it("unblocks local-owner General subscription with entitlement=not_required (including null persisted confirmation) while keeping blocked states blocked", () => {
    const seamlessNull: AgentRuntimeState = {
      epoch: 1,
      state: "loaded",
      auth: "signedIn",
      authAuthority: {
        billingMode: "subscription",
        confirmedBillingMethod: null,
        billingConfirmationRequired: false,
        cliAuth: "authenticated",
        sdkAuth: "authorized",
        entitlement: "not_required",
        skipLogin: true,
        allowedForInference: true,
      },
    };
    expect(runtimeAuthBlockedAfterSignIn(seamlessNull)).toBe(false);
    expect(runtimeSignInRequired(seamlessNull)).toBe(false);

    const signedOutWithChoices: AgentRuntimeState = {
      epoch: 1,
      state: "loaded",
      auth: "signedOut",
      loginChoices: [
        { id: "subscription", label: "Subscription" },
        { id: "console", label: "Console" },
        { id: "sso", label: "SSO" },
      ],
    };
    expect(runtimeSignInRequired(signedOutWithChoices)).toBe(true);
    expect(runtimeAuthBlockedAfterSignIn(signedOutWithChoices)).toBe(false);

    const ready: AgentRuntimeState = {
      epoch: 1,
      state: "loaded",
      auth: "signedIn",
      authAuthority: {
        billingMode: "subscription",
        confirmedBillingMethod: "subscription",
        billingConfirmationRequired: false,
        cliAuth: "authenticated",
        sdkAuth: "authorized",
        entitlement: "not_required",
        skipLogin: true,
        allowedForInference: true,
      },
    };
    expect(runtimeAuthBlockedAfterSignIn(ready)).toBe(false);

    const blocked: AgentRuntimeState = {
      epoch: 1,
      state: "loaded",
      auth: "signedIn",
      authAuthority: {
        billingMode: "subscription",
        confirmedBillingMethod: null,
        billingConfirmationRequired: true,
        cliAuth: "authenticated",
        sdkAuth: "authorized",
        entitlement: "blocked_unverified",
        skipLogin: true,
        allowedForInference: false,
      },
    };
    expect(runtimeAuthBlockedAfterSignIn(blocked)).toBe(true);
  });

  it("starts temporary access recovery when a hanging account check finishes after a send started before loginBinding loaded", async () => {
    const reactEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
    reactEnv.IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement("div");
    const root = createRoot(host);
    const tabId = "hang-tab";
    const onRefusal = vi.fn();
    let api!: ReturnType<typeof useComposerPrewriteRefusal>;
    let currentInput = "Reply with HANG_OK";
    function Harness({ accountRecheckKey }: { accountRecheckKey?: string }) {
      api = useComposerPrewriteRefusal({
        tabId,
        input: currentInput,
        restoreDraft: (portable) => { currentInput = portable; return portable; },
        held: () => ({ attachments: [], reply: null }),
        accountRecheckKey,
        onRefusal,
      });
      return null;
    }
    try {
      // User presses Enter while runtime is still loading (hanging startup check -> no accountRecheckKey yet).
      await act(async () => root.render(createElement(Harness, { accountRecheckKey: undefined })));
      api.trackSend("opt-hang", "Reply with HANG_OK");
      currentInput = "";
      await act(async () => root.render(createElement(Harness, { accountRecheckKey: "recheck-key-1" })));

      // Hanging account check finally times out with access_temporary after runtime loaded.
      await act(async () => {
        observeDeliveryStatus({
          send_id: "srv-hang",
          tab_id: tabId,
          state: "failed",
          error: "tab_busy_refused: Tab hang-tab refused write: runtime_auth_refused: access_temporary: Couldn't check the account. Domios tries again by itself.",
          ledger_id: "ledger-1",
          sequence: 1,
          retained_from: 0,
          correlationId: "opt-hang",
        });
      });

      expect(currentInput).toBe("Reply with HANG_OK");
      expect(onRefusal).toHaveBeenCalledWith("", expect.objectContaining({
        kind: "temporary",
        key: "recheck-key-1",
      }));

      // Even if the refusal arrives a tick before accountRecheckKey updates, recovery starts once the binding arrives.
      onRefusal.mockClear();
      await act(async () => root.render(createElement(Harness, { accountRecheckKey: undefined })));
      api.trackSend("opt-hang-2", "Reply with HANG_OK_2");
      currentInput = "";
      await act(async () => {
        observeDeliveryStatus({
          send_id: "srv-hang-2",
          tab_id: tabId,
          state: "failed",
          error: "runtime_auth_refused: access_temporary: Couldn't check the account. Domios tries again by itself.",
          ledger_id: "ledger-1",
          sequence: 2,
          retained_from: 0,
          correlationId: "opt-hang-2",
        });
      });
      await act(async () => root.render(createElement(Harness, { accountRecheckKey: "recheck-key-2" })));
      expect(onRefusal).toHaveBeenLastCalledWith("", expect.objectContaining({
        kind: "temporary",
        key: "recheck-key-2",
      }));
    } finally {
      await act(async () => root.unmount());
      delete reactEnv.IS_REACT_ACT_ENVIRONMENT;
    }
  });

  it("omits runtime version suffixes from the available-again recovery notice", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
    const reactEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
    reactEnv.IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement("div");
    const root = createRoot(host);
    const binding = { tabId: "own", providerId: "fixture", account: "default", sessionId: "thread", nonce: "nonce", epoch: 1 };
    const state: AgentRuntimeState = { state: "loaded", epoch: 1, auth: "signedIn", loginBinding: binding };
    __setInvokeForTest(async <T,>() => ({ access: "ready" }) as T);
    try {
      await act(async () => root.render(createElement(ChatTabRecovery, {
        tabId: "own", tab: null, activity: tabActivity(null), restartable: false, onDismissError: vi.fn(),
        composerError: { title: "", detail: "", raw: "", access: { key: "k", kind: "temporary", startedAt: performance.now() } },
        accountRecovery: { active: true, providerId: "fixture", state },
        bindingSessionId: null, canRepair: false, heldElsewhere: 0, messages: [],
        providerName: "Fixture Agent · 0.3.346",
      })));
      await act(async () => vi.advanceTimersByTimeAsync(250));
      expect(host.textContent).toContain("Fixture Agent is available again");
      expect(host.textContent).not.toContain("0.3.346");
    } finally {
      await act(async () => root.unmount());
      __setInvokeForTest(null);
      delete reactEnv.IS_REACT_ACT_ENVIRONMENT;
      vi.useRealTimers();
    }
  });

  it("keeps one refusal subscription across typing with inline held and still restores current text, attachments and reply", async () => {
    const reactEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
    reactEnv.IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement("div");
    const root = createRoot(host);
    const tabId = "stable-held-tab";
    const onRefusal = vi.fn();
    const restoredCalls: Array<{ portable: string; extras: { attachments: string[]; voice: string[]; reply: typeof draft.reply | null } }> = [];
    const subscribeSpy = vi.spyOn(chatSendStore, "subscribePrewriteAuthRefusal");

    let api!: ReturnType<typeof useComposerPrewriteRefusal>;
    let state = {
      input: "",
      attachments: [] as string[],
      reply: null as typeof draft.reply | null,
    };
    const restoreDraft = (portable: string, extras: { attachments: string[]; voice: string[]; reply: typeof draft.reply | null }) => {
      restoredCalls.push({ portable, extras });
      state = { input: portable, attachments: [...extras.attachments], reply: extras.reply };
      return portable;
    };

    function Harness({ input, attachments, reply }: typeof state) {
      api = useComposerPrewriteRefusal({
        tabId,
        input,
        restoreDraft,
        held: () => ({ attachments, reply }),
        accountRecheckKey: "recheck-stable",
        onRefusal,
      });
      return null;
    }

    try {
      await act(async () => root.render(createElement(Harness, state)));
      const initialTrackSend = api.trackSend;
      const initialHandleRequestError = api.handleRequestError;

      // 20 keystrokes with a fresh inline `held` closure on every render must not resubscribe.
      let typed = "";
      for (let i = 0; i < 20; i += 1) {
        typed += "a";
        state = { ...state, input: typed };
        await act(async () => root.render(createElement(Harness, state)));
      }
      expect(subscribeSpy).toHaveBeenCalledTimes(1);
      expect(api.trackSend).toBe(initialTrackSend);
      expect(api.handleRequestError).toBe(initialHandleRequestError);

      // Sending with text, attachments, voice and reply then hitting a refusal restores all of them.
      state = { input: "hello", attachments: ["/opaque/photo.png"], reply: draft.reply };
      await act(async () => root.render(createElement(Harness, state)));
      api.trackSend("opt-restore-1", "hello", {
        attachments: ["/opaque/photo.png"],
        voice: ["/opaque/voice.webm"],
        reply: draft.reply,
      });
      state = { input: "", attachments: [], reply: null };
      await act(async () => root.render(createElement(Harness, state)));

      await act(async () => {
        observeDeliveryStatus({
          send_id: "srv-restore-1",
          tab_id: tabId,
          state: "failed",
          error: "runtime_auth_refused: access_temporary: Couldn't check the account.",
          ledger_id: "ledger-1",
          sequence: 1,
          retained_from: 0,
          correlationId: "opt-restore-1",
        });
      });

      expect(restoredCalls).toHaveLength(1);
      expect(restoredCalls[0]).toEqual({
        portable: "hello",
        extras: {
          attachments: ["/opaque/photo.png"],
          voice: ["/opaque/voice.webm"],
          reply: draft.reply,
        },
      });

      // Adding a new attachment before a late refusal arrives reads the CURRENT held state (does not clobber).
      api.trackSend("opt-restore-2", "second", {
        attachments: ["/opaque/photo.png"],
        voice: [],
        reply: draft.reply,
      });
      state = { input: "", attachments: ["/opaque/newer.png"], reply: null };
      await act(async () => root.render(createElement(Harness, state)));
      expect(subscribeSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        observeDeliveryStatus({
          send_id: "srv-restore-2",
          tab_id: tabId,
          state: "failed",
          error: "runtime_auth_refused: access_temporary: Couldn't check the account.",
          ledger_id: "ledger-1",
          sequence: 2,
          retained_from: 0,
          correlationId: "opt-restore-2",
        });
      });
      expect(restoredCalls).toHaveLength(1);
    } finally {
      subscribeSpy.mockRestore();
      await act(async () => root.unmount());
      delete reactEnv.IS_REACT_ACT_ENVIRONMENT;
    }
  });
});

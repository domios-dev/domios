// Run: npx tsx src/components/Terminal/ChatSetupState.test.tsx

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import {
  ChatSetupState,
  chatSetupView,
} from "./ChatSetupState";
import type { Tab } from "../../lib/types";
import { __setInvokeForTest } from "../../lib/bridge";
import { setAgentDescriptors } from "../../lib/agentDescriptorCache";
import type { ProviderDescriptor } from "../../lib/types";

const win = new Window({ url: "http://localhost/chat-setup" });
Object.defineProperty(globalThis, "window", { value: win, configurable: true });
Object.defineProperty(globalThis, "document", { value: win.document, configurable: true });
Object.defineProperty(globalThis, "HTMLElement", { value: win.HTMLElement, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let failures = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failures++;
    console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function tab(stage: Tab["boot_stage"], reason?: string | null, protectedTab = true): Tab {
  return {
    id: "p-1",
    pty_id: null,
    title: "Agent",
    boot_stage: stage,
    boot_failure_reason: reason ?? null,
    protected: protectedTab,
  } as unknown as Tab;
}

async function render(element: React.ReactElement): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(element);
  });
  return host;
}

/** Focuses the status icon tooltip and returns the redacted technical detail text. */
async function openDetails(host: HTMLElement): Promise<string> {
  assert(!host.querySelector("pre"), "technical details never render inline");
  const icon = host.querySelector<HTMLElement>('[data-testid="recovery-status-icon"]');
  const trigger = icon?.parentElement;
  assert(trigger, "status icon tooltip trigger exists");
  await act(async () => trigger.focus());
  const text = document.querySelector('[role="tooltip"]')?.textContent ?? "";
  await act(async () => trigger.blur());
  return text;
}

async function main() {
  await test("declared managed recovery remains available before runtime state projects", async () => {
    const managed = { id: "managed-fixture", transport: "chat_backend", agent_runtime: {} } as unknown as ProviderDescriptor;
    const legacy = { id: "legacy-fixture", transport: "chat_backend" } as unknown as ProviderDescriptor;
    setAgentDescriptors([managed, legacy]);
    const base = { ...tab("spawn_failed", "opaque"), agent_session_id: "own-session", backing: { kind: "chat_backend" as const, plugin_id: "fixture", session_id: "own-session" } };
    const runtimeHost = await render(<ChatSetupState tab={{ ...base, agent_type: managed.id }} view={{ kind: "launch_failed", reason: "opaque" }} providerName="fixture" />);
    assert(runtimeHost.querySelector('button[aria-label="Restart the agent"]'), "declared runtime keeps restart without projected state");
    const legacyHost = await render(<ChatSetupState tab={{ ...base, agent_type: legacy.id }} view={{ kind: "launch_failed", reason: "opaque" }} providerName="fixture" />);
    assert(!legacyHost.querySelector('button[aria-label="Restart the agent"]'), "legacy chat does not offer PTY restart");
    assert(!legacyHost.querySelector('button[aria-label="Start new session"]'), "legacy history has no fresh fallback");
    setAgentDescriptors([]);
  });
  for (const failureCode of ["session_load_refused", "runtime_start_unbound"] as const) {
    await test(`typed ${failureCode} offers one fresh restart in the same tab`, async () => {
      const requests: Array<{ command: string; args: unknown }> = [];
      let finish: () => void = () => {};
      const pending = new Promise<void>(resolve => { finish = resolve; });
      __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
        requests.push({ command, args });
        await pending;
        return undefined as T;
      });
      try {
        const p = { ...tab("spawn_failed", "opaque boot error"),
          agent_runtime_state: { state: "degraded" as const, epoch: 1,
            failureCode, reason: "opaque provider detail" } };
        const host = await render(<ChatSetupState tab={p} view={{ kind: "none" }} providerName="fixture" />);
        const start = host.querySelector<HTMLButtonElement>('button[aria-label="Start new session"]');
        assert(start, "typed refusal exposes fresh recovery with the transcript body still active");
        assert((await openDetails(host)).includes("opaque provider detail"), "raw detail is preserved in tooltip");
        await act(async () => { start.click(); start.click(); });
        assert(start.disabled, "repeated activation is disabled while the restart is pending");
        assert(JSON.stringify(requests) === JSON.stringify([{ command: "restart_agent_tab", args: { tabId: p.id, fresh: true } }]), "one explicit fresh restart targets the current tab");
        await act(async () => { finish(); await pending; });
        assert(!start.disabled, "the action settles after completion");
        const generic = await render(<ChatSetupState tab={{ ...p, agent_runtime_state: { ...p.agent_runtime_state, failureCode: "provider_refused" } }}
          view={chatSetupView(p)} providerName="fixture" />);
        // An ordinary launch failure keeps Restart as its fix; a fresh session is only the quiet alternative.
        assert(generic.querySelector('button[aria-label="Restart the agent"]'), "identical provider text cannot select fresh recovery");
      } finally { __setInvokeForTest(null); }
    });
  }
  await test("an attach that reports a lost conversation is the one start-new-session notice, not a retry", async () => {
    __setInvokeForTest(async <T,>(): Promise<T> => undefined as T);
    try {
      const reason = "opaque-path → HTTP 409: ConversationMissing: opaque provider detail";
      const host = await render(<ChatSetupState tab={tab("agent_ready")} view={{ kind: "attach_failed", reason }} providerName="fixture" />);
      assert(!host.querySelector('[aria-label="Chat connection failed"]'), "no connection-failure card");
      assert(!host.querySelector('[data-testid="chat-retry"]'), "no Retry that cannot succeed");
      assert(host.querySelectorAll('button[aria-label="Start new session"]').length === 1, "one action that helps");
      assert((await openDetails(host)).includes(reason), "the raw cause stays in tooltip");
      let retries = 0;
      const other = await render(<ChatSetupState tab={tab("agent_ready")} view={{ kind: "attach_failed", reason: "opaque-path → HTTP 409: opaque" }} providerName="fixture" onRetry={() => { retries++; }} />);
      await act(async () => other.querySelector<HTMLButtonElement>('[data-testid="chat-retry"]')?.click());
      assert(retries === 1, "other attach failures keep Retry");
    } finally { __setInvokeForTest(null); }
  });
  await test("a failed new session folds into the one notice and its action is the retry", async () => {
    const requests: string[] = [];
    __setInvokeForTest(async <T,>(command: string): Promise<T> => {
      requests.push(command);
      throw new Error("opaque restart refusal");
    });
    try {
      const p = { ...tab("spawn_failed"), agent_runtime_state: { state: "degraded" as const, epoch: 1,
        failureCode: "thread_not_found" as const, reason: "opaque missing detail" } };
      const host = await render(<ChatSetupState tab={p} view={{ kind: "none" }} providerName="fixture" />);
      const start = host.querySelector<HTMLButtonElement>('button[aria-label="Start new session"]')!;
      await act(async () => { start.click(); });
      assert(host.querySelectorAll("section").length === 1, "one notice, not a second card");
      assert(host.textContent?.includes("A new session didn't start. Try again."), "the failure is the notice's cause line");
      const raw = await openDetails(host);
      assert(raw.includes("opaque restart refusal") && raw.includes("opaque missing detail"), "the new failure and original cause are in tooltip");
      await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Start new session"]')!.click(); });
      assert(requests.filter(command => command === "restart_agent_tab").length === 2, "pressing the action again retries");
    } finally { __setInvokeForTest(null); }
  });
  await test("unconfirmed launch offers a session-preserving restart", async () => {
    const requests: Array<{ command: string; args: unknown }> = [];
    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
      requests.push({ command, args });
      return undefined as T;
    });
    try {
      const p = tab("launch_binding_unconfirmed", "opaque-binding-failure");
      const host = await render(<ChatSetupState tab={p} view={chatSetupView(p)} providerName="fixture" />);
      const restart = Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Restart");
      assert(restart, "unconfirmed launch exposes Restart");
      await act(async () => restart.click());
      assert(requests.length === 1 && requests[0].command === "restart_agent_tab", "restart reaches the generic backend once");
      assert(JSON.stringify(requests[0].args) === JSON.stringify({ tabId: p.id }), "restart preserves the session without a fresh flag");
    } finally {
      __setInvokeForTest(null);
    }
  });
  for (const [name, overrides, label, args] of [
    ["PTY launch restarts", {}, "Restart the agent", { tabId: "p-1" }],
    ["managed chat launch with no session starts a new one", { agent_type: "managed-fixture", backing: { kind: "chat_backend", plugin_id: "fixture", session_id: "" } }, "Start new session", { tabId: "p-1", fresh: true }],
  ] as const) {
    await test(`a never-ready ${name}, beside Close tab`, async () => {
      const requests: Array<{ command: string; args: unknown }> = [];
      __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
        requests.push({ command, args });
        return undefined as T;
      });
      try {
        const p = { ...tab("spawn_failed", "opaque launch detail"), ...overrides } as Tab;
        if (p.agent_type) {
          await act(async () => setAgentDescriptors([{ id: p.agent_type, transport: "chat_backend", agent_runtime: {} } as unknown as ProviderDescriptor]));
        }
        const host = await render(<ChatSetupState tab={p} view={chatSetupView(p)} providerName="fixture" />);
        const action = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
        assert(action, "the never-ready launch offers its recovery");
        await act(async () => action.click());
        assert(JSON.stringify(requests) === JSON.stringify([{ command: "restart_agent_tab", args }]), "recovery targets this tab once");
      } finally {
        __setInvokeForTest(null);
        await act(async () => setAgentDescriptors([]));
      }
    });
  }
  await test("view resolves ready to none and launching to starting", () => {
    assert(chatSetupView(tab("agent_ready")).kind === "none", "ready is none");
    assert(chatSetupView(tab("preparing_role_instructions")).kind === "starting", "preparing is starting");
    assert(chatSetupView(tab("agent_launching")).kind === "starting", "launching is starting");
    assert(chatSetupView(tab("awaiting_owner_prompt")).kind === "starting", "owner prompt keeps launch waiting");
    assert(chatSetupView(tab("delivering_instructions")).kind === "starting", "fallback delivery is starting");
    assert(chatSetupView(tab("spawn_failed", "boom")).kind === "launch_failed", "spawn_failed leaves loading");
    assert(chatSetupView(tab("pty_reattached")).kind === "none", "a reattached live PTY is not booting");
    assert(chatSetupView(null).kind === "none", "no Tab is none");
  });

  await test("live lazy composer ends startup overlay while binding is pending", () => {
    const composer = {
      ...tab("provider_ready"),
      pty_id: "own-pty",
      session_binding_nonce: "own-nonce",
      provisional_launch: {
        pty_id: "own-pty",
        binding_nonce: "own-nonce",
        reason: "composer-ready",
        awaiting_binding_ack: true,
        first_turn_input_ready: true,
      },
    } as Tab;
    assert(chatSetupView(composer).kind === "none", "composer readiness removes Starting immediately");
  });

  await test("an authoritative attached chat suppresses stale setup stages", () => {
    const reserved = { ...tab(null), agent_booting: true } as Tab;
    assert(chatSetupView(reserved, true).kind === "none", "reserved state is stale after hydration");
    assert(chatSetupView(tab("pty_starting"), true).kind === "none", "early launch state is stale after hydration");
    assert(chatSetupView(tab("shell_ready"), true).kind === "none", "ShellReady is stale after hydration");
  });

  await test("starting renders the accessible threshold loading state", async () => {
    const p = { ...tab("preparing_role_instructions"), cwd: "/work/identity-card", role: "Worker", agent_session_model: "Focused" } as Tab;
    const host = await render(
      <ChatSetupState tab={p} view={chatSetupView(p)} providerName="Claude Code" providerIconSvg="<svg><path /></svg>" providerIconColor="#d97757" />,
    );
    assert(host.querySelector('[data-testid="chat-setup-state"]'), "setup card rendered");
    const mark = host.querySelector('[role="status"]');
    assert(mark && mark.getAttribute("aria-label"), "starting mark has a role and accessible name");
    assert(!host.querySelector('[data-activity-state]'), "startup has no work indicator");
  });

  await test("failed launch exposes recovery and puts the raw reason in Details", async () => {
    const p = tab("spawn_failed", "ProcessExited: runtime stopped unexpectedly");
    const host = await render(
      <ChatSetupState tab={p} view={chatSetupView(p)} providerName="Claude Code" />,
    );
    assert(!host.querySelector('[data-testid="chat-setup-state"]'), "loading ends on a failure");
    assert(host.querySelector('[data-testid="chat-launch-failed"]'), "shared failure surface is rendered");
    assert(host.querySelector('[role="alert"]'), "failure is announced");
    assert((await openDetails(host)).includes(p.boot_failure_reason!), "the opaque backend reason stays inside Details");
  });

  await test("missing provider art uses the shared loading mark", async () => {
    const host = await render(
      <ChatSetupState tab={tab("agent_launching")} view={chatSetupView(tab("agent_launching"))} providerName="provider-token" />,
    );
    assert(host.querySelector('[role="status"][aria-label]'), "loading fallback is accessible");
    assert(!host.querySelector('[data-activity-state]'), "fallback does not imply agent work");
  });

  await test("ready removes the setup overlay in the transcript commit", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const starting = tab("agent_launching");
    const ready = tab("agent_ready");
    const renderState = async (current: Tab) => {
      await act(async () => {
        root.render(<><div data-testid="incoming-transcript">Transcript</div><ChatSetupState tab={current} view={chatSetupView(current)} providerName="Codex" /></>);
      });
    };
    await renderState(starting);
    await renderState(ready);
    assert(!host.querySelector('[data-testid="chat-setup-state"]'), "ready unmounts setup immediately");
    assert(host.querySelector('[data-testid="incoming-transcript"]'), "transcript remains visible");
  });

  await test("ready renders nothing (empty-state text stays the caller's job)", async () => {
    const p = tab("agent_ready");
    const host = await render(
      <ChatSetupState tab={p} view={chatSetupView(p)} providerName="Claude Code" />,
    );
    assert(!host.querySelector('[data-testid="chat-setup-state"]'), "no setup card");
    assert(!host.querySelector('[data-testid="chat-launch-failed"]'), "no failed card");
  });

  await test("an observed failed boot stage replaces an attached chat with recovery", async () => {
    const p = tab("spawn_failed", "stale launch result");
    const host = await render(
      <ChatSetupState tab={p} view={chatSetupView(p, true)} providerName="Codex" />,
    );
    assert(!host.querySelector('[data-testid="chat-setup-state"]'), "failure has no loading overlay");
    assert(host.querySelector('[data-testid="chat-launch-failed"]'), "failure exposes recovery even with cached content");
  });

  await test("a reported transcript failure replaces the loader instead of joining it", async () => {
    const host = await render(
      <ChatSetupState
        tab={tab(null)}
        view={{ kind: "failed", reason: "no_transcript_source" }}
        providerName="Codex"
      />,
    );
    const reported = host.querySelector('[data-testid="chat-transcript-unavailable"]');
    assert(reported, "reported failure is rendered");
    assert(reported.getAttribute("role") === "alert", "a blocking failure is announced as an alert");
    assert(
      (reported.getAttribute("aria-label") ?? "").length > 0,
      "reported failure carries an accessible name",
    );
    assert(!host.querySelector('[data-testid="chat-setup-state"]'), "a reported failure never keeps the loader");
    assert(!host.querySelector('[data-testid="chat-launch-ring"]'), "a reported failure never keeps the launch ring");
  });

  await test("an unadoptable snapshot is reported through the same surface", async () => {
    const host = await render(
      <ChatSetupState
        tab={tab(null)}
        view={{ kind: "failed", reason: "authority_mismatch" }}
        providerName="Codex"
      />,
    );
    assert(host.querySelector('[data-testid="chat-transcript-unavailable"]'), "reported failure is rendered");
    assert(!host.querySelector('[data-testid="chat-setup-state"]'), "a reported failure never keeps the loader");
  });

  await test("typed restore states: silent recovering hides the banner; store_mismatch and budget_exhausted keep Retry primary", async () => {
    const requests: Array<{ command: string; args: unknown }> = [];
    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
      requests.push({ command, args });
      return undefined as T;
    });
    try {
      const recoveringTab = {
        ...tab("agent_launching"),
        agent_runtime_state: {
          state: "degraded" as const,
          epoch: 1,
          restoreState: { kind: "recovering" as const, attempt: 1, limit: 3 },
        },
      };
      const recoveringHost = await render(<ChatSetupState tab={recoveringTab} view={{ kind: "none" }} providerName="fixture" />);
      assert(!recoveringHost.querySelector("section"), "recovering state shows no failure banner");

      const mismatchTab = {
        ...tab("agent_launching"),
        agent_runtime_state: {
          state: "degraded" as const,
          epoch: 2,
          restoreState: {
            kind: "store_mismatch" as const,
            mismatches: [{ variable: "XDG_DATA_HOME", role: "data" as const, expected: "/store-a", actual: "/store-b", reason: "drifted" }],
            variable: "XDG_DATA_HOME",
            expected: "/store-a",
            actual: "/store-b",
            reason: "drifted",
          },
        },
      };
      const mismatchHost = await render(<ChatSetupState tab={mismatchTab} view={{ kind: "none" }} providerName="fixture" />);
      const retry = mismatchHost.querySelector<HTMLButtonElement>('button[aria-label="Retry session restore"]');
      const fresh = mismatchHost.querySelector<HTMLButtonElement>('button[aria-label="Start new session"]');
      assert(retry && fresh, "store_mismatch exposes Retry and secondary Start new session");
      assert(!mismatchHost.textContent?.includes("/store-a"), "store paths stay out of inline text");
      assert((await openDetails(mismatchHost)).includes("/store-a"), "expected store path is in the status tooltip");
      await act(async () => retry.click());
      assert(JSON.stringify(requests) === JSON.stringify([{ command: "restart_agent_tab", args: { tabId: "p-1" } }]), "Retry restarts without fresh:true");
    } finally {
      __setInvokeForTest(null);
    }
  });

  console.log(failures === 0 ? "ChatSetupState tests: all passed" : `ChatSetupState tests: ${failures} failed`);
  if (failures > 0) process.exit(1);
}

void main();

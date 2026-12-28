import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AgentRuntimeBanner } from "./AgentRuntimeBanner";
import { RuntimeLoginActions, runtimeSignInRequired } from "./RuntimeLoginActions";
import { invoke } from "../../lib/bridge";

vi.mock("../../lib/bridge", () => ({invoke:vi.fn().mockResolvedValue(undefined)}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("shows one transcript action, keeps its label while loading, and clears on recovery", async () => {
  let finish!: () => void;
  const retry = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<AgentRuntimeBanner state={{ state: "degraded", epoch: 1, reason: "opaque-fault" }} onRetry={retry} />));
    const control = [...host.querySelectorAll("button")].find(button => button.textContent === "Try again")!;
    await act(async () => control.click());
    expect(retry).toHaveBeenCalledTimes(1);
    expect(control.disabled).toBe(true);
    expect(control.textContent).toBe("Try again");
    await act(async () => root.render(<AgentRuntimeBanner state={{ state: "loaded", epoch: 2 }} onRetry={retry} />));
    expect(host.contains(control)).toBe(true);
    await act(async () => finish());
    expect(host.querySelector('[role="status"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});


it("offers history Retry while the conversation runtime is loaded", async () => {
  const retry=vi.fn(), host=document.createElement("div");document.body.append(host);
  const root=createRoot(host);
  try {
    await act(async()=>root.render(<AgentRuntimeBanner state={{state:"loaded",epoch:2,history:"failed",historyPages:8,historyError:"fixture-page-nine"}} onRetry={retry} />));
    const control = [...host.querySelectorAll("button")].find(button => button.textContent === "Try again")!;
    expect(control.disabled).toBe(false);
    await act(async()=>control.click());expect(retry).toHaveBeenCalledTimes(1);
  } finally { await act(async()=>root.unmount());host.remove(); }
});

it("offers one fresh-conversation action for a missing saved rollout", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const retry = vi.fn();
  try {
    await act(async () => root.render(<AgentRuntimeBanner tabId="opaque-tab" state={{state:"degraded",epoch:2,reason:"ConversationMissing: opaque diagnostic"}} onRetry={retry} />));
    const start = [...host.querySelectorAll("button")].find(button => button.textContent === "Start new session");
    expect(start).toBeDefined();
    expect([...host.querySelectorAll("button")].some(button => button.textContent === "Try again")).toBe(false);
    await act(async () => start!.click());
    expect(invoke).toHaveBeenCalledWith("restart_agent_tab",{tabId:"opaque-tab",fresh:true});
    expect(retry).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("shows the sign-in card for a launch blocked on a profile secret before an agent reports auth", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host); const retry = vi.fn();
  const state = {state:"loginPending" as const,epoch:1,auth:"unknown" as const,loginProviderName:"Fixture",requiredSecrets:["domios:provider:fixture:key"]};
  try {
    expect(runtimeSignInRequired(state)).toBe(true);
    // The banner in the composer no longer carries the card; the chat area does.
    await act(async () => root.render(<AgentRuntimeBanner tabId="owned" state={state} onRetry={retry} />));
    expect(host.querySelector('[role="group"][aria-label="Sign in to Fixture"]')).toBeNull();
    await act(async () => root.render(<RuntimeLoginActions tabId="owned" state={state} onCheck={retry} variant="center" />));
    expect(host.querySelector('[role="group"][aria-label="Sign in to Fixture"]')).not.toBeNull();
    const otherWays = Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Other ways")!;
    await act(async () => otherWays.click());
    const choices = document.querySelector('[role="dialog"][aria-label="Other ways"]')!;
    expect(choices.querySelector('[role="status"][aria-label="Required credentials"]')?.textContent).toContain("domios:provider:fixture:key");
    const check = Array.from(choices.querySelectorAll("button")).find(button => button.textContent === "Already signed in?");
    await act(async () => check!.click()); expect(retry).toHaveBeenCalledTimes(1);
  } finally {await act(async () => root.unmount()); host.remove();}
});

it("asks for a sign-in only when the agent needs one, never for an unreported (unknown) state", () => {
  for (const state of ["loaded", "degraded"] as const) {
    expect(runtimeSignInRequired({state,epoch:1,auth:"unknown",authentication:{state:"unknown",methods:[]},requiredSecrets:[]})).toBe(false);
    expect(runtimeSignInRequired({state,epoch:1,authentication:{state:"unknown",methods:[{id:"google",name:"Log in with Google",available:true}]}})).toBe(false);
  }
  expect(runtimeSignInRequired({state:"loaded",epoch:1,authentication:{state:"authenticated",methods:[]}})).toBe(false);
  expect(runtimeSignInRequired({state:"loaded",epoch:1,authentication:{state:"needs_auth",methods:[]}})).toBe(true);
  expect(runtimeSignInRequired({state:"loaded",epoch:1,auth:"signedOut",loginMethods:["browser"]})).toBe(true);
});

it("keeps raw technical details in the status icon tooltip instead of inline text", async () => {
  const host=document.createElement("div"); document.body.append(host);
  const root=createRoot(host);
  const reason='/api/tabs/opaque/chat-raw/start → HTTP 400: '+JSON.stringify({error:{code:"provider_refused",message:"The session is already active.",sessionId:"opaque-session"}});
  try {
    await act(async()=>root.render(<AgentRuntimeBanner tabId="owned" state={{state:"degraded",epoch:1,reason}} onRetry={vi.fn()} />));
    const notice = host.querySelector('[data-testid="runtime-chat-notice"]')!;
    expect(notice.getAttribute("aria-label")).toBe("The session is already active");
    expect(notice.querySelector("pre")).toBeNull();
    expect([...notice.querySelectorAll("button")].some(button => button.textContent?.trim() === "Details")).toBe(false);
    expect(notice.textContent).not.toContain("HTTP 400");
    const trigger = notice.querySelector<HTMLElement>('[data-testid="recovery-status-icon"]')?.parentElement;
    expect(trigger).toBeTruthy();
    await act(async () => trigger!.focus());
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("HTTP 400");
    await act(async()=>root.render(<AgentRuntimeBanner tabId="owned" state={{state:"degraded",epoch:1,reason:JSON.stringify({error:{code:"provider_refused",message:"Provider refused: ProviderRefused: opaque"}})}} onRetry={vi.fn()} />));
    expect(host.querySelector('[data-testid="runtime-chat-notice"]')?.getAttribute("aria-label")).toBe("The agent refused this operation");

  } finally {await act(async()=>root.unmount());host.remove();}
});

it("handles typed restore states: silent recovering, non-destructive store mismatch and budget exhausted, and gone", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const retry = vi.fn();
  try {
    await act(async () => root.render(<AgentRuntimeBanner tabId="opaque-tab" state={{
      state: "degraded", epoch: 1,
      restoreState: { kind: "recovering", attempt: 1, limit: 3, trigger: "runtime_ready" },
    }} onRetry={retry} />));
    expect(host.querySelector('[data-testid="runtime-chat-notice"]')).toBeNull();

    await act(async () => root.render(<AgentRuntimeBanner tabId="opaque-tab" state={{
      state: "degraded", epoch: 2,
      restoreState: {
        kind: "store_mismatch",
        mismatches: [{ variable: "XDG_DATA_HOME", role: "data", expected: "/store-a", actual: "/store-b", reason: "root changed" }],
        variable: "XDG_DATA_HOME", expected: "/store-a", actual: "/store-b", reason: "root changed",
      },
    }} onRetry={retry} />));
    const mismatchButtons = [...host.querySelectorAll<HTMLButtonElement>("button")];
    expect(mismatchButtons.map((button) => button.textContent)).toEqual(["Start new session", "Retry"]);
    expect(host.textContent).not.toContain("/store-a");
    const mismatchTrigger = host.querySelector<HTMLElement>('[data-testid="recovery-status-icon"]')?.parentElement;
    await act(async () => mismatchTrigger!.focus());
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("/store-a");
    await act(async () => mismatchButtons[1].click());
    expect(retry).toHaveBeenCalledTimes(1);

    await act(async () => root.render(<AgentRuntimeBanner tabId="opaque-tab" state={{
      state: "degraded", epoch: 3,
      restoreState: { kind: "budget_exhausted", attempts: 3, limit: 3, reason: "opaque transient error" },
    }} onRetry={retry} />));
    const exhaustedButtons = [...host.querySelectorAll<HTMLButtonElement>("button")];
    expect(exhaustedButtons.map((button) => button.textContent)).toEqual(["Start new session", "Retry"]);
    expect(host.textContent).not.toContain("opaque transient error");

    await act(async () => root.render(<AgentRuntimeBanner tabId="opaque-tab" state={{
      state: "degraded", epoch: 4,
      restoreState: { kind: "gone", reason: "ConversationMissing: confirmed absent" },
    }} onRetry={retry} />));
    const goneButtons = [...host.querySelectorAll<HTMLButtonElement>("button")];
    expect(goneButtons.map((button) => button.textContent)).toEqual(["Start new session"]);
    expect(host.textContent).not.toContain("ConversationMissing");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("asks for a sign-in when the harness reports one is needed", () => {
  const needs = {state:"loaded" as const,epoch:1,authentication:{state:"needs_auth" as const,methods:[]}};
  expect(runtimeSignInRequired(needs)).toBe(true);
  expect(runtimeSignInRequired({state:"loaded",epoch:1,authentication:{state:"unknown",methods:[]}})).toBe(false);
});

it.each([false, true])("suppresses competing recovery while access is blocked (restore exhausted: %s)", async (exhausted) => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const retry = vi.fn();
  try {
    await act(async () => root.render(<AgentRuntimeBanner tabId="owned" state={{
      state: "degraded",
      epoch: 2,
      auth: "signedIn",
      reason: "opaque blocked reason",
      restoreState: exhausted
        ? { kind: "budget_exhausted", attempts: 3, limit: 3, reason: "opaque transient error" }
        : undefined,
      authAuthority: {
        billingMode: "subscription",
        cliAuth: "authenticated",
        sdkAuth: "authorized",
        entitlement: "blocked_unverified",
        skipLogin: true,
        allowedForInference: false,
      },
    }} onRetry={retry} />));
    expect(host.querySelector('[data-testid="runtime-chat-notice"]')).toBeNull();
    expect(host.querySelectorAll("button").length).toBe(0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

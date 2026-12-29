import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import type { AgentRuntimeState } from "../../lib/agentRuntimeState";
import { RuntimeLoginActions } from "./RuntimeLoginActions";

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), openUrl: vi.fn() }));
const owner = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("../../lib/bridge", () => ({ invoke: bridge.invoke }));
vi.mock("../../lib/nativeBridge", () => ({ nativeBridge: { openUrl: bridge.openUrl } }));
vi.mock("../../lib/daemonBootstrap", async original => ({
  ...await original<typeof import("../../lib/daemonBootstrap")>(),
  daemonTransportForPeer: () => ({ json: owner.read }),
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  bridge.invoke.mockReset();
  bridge.openUrl.mockReset().mockResolvedValue(undefined);
  owner.read.mockReset().mockResolvedValue({ login: null });
});

function button(host: HTMLElement, label: string) {
  const found = Array.from(host.querySelectorAll("button")).find(control => control.textContent === label);
  expect(found, label).toBeTruthy();
  return found!;
}

async function click(host: HTMLElement, label: string) {
  await act(async () => button(host, label).click());
}

async function submitKey(host: HTMLElement, value: string) {
  const input = host.querySelector<HTMLInputElement>('input[aria-label="API key"]')!;
  expect(input.value).toBe("");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => host.querySelector('form[aria-label="API key sign-in"]')!
    .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
}

function endedReply(id: string) {
  return { endedStartId: id, startId: null, login: null,
    loginIdentity: { instance: "daemon-fixture", revision: 1, loginId: null } };
}

it.each(["browser", "apiKey"] as const)("cancels a held first %s request before a login event and permits a fresh sign-in", async method => {
  let finish: ((reply: unknown) => void) | undefined;
  bridge.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockImplementationOnce((_command, args) => Promise.resolve(endedReply(args.request.startId)))
    .mockImplementationOnce((_command, args) => Promise.resolve({ startId: args.request.startId,
      loginIdentity: { instance: "daemon-fixture", revision: 2, loginId: "fresh" },
      login: { status: "pending", loginId: "fresh", url: "https://example.test/fresh" } }));
  const state: AgentRuntimeState = { state: "degraded", epoch: 1, auth: "signedOut", loginMethods: [method] };
  const host = document.createElement("div"), root = createRoot(host);
  try {
    await act(async () => root.render(<RuntimeLoginActions tabId="owned" state={state} />));
    expect([...host.querySelectorAll("button")].some(button => button.textContent === "Start again")).toBe(false);
    expect(host.querySelector('input[aria-label="Sign-in code"]')).toBeNull();
    await click(host, "Sign in");
    if (method === "apiKey") await submitKey(host, "opaque-first-key");
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    const firstId = bridge.invoke.mock.calls[0][1].request.startId;
    expect(firstId).toMatch(/^[a-f0-9-]{36}$/);
    expect(button(host, "Start again").disabled).toBe(false);
    expect(button(host, "Cancel").disabled).toBe(false);
    await click(host, "Cancel");
    expect(bridge.invoke).toHaveBeenNthCalledWith(2, "agent_runtime_login", { tabId: "owned", request: { action: "cancel", startId: firstId } });
    expect(button(host, "Sign in").disabled).toBe(false);
    await click(host, "Sign in");
    if (method === "apiKey") await submitKey(host, "opaque-fresh-key");
    const nextId = bridge.invoke.mock.calls[2][1].request.startId;
    expect(nextId).not.toBe(firstId);
    expect(bridge.invoke).toHaveBeenNthCalledWith(3, "agent_runtime_login", { tabId: "owned",
      request: method === "apiKey" ? { method, apiKey: "opaque-fresh-key", startId: nextId } : { method, startId: nextId } });
    await act(async () => finish!({ login: { status: "pending", loginId: "old", url: "https://example.test/stale" } }));
    expect(host.querySelector('a[aria-label="Open sign-in page"]')?.getAttribute("href")).toBe("https://example.test/fresh");
    expect(bridge.invoke).toHaveBeenCalledTimes(3);
    expect(bridge.openUrl.mock.calls.every(call => call[0] !== "https://example.test/stale")).toBe(true);
    expect(host.textContent).not.toContain("opaque-first-key");
    expect(host.textContent).not.toContain("opaque-fresh-key");
  } finally { await act(async () => { finish?.({}); root.unmount(); }); }
});

it.each(["continue", "cancel"] as const)("restarting a held API-key request waits for cancellation before showing a fresh key (%s)", async choice => {
  let finish: ((reply: unknown) => void) | undefined;
  let finishCancel: ((reply: unknown) => void) | undefined;
  bridge.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { finishCancel = resolve; }));
  const host = document.createElement("div"), root = createRoot(host);
  try {
    await act(async () => root.render(<RuntimeLoginActions tabId="owned" state={{ state: "degraded", epoch: 1, auth: "signedOut", loginMethods: ["apiKey"] }} />));
    await click(host, "Sign in");
    await submitKey(host, "opaque-key");
    await click(host, "Start again");
    const firstId = bridge.invoke.mock.calls[0][1].request.startId;
    expect(bridge.invoke).toHaveBeenNthCalledWith(2, "agent_runtime_login", { tabId: "owned", request: { action: "cancel", startId: firstId } });
    expect(host.querySelector('input[aria-label="API key"]')).toBeNull();
    if (choice === "cancel") await click(host, "Cancel");
    await act(async () => finishCancel!(endedReply(firstId)));
    expect(host.querySelector<HTMLInputElement>('input[aria-label="API key"]')?.value).toBe(choice === "cancel" ? undefined : "");
    expect(bridge.invoke).toHaveBeenCalledTimes(2);
    await act(async () => finish!({ login: { status: "pending", url: "https://example.test/stale" } }));
    expect(host.querySelector<HTMLInputElement>('input[aria-label="API key"]')?.value).toBe(choice === "cancel" ? undefined : "");
    expect(bridge.openUrl).not.toHaveBeenCalled();
  } finally { await act(async () => { finish?.({}); finishCancel?.({}); root.unmount(); }); }
});

it("Cancel immediately interrupts a replacement rather than waiting for its deadline", async () => {
  let finish: ((reply: unknown) => void) | undefined;
  const state: AgentRuntimeState = { state: "loginPending", epoch: 1, auth: "signedOut", loginMethods: ["browser"],
    startId: "e3ccf889-187e-4d24-9cb6-15e14d6ef845",
    login: { status: "pending", method: "browser", loginId: "active", url: "https://example.test/active" } };
  owner.read.mockResolvedValue({ state, login: state.login });
  bridge.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockImplementationOnce((_command, args) => Promise.resolve(endedReply(args.request.startId)));
  const host = document.createElement("div"), root = createRoot(host);
  try {
    await act(async () => root.render(<RuntimeLoginActions tabId="owned" state={state} />));
    await click(host, "Start again");
    await click(host, "Cancel");
    const replacing = bridge.invoke.mock.calls[0][1].request;
    expect(replacing.replacesStartId).toBe(state.startId);
    expect(bridge.invoke).toHaveBeenNthCalledWith(2, "agent_runtime_login", { tabId: "owned", request: { action: "cancel", startId: replacing.startId, loginId: "active" } });
    await act(async () => finish!({ login: { status: "pending", loginId: "stale", url: "https://example.test/stale" } }));
    expect(button(host, "Sign in").disabled).toBe(false);
    expect(host.querySelector('a[aria-label="Open sign-in page"]')).toBeNull();
  } finally { await act(async () => { finish?.({}); root.unmount(); }); }
});

it("restoring an attempt has both recovery controls before its owner read resolves", async () => {
  let finish: ((reply: unknown) => void) | undefined;
  owner.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const host = document.createElement("div"), root = createRoot(host);
  try {
    await act(async () => root.render(<RuntimeLoginActions tabId="owned" state={{ state: "loginPending", epoch: 1, loginMethods: ["browser"] }} />));
    expect(button(host, "Start again").disabled).toBe(false);
    expect(button(host, "Cancel").disabled).toBe(false);
  } finally { await act(async () => finish?.({ login: null })); await act(async () => root.unmount()); }
});

it("opens an empty API-key field immediately when there is no attempt to cancel", async () => {
  const state: AgentRuntimeState = { state: "degraded", epoch: 1, auth: "signedOut", loginMethods: ["apiKey"],
    login: { status: "failed", method: "apiKey" } };
  owner.read.mockResolvedValue({ state, login: state.login });
  const host = document.createElement("div"), root = createRoot(host);
  try {
    await act(async () => root.render(<RuntimeLoginActions tabId="owned" state={state} />));
    await click(host, "Start again");
    expect(host.querySelector<HTMLInputElement>('input[aria-label="API key"]')?.value).toBe("");
    expect(bridge.invoke).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); }
});

it.each([true, false])("only a matching ended-start receipt permits API-key recovery before registration (%s)", async matches => {
  let finish: ((reply: unknown) => void) | undefined;
  bridge.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockImplementationOnce((_command, args) => Promise.reject({ status: 409, body: JSON.stringify({
      outcome: "refused", endedStartId: matches ? args.request.startId : crypto.randomUUID(),
      error: { code: "login_start_unknown", message: "This sign-in has not started. Start again." },
    }) }));
  const host = document.createElement("div"), root = createRoot(host);
  try {
    await act(async () => root.render(<RuntimeLoginActions tabId="owned" state={{ state: "degraded", epoch: 1, auth: "signedOut", loginMethods: ["apiKey"] }} />));
    await click(host, "Sign in");
    await submitKey(host, "opaque-held-key");
    await click(host, "Start again");
    const first = bridge.invoke.mock.calls[0][1].request.startId;
    expect(bridge.invoke.mock.calls[1][1].request).toEqual({ action: "cancel", startId: first });
    expect(host.querySelector<HTMLInputElement>('input[aria-label="API key"]')?.value).toBe(matches ? "" : undefined);
    await act(async () => finish!({ login: { status: "pending", url: "https://example.test/ended" } }));
    expect(host.querySelector('a[aria-label="Open sign-in page"]')).toBeNull();
    expect(bridge.invoke).toHaveBeenCalledTimes(2);
  } finally { await act(async () => { finish?.({}); root.unmount(); }); }
});

it("keeps a native replacement refusal visible across its own retired epoch-zero view and permits another try", async () => {
  const binding = { installationId: "fixture-installation", tabId: "owned", providerId: "fixture", account: "default", nonce: "same-binding", epoch: 1 };
  const state: AgentRuntimeState = { state: "loginPending", epoch: 1, auth: "signedOut", loginMethods: ["browser"],
    startId: "e3ccf889-187e-4d24-9cb6-15e14d6ef845", loginBinding: binding,
    loginIdentity: { instance: "daemon", revision: 1, loginId: "old", binding },
    login: { status: "pending", method: "browser", loginId: "old", url: "https://example.test/old" } };
  let refuse: ((reason: unknown) => void) | undefined;
  bridge.invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject; }));
  owner.read.mockResolvedValue({ state, login: state.login, loginIdentity: state.loginIdentity });
  const host = document.createElement("div"), root = createRoot(host);
  try {
    await act(async () => root.render(<RuntimeLoginActions tabId="owned" state={state} />));
    await click(host, "Start again");
    const first = bridge.invoke.mock.calls[0][1].request.startId;
    const emptyBinding = { ...binding, epoch: 0 };
    const empty: AgentRuntimeState = { ...state, startId: null, login: null, loginBinding: emptyBinding,
      loginIdentity: { instance: "daemon", revision: 2, loginId: null, binding: emptyBinding } };
    owner.read.mockResolvedValue({ state: empty, login: null, loginIdentity: empty.loginIdentity });
    await act(async () => root.render(<RuntimeLoginActions tabId="owned" state={empty} />));
    await act(async () => refuse!(new Error("Runtime launch configuration is not committed")));
    expect(host.textContent).toContain("We couldn't sign you in. Start again.");
    expect(button(host, "Start again").disabled).toBe(false);
    bridge.invoke.mockImplementationOnce((_command, args) => Promise.resolve({
      startId: args.request.startId, login: { status: "pending", method: "browser", loginId: "fresh", url: "https://example.test/fresh" },
      loginBinding: { ...binding, epoch: 2 },
      loginIdentity: { instance: "daemon", revision: 3, loginId: "fresh", binding: { ...binding, epoch: 2 } },
    }));
    await click(host, "Start again");
    const next = bridge.invoke.mock.calls[1][1].request;
    expect(next.startId).not.toBe(first);
    expect(next.replacesStartId).toBe(first);
    expect(next.ownerConfirmed).toBe(true);
    expect(next.binding).toEqual(emptyBinding);
    expect(host.querySelector('a[aria-label="Open sign-in page"]')?.getAttribute("href")).toBe("https://example.test/fresh");
    expect(bridge.invoke).toHaveBeenCalledTimes(2);
  } finally { await act(async () => { refuse?.(new Error("ended")); root.unmount(); }); }
});

it.each(["restart", "cancel"])("recovers an owner-only late failure after reload and permits %s", async action => {
  const binding = {installationId:"installation",tabId:"owned",providerId:"fixture",account:"default",nonce:"nonce",epoch:2};
  const state: AgentRuntimeState = {state:"loginPending",epoch:2,auth:"signedOut",loginMethods:["browser"],
    startId:null,login:null,loginBinding:binding,loginIdentity:{instance:"daemon",revision:2,loginId:null,binding}};
  const failure = {loginId:"ended-provider-id",startId:"a24df13f-745c-4c65-9043-c57e989e71ba",reason:"We couldn't sign you in. Start again.",error:"The provider is still signed out. Try again."};
  owner.read.mockResolvedValue({state,login:null,loginIdentity:state.loginIdentity,failure});
  const host = document.createElement("div");
  let root = createRoot(host);
  try {
    await act(async () => root.render(<RuntimeLoginActions tabId="owned" state={state} />));
    expect(host.textContent).toContain("We couldn't sign you in. Start again.");
    expect(button(host,"Start again").disabled).toBe(false);
    expect(bridge.invoke).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(<RuntimeLoginActions tabId="owned" state={state} />));
    expect(host.textContent).toContain("We couldn't sign you in. Start again.");
    bridge.invoke.mockImplementationOnce((_command,args) => Promise.resolve(action === "cancel" ? {
      startId:null, endedStartId:args.request.startId,login:null,failure:null,loginBinding:binding,
      loginIdentity:{instance:"daemon",revision:3,loginId:null,binding},
    } : {startId:args.request.startId,
      login:{status:"pending",loginId:"new",url:"https://example.test/new",codeInput:true},failure:null,
      loginBinding:binding,loginIdentity:{instance:"daemon",revision:3,loginId:"new",binding}}));
    await click(host,action === "cancel" ? "Cancel" : "Start again");
    const request = bridge.invoke.mock.calls[0][1].request;
    expect(request.startId).toBeTruthy();
    if (action === "cancel") {
      expect(request.action).toBe("cancel");
      expect(request.startId).toBe(failure.startId);
      expect(request.loginId).toBe(failure.loginId);
    } else {
      expect(request).not.toHaveProperty("replacesStartId");
      expect(request).not.toHaveProperty("loginId");
    }
    expect(request.binding).toEqual(binding);
    expect(host.textContent).not.toContain("We couldn't sign you in. Start again.");
  } finally { await act(async () => root.unmount()); }
});

it.each(["owned", "mesh:peer/owned"].flatMap(tabId => ["failed", "expired"].map(phase => ({ tabId, phase }))))(
  "offers another method after a $phase browser sign-in on $tabId", async ({ tabId, phase }) => {
    const state: AgentRuntimeState = { state: "degraded", epoch: 1, auth: "signedOut", loginMethods: ["browser", "device"],
      login: { status: phase === "failed" ? "failed" : "pending", method: "browser", loginId: "old",
        ...(phase === "expired" ? { expiresAtMs: 0 } : { error: "opaque failure" }) } };
    owner.read.mockResolvedValue({ state, login: state.login });
    bridge.invoke.mockImplementationOnce((_command, args) => Promise.resolve({ startId: args.request.startId,
      login: { status: "pending", loginId: "device-attempt", method: "device", userCode: "NEW-CODE" } }));
    const host = document.createElement("div"), root = createRoot(host);
    document.body.append(host);
    try {
      await act(async () => root.render(<RuntimeLoginActions tabId={tabId} state={state} />));
      expect(button(host, "Start again").disabled).toBe(false);
      expect(bridge.invoke).not.toHaveBeenCalled();
      await click(host, "Other ways");
      const methods = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Other ways"]')!;
      expect(button(methods, "Use a code").disabled).toBe(false);
      await click(methods, "Use a code");
      expect(bridge.invoke).toHaveBeenCalledTimes(1);
      expect(bridge.invoke.mock.calls[0][1].tabId).toBe(tabId);
      expect(bridge.invoke.mock.calls[0][1].request).toEqual(expect.objectContaining({ method: "device", startId: expect.any(String) }));
      expect(host.querySelector('output[aria-label="Device code"]')?.textContent).toBe("NEW-CODE");
      expect(button(host, "Cancel").disabled).toBe(false);
    } finally { await act(async () => root.unmount()); host.remove(); }
  },
);

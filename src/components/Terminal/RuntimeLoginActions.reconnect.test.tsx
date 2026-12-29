import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import type { AgentRuntimeState } from "../../lib/agentRuntimeState";
import { TERMINAL_VIEWER_RECONNECTED_EVENT } from "../../lib/terminalViewerEvents";
import { RuntimeLoginActions } from "./RuntimeLoginActions";
import { publicLoginView } from "./runtimeLoginIdentity";
import type { RuntimeLoginReply } from "./useRuntimeLogin";

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), openUrl: vi.fn() }));
const owner = vi.hoisted(() => ({ read: vi.fn() }));
const streams = vi.hoisted(() => new Map<string, (signal: string) => void>());
vi.mock("../../lib/bridge", () => ({ invoke: bridge.invoke }));
vi.mock("../../lib/nativeBridge", () => ({ nativeBridge: { openUrl: bridge.openUrl } }));
vi.mock("../../lib/daemonBootstrap", async original => ({
  ...await original<typeof import("../../lib/daemonBootstrap")>(),
  daemonTransportForPeer: () => ({ json: owner.read }),
}));
vi.mock("../../lib/remoteTabEvents", () => ({
  onRemoteTabEventSignal: (event: string, handler: (signal: string) => void) => {
    streams.set(event, handler);
    return () => { streams.delete(event); };
  },
}));
vi.mock("../../store/multiplexer/hooks", () => ({
  useMuxSelector: (select: (state: unknown) => unknown) => select({ tabs: {} }),
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  bridge.invoke.mockReset();
  bridge.openUrl.mockReset().mockResolvedValue(undefined);
  owner.read.mockReset();
  streams.clear();
});

function state(instance: string, pending = false, revision = 1): AgentRuntimeState {
  const binding = { installationId: "computer", tabId: "owned", providerId: "fixture",
    account: "bound-account", nonce: "binding", epoch: 1 };
  return { state: pending ? "loginPending" : "unloaded", epoch: 1, auth: "signedOut",
    loginMethods: ["browser"], loginCodeInput: true, loginBinding: binding,
    loginIdentity: { instance, revision, loginId: pending ? "attempt" : null, binding }, startId: null,
    login: pending ? { status: "pending", loginId: "attempt", method: "browser", codeInput: true,
      url: `https://example.test/${instance}` } : null };
}
const reply = (value: AgentRuntimeState): RuntimeLoginReply => ({ state: value, login: value.login,
  loginIdentity: value.loginIdentity, loginBinding: value.loginBinding, startId: value.startId });
function deferred() {
  let resolve!: (value: RuntimeLoginReply) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<RuntimeLoginReply>((finish, fail) => { resolve = finish; reject = fail; });
  return { promise, resolve, reject };
}
function button(host: HTMLElement, label: string) {
  const control = Array.from(host.querySelectorAll("button")).find(item => item.textContent === label);
  expect(control, label).toBeTruthy();
  return control!;
}
async function enterCode(host: HTMLElement, value: string) {
  const input = host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
}
async function reconnect(tabId: string) {
  await act(async () => {
    if (tabId.startsWith("mesh:")) {
      const signal = streams.get(`agent-runtime-state:${tabId}`);
      signal?.("lost"); signal?.("ready"); signal?.("resync");
    } else {
      window.dispatchEvent(new Event(TERMINAL_VIEWER_RECONNECTED_EVENT));
      window.dispatchEvent(new Event(TERMINAL_VIEWER_RECONNECTED_EVENT));
    }
  });
}

it.each([
  ["owned", "start"], ["mesh:peer/owned", "start"],
  ["owned", "replace"], ["mesh:peer/owned", "replace"],
] as const)("a new daemon releases an unresolved %s %s without accepting its late answer", async (tabId, operation) => {
  const old = state("old-daemon", operation === "replace", 50), next = state("new-daemon");
  const first = deferred(), fresh = deferred();
  owner.read.mockResolvedValueOnce(reply(old)).mockResolvedValueOnce(reply(next));
  bridge.invoke.mockReturnValueOnce(first.promise).mockReturnValueOnce(fresh.promise);
  const host = document.createElement("div"), root = createRoot(host);
  try {
    await act(async () => root.render(<><textarea aria-label="Message draft" defaultValue="saved draft" />
      <button aria-label="Saved attachment">attachment</button>
      <RuntimeLoginActions tabId={tabId} state={publicLoginView(old)} /></>));
    const draft = host.querySelector<HTMLTextAreaElement>("textarea")!;
    const attachment = host.querySelector('[aria-label="Saved attachment"]');
    if (operation === "replace") await enterCode(host, "opaque-old-code");
    await act(async () => button(host, operation === "replace" ? "Start again" : "Sign in").click());
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    await reconnect(tabId);
    expect(owner.read).toHaveBeenCalledTimes(2);
    expect(owner.read.mock.calls[1].slice(0, 2)).toEqual(["GET", "/api/tabs/owned/agent/runtime/login"]);
    expect(button(host, "Sign in").disabled).toBe(false);
    expect(host.querySelector('input[aria-label="Sign-in code"]')).toBeNull();
    expect(host.querySelector("textarea")).toBe(draft);
    expect(draft.value).toBe("saved draft");
    expect(host.querySelector('[aria-label="Saved attachment"]')).toBe(attachment);
    await act(async () => button(host, "Sign in").click());
    expect(bridge.invoke).toHaveBeenCalledTimes(2);
    const request = bridge.invoke.mock.calls[1][1].request;
    expect(request.binding).toEqual(next.loginBinding);
    expect(request.startId).not.toBe(bridge.invoke.mock.calls[0][1].request.startId);
    await act(async () => first.resolve(reply(state("old-daemon", true, 100))));
    expect(host.querySelector('a[href="https://example.test/old-daemon"]')).toBeNull();
    expect(bridge.openUrl).not.toHaveBeenCalled();
    expect(button(host, "Sign in").disabled).toBe(true);
    await act(async () => fresh.resolve({ ...reply(state("new-daemon", true, 2)), startId: request.startId }));
    expect(host.querySelector('a[aria-label="Open sign-in page"]')?.getAttribute("href"))
      .toBe("https://example.test/new-daemon");
    expect(bridge.invoke).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => { first.resolve({}); fresh.resolve({}); root.unmount(); });
    expect(streams.size).toBe(0);
  }
});

it.each(["owned", "mesh:peer/owned"])("same-daemon reconnect preserves the %s attempt, code field and typed code", async tabId => {
  const pending = state("same-daemon", true);
  owner.read.mockResolvedValueOnce(reply(pending)).mockResolvedValueOnce(reply({ ...pending,
    loginIdentity: { ...pending.loginIdentity!, revision: 2 } }));
  const host = document.createElement("div"), root = createRoot(host);
  try {
    await act(async () => root.render(<RuntimeLoginActions tabId={tabId} state={publicLoginView(pending)} />));
    const input = await enterCode(host, "opaque-code");
    await reconnect(tabId);
    expect(owner.read).toHaveBeenCalledTimes(2);
    expect(host.querySelector('input[aria-label="Sign-in code"]')).toBe(input);
    expect(input.value).toBe("opaque-code");
    expect(input.disabled).toBe(false);
    expect(host.querySelector('a[aria-label="Open sign-in page"]')?.getAttribute("href"))
      .toBe(pending.login!.url);
    expect(bridge.invoke).not.toHaveBeenCalled();
    owner.read.mockResolvedValueOnce(reply(state("replacement-daemon", true)));
    await reconnect(tabId);
    expect(owner.read).toHaveBeenCalledTimes(3);
    expect(host.querySelector('input[aria-label="Sign-in code"]')).toBe(input);
    expect(input.value).toBe("");
    expect(input.disabled).toBe(false);
    await act(async () => root.render(<RuntimeLoginActions isActive={false} tabId={tabId} state={publicLoginView(pending)} />));
    await reconnect(tabId);
    expect(owner.read).toHaveBeenCalledTimes(3);
    expect(input.value).toBe("");
  } finally { await act(async () => root.unmount()); }
});

const delayedReadCases = ["owned", "mesh:peer/owned"].flatMap(tabId =>
  (["new", "same", "failed"] as const).flatMap(outcome =>
    (["reply", "error"] as const).map(result => ({tabId, outcome, result}))));

it.each(delayedReadCases)("holds $tabId operation $result until the delayed owner read is $outcome", async ({tabId, outcome, result}) => {
  const initial = state("old-daemon");
  const post = deferred(), read = deferred();
  owner.read.mockResolvedValueOnce(reply(initial)).mockReturnValueOnce(read.promise);
  bridge.invoke.mockReturnValueOnce(post.promise);
  if (outcome === "same" && !tabId.startsWith("mesh:")) bridge.openUrl.mockRejectedValueOnce(new Error("Popup blocked"));
  const host = document.createElement("div"), root = createRoot(host);
  try {
    await act(async () => root.render(<RuntimeLoginActions tabId={tabId} state={initial} />));
    await act(async () => button(host, "Sign in").click());
    const startId = bridge.invoke.mock.calls[0][1].request.startId;
    await reconnect(tabId);
    expect(owner.read).toHaveBeenCalledTimes(2);
    await act(async () => {
      if (result === "reply") post.resolve({ ...reply(state("old-daemon", true, 2)), startId });
      else post.reject(new Error("opaque-old-error"));
    });
    expect(host.querySelector('a[aria-label="Open sign-in page"]')).toBeNull();
    expect(host.textContent).not.toContain("opaque-old-error");
    expect(host.querySelector('[role="status"]')?.textContent).not.toContain("We couldn't sign you in.");
    expect(bridge.openUrl).not.toHaveBeenCalled();
    expect(button(host, "Sign in").disabled).toBe(true);
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    await act(async () => {
      if (outcome === "failed") read.reject(new Error("owner read unavailable"));
      else read.resolve(reply(outcome === "new" ? state("new-daemon") : initial));
    });
    if (outcome === "same" && result === "reply") {
      const link = host.querySelector<HTMLAnchorElement>('a[aria-label="Open sign-in page"]');
      expect(link?.getAttribute("href")).toBe("https://example.test/old-daemon");
      expect(link?.textContent).toBe("Open sign-in page");
      expect(host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')?.disabled).toBe(false);
      if (!tabId.startsWith("mesh:")) expect(bridge.openUrl).toHaveBeenCalledWith("https://example.test/old-daemon");
      else expect(bridge.openUrl).not.toHaveBeenCalled();
    } else {
      expect(host.querySelector('a[aria-label="Open sign-in page"]')).toBeNull();
      expect(bridge.openUrl).not.toHaveBeenCalled();
      const retry = button(host, outcome === "new" ? "Sign in" : "Start again");
      expect(retry.disabled).toBe(false);
      if (outcome !== "new") {
        expect(host.querySelector('[role="status"]')?.textContent).toBe("We couldn't sign you in. Start again.");
        await act(async () => button(host, "Other ways").click());
        const details = document.querySelector('[role="dialog"][aria-label="Other ways"]')!;
        expect(details.textContent).toContain(outcome === "failed" ? "Sign-in failed. Try again." : "opaque-old-error");
        if (outcome === "failed") expect(details.textContent).not.toContain("opaque-old-error");
      }
      bridge.invoke.mockResolvedValueOnce({ ...reply(state(outcome === "new" ? "new-daemon" : "old-daemon", true, 3)) });
      await act(async () => retry.click());
      expect(bridge.invoke).toHaveBeenCalledTimes(2);
      expect(host.querySelector('a[aria-label="Open sign-in page"]')).not.toBeNull();
    }
    expect(owner.read).toHaveBeenCalledTimes(2);
  } finally { await act(async () => { post.resolve({}); read.resolve({}); root.unmount(); }); }
});

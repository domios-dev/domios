import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { ProviderDescriptor } from "../../lib/types";
import { useFirstRunAuthentication } from "./useFirstRunAuthentication";

const fixture = vi.hoisted(() => ({
  read: vi.fn(),
  remote: false,
  connected: true,
  daemonListeners: new Set<(client: object) => void>(),
  handlers: new Map<string, Set<() => void>>(),
}));
vi.mock("../../lib/daemonRuntime", () => ({ selectedDaemonTransport: { localJson: fixture.read } }));
vi.mock("../../lib/daemonBootstrap", () => ({ onDaemonTransport: (listener: (client: object) => void) => {
  fixture.daemonListeners.add(listener);
  listener({});
  return () => fixture.daemonListeners.delete(listener);
} }));
vi.mock("../../lib/eventStreamReady", () => ({
  currentEventStreamId: () => fixture.connected ? "stream" : null,
  EVENT_STREAM_LOST: "codeterm-event-stream-lost",
  EVENT_STREAM_READY: "codeterm-event-stream-ready",
}));
vi.mock("../../lib/webApi", () => ({ relayTarget: () => fixture.remote ? { id: "remote" } : null }));
vi.mock("../../lib/bridge", () => ({
  listen: async (name: string, handler: () => void) => {
    const handlers = fixture.handlers.get(name) ?? new Set();
    handlers.add(handler);
    fixture.handlers.set(name, handlers);
    return () => handlers.delete(handler);
  },
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => { fixture.read.mockReset(); fixture.handlers.clear(); fixture.daemonListeners.clear(); fixture.remote = false; fixture.connected = true; });

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>(finish => { resolve = finish; });
  return { promise, resolve };
}
const candidate = (id: string) => ({ id } as ProviderDescriptor);

async function withHook(run: (harness: {
  render: (provider: ProviderDescriptor | null) => Promise<void>;
  current: () => ReturnType<typeof useFirstRunAuthentication>;
  emit: (name: string) => Promise<void>;
}) => Promise<void>) {
  const element = document.createElement("div");
  const root = createRoot(element);
  let latest!: ReturnType<typeof useFirstRunAuthentication>;
  function Harness({ provider }: { provider: ProviderDescriptor | null }) {
    latest = useFirstRunAuthentication(provider);
    return <span>{latest.signedIn ? "Signed in" : "Installed"}</span>;
  }
  try {
    await run({
      render: async provider => { await act(async () => root.render(<Harness provider={provider} />)); },
      current: () => latest,
      emit: async name => { await act(async () => { fixture.handlers.get(name)?.forEach(handler => handler()); }); },
    });
  } finally {
    await act(async () => root.unmount());
  }
}

it("uses only explicit positive evidence from the local first-run endpoint", async () => {
  fixture.read.mockResolvedValue({ signedIn: true });
  await withHook(async ({ render, current }) => {
    await render(candidate("local / exact"));
    expect(fixture.read).toHaveBeenCalledWith("GET", "/api/agents/general/first-run-auth/local%20%2F%20exact", undefined, { signal: expect.any(AbortSignal) });
    expect(current().signedIn).toBe(true);
    for (const response of [{ signedIn: false }, {}, { signedIn: "true" }, null]) {
      fixture.read.mockResolvedValue(response);
      await render(candidate("local / exact"));
      expect(current().signedIn).toBe(false);
    }
    fixture.read.mockRejectedValue(new Error("unavailable"));
    await render(candidate("local / exact"));
    expect(current().signedIn).toBe(false);
  });
});

it("makes no auth request for a disabled or remote candidate", async () => {
  await withHook(async ({ render, current }) => {
    await render(null);
    expect(fixture.read).not.toHaveBeenCalled();
    fixture.remote = true;
    await render(candidate("remote"));
    expect(fixture.read).not.toHaveBeenCalled();
    expect(current().signedIn).toBe(false);
  });
});

it("waits for the authority event stream before reading authentication", async () => {
  fixture.connected = false;
  fixture.read.mockResolvedValue({ signedIn: true });
  await withHook(async ({ render, current }) => {
    await render(candidate("a"));
    expect(fixture.read).not.toHaveBeenCalled();
    expect(current().signedIn).toBe(false);
    await act(async () => window.dispatchEvent(new Event("codeterm-event-stream-ready")));
    expect(current().signedIn).toBe(true);
  });
});

it("ignores late responses after selection changes, including switching back", async () => {
  const first = deferred();
  const second = deferred();
  const third = deferred();
  fixture.read.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
  await withHook(async ({ render, current }) => {
    const a = candidate("a");
    await render(a);
    const oldSignal = fixture.read.mock.calls[0][3].signal as AbortSignal;
    await render(candidate("b"));
    await render(a);
    expect(oldSignal.aborted).toBe(true);
    await act(async () => { first.resolve({ signedIn: true }); second.resolve({ signedIn: true }); });
    expect(current().signedIn).toBe(false);
    await act(async () => third.resolve({ signedIn: true }));
    expect(current().signedIn).toBe(true);
    await render(null);
    expect(current().signedIn).toBe(false);
  });
});

it("clears prior evidence and rejects in-flight reads on authority changes", async () => {
  await withHook(async ({ render, current, emit }) => {
    fixture.read.mockResolvedValue({ signedIn: true });
    await render(candidate("a"));
    expect(current().signedIn).toBe(true);
    for (const event of ["config-changed", "account-changed", "provider-accounts-changed", "contributions-changed", "provider-availability-changed"]) {
      const stale = deferred();
      const fresh = deferred();
      fixture.read.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);
      await emit(event);
      expect(current().signedIn).toBe(false);
      await emit(event);
      await act(async () => stale.resolve({ signedIn: true }));
      expect(current().signedIn).toBe(false);
      await act(async () => fresh.resolve({ signedIn: true }));
      expect(current().signedIn).toBe(true);
    }
  });
});

it("does not reuse proof when the selected provider descriptor is replaced", async () => {
  const old = deferred();
  const replacement = deferred();
  fixture.read.mockReturnValueOnce(old.promise).mockReturnValueOnce(replacement.promise);
  await withHook(async ({ render, current }) => {
    await render(candidate("a"));
    await render(candidate("a"));
    await act(async () => old.resolve({ signedIn: true }));
    expect(current().signedIn).toBe(false);
    await act(async () => replacement.resolve({ signedIn: true }));
    expect(current().signedIn).toBe(true);
  });
});

it("keeps a stable descriptor key across rerenders without repeated reads", async () => {
  fixture.read.mockResolvedValue({ signedIn: true });
  await withHook(async ({ render, current }) => {
    const selected = candidate("a");
    await render(selected);
    await render(selected);
    expect(fixture.read).toHaveBeenCalledTimes(1);
    expect(current().signedIn).toBe(true);
    selected.id = "b";
    await render(selected);
    expect(fixture.read).toHaveBeenCalledTimes(2);
    expect(fixture.read.mock.calls[1][1]).toBe("/api/agents/general/first-run-auth/b");
  });
});

it("discards authentication when the local daemon binding changes", async () => {
  const old = deferred();
  fixture.read.mockReturnValueOnce(old.promise).mockResolvedValue({ signedIn: true });
  await withHook(async ({ render, current }) => {
    await render(candidate("a"));
    await act(async () => fixture.daemonListeners.forEach(listener => listener({})));
    await act(async () => old.resolve({ signedIn: true }));
    expect(current().signedIn).toBe(false);
    await act(async () => window.dispatchEvent(new Event("codeterm-event-stream-ready")));
    expect(current().signedIn).toBe(true);
  });
  expect(fixture.daemonListeners.size).toBe(0);
});

it("keeps evidence hidden throughout availability refresh and stream loss", async () => {
  fixture.read.mockResolvedValue({ signedIn: true });
  await withHook(async ({ render, current, emit }) => {
    await render(candidate("a"));
    const refresh = deferred();
    let completion!: Promise<void>;
    await act(async () => { completion = current().refreshAfter(async () => { await refresh.promise; }); });
    expect(current().signedIn).toBe(false);
    await emit("config-changed");
    expect(current().signedIn).toBe(false);
    await act(async () => { refresh.resolve(null); await completion; });
    expect(current().signedIn).toBe(true);
    await act(async () => window.dispatchEvent(new Event("codeterm-event-stream-lost")));
    expect(current().signedIn).toBe(false);
    await emit("config-changed");
    expect(current().signedIn).toBe(false);
    await act(async () => window.dispatchEvent(new Event("codeterm-event-stream-ready")));
    expect(current().signedIn).toBe(true);
    await act(async () => window.dispatchEvent(new Event("codeterm-peer-switch-reset")));
    expect(current().signedIn).toBe(false);
  });
});

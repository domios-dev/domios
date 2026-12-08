import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ invoke: vi.fn(), listeners: new Map<string, (event?: { payload?: unknown }) => void>() }));
vi.mock("../lib/bridge", () => ({
  invoke: fake.invoke,
  listen: async (name: string, handler: (event?: { payload?: unknown }) => void) => {
    fake.listeners.set(name, handler);
    return () => fake.listeners.delete(name);
  },
}));
import { useProviderUpdateRows } from "./useProviderUpdateRows";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLDivElement;
let latest: ReturnType<typeof useProviderUpdateRows>;
function Probe() { latest = useProviderUpdateRows(); return null; }
const providers = [{ id: "codex", display_name: "Codex" }, { id: "broken", display_name: "Broken" }];
const available = { required: true, installed: true, detected_version: "1.0.0", latest_version: "2.0.0", updater: "owned", update_check_answered: true, update_action_supported: true };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
beforeEach(() => { fake.invoke.mockReset(); fake.listeners.clear(); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

describe("provider update discovery", () => {
  it("retains successful offers when another provider fails and marks ready after discovery", async () => {
    const first = deferred<typeof providers>();
    fake.invoke.mockImplementation(async (command: string, args: { providerId?: string }) => {
      if (command === "list_agent_providers") return first.promise;
      if (args.providerId === "broken") throw new Error("offline");
      return available;
    });
    await act(async () => root.render(<Probe />));
    expect(latest.ready).toBe(false);
    await act(async () => { first.resolve(providers); await first.promise; });
    expect(latest.ready).toBe(true);
    expect(latest.rows.map(row => [row.target.provider, row.state, row.canApply])).toEqual([
      ["codex", "available", true],
      ["broken", "last_known", false],
    ]);
    expect(latest.failed).toBe(true);
  });

  it("coalesces a burst into one follow-up scan", async () => {
    const first = deferred<typeof providers>();
    let lists = 0;
    fake.invoke.mockImplementation(async (command: string) => {
      if (command === "list_agent_providers") return ++lists === 1 ? first.promise : providers;
      return available;
    });
    await act(async () => root.render(<Probe />));
    await act(async () => {
      fake.listeners.get("provider-cli-started")!({});
      fake.listeners.get("provider-cli-completed")!({});
      fake.listeners.get("provider-cli-update-available")!({});
    });
    expect(lists).toBe(1);
    await act(async () => { first.resolve(providers); await first.promise; });
    expect(lists).toBe(2);
    expect(fake.invoke.mock.calls.filter(([command]) => command === "provider_cli_status")).toHaveLength(4);
  });

  it("discards results from the previous peer before the follow-up", async () => {
    const first = deferred<typeof providers>();
    let lists = 0;
    fake.invoke.mockImplementation(async (command: string) => {
      if (command === "list_agent_providers") return ++lists === 1 ? first.promise : [{ id: "new", display_name: "New" }];
      return available;
    });
    await act(async () => root.render(<Probe />));
    await act(async () => {
      fake.listeners.get("provider-cli-started")!({});
      fake.listeners.get("provider-cli-completed")!({});
      fake.listeners.get("provider-cli-update-available")!({});
      window.dispatchEvent(new Event("codeterm-peer-switch-reset"));
      window.dispatchEvent(new Event("codeterm-peer-switch-rebind"));
    });
    expect(lists).toBe(1);
    expect(latest.ready).toBe(false);
    await act(async () => { first.resolve(providers); await first.promise; });
    expect(lists).toBe(2);
    expect(latest.ready).toBe(true);
    expect(latest.rows.map(row => row.target.provider)).toEqual(["new"]);
    expect(fake.invoke.mock.calls.filter(([command]) => command === "provider_cli_status")).toHaveLength(1);
  });

  it("requires explicit success boolean on provider-cli-completed and never re-hydrates stale succeeded jobs after clearOutcomes", async () => {
    let grokStatus: Record<string, unknown> = {
      required: true, installed: true, detected_version: "1.0.70", latest_version: "1.0.105",
      updater: "grok update", update_check_answered: true, update_action_supported: true,
    };
    fake.invoke.mockImplementation(async (command: string) => {
      if (command === "list_agent_providers") return [{ id: "grok", display_name: "Grok" }];
      return grokStatus;
    });
    await act(async () => root.render(<Probe />));
    expect(latest.rows[0].state).toBe("available");

    await act(async () => {
      fake.listeners.get("provider-cli-started")!({ payload: { provider: "grok" } });
    });
    expect(latest.rows[0].state).toBe("active");

    await act(async () => {
      fake.listeners.get("provider-cli-completed")!({
        payload: { provider: "grok", operation: "update", summary: "background updater failed without success flag" },
      });
    });
    expect(latest.rows[0].state).toBe("available");

    await act(async () => {
      fake.listeners.get("provider-cli-completed")!({
        payload: { provider: "grok", operation: "update", success: false, old_version: "1.0.70", summary: "grok CLI update: exit code 1" },
      });
    });
    expect(latest.rows[0].state).toBe("failed");
    expect(latest.rows[0].failureReason).toBe("grok CLI update: exit code 1");
    expect(latest.rows[0].canApply).toBe(true);

    grokStatus = {
      required: true, installed: true, detected_version: "1.0.105", latest_version: null,
      updater: "grok update", update_check_answered: true, update_action_supported: false,
      update_job: { tab_id: "t1", state: "succeeded", summary: "grok CLI updated to 1.0.105" },
    };
    await act(async () => {
      fake.listeners.get("provider-cli-completed")!({
        payload: { provider: "grok", operation: "update", success: true, old_version: "1.0.70", new_version: "1.0.105", summary: "grok CLI updated to 1.0.105" },
      });
    });
    expect(latest.rows).toHaveLength(1);
    expect([latest.rows[0].currentVersion, latest.rows[0].targetVersion, latest.rows[0].state, latest.rows[0].canApply])
      .toEqual(["1.0.70", "1.0.105", "completed", false]);

    await act(async () => { latest.clearOutcomes(); await latest.refresh(); });
    expect(latest.rows).toEqual([]);
  });
});

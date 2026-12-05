import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ invoke: vi.fn(), listeners: new Map<string, () => void>() }));
vi.mock("../lib/bridge", () => ({
  invoke: fake.invoke,
  listen: async (name: string, handler: () => void) => { fake.listeners.set(name, handler); return () => fake.listeners.delete(name); },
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
  it("retains successful offers when another provider fails", async () => {
    fake.invoke.mockImplementation(async (command: string, args: { providerId?: string }) => {
      if (command === "list_agent_providers") return providers;
      if (args.providerId === "broken") throw new Error("offline");
      return available;
    });
    await act(async () => root.render(<Probe />));
    expect(latest.rows.map(row => [row.target.provider, row.state, row.lastKnown])).toEqual([
      ["codex", "available", undefined], ["broken", "last_known", "Update availability unknown"],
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
      fake.listeners.get("provider-cli-started")!();
      fake.listeners.get("provider-cli-completed")!();
      fake.listeners.get("provider-cli-update-available")!();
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
      fake.listeners.get("provider-cli-started")!();
      fake.listeners.get("provider-cli-completed")!();
      fake.listeners.get("provider-cli-update-available")!();
      window.dispatchEvent(new Event("codeterm-peer-switch-reset"));
      window.dispatchEvent(new Event("codeterm-peer-switch-rebind"));
    });
    expect(lists).toBe(1);
    await act(async () => { first.resolve(providers); await first.promise; });
    expect(lists).toBe(2);
    expect(latest.rows.map(row => row.target.provider)).toEqual(["new"]);
    expect(fake.invoke.mock.calls.filter(([command]) => command === "provider_cli_status")).toHaveLength(1);
  });
});

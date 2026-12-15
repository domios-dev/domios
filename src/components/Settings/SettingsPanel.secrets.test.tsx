import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { AppConfig } from "../../lib/types";

const testState = vi.hoisted(() => ({
  listeners: new Map<string, Set<() => void>>(),
  items: [] as Array<Record<string, unknown>>,
  requests: [] as Array<{ path: string; method: string; body?: unknown }>,
}));

vi.mock("../../lib/bridge", () => ({
  invoke: vi.fn(async (command: string) => command === "list_themes" ? [] : ""),
  listen: vi.fn(async (event: string, cb: () => void) => {
    const set = testState.listeners.get(event) ?? new Set<() => void>();
    set.add(cb);
    testState.listeners.set(event, set);
    return () => { set.delete(cb); };
  }),
}));
vi.mock("../../lib/nativeBridge", () => ({ nativeBridge: {} }));
vi.mock("../../store/multiplexer/hooks", () => ({
  useMuxState: () => ({ workspaces: [], tabs: [], teams: [] }),
  useMultiplexer: () => ({ selectTabByTab: vi.fn() }),
}));
vi.mock("../../lib/webApi", async (original) => ({
  ...await original<typeof import("../../lib/webApi")>(),
  localFetch: vi.fn(async (path: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
    testState.requests.push({ path, method, body: parsedBody });
    if (path.endsWith("/agent-access") && method === "POST") {
      const nextUsable = Boolean(parsedBody?.agent_usable);
      const name = decodeURIComponent(path.split("/").slice(-2, -1)[0] ?? "");
      testState.items = testState.items.map((it) =>
        it.name === name ? { ...it, agent_usable: nextUsable } : it,
      );
      return new Response(JSON.stringify({ ok: true, name, agent_usable: nextUsable, always_owner_only: false }));
    }
    return new Response(JSON.stringify({
      backend: "local", status: { status: "unlocked" }, items: testState.items, organizations: [], collections: [],
    }));
  }),
}));
vi.mock("../../lib/productAnalytics", () => ({ recordProductEvent: vi.fn(async () => {}) }));

import { SettingsPanel } from "./SettingsPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("opens the secret store from the accessible Settings navigation entry", async () => {
  testState.items = [];
  testState.requests = [];
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const config = {
    theme: { name: "github-dark" },
    api: { enabled: true, port: 7686 },
    integrations: { secrets: { backend: "local", default_organization: "", default_collection: "" } },
  } as AppConfig;
  try {
    await act(async () => root.render(
      <SettingsPanel config={config} onUpdateConfig={async () => {}} onClose={() => {}} restoreNavigation={false} />,
    ));
    const navigation = host.querySelector('[role="navigation"][aria-label="Settings sections"]');
    const entries = [...navigation!.querySelectorAll("button")].filter(button => button.textContent?.startsWith("Secrets"));
    expect(entries).toHaveLength(1);
    await act(async () => entries[0].click());
    const region = [...host.querySelectorAll('[role="region"]')].find(element => {
      const label = element.getAttribute("aria-labelledby");
      return label && document.getElementById(label)?.textContent === "Secrets";
    });
    expect(region).toBeDefined();
    expect(region!.querySelector('select[aria-label="Backend"]')).not.toBeNull();
    expect(region!.querySelector('select[aria-label="Backend"]')?.textContent).toContain("Local secret storage");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("shows protected keys with a local-owner switch, hides the switch on reserved keys, and refreshes immediately on secrets-changed", async () => {
  testState.items = [
    { item_id: "i1", name: "tts-key", owner: "user", agent_usable: false, always_owner_only: false },
    { item_id: "i2", name: "telegram_bot_token", owner: "system", agent_usable: false, always_owner_only: true },
    { item_id: "i4", name: "domios-qa-example", owner: "system", agent_usable: true, always_owner_only: false },
  ];
  testState.requests = [];
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const config = {
    theme: { name: "github-dark" },
    api: { enabled: true, port: 7686 },
    integrations: { secrets: { backend: "local", default_organization: "", default_collection: "" } },
  } as AppConfig;
  try {
    await act(async () => root.render(
      <SettingsPanel config={config} onUpdateConfig={async () => {}} onClose={() => {}} restoreNavigation={false} />,
    ));
    const navigation = host.querySelector('[role="navigation"][aria-label="Settings sections"]');
    const secretsBtn = [...navigation!.querySelectorAll("button")].find(button => button.textContent?.startsWith("Secrets"))!;
    await act(async () => secretsBtn.click());

    expect(host.textContent).toContain("Agents cannot use");
    expect(host.textContent).toContain("Domios only");
    expect(host.textContent).toContain("System");
    expect(host.querySelector('[data-testid="settings-secrets-agent-access-telegram_bot_token"]')).toBeNull();
    expect(host.querySelector('[data-testid="settings-secrets-agent-access-domios-qa-example"]')).toBeNull();

    const toggle = host.querySelector<HTMLInputElement>('[data-testid="settings-secrets-agent-access-tts-key"]')!;
    expect(toggle).not.toBeNull();
    expect(toggle.checked).toBe(false);
    await act(async () => { toggle.click(); });
    expect(testState.requests.some((r) => r.path === "/api/secrets/items/tts-key/agent-access" && r.method === "POST" && (r.body as { agent_usable?: boolean })?.agent_usable === true)).toBe(true);
    expect(toggle.checked).toBe(true);
    expect(host.textContent).not.toContain("Agents cannot use");

    // Newly saved entry appears immediately when daemon emits secrets-changed.
    testState.items = [
      { item_id: "i3", name: "fresh-card-key", owner: "user", agent_usable: true, always_owner_only: false },
      ...testState.items,
    ];
    await act(async () => {
      for (const cb of testState.listeners.get("secrets-changed") ?? []) cb();
    });
    expect(host.textContent).toContain("fresh-card-key");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

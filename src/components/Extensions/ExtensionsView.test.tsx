// Run: npx tsx src/components/Extensions/ExtensionsView.test.tsx

import React, { act } from "react";
import type { Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { PluginSnapshot } from "./types";
import { __setInvokeForTest } from "../../lib/bridge";
import { __resetPluginSnapshotStoreForTest } from "../../lib/pluginSnapshotStore";
import { __resetStreamMuxesForTest } from "../../lib/streamMux";

type TestFn = () => void | Promise<void>;

const tests: Array<[string, TestFn]> = [];
function test(name: string, fn: TestFn) {
  tests.push([name, fn]);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function setupDom() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const window = new Window({ url: "http://localhost/" });
  Object.assign(window, { __CODETERM_DAEMON__: { origin: /^https?:/.test(window.location.origin) ? window.location.origin : "http://127.0.0.1:7686", token: "test-token" } });
  Object.defineProperty(globalThis, "window", { value: window, configurable: true });
  Object.defineProperty(globalThis, "document", { value: window.document, configurable: true });
  Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true });
  Object.defineProperty(globalThis, "HTMLElement", { value: window.HTMLElement, configurable: true });
  Object.defineProperty(globalThis, "HTMLButtonElement", { value: window.HTMLButtonElement, configurable: true });
  Object.defineProperty(globalThis, "SVGElement", { value: window.SVGElement, configurable: true });
  Object.defineProperty(globalThis, "Element", { value: window.Element, configurable: true });
  Object.defineProperty(globalThis, "Node", { value: window.Node, configurable: true });
  Object.defineProperty(globalThis, "Event", { value: window.Event, configurable: true });
  Object.defineProperty(globalThis, "CustomEvent", { value: window.CustomEvent, configurable: true });
  Object.defineProperty(globalThis, "FormData", { value: window.FormData, configurable: true });
  Object.defineProperty(globalThis, "setTimeout", { value: window.setTimeout.bind(window), configurable: true });
}

async function render(ui: React.ReactElement): Promise<{ host: HTMLDivElement; root: Root }> {
  // React DOM detects native input-event support when its client entrypoint loads.
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(ui);
  });
  return { host, root };
}

async function renderExtensionsView(): Promise<{ host: HTMLDivElement; root: Root }> {
  const { ExtensionsView } = await import("./ExtensionsView");
  return render(
    <ExtensionsView visible pluginActivities={new Map()} pluginActivityDisplayMap={new Map()} />,
  );
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

const SNAPSHOT: PluginSnapshot = {
  plugins: [],
  channels: [
    {
      name: "codeterm-plugins",
      url: "https://github.com/domios-dev/domios-plugins.git",
      path: "/cache/codeterm-plugins",
      kind: "git",
      system: true,
      removable: false,
    },
    {
      name: "lab",
      url: "https://example.com/lab-channel.git",
      path: "/cache/lab",
      kind: "git",
      removable: true,
    },
  ],
  diff: [],
  marketplace: [
    { channel: "codeterm-plugins", id: "git", drift: "same", remote_version: "1.0.0" },
    { channel: "codeterm-plugins", id: "github", drift: "same", remote_version: "1.0.0" },
    { channel: "lab", id: "scratchpad", drift: "same", remote_version: "0.1.0" },
  ],
};

const SNAPSHOT_WITH_NEW: PluginSnapshot = {
  ...SNAPSHOT,
  channels: [
    ...SNAPSHOT.channels,
    {
      name: "tools",
      url: "https://example.com/tools.git",
      path: "/cache/tools",
      kind: "git",
      removable: true,
    },
  ],
};

const UPDATE_SNAPSHOT: PluginSnapshot = {
  plugins: [
    { id: "git", display_name: "Git", version: "0.1.4", removable: true, capabilities: { view: true }, source: { kind: "channel", channel: "codeterm-plugins", path: "git" }, update: { available: true, reason: "newer_version", remote_version: "0.1.5" } },
  ],
  channels: SNAPSHOT.channels,
  diff: [],
  marketplace: [
    { channel: "codeterm-plugins", id: "git", installed: true, local_version: "0.1.4", remote_version: "0.1.5", drift: "update_available" },
  ],
};

const UPDATED_SNAPSHOT: PluginSnapshot = {
  ...UPDATE_SNAPSHOT,
  plugins: UPDATE_SNAPSHOT.plugins.map((plugin) => ({ ...plugin, version: "0.1.5", update: { available: false, reason: "same_version", remote_version: "0.1.5" } })),
  marketplace: [
    { channel: "codeterm-plugins", id: "git", installed: true, local_version: "0.1.5", remote_version: "0.1.5", drift: "up_to_date" },
  ],
};

const NETWORK_SNAPSHOT: PluginSnapshot = {
  plugins: [{
    id: "lmstudio",
    display_name: "LM Studio",
    removable: true,
    network_requested: true,
    declared_network_allow: ["declared.example.test"],
    network_allow: ["old.example.test"],
    effective_network_allow: ["old.example.test"],
  }],
  channels: SNAPSHOT.channels,
  diff: [],
  marketplace: [{ channel: "codeterm-plugins", id: "lmstudio", installed: true, drift: "same" }],
};

function installInvokeMock(snapshot: PluginSnapshot = SNAPSHOT, config: unknown = { plugins: {} }) {
  const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
  let current = structuredClone(snapshot);
  __setInvokeForTest(async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push({ cmd, args });
    if (cmd === "get_config") return config as T;
    if (cmd === "plugin_manager_snapshot") return current as T;
    if (cmd === "plugin_manager_action") {
      const action = args?.action as { kind?: string; name?: string } | undefined;
      if (action?.kind === "add-channel") current = SNAPSHOT_WITH_NEW;
      if (action?.kind === "settings") {
        const setting = args?.action as { pluginId: string; allowHosts?: string[]; disallowHosts?: string[] };
        const plugin = current.plugins.find((entry) => entry.id === setting.pluginId);
        if (plugin) {
          const allowed = [...(plugin.network_allow ?? [])];
          for (const host of setting.allowHosts ?? []) if (!allowed.includes(host)) allowed.push(host);
          plugin.network_allow = allowed.filter((host) => !(setting.disallowHosts ?? []).includes(host));
          plugin.effective_network_allow = plugin.network_allow;
        }
      }
      return current as T;
    }
    throw new Error(`unexpected invoke: ${cmd}`);
  });
  return calls;
}

async function renderExtensions(snapshot: PluginSnapshot = SNAPSHOT) {
  __resetPluginSnapshotStoreForTest();
  const calls = installInvokeMock(snapshot);
  const view = await renderExtensionsView();
  await flush();
  return { ...view, calls };
}

function button(host: HTMLElement, selector: string): HTMLButtonElement {
  const node = host.querySelector(selector);
  assert(node instanceof window.HTMLButtonElement, `${selector} should be a button`);
  return node;
}

function findButtonByName(host: ParentNode, name: string): HTMLButtonElement | null {
  return (
    Array.from(host.querySelectorAll("button")).find((node) => {
      const ariaLabel = node.getAttribute("aria-label")?.trim();
      const label = ariaLabel || (node.textContent ?? "").replace(/\s+/g, " ").trim();
      return label === name;
    }) ?? null
  );
}

function changeInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  input.dispatchEvent(new window.Event("change", { bubbles: true }));
}

async function openChannels(host: HTMLElement) {
  await act(async () => {
    button(host, '[data-extension-filter="channels"]').click();
  });
  await flush();
}

function cleanup() {
  __resetPluginSnapshotStoreForTest();
  __setInvokeForTest(null);
  // A daemon request left waiting would keep the mux reconnect timer, and the test process, alive.
  __resetStreamMuxesForTest();
}

setupDom();

test("installed up-to-date plugin cards have no button while updatable cards offer Update", async () => {
  const { host: upToDateHost, root: upToDateRoot } = await renderExtensions(UPDATED_SNAPSHOT);
  const upToDateRow = upToDateHost.querySelector('[data-testid="extensions-plugin-row"][data-plugin-id="git"]');
  assert(upToDateRow, "installed up-to-date plugin card should render");
  assert(upToDateRow.querySelectorAll("button").length === 0, "installed up-to-date plugin card should not render a Configure or pin button");
  await act(async () => upToDateRoot.unmount());
  upToDateHost.remove();
  cleanup();

  const { host, root } = await renderExtensions(UPDATE_SNAPSHOT);
  const row = host.querySelector('[data-testid="extensions-plugin-row"][data-plugin-id="git"]');
  assert(row, "installed updatable plugin card should render");
  const buttons = Array.from(row.querySelectorAll("button"));
  assert(buttons.length === 1 && buttons[0].textContent === "Update", "updatable plugin card should offer only Update");

  await act(async () => root.unmount());
  cleanup();
});

test("selecting a plugin opens its detail sheet and close dismisses it with no empty pane", async () => {
  const { host, root } = await renderExtensions();
  assert(host.querySelector('[role="dialog"]') === null, "no detail sheet renders before a card is selected");
  assert(host.querySelector('[data-testid="extensions-empty-state"]') === null, "no empty right pane renders when unselected");

  const row = host.querySelector('[data-testid="extensions-plugin-row"]');
  assert(row instanceof window.HTMLElement, "plugin card should render");

  await act(async () => {
    row.click();
  });

  assert(host.querySelector('[role="dialog"]'), "selection should open the right detail sheet");
  assert(host.querySelector('button[aria-label="Close details"]'), "detail sheet provides a named close control");

  await act(async () => {
    button(host, 'button[aria-label="Close details"]').click();
  });
  assert(host.querySelector('[role="dialog"]') === null, "close should dismiss the detail sheet");

  await act(async () => root.unmount());
  cleanup();
});

test("selecting an uninstalled agent plugin keeps marketplace details and Install visible", async () => {
  const marketplace: PluginSnapshot = {
    ...SNAPSHOT,
    marketplace: [{
      channel: "codeterm-plugins",
      id: "grok",
      drift: "same",
      remote_version: "0.1.5",
      display_name: "Grok",
      description: "Optional Grok CLI agent provider.",
      capabilities: { agent_provider: true },
    }],
  };
  const { host, root } = await renderExtensions(marketplace);

  await act(async () => {
    host.querySelector<HTMLElement>('[data-testid="extensions-plugin-row"][data-plugin-id="grok"]')?.click();
  });

  assert(host.querySelector('[data-testid="extensions-plugin-detail"][data-plugin-id="grok"]'), "uninstalled provider should render generic marketplace detail");
  assert(host.querySelector('[data-testid="extensions-plugin-name"]')?.textContent === "Grok", "marketplace manifest name should be visible");
  assert(host.querySelector('[data-testid="extensions-description"]')?.textContent === "Optional Grok CLI agent provider.", "marketplace description should be visible");
  assert(host.querySelector<HTMLButtonElement>('[data-testid="extensions-plugin-install"][data-plugin-id="grok"]'), "uninstalled provider should offer Install");

  await act(async () => root.unmount());
  cleanup();
});

test("a selected plugin missing from the loaded catalogue shows a retryable detail error", async () => {
  __resetPluginSnapshotStoreForTest();
  let snapshotCalls = 0;
  __setInvokeForTest(async <T,>(cmd: string): Promise<T> => {
    if (cmd === "get_config") return { plugins: {} } as T;
    if (cmd === "plugin_manager_snapshot") {
      snapshotCalls += 1;
      return (snapshotCalls === 1 ? { ...SNAPSHOT, marketplace: [] } : SNAPSHOT) as T;
    }
    throw new Error(`unexpected invoke: ${cmd}`);
  });
  const { host, root } = await renderExtensionsView();
  await flush();
  await act(async () => {
    window.dispatchEvent(new CustomEvent("codeterm:select-extension", { detail: { id: "scratchpad" } }));
  });

  assert(host.querySelector('[data-testid="extensions-detail-error"] [role="alert"]'), "missing selected detail should produce an explicit error");
  await act(async () => {
    button(host.querySelector('[data-testid="extensions-detail-error"]') as HTMLElement, 'button[aria-label="Retry"]').click();
  });
  await flush();
  assert(snapshotCalls === 2, "Retry should load the catalogue again");
  assert(host.querySelector('[data-testid="extensions-plugin-detail"][data-plugin-id="scratchpad"]'), "successful retry should render the selected plugin details");

  await act(async () => root.unmount());
  cleanup();
});

test("Allowed hosts editor adds and removes grants through plugin settings action", async () => {
  __resetPluginSnapshotStoreForTest();
  const calls = installInvokeMock(NETWORK_SNAPSHOT, {
    plugins: { lmstudio: { baseUrl: "http://localai.example.test:1234" } },
  });
  const { host, root } = await renderExtensionsView();
  await flush();
  await act(async () => {
    host.querySelector<HTMLElement>('[data-testid="extensions-plugin-row"][data-plugin-id="lmstudio"]')?.click();
  });
  const networkSection = host.querySelector<HTMLDetailsElement>('[data-testid="extensions-allowed-hosts"]');
  assert(networkSection, "network permission exposes advanced access settings");
  assert(!networkSection.open, "network controls start collapsed");
  assert(networkSection.querySelector('[aria-label="Declared servers"] code')?.textContent === "declared.example.test", "declared hosts are visible read-only");
  await act(async () => { networkSection.open = true; });
  const inlineAllow = host.querySelector<HTMLButtonElement>('[aria-label="Allow localai.example.test:1234"]');
  assert(inlineAllow, "configured base URL host should have an inline allow action");
  await act(async () => inlineAllow.click());
  await flush();

  const hostInput = host.querySelector<HTMLInputElement>('[aria-label="Host or host:port"]');
  assert(hostInput, "host entry control should have an accessible name");
  await act(async () => changeInput(hostInput, "new.example.test:9443"));
  const allowHost = button(host, '[aria-label="Allow host"]');
  assert(!allowHost.disabled, "typing a host should enable the allow control");
  await act(async () => allowHost.click());
  await flush();

  const actionCalls = calls.filter((call) => call.cmd === "plugin_manager_action");
  const add = actionCalls.find((call) => {
    const action = call.args?.action as { kind?: string; allowHosts?: string[] } | undefined;
    return action?.kind === "settings" && action.allowHosts?.includes("new.example.test:9443");
  });
  assert(add, "adding a host should call the shared settings route");
  const remove = host.querySelector<HTMLButtonElement>('[aria-label="Remove old.example.test"]');
  assert(remove, "the current user-granted host should have a named remove button");
  await act(async () => remove.click());
  await flush();
  const removeCall = calls.filter((call) => call.cmd === "plugin_manager_action").find((call) => {
    const action = call.args?.action as { kind?: string; disallowHosts?: string[] } | undefined;
    return action?.kind === "settings" && action.disallowHosts?.includes("old.example.test");
  });
  assert(removeCall, "removing a host should call the shared settings route");
  assert(!host.textContent?.includes("old.example.test"), "removed host should disappear from the refreshed editor");

  await act(async () => root.unmount());
  cleanup();
});

test("successful update immediately clears stale update state", async () => {
  __resetPluginSnapshotStoreForTest();
  __setInvokeForTest(async <T,>(cmd: string): Promise<T> => {
    if (cmd === "get_config") return { plugins: {} } as T;
    if (cmd === "plugin_manager_snapshot") return UPDATE_SNAPSHOT as T;
    if (cmd === "plugin_manager_action") return UPDATED_SNAPSHOT as T;
    throw new Error(`unexpected invoke: ${cmd}`);
  });
  const { host, root } = await renderExtensionsView();
  await flush();

  await act(async () => {
    host.querySelector<HTMLElement>('[data-testid="extensions-plugin-row"]')?.click();
  });
  assert(host.querySelector('[data-testid="extensions-plugin-update"]'), "newer channel version should offer Update");
  await act(async () => {
    button(host, '[data-testid="extensions-plugin-update"]').click();
  });
  await flush();

  assert(!host.querySelector('[data-testid="extensions-plugin-update"]'), "fresh action snapshot should clear Update");
  assert(!host.textContent?.includes("→ v0.1.4"), "equal post-update versions should not keep an update arrow");

  await act(async () => root.unmount());
  cleanup();
});

test("Channels tab renders compact collapsed channel rows", async () => {
  const { host, root } = await renderExtensions();
  await openChannels(host);

  const rows = Array.from(host.querySelectorAll('[data-testid="extensions-channel-row"]'));
  assert(rows.length === 2, `expected 2 channel rows, got ${rows.length}`);
  assert(rows[0].textContent?.includes("codeterm-plugins"), "official channel row should render");
  assert(rows[0].textContent?.includes("2 plugins"), "channel row should show plugin count");
  assert(!rows[0].textContent?.includes("github.com"), "channel row should stay collapsed without URL detail");

  await act(async () => root.unmount());
  cleanup();
});

test("selecting a channel shows channel attributes in the preview", async () => {
  const { host, root } = await renderExtensions();
  await openChannels(host);

  const labCard = host.querySelector<HTMLElement>('[data-channel-name="lab"]');
  assert(labCard, "lab channel card should render");
  await act(async () => {
    labCard.click();
  });

  const detail = host.querySelector('[data-testid="extensions-channel-detail"]');
  assert(detail?.textContent?.includes("lab"), "preview should show selected channel name");
  assert(detail?.textContent?.includes("https://example.com/lab-channel.git"), "preview should show selected channel URL");
  assert(detail?.textContent?.includes("1"), "preview should show selected channel plugin count");
  assert(detail?.textContent?.includes("custom"), "preview should show custom source");

  await act(async () => root.unmount());
  cleanup();
});

test("Add channel toggles the inline form", async () => {
  const { host, root } = await renderExtensions();
  await openChannels(host);

  assert(!host.querySelector('[data-testid="extensions-channel-add-form"]'), "add form should start closed");
  await act(async () => {
    button(host, '[data-testid="extensions-channel-add-open"]').click();
  });
  assert(host.querySelector('[data-testid="extensions-channel-add-form"]'), "add form should open inline");

  await act(async () => root.unmount());
  cleanup();
});

test("opening Extensions refreshes a snapshot changed outside the view", async () => {
  __resetPluginSnapshotStoreForTest();
  const calls = installInvokeMock();
  const { ExtensionsView } = await import("./ExtensionsView");
  const { root } = await render(
    <ExtensionsView visible pluginActivities={new Map()} pluginActivityDisplayMap={new Map()} />,
  );
  await flush();

  const snapshotCalls = () => calls.filter((c) => c.cmd === "plugin_manager_snapshot");
  assert(snapshotCalls().length === 1, `expected 1 plugin_manager_snapshot on first open, got ${snapshotCalls().length}`);

  await act(async () => {
    root.render(<ExtensionsView visible={false} pluginActivities={new Map()} pluginActivityDisplayMap={new Map()} />);
  });
  await flush();
  const before = calls.length;
  await act(async () => {
    root.render(<ExtensionsView visible pluginActivities={new Map()} pluginActivityDisplayMap={new Map()} />);
  });
  await flush();

  const newSnapshots = calls.slice(before).filter((c) => c.cmd === "plugin_manager_snapshot");
  assert(newSnapshots.length === 1, `expected 1 plugin_manager_snapshot call on re-open, got ${newSnapshots.length}`);

  await act(async () => root.unmount());
  cleanup();
});

test("a failed automatic refresh keeps the cached plugin catalogue quiet", async () => {
  __resetPluginSnapshotStoreForTest();
  let snapshotCalls = 0;
  __setInvokeForTest(async <T,>(cmd: string): Promise<T> => {
    if (cmd === "get_config") return { plugins: {} } as T;
    if (cmd === "plugin_manager_snapshot") {
      snapshotCalls++;
      if (snapshotCalls === 1) return SNAPSHOT as T;
      throw new Error("temporary catalogue refresh failure");
    }
    throw new Error(`unexpected invoke: ${cmd}`);
  });
  const { ExtensionsView } = await import("./ExtensionsView");
  const props = { pluginActivities: new Map(), pluginActivityDisplayMap: new Map() };
  const { host, root } = await render(<ExtensionsView visible {...props} />);
  await flush();
  await act(async () => root.render(<ExtensionsView visible={false} {...props} />));
  await act(async () => root.render(<ExtensionsView visible {...props} />));
  await flush();

  assert(snapshotCalls === 2, "reopening requests one fresh snapshot");
  assert(host.querySelector('[role="alert"]') === null, "failed automatic refresh does not create an alert");
  assert(host.querySelector('[data-channel-name="lab"]'), "cached catalogue rows remain available");

  await act(async () => root.unmount());
  cleanup();
});

test("submitting Add channel calls add-channel then refresh-channel and renders cached snapshot", async () => {
  const { host, root, calls } = await renderExtensions();
  await openChannels(host);
  await act(async () => {
    button(host, '[data-testid="extensions-channel-add-open"]').click();
  });

  const name = host.querySelector('[data-testid="extensions-channel-name-input"]');
  const url = host.querySelector('[data-testid="extensions-channel-url-input"]');
  assert(name instanceof window.HTMLInputElement, "name input should render");
  assert(url instanceof window.HTMLInputElement, "url input should render");

  await act(async () => {
    changeInput(name, "tools");
    changeInput(url, "https://example.com/tools.git");
  });
  await flush();
  await act(async () => {
    button(host, '[data-testid="extensions-channel-add-submit"]').click();
  });
  await flush();

  const actionCalls = calls.filter((call) => call.cmd === "plugin_manager_action");
  const addCall = actionCalls.find((call) => {
    const action = call.args?.action as { kind?: string; name?: string; url?: string } | undefined;
    return action?.kind === "add-channel";
  });
  assert(addCall, "submit should invoke plugin_manager_action add-channel");
  const action = addCall.args?.action as { name?: string; url?: string };
  assert(action.name === "tools", `expected name tools, got ${action.name}`);
  assert(action.url === "https://example.com/tools.git", `expected tools URL, got ${action.url}`);
  const refreshIndex = actionCalls.findIndex((call) => {
    const nextAction = call.args?.action as { kind?: string; channel?: string } | undefined;
    return nextAction?.kind === "refresh-channel" && nextAction.channel === "tools";
  });
  const addIndex = actionCalls.indexOf(addCall);
  assert(refreshIndex > addIndex, "refresh-channel for the new channel should occur after add-channel");
  assert(host.querySelector('[data-channel-name="tools"]'), "new channel should render after add");
  assert(!host.querySelector('[data-testid="plugin-error-toast"]'), "extensions flow should not route through global/plugin toast state");

  await act(async () => root.unmount());
  cleanup();
});

test("first loading state renders before snapshot resolves", async () => {
  __resetPluginSnapshotStoreForTest();
  let release!: () => void;
  __setInvokeForTest(async <T,>(cmd: string): Promise<T> => {
    if (cmd === "get_config") return { plugins: {} } as T;
    if (cmd === "plugin_manager_snapshot") {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return SNAPSHOT as T;
    }
    throw new Error(`unexpected invoke: ${cmd}`);
  });

  const { host, root } = await renderExtensionsView();
  assert(host.querySelector('[data-testid="extensions-loading"]'), "loading state should render before first snapshot resolves");

  await act(async () => {
    release();
  });
  await flush();

  assert(!host.querySelector('[data-testid="extensions-loading"]'), "loading state should clear after snapshot resolves");
  await act(async () => root.unmount());
  cleanup();
});

test("refresh failure preserves cached rows and shows error", async () => {
  __resetPluginSnapshotStoreForTest();
  let snapshotCalls = 0;
  __setInvokeForTest(async <T,>(cmd: string): Promise<T> => {
    if (cmd === "get_config") return { plugins: {} } as T;
    if (cmd === "plugin_manager_snapshot") {
      snapshotCalls += 1;
      if (snapshotCalls === 1) return SNAPSHOT as T;
      throw new Error("snapshot refresh failed");
    }
    if (cmd === "plugin_manager_action") {
      throw new Error("snapshot refresh failed");
    }
    throw new Error(`unexpected invoke: ${cmd}`);
  });

  const { ExtensionsView } = await import("./ExtensionsView");
  const { host, root } = await render(
    <ExtensionsView visible pluginActivities={new Map()} pluginActivityDisplayMap={new Map()} />,
  );
  await flush();

  await act(async () => {
    button(host, '[data-testid="extensions-refresh"]').click();
  });
  await flush();

  assert(host.querySelector('[data-testid="extensions-error"]'), "refresh failure should show extensions-error");
  assert(host.querySelectorAll('[role="alert"]').length === 1, "a failed explicit refresh should show one accessible alert");
  assert(!host.querySelector('[data-testid="extensions-loading"]'), "refresh failure with cached rows should not fall back to first-load state");
  assert(host.querySelector('[data-channel-name="lab"]'), "cached rows should remain rendered after refresh failure");
  assert(!host.querySelector('[data-testid="plugin-error-toast"]'), "refresh failure should stay inline and not use toast state");

  await act(async () => root.unmount());
  cleanup();
});

test("plugin settings save to and reload from the plugin's own settings store", async () => {
  const dictionary = [{ from: "Что это", to: "DOMIOS_ARRAY_OK" }];
  const store: Record<string, unknown> = { dictionary, language: "auto" };
  const actions: Array<Record<string, unknown>> = [];
  const snapshot: PluginSnapshot = {
    plugins: [{ id: "dictation", display_name: "Dictation", removable: true, settings_schema: [{ kind: "text", key: "language", label: "Language" }] }],
    channels: SNAPSHOT.channels,
    diff: [],
    marketplace: [],
  };
  __setInvokeForTest(async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    if (cmd === "get_config") return { plugins: {} } as T;
    if (cmd === "plugin_manager_snapshot") return snapshot as T;
    const action = args?.action as Record<string, unknown> | undefined;
    if (cmd === "plugin_manager_action" && action?.pluginId === "dictation") {
      actions.push(action);
      if (action.kind === "write-settings") Object.assign(store, action.values);
      if (action.kind === "read-settings" || action.kind === "write-settings") return { settings: structuredClone(store) } as T;
    }
    throw new Error(`unexpected invoke: ${cmd}`);
  });
  const languageInput = () => document.querySelector<HTMLInputElement>('[data-testid="settings-schema-text"][data-settings-field="language"]');
  const open = async () => {
    __resetPluginSnapshotStoreForTest();
    const view = await renderExtensionsView();
    await flush();
    await act(async () => {
      view.host.querySelector<HTMLElement>('[data-testid="extensions-plugin-row"][data-plugin-id="dictation"]')?.click();
    });
    await flush();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="store-sheet-tabs"] button[data-value="settings"]')?.click();
    });
    await flush();
    return view;
  };

  const first = await open();
  assert(languageInput()?.value === "auto", "settings should load from the plugin settings store");
  await act(async () => changeInput(languageInput()!, "ru"));
  await flush();
  const write = actions.find((action) => action.kind === "write-settings");
  assert(JSON.stringify(write?.values) === JSON.stringify({ language: "ru" }), "a save should send only the edited setting");
  assert(JSON.stringify(store.dictionary) === JSON.stringify(dictionary), "a save should keep structured settings intact");
  assert(languageInput()?.value === "ru", "the saved value should render from the daemon's answer");
  await act(async () => first.root.unmount());
  first.host.remove();

  const reopened = await open();
  assert(languageInput()?.value === "ru", "a reload should render the persisted value");
  await act(async () => reopened.root.unmount());
  reopened.host.remove();
  cleanup();
});

test("Check for updates shows available count with Update all and updates plugins sequentially", async () => {
  __resetPluginSnapshotStoreForTest();
  const TWO_UPDATES: PluginSnapshot = {
    plugins: [
      { id: "git", display_name: "Git", version: "0.1.4", removable: true, source: { kind: "channel", channel: "codeterm-plugins", path: "git" }, update: { available: true, reason: "newer_version", remote_version: "0.1.5" } },
      { id: "linear", display_name: "Linear Sync", version: "0.4.1", removable: true, source: { kind: "channel", channel: "codeterm-plugins", path: "linear" }, update: { available: true, reason: "newer_version", remote_version: "0.4.2" } },
    ],
    channels: SNAPSHOT.channels,
    diff: [],
    marketplace: [],
  };
  let current: PluginSnapshot = {
    ...TWO_UPDATES,
    plugins: TWO_UPDATES.plugins.map((p) => ({ ...p, update: { available: false, reason: "same_version" } })),
  };
  const actions: Array<{ kind?: string; pluginId?: string }> = [];
  __setInvokeForTest(async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    if (cmd === "get_config") return { plugins: {} } as T;
    if (cmd === "plugin_manager_snapshot") return structuredClone(current) as T;
    if (cmd === "plugin_manager_action") {
      const action = (args?.action ?? {}) as { kind?: string; pluginId?: string };
      actions.push(action);
      if (action.kind === "refresh-channel") {
        current = structuredClone(TWO_UPDATES);
        return structuredClone(current) as T;
      }
      if (action.kind === "update" && action.pluginId) {
        current = {
          ...current,
          plugins: current.plugins.map((p) =>
            p.id === action.pluginId
              ? { ...p, version: p.update?.remote_version ?? p.version, update: { available: false, reason: "same_version" } }
              : p,
          ),
        };
        return structuredClone(current) as T;
      }
    }
    throw new Error(`unexpected invoke: ${cmd}`);
  });

  const { host, root } = await renderExtensionsView();
  await flush();

  const checkBtn = findButtonByName(host, "Check for updates");
  assert(checkBtn && checkBtn.textContent?.includes("Check for updates"), "Plugins header should expose a labelled Check for updates button");
  await act(async () => checkBtn.click());
  await flush();

  const statusText = host.querySelector('[role="status"]')?.textContent?.trim();
  assert(statusText === "2 updates available", `expected 2 updates available, got ${statusText}`);
  const updateAllBtn = findButtonByName(host, "Update all");
  assert(updateAllBtn, "Update all button should render when updates are available");

  await act(async () => updateAllBtn.click());
  await flush();

  assert(
    JSON.stringify(actions) === JSON.stringify([
      { kind: "refresh-channel" },
      { kind: "update", pluginId: "git" },
      { kind: "update", pluginId: "linear" },
    ]),
    `expected refresh-channel then sequential per-plugin updates, got ${JSON.stringify(actions)}`,
  );
  assert(
    host.querySelector('[role="status"]')?.textContent?.trim() === "Updated 2 plugins. All plugins are up to date.",
    `unexpected completion status: ${host.querySelector('[role="status"]')?.textContent}`,
  );
  assert(findButtonByName(host, "Update all") === null, "Update all should disappear once all plugins are up to date");

  await act(async () => root.unmount());
  host.remove();
  cleanup();
});

test("Check for updates shows All plugins are up to date and Update all reports per-plugin failures", async () => {
  __resetPluginSnapshotStoreForTest();
  let current: PluginSnapshot = UPDATED_SNAPSHOT;
  __setInvokeForTest(async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    if (cmd === "get_config") return { plugins: {} } as T;
    if (cmd === "plugin_manager_snapshot") return structuredClone(current) as T;
    if (cmd === "plugin_manager_action") {
      const action = (args?.action ?? {}) as { kind?: string; pluginId?: string };
      if (action.kind === "refresh-channel") return structuredClone(current) as T;
      if (action.kind === "update" && action.pluginId === "git") {
        throw new Error("Download verification failed");
      }
      if (action.kind === "update") return structuredClone(current) as T;
    }
    throw new Error(`unexpected invoke: ${cmd}`);
  });

  const { host, root } = await renderExtensionsView();
  await flush();

  await act(async () => findButtonByName(host, "Check for updates")!.click());
  await flush();
  assert(
    host.querySelector('[role="status"]')?.textContent?.trim() === "All plugins are up to date",
    `expected All plugins are up to date, got ${host.querySelector('[role="status"]')?.textContent}`,
  );

  current = UPDATE_SNAPSHOT;
  await act(async () => findButtonByName(host, "Check for updates")!.click());
  await flush();
  assert(
    host.querySelector('[role="status"]')?.textContent?.trim() === "1 update available",
    `expected 1 update available, got ${host.querySelector('[role="status"]')?.textContent}`,
  );

  await act(async () => findButtonByName(host, "Update all")!.click());
  await flush();
  const alert = host.querySelector('[role="alert"]');
  assert(alert, "failed Update all should render an accessible alert");
  assert(alert.textContent?.includes("Could not update Git"), `expected plugin failure title, got ${alert.textContent}`);
  assert(alert.textContent?.includes("Git: Download verification failed"), `expected per-plugin failure detail, got ${alert.textContent}`);

  await act(async () => root.unmount());
  host.remove();
  cleanup();
});

async function main() {
  const started = performance.now();
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`✓ ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`✗ ${name}`);
      console.error(error);
    }
  }
  const elapsedMs = performance.now() - started;
  console.log(`ExtensionsView tests: ${tests.length - failed}/${tests.length} passed in ${elapsedMs.toFixed(1)}ms`);
  if (failed > 0) throw new Error(`${failed} test(s) failed`);
}

void main();

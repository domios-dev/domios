import { configureOrchestrationTransport } from "../../lib/transport/orchestrationRuntime";
import { orchestrationTestClient } from "../../lib/transport/orchestration.testdata";
// Run: npx tsx src/components/Terminal/TabActionsMenu.test.tsx

import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { TabActionsMenu } from "./TabActionsMenu";
import { SessionMcpDialog } from "./SessionMcpDialog";
import type { McpServersSnapshot } from "./mcpModel";
import { buildTabMenu, type TabMenuAction, type TabMenuInput } from "./tabMenuModel";
import { setTabPermissionAutoConfirm } from "./tabSessionActions";
import { closeTelegramThread, fetchTelegramThreadState, openTelegramThread } from "./telegramThreadActions";
import { __setInvokeForTest } from "../../lib/bridge";
import type { ProviderDescriptor, Tab } from "../../lib/types";

type TestFn = () => void | Promise<void>;

const tests: Array<[string, TestFn]> = [];
function test(name: string, fn: TestFn) {
  tests.push([name, fn]);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

let testWindow: Window | null = null;

function setupDom() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const window = new Window({ url: "http://localhost/", width: 1280, height: 800 });
  testWindow = window;
  Object.defineProperty(globalThis, "window", { value: window, configurable: true });
  for (const key of ["document", "navigator"] as const) {
    Object.defineProperty(globalThis, key, { value: window[key], configurable: true });
  }
  for (const key of [
    "HTMLElement",
    "HTMLButtonElement",
    "SVGElement",
    "Element",
    "Node",
    "Event",
    "CustomEvent",
    "MouseEvent",
    "KeyboardEvent",
  ] as const) {
    Object.defineProperty(globalThis, key, { value: window[key], configurable: true });
  }
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    value: (callback: (time: number) => void) => {
      callback(0);
      return 0;
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, "cancelAnimationFrame", { value: () => {}, configurable: true });
}

const DESCRIPTOR = {
  schema_version: 1,
  id: "fixture-provider",
  display_name: "fixture-provider",
  transport: "pty",
  system_prompt_delivery: "external",
  available_models: [],
  settings_schema: [],
  notifications_schema: [],
  supports_lazy_skills: false,
  has_hooks: false,
  supports_permission_auto_confirm: true,
} as unknown as ProviderDescriptor;

const TAB: Tab = {
  id: "tab-1",
  pty_id: "pty-1",
  tab_type: "Terminal",
  title: "Worker",
  cwd: null,
  agent_type: DESCRIPTOR.id,
  agent_session_id: "session-1",
};

function headerInput(overrides: Partial<TabMenuInput> = {}): TabMenuInput {
  return {
    tab: TAB,
    surface: "header",
    status: null,
    descriptor: DESCRIPTOR,
    descriptors: [DESCRIPTOR],
    activity: null,
    orchestrators: undefined,
    canRename: false,
    canClose: false,
    pluginTabMenu: {
      items: [{
        pluginId: "ring",
        itemId: "receiver",
        label: "fixture-plugin-label",
        action: "receiverTarget",
        iconSvg: '<svg viewBox="0 0 1 1"><path d="M0 0"/></svg>',
        iconColor: "#336699",
      }],
      receiverTargets: { ring: TAB.id },
    },
    telegramThread: { bridgeActive: true, topics: "available", bound: true, link: null },
    ...overrides,
  };
}

interface Mounted {
  host: HTMLDivElement;
  root: Root;
  actions: TabMenuAction[];
  render(input: TabMenuInput): Promise<void>;
}

async function mountOpen(input: TabMenuInput): Promise<Mounted> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const actions: TabMenuAction[] = [];
  const render = async (next: TabMenuInput) => {
    await act(async () => {
      root.render(<TabActionsMenu entries={buildTabMenu(next)} busy={false} onAction={(action) => actions.push(action)} />);
    });
  };
  await render(input);
  const trigger = byTestId("tab-actions-trigger");
  assert(trigger, "menu trigger rendered");
  trigger.focus();
  await act(async () => {
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  assert(byTestId("tab-actions-menu")?.getAttribute("role") === "menu", "menu opened from the keyboard");
  assert(trigger.getAttribute("aria-expanded") === "true", "trigger reports the open menu");
  return { host, root, actions, render };
}

function byTestId(testId: string): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
}

function focusedTestId(): string | null {
  return (document.activeElement as HTMLElement | null)?.getAttribute("data-testid") ?? null;
}

async function key(target: Element, name: string) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
  });
}

function describedText(element: Element | null): string {
  const id = element?.getAttribute("aria-describedby");
  return id ? (document.getElementById(id)?.textContent ?? "") : "";
}

async function cleanup({ host, root }: Mounted) {
  await act(async () => root.unmount());
  host.remove();
}

test("the menu shows its model's name and keeps session copy wired", async () => {
  const mounted = await mountOpen(headerInput());
  assert(byTestId("tab-menu-head")?.textContent?.includes(TAB.title), "model title rendered");
  const copy = byTestId("tab-menu-copy-session-id");
  assert(copy?.getAttribute("aria-label"), "copy has an accessible name");
  await act(async () => copy!.click());
  assert(mounted.actions.length === 1 && mounted.actions[0].type === "copySessionId", "session copy dispatched once");
  await cleanup(mounted);
});

test("the auto-confirm checkbox reports its state, requests the flip and keeps the menu open", async () => {
  const mounted = await mountOpen(headerInput({ pluginTabMenu: { items: [], receiverTargets: {} } }));
  const item = byTestId("tab-permission-auto-confirm");
  assert(item, "auto-confirm item is rendered");
  assert(item.closest('[role="menu"]'), "auto-confirm lives in the tab actions menu");
  assert(item.getAttribute("role") === "menuitemcheckbox", "auto-confirm is a menuitemcheckbox");
  assert(item.getAttribute("aria-checked") === "false", "auto-confirm reports the persisted opt-out");
  assert(item.getAttribute("title"), "auto-confirm has a hint");
  await act(async () => item.click());
  assert(JSON.stringify(mounted.actions) === JSON.stringify([{ type: "setAutoConfirm", enabled: true }]), "toggle requests enabling");
  assert(byTestId("tab-permission-auto-confirm"), "toggling keeps the menu open");

  await mounted.render(headerInput({ tab: { ...TAB, permission_auto_confirm: true } }));
  const enabled = byTestId("tab-permission-auto-confirm");
  assert(enabled?.getAttribute("aria-checked") === "true", "auto-confirm reflects the persisted opt-in");
  await act(async () => enabled.click());
  assert(JSON.stringify(mounted.actions[1]) === JSON.stringify({ type: "setAutoConfirm", enabled: false }), "an enabled toggle requests disabling");
  await cleanup(mounted);
});

test("the Plugins submenu is entered and left from the keyboard with focus kept in the menu", async () => {
  const mounted = await mountOpen(headerInput());
  const plugins = byTestId("tab-menu-plugins");
  assert(plugins?.getAttribute("aria-haspopup") === "menu", "Plugins announces a submenu");
  assert(!byTestId("tab-menu-plugin-ring-receiver"), "plugin items are not listed at the top level");
  assert(!byTestId("tab-menu-telegram-connect"), "Telegram is not listed at the top level");

  plugins.focus();
  await key(plugins, "ArrowRight");
  assert(focusedTestId() === "tab-menu-plugin-ring-receiver", `entering focuses the first submenu item, got ${focusedTestId()}`);
  const plugin = byTestId("tab-menu-plugin-ring-receiver");
  assert(plugin?.getAttribute("role") === "menuitemcheckbox", "plugin item is a checkbox");
  assert(plugin.getAttribute("aria-checked") === "true", "bound plugin item is checked");
  assert(plugin.querySelector("svg")?.getAttribute("aria-hidden") === "true", "plugin icon renders decoratively");
  assert(byTestId("tab-menu-telegram-connect")?.getAttribute("role") === "menuitem", "Attach Telegram is inside Plugins");
  assert(byTestId("tab-menu-telegram-disconnect")?.getAttribute("role") === "menuitem", "Detach Telegram is inside Plugins");
  assert(!byTestId("chat-reconnect"), "the submenu replaces the root actions");

  await key(plugin, "ArrowLeft");
  assert(focusedTestId() === "tab-menu-plugins", `leaving returns focus to Plugins, got ${focusedTestId()}`);

  await act(async () => byTestId("tab-menu-plugins")?.click());
  assert(byTestId("tab-menu-telegram-connect"), "activating Plugins opens the submenu");
  await key(document.activeElement as Element, "Escape");
  assert(focusedTestId() === "tab-menu-plugins", "Escape inside the submenu returns to Plugins");
  assert(byTestId("tab-actions-menu"), "Escape inside the submenu keeps the menu open");
  await key(document.activeElement as Element, "Escape");
  assert(!byTestId("tab-actions-menu"), "Escape at the root closes the menu");
  assert(focusedTestId() === "tab-actions-trigger", "closing returns focus to the trigger");
  await cleanup(mounted);
});

test("a submenu action reports its typed action once and closes the menu", async () => {
  const mounted = await mountOpen(headerInput());
  await act(async () => byTestId("tab-menu-plugins")?.click());
  await act(async () => byTestId("tab-menu-telegram-disconnect")?.click());
  assert(JSON.stringify(mounted.actions) === JSON.stringify([{ type: "closeTelegram" }]), "Detach reports closeTelegram");
  assert(!byTestId("tab-actions-menu"), "the menu closes after the action");
  await cleanup(mounted);
});

test("an unavailable Attach stays focusable, explains itself and does nothing", async () => {
  const mounted = await mountOpen(headerInput({
    telegramThread: { bridgeActive: false, topics: "unknown", bound: false, link: null },
  }));
  await act(async () => byTestId("tab-menu-plugins")?.click());
  const attach = byTestId("tab-menu-telegram-connect");
  assert(attach && !attach.disabled, "Attach stays focusable");
  assert(attach.getAttribute("aria-disabled") === "true", "Attach is announced as unavailable");
  assert(describedText(attach).length > 0, "Attach carries its reason");
  assert(!byTestId("tab-menu-telegram-disconnect"), "an unbound tab offers no Detach");
  await act(async () => attach.click());
  assert(mounted.actions.length === 0, "an unavailable Attach runs nothing");
  assert(byTestId("tab-actions-menu"), "an unavailable Attach keeps the menu open");
  await cleanup(mounted);
});

test("auto-confirm keeps its command and Telegram uses authenticated HTTP", async () => {
  const calls: Array<[string, unknown]> = [];
  __setInvokeForTest(async <T,>(command: string, args?: unknown) => { calls.push([command, args]); return true as T; });
  configureOrchestrationTransport(orchestrationTestClient(async <T,>(method: string, path: string, body?: unknown) => {
    calls.push([`${method} ${path}`, body]);
    if (method === "GET") return { bridge_active: true, topics: "unavailable", bound: false, link: null } as T;
    if (method === "POST") return { link: "https://t.me/c/1234567890/7" } as T;
    return { outcomes: [] } as T;
  }));
  try {
    await setTabPermissionAutoConfirm("tab-7", true);
    const state = await fetchTelegramThreadState("tab-7");
    assert(JSON.stringify(state) === JSON.stringify({ bridgeActive: true, topics: "unavailable", bound: false, link: null }), "thread state maps from the wire");
    assert(await openTelegramThread("tab-7") === "https://t.me/c/1234567890/7", "open returns the topic link");
    await closeTelegramThread("tab-7");
  } finally {
    __setInvokeForTest(null);
  }
  assert(JSON.stringify(calls) === JSON.stringify([
    ["mux_set_permission_auto_confirm", { tabId: "tab-7", enabled: true }],
    ["GET /api/tabs/tab-7/bridge/thread", undefined],
    ["POST /api/tabs/tab-7/bridge/thread", { selected_tab_id: "tab-7" }],
    ["DELETE /api/tabs/tab-7/bridge/thread", { selected_tab_id: "tab-7" }],
  ]), `commands carry the tab through: ${JSON.stringify(calls)}`);
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function defer<T>(): Deferred<T> {
  let resolve: ((value: T) => void) | undefined;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  if (!resolve) throw new Error("Promise executor did not run synchronously");
  return { promise, resolve };
}

const MCP_DESCRIPTOR: ProviderDescriptor = {
  ...DESCRIPTOR,
  agent_runtime: {
    sdkRuntime: {
      bundleScript: "sdk-host/index.mjs",
      sdkPackage: "@anthropic-ai/claude-agent-sdk",
      sdkVersion: "0.2.98",
      minHostRuntimeVersion: "20.0.0",
      executableEnv: "CODETERM_NODE_BIN",
      liveMcpControls: true,
    },
  },
};

function TabActionsMcpHarness({
  input,
  sessionKey,
  onAction,
}: {
  input: TabMenuInput;
  sessionKey: string;
  onAction?: (action: TabMenuAction) => void;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  return (
    <>
      <TabActionsMenu
        entries={buildTabMenu(input)}
        busy={false}
        triggerRef={triggerRef}
        onOpen={() => setOpen(false)}
        onAction={(action) => {
          onAction?.(action);
          if (action.type === "openMcpServers") {
            triggerRef.current?.focus({ preventScroll: true });
            setOpen(true);
          }
        }}
      />
      <SessionMcpDialog
        open={open}
        tabId={input.tab.id}
        sessionKey={sessionKey}
        anchorRef={triggerRef}
        onClose={() => setOpen(false)}
      />
    </>
  );
}

test("MCP servers dialog opens only on demand from keyboard menu on desktop and 390px, shows honest states, and returns focus on Escape and Close", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const mcpCalls: Array<{ tabId: string; request: Record<string, unknown> }> = [];
  const binding = {
    tabId: TAB.id,
    threadId: "sess-live-1",
    bindingNonce: "nonce-live",
    epoch: 5,
    accountId: "default",
    generation: 3,
  };
  let servers: McpServersSnapshot["servers"] = [
    { name: "alpha-long-server-name", status: "failed", scope: "project", transport: "http", toolCount: 2, error: "Connection failed", canReconnect: true, canToggle: true },
    { name: "beta", status: "connected", scope: "user", transport: "stdio", toolCount: 1, canReconnect: true, canToggle: true },
    { name: "gamma", status: "needs-auth", scope: "local", transport: "sse", canReconnect: true, canToggle: false },
    { name: "delta", status: "disabled", scope: "user", transport: "stdio", canReconnect: false, canToggle: true },
  ];
  let reconnectOutcome: "failed" | "pending" | "connected" = "failed";
  let failNext = false;

  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    if (command !== "agent_runtime_mcp") throw new Error(`unexpected invoke: ${command}`);
    const tabId = String(args?.tabId ?? "");
    const request = (args?.request ?? {}) as Record<string, unknown>;
    mcpCalls.push({ tabId, request });
    if (failNext) {
      failNext = false;
      throw new Error("Refused https://secret.example/mcp?token=abc Bearer tok12345678");
    }
    if (request.action === "reconnect" && request.serverName === "alpha-long-server-name") {
      const nextStatus = reconnectOutcome;
      servers = servers.map((server) => (
        server.name === "alpha-long-server-name"
          ? { ...server, status: nextStatus, error: nextStatus === "failed" ? "Connection failed" : undefined }
          : server
      ));
      return { supported: true, available: true, binding, servers } as T;
    }
    if (request.action === "toggle" && request.serverName === "alpha-long-server-name") {
      const enabled = Boolean(request.enabled);
      servers = servers.map((server) => (
        server.name === "alpha-long-server-name"
          ? { ...server, status: enabled ? "connected" : "disabled", canReconnect: enabled }
          : server
      ));
      return { supported: true, available: true, binding, servers } as T;
    }
    return { supported: true, available: true, binding, servers } as T;
  });

  const mcpInput = headerInput({ descriptor: MCP_DESCRIPTOR, canOpenMcpServers: true });
  const renderHarness = async (nextInput: TabMenuInput, sessionKey: string) => {
    await act(async () => {
      root.render(<TabActionsMcpHarness input={nextInput} sessionKey={sessionKey} />);
    });
  };

  try {
    // 390px narrow viewport: menu trigger reachable by keyboard, zero auto-read before explicit open.
    testWindow?.happyDOM.setWindowSize({ width: 390, height: 844 });
    await renderHarness(mcpInput, "tab-1:sess-1");
    const requestCount = () => mcpCalls.length;
    assert(requestCount() === 0, "rendering menu does not auto-read MCP status");
    assert(!byTestId("session-mcp-dialog"), "MCP dialog does not mount before explicit open");

    const trigger = byTestId("tab-actions-trigger");
    assert(trigger, "tab actions trigger rendered at 390px");
    trigger.focus();
    await key(trigger, "Enter");
    assert(byTestId("tab-actions-menu"), "tab actions menu opened by keyboard at 390px");
    assert(requestCount() === 0, "opening menu alone does not fetch MCP status");

    const mcpMenuItem = byTestId("tab-menu-mcp-servers");
    assert(mcpMenuItem?.getAttribute("role") === "menuitem", "MCP servers menu item is present");
    await act(async () => { mcpMenuItem.click(); });
    await act(async () => { await Promise.resolve(); });

    assert(requestCount() === 1 && mcpCalls[0].request.action === "status", "opening dialog performs one status read and no mutation");
    const dialog = document.querySelector<HTMLElement>('[data-testid="session-mcp-dialog"]');
    assert(dialog?.getAttribute("role") === "dialog", "MCP dialog mounts with role=dialog");
    assert(dialog.getAttribute("aria-modal") === "true", "MCP dialog mounts as a modal dialog");
    assert(dialog.closest("[data-modal-dialog]") !== null, "MCP dialog renders inside shared modal backdrop");
    assert(dialog.closest("[data-anchored-popover]") === null, "MCP dialog is a modal, not an anchored popover");
    assert(dialog.contains(document.activeElement), "opening MCP modal moves focus inside the dialog");

    // Connected, failed (--ct-err), needs-auth (--ct-warn), disabled, comma-separated metadata without stray dot.
    const alphaStatus = document.querySelector<HTMLElement>('[data-testid="mcp-status-alpha-long-server-name"]');
    assert(alphaStatus?.textContent === "Failed", "failed status shown");
    assert(alphaStatus.className.includes("--ct-err"), "failed status uses --ct-err token");
    const gammaStatus = document.querySelector<HTMLElement>('[data-testid="mcp-status-gamma"]');
    assert(gammaStatus?.textContent === "Needs auth", "needs-auth status shown");
    assert(gammaStatus.className.includes("--ct-warn"), "needs-auth status uses --ct-warn token");
    const betaMeta = document.querySelector<HTMLElement>('[data-testid="mcp-meta-beta"]');
    assert(betaMeta?.textContent === "user, stdio, 1 tool", `metadata uses comma-separated text without dot, got ${betaMeta?.textContent}`);
    assert(!dialog.textContent?.includes("·"), "dialog metadata has no stray bullet dot");

    // Unsupported actions omitted and Enable/Disable has no redundant aria-pressed.
    assert(!document.querySelector('button[aria-label="Disable gamma"]'), "unsupported toggle hidden for gamma");
    assert(!document.querySelector('button[aria-label="Reconnect delta"]'), "unsupported reconnect hidden for delta");
    const alphaToggle = document.querySelector<HTMLButtonElement>('button[aria-label="Disable alpha-long-server-name"]');
    assert(alphaToggle, "supported toggle rendered");
    assert(alphaToggle.getAttribute("aria-pressed") === null, "changing Enable/Disable button omits redundant aria-pressed");

    // Reconnect returning unchanged failed reports alert, never Reconnected.
    const reconnectAlpha = document.querySelector<HTMLButtonElement>('button[aria-label="Reconnect alpha-long-server-name"]');
    assert(reconnectAlpha, "reconnect button rendered");
    await act(async () => { reconnectAlpha.click(); });
    await act(async () => { await Promise.resolve(); });
    const failedAlert = dialog.querySelector('[role="alert"]');
    assert(failedAlert?.textContent?.includes("failed"), "unchanged failed reconnect renders alert");
    assert(!dialog.textContent?.includes("Reconnected"), "failed reconnect never claims Reconnected");

    // Pending reconnect reports pending status without alert.
    reconnectOutcome = "pending";
    await act(async () => { reconnectAlpha.click(); });
    await act(async () => { await Promise.resolve(); });
    assert(!dialog.querySelector('[role="alert"]'), "pending reconnect has no alert");
    assert(dialog.querySelector('[role="status"]')?.textContent?.includes("pending"), "pending reconnect reports pending");

    // Verified reconnect reports verified outcome and keeps peer beta unchanged.
    reconnectOutcome = "connected";
    await act(async () => { reconnectAlpha.click(); });
    await act(async () => { await Promise.resolve(); });
    assert(dialog.querySelector('[role="status"]')?.textContent === "Reconnected alpha-long-server-name: Connected.", "verified reconnect announces connected");
    assert(document.querySelector('[data-testid="mcp-status-beta"]')?.textContent === "Connected", "peer server remains unchanged");

    // Toggle disable succeeds honestly and flips label to Enable without aria-pressed.
    await act(async () => { alphaToggle.click(); });
    await act(async () => { await Promise.resolve(); });
    assert(dialog.querySelector('[role="status"]')?.textContent === "Disabled alpha-long-server-name.", "verified disable reported");
    const enableAlpha = document.querySelector<HTMLButtonElement>('button[aria-label="Enable alpha-long-server-name"]');
    assert(enableAlpha && enableAlpha.getAttribute("aria-pressed") === null, "Enable button omits aria-pressed");

    // Real refresh refusal shows safe alert, clears stale rows, and leaks no secret.
    failNext = true;
    const refreshBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Refresh MCP servers"]');
    assert(refreshBtn, "refresh button rendered");
    await act(async () => { refreshBtn.click(); });
    await act(async () => { await Promise.resolve(); });
    const refusalAlert = dialog.querySelector('[role="alert"]');
    assert(refusalAlert?.textContent?.includes("Could not load MCP server status"), "real refresh failure renders safe alert");
    assert(!document.querySelector('[data-testid="mcp-server-beta"]'), "real refresh failure clears stale rows");
    assert(!dialog.textContent?.includes("secret.example") && !dialog.textContent?.includes("tok12345678"), "raw upstream error is never disclosed");

    // Focus trap keeps Tab inside modal, and Escape closes modal returning focus to trigger.
    const closeBtn = byTestId("session-mcp-close");
    assert(closeBtn, "close button rendered");
    closeBtn.focus();
    await key(closeBtn, "Tab");
    assert(dialog.contains(document.activeElement), "Tab stays trapped inside the modal dialog");
    await key(document.activeElement as Element, "Escape");
    assert(!document.querySelector('[data-testid="session-mcp-dialog"]'), "Escape dismisses MCP modal");
    assert(focusedTestId() === "tab-actions-trigger", `Escape returns focus to trigger, got ${focusedTestId()}`);

    // Desktop viewport: re-open and dismiss with Close button returning focus to trigger.
    testWindow?.happyDOM.setWindowSize({ width: 1280, height: 800 });
    await key(trigger, "Enter");
    await act(async () => { byTestId("tab-menu-mcp-servers")?.click(); });
    await act(async () => { await Promise.resolve(); });
    assert(document.querySelector('[data-testid="session-mcp-dialog"]'), "modal reopened on desktop");
    await act(async () => { byTestId("session-mcp-close")?.click(); });
    assert(!document.querySelector('[data-testid="session-mcp-dialog"]'), "Close button dismisses MCP modal");
    assert(focusedTestId() === "tab-actions-trigger", `Close returns focus to trigger, got ${focusedTestId()}`);
  } finally {
    testWindow?.happyDOM.setWindowSize({ width: 1280, height: 800 });
    __setInvokeForTest(null);
    await act(async () => root.unmount());
    host.remove();
  }
});

test("unavailable MCP session stays calm muted on open and refresh, and rebind discards late deferred responses", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  let mode: "inactive" | "unsupported-runtime" | "held" | "fresh" = "inactive";
  const held = defer<McpServersSnapshot>();
  let heldReturned = false;
  let heldResolved = false;

  __setInvokeForTest(async <T,>(command: string): Promise<T> => {
    if (command !== "agent_runtime_mcp") throw new Error(`unexpected invoke: ${command}`);
    if (mode === "inactive") {
      return { supported: true, available: false, reason: "Live session handle is not active.", servers: [] } as T;
    }
    if (mode === "unsupported-runtime") {
      return { supported: true, available: false, reason: "MCP server inspection is unavailable on this runtime.", servers: [] } as T;
    }
    if (mode === "held") {
      heldReturned = true;
      return await held.promise as T;
    }
    return {
      supported: true,
      available: true,
      binding: {
        tabId: TAB.id,
        threadId: "sess-rebound",
        bindingNonce: "nonce-2",
        epoch: 6,
        accountId: "default",
        generation: 4,
      },
      servers: [
        { name: "fresh-server", status: "connected", scope: "project", transport: "stdio", toolCount: 3, canReconnect: true, canToggle: true },
      ],
    } as T;
  });

  const mcpInput = headerInput({ descriptor: MCP_DESCRIPTOR, canOpenMcpServers: true });
  const renderHarness = async (sessionKey: string) => {
    await act(async () => {
      root.render(<TabActionsMcpHarness input={mcpInput} sessionKey={sessionKey} />);
    });
  };

  try {
    await renderHarness("tab-1:sess-inactive");
    const trigger = byTestId("tab-actions-trigger");
    assert(trigger, "trigger rendered");
    trigger.focus();
    await key(trigger, "Enter");
    await act(async () => { byTestId("tab-menu-mcp-servers")?.click(); });
    await act(async () => { await Promise.resolve(); });

    const dialog = document.querySelector<HTMLElement>('[data-testid="session-mcp-dialog"]');
    assert(dialog, "dialog opened for inactive session");
    const unavailable = document.querySelector<HTMLElement>('[data-testid="session-mcp-unavailable"]');
    assert(unavailable?.textContent === "No active connection. Send a message to establish a session.", `unexpected unavailable text: ${unavailable?.textContent}`);
    assert(!dialog.querySelector('[role="alert"]'), "inactive session shows no red alert");
    assert(!dialog.querySelector('[role="status"]'), "inactive session shows no duplicate status line");
    assert(!/\b(handle|binding)\b/i.test(dialog.textContent ?? ""), "inactive copy avoids internal handle/binding jargon");

    // Refreshing an inactive session stays calm muted with zero alert and zero duplicate line.
    const refreshBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Refresh MCP servers"]');
    assert(refreshBtn, "refresh button present when unavailable");
    await act(async () => { refreshBtn.click(); });
    await act(async () => { await Promise.resolve(); });
    assert(!dialog.querySelector('[role="alert"]'), "refreshing inactive session shows no red alert");
    assert(!dialog.querySelector('[role="status"]'), "refreshing inactive session shows no duplicate status line");
    assert(document.querySelector('[data-testid="session-mcp-unavailable"]')?.textContent === "No active connection. Send a message to establish a session.", "inactive message remains single calm line");

    // Runtime-unsupported reason does not falsely suggest sending a message.
    mode = "unsupported-runtime";
    await act(async () => { refreshBtn.click(); });
    await act(async () => { await Promise.resolve(); });
    assert(document.querySelector('[data-testid="session-mcp-unavailable"]')?.textContent === "MCP server inspection is unavailable for this runtime.", "runtime-unsupported message stays accurate");
    assert(!dialog.querySelector('[role="alert"]'), "runtime-unsupported refresh shows no alert");

    // Rebind while an earlier status request is held discards the late deferred response.
    mode = "held";
    await renderHarness("tab-1:sess-old");
    assert(heldReturned, "deferred status request was issued");

    mode = "fresh";
    await renderHarness("tab-1:sess-rebound");
    await act(async () => { await Promise.resolve(); });
    assert(document.querySelector('[data-testid="mcp-server-fresh-server"]'), "fresh rebound session rendered");

    held.resolve({
      supported: true,
      available: true,
      binding: {
        tabId: TAB.id,
        threadId: "sess-old",
        bindingNonce: "nonce-1",
        epoch: 5,
        accountId: "default",
        generation: 2,
      },
      servers: [
        { name: "stale-server", status: "connected", scope: "user", transport: "http", toolCount: 1, canReconnect: true, canToggle: true },
      ],
    });
    heldResolved = true;
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    assert(heldResolved, "deferred resolver ran");
    assert(document.querySelector('[data-testid="mcp-server-fresh-server"]'), "fresh server remains after stale response resolves");
    assert(!document.querySelector('[data-testid="mcp-server-stale-server"]'), "stale deferred response was ignored");
  } finally {
    __setInvokeForTest(null);
    await act(async () => root.unmount());
    host.remove();
  }
});

async function main() {
  setupDom();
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
  console.log(`TabActionsMenu tests: ${tests.length - failed}/${tests.length} passed in ${elapsedMs.toFixed(1)}ms`);
  if (failed > 0) throw new Error(`${failed} test(s) failed`);
}

void main();

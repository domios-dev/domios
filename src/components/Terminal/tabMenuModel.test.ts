// Run: npx tsx src/components/Terminal/tabMenuModel.test.ts

import { describe, expect, finish, it } from "../../test/standaloneTest";
import type { PluginTabMenuState } from "../../lib/pluginTabMenu";
import type { ProviderDescriptor, Tab } from "../../lib/types";
import {
  buildTabMenu,
  type TabMenuEntry,
  type TabMenuInput,
  type TabMenuLeafEntry,
  type TabMenuSubmenuEntry,
  type TabMenuSurface,
} from "./tabMenuModel";
import type { TelegramThreadMenuState } from "./telegramThreadActions";
import { __setInvokeForTest } from "../../lib/bridge";
import { performTabMenuAction } from "./tabMenuActions";
import { compactTarget, resolveComposerCompactCommand, runtimeCompactCommand, runtimeSlashCommands } from "../../lib/runtimeDeclaredControls";

const SURFACES: TabMenuSurface[] = ["sidebar", "header"];

function descriptor(id: string): ProviderDescriptor {
  return {
    schema_version: 1,
    id,
    display_name: id,
    transport: "pty",
    system_prompt_delivery: "external",
    available_models: [
      { id: "model-a", display_name: "model-a" },
      { id: "model-b", display_name: "model-b" },
    ],
    settings_schema: [],
    notifications_schema: [],
    supports_lazy_skills: false,
    has_hooks: false,
    model_switch: "restart_resume",
    supports_permission_auto_confirm: true,
  } as ProviderDescriptor;
}

const CURRENT = descriptor("fixture-provider");
const OTHER = descriptor("other-provider");

const PLUGIN_ITEM = {
  pluginId: "ring",
  itemId: "receiver",
  label: "fixture-plugin-label",
  action: "receiverTarget" as const,
  iconSvg: '<svg viewBox="0 0 1 1"><path d="M0 0"/></svg>',
  iconColor: "#336699",
};

const BOUND: TelegramThreadMenuState = { bridgeActive: true, topics: "available", bound: true, link: null };

function tab(overrides: Partial<Tab> = {}): Tab {
  return {
    id: "tab-1",
    pty_id: "pty-1",
    tab_type: "Terminal",
    title: "Worker",
    cwd: null,
    agent_type: CURRENT.id,
    agent_session_id: "session-1",
    agent_session_model: "model-a",
    ...overrides,
  };
}

function plugins(boundTabId: string | null): PluginTabMenuState {
  return { items: [PLUGIN_ITEM], receiverTargets: boundTabId ? { ring: boundTabId } : {} };
}

function input(surface: TabMenuSurface, overrides: Partial<TabMenuInput> = {}): TabMenuInput {
  return {
    tab: tab(),
    surface,
    status: null,
    descriptor: CURRENT,
    descriptors: [CURRENT, OTHER],
    activity: { kind: "worker", planId: "plan-1", planTitle: "plan", taskCount: 1, planCount: 1 },
    orchestrators: [],
    canRename: true,
    canClose: true,
    pluginTabMenu: plugins("tab-1"),
    telegramThread: BOUND,
    ...overrides,
  };
}

interface Shape {
  kind: string;
  id: string;
  testId?: string;
  action?: string;
  entries?: Shape[];
}

function shape(entries: Array<TabMenuEntry | TabMenuLeafEntry>): Shape[] {
  return entries
    .filter((entry) => entry.kind !== "separator")
    .map((entry) => {
      if (entry.kind === "submenu") return { kind: entry.kind, id: entry.id, testId: entry.testId, entries: shape(entry.entries) };
      const action = entry.kind === "item" || entry.kind === "check" ? entry.action?.type : undefined;
      return { kind: entry.kind, id: entry.id, testId: entry.testId, action };
    });
}

function submenu(entries: TabMenuEntry[], id: string): TabMenuSubmenuEntry | undefined {
  return entries.find((entry): entry is TabMenuSubmenuEntry => entry.kind === "submenu" && entry.id === id);
}

function child(parent: TabMenuSubmenuEntry | undefined, id: string): TabMenuLeafEntry | undefined {
  return parent?.entries.find((entry) => entry.id === id);
}

it("only the header menu names the tab beside its copyable session", () => {
  const namedTab = tab({ title: "Chat", agent_session_id: "fixture-uuid" });
  for (const surface of SURFACES) {
    const header = buildTabMenu(input(surface, { tab: namedTab })).find(entry => entry.kind === "header");
    expect(header).toEqual({ kind: "header", id: "session", title: surface === "header" ? namedTab.title : null, testId: "tab-menu-copy-session-id", sessionId: namedTab.agent_session_id, copyAction: { type: "copySessionId", sessionId: namedTab.agent_session_id } });
  }
});

describe("tab menu model", () => {
  it("lists the same actions in the same order on both surfaces", () => {
    const sidebar = shape(buildTabMenu(input("sidebar", { canOpenLiveTranscript: true })));
    const header = shape(buildTabMenu(input("header", { canOpenLiveTranscript: true })));
    expect(header).toEqual(sidebar);
    expect(sidebar.map((entry) => entry.id)).toEqual([
      "session",
      "rename",
      "make-orchestrator",
      "make-planner",
      "provider",
      "restart",
      "sleep",
      "compact",
      "auto-confirm",
      "plugins",
      "live-transcript",
      "close",
    ]);
  });

  it("offers one harness switch, which also changes the model, and no separate model menu", () => {
    for (const surface of SURFACES) {
      const general = buildTabMenu(input(surface, { tab: tab({ role: "Manager", role_profile: "general_agent" } as never) }));
      const ids = general.map((entry) => entry.id);
      expect(ids).not.toContain("model");
      expect(ids).toContain("provider");
    }
  });

  it("puts plugin contributions and Telegram only inside the Plugins submenu", () => {
    for (const surface of SURFACES) {
      const entries = buildTabMenu(input(surface));
      const pluginsEntry = submenu(entries, "plugins");
      expect(pluginsEntry?.testId).toBe("tab-menu-plugins");
      expect(shape(pluginsEntry?.entries ?? [])).toEqual([
        { kind: "check", id: "plugin-ring-receiver", testId: "tab-menu-plugin-ring-receiver", action: "runPlugin" },
        { kind: "item", id: "telegram-open", testId: "tab-menu-telegram-connect", action: "openTelegram" },
        { kind: "item", id: "telegram-close", testId: "tab-menu-telegram-disconnect", action: "closeTelegram" },
      ]);
      const outside = shape(entries.filter((entry) => entry.id !== "plugins")).map((entry) => entry.action);
      expect(outside.some((action) => action === "runPlugin" || action === "openTelegram" || action === "closeTelegram")).toBe(false);
    }
  });

  it("carries the plugin label, sanitized icon, color and binding through to the entry", () => {
    const bound = child(submenu(buildTabMenu(input("sidebar")), "plugins"), "plugin-ring-receiver");
    expect(bound?.kind).toBe("check");
    if (bound?.kind !== "check") return;
    expect(bound.label).toBe(PLUGIN_ITEM.label);
    expect(bound.icon).toEqual({ svg: PLUGIN_ITEM.iconSvg, color: PLUGIN_ITEM.iconColor });
    expect(bound.checked).toBe(true);
    expect(bound.action.type === "runPlugin" ? bound.action.entry.pluginId : null).toBe(PLUGIN_ITEM.pluginId);

    const elsewhere = child(submenu(buildTabMenu(input("header", { pluginTabMenu: plugins("tab-other") })), "plugins"), "plugin-ring-receiver");
    expect(elsewhere?.kind === "check" ? elsewhere.checked : null).toBe(false);
  });

  it("keeps Attach inert with a hint and offers no Detach while the bridge is off", () => {
    const off: TelegramThreadMenuState = { bridgeActive: false, topics: "unknown", bound: false, link: null };
    const pluginsEntry = submenu(buildTabMenu(input("header", { telegramThread: off })), "plugins");
    const open = child(pluginsEntry, "telegram-open");
    expect(open?.kind === "item" ? open.unavailable : null).toBe(true);
    expect(open?.kind === "item" ? (open.hint ?? "").length > 0 : false).toBe(true);
    expect(child(pluginsEntry, "telegram-close")).toBeUndefined();
  });

  it("offers an operable Attach before the Telegram state is known", () => {
    const open = child(submenu(buildTabMenu(input("sidebar", { telegramThread: null })), "plugins"), "telegram-open");
    expect(open?.kind === "item" ? open.unavailable : null).toBe(false);
    expect(open?.kind === "item" ? open.hint : "present").toBeUndefined();
  });

  it("keeps only the inert Telegram action visible when a remote tab has no local plugin controls", () => {
    for (const surface of SURFACES) {
      const entries = buildTabMenu(input(surface, { tab: tab({ remote_peer_id: "peer-1" }) }));
      const pluginsEntry = submenu(entries, "plugins");
      const attach = child(pluginsEntry, "telegram-open");
      expect(pluginsEntry?.entries.length).toBe(1);
      expect(attach?.kind === "item" ? attach.unavailable : null).toBe(true);
      expect(attach?.kind === "item" ? attach.action : "missing").toBeNull();
    }
  });

  it("offers one Restart, disabled while the header reconnects", () => {
    const entries = buildTabMenu(input("header", { busy: { reconnecting: true, restarting: false } }));
    const recovery = entries.filter((entry) => entry.kind === "item" && (entry.id === "reconnect" || entry.id === "restart"));
    expect(recovery.map((entry) => entry.id)).toEqual(["restart"]);
    expect(recovery[0]?.kind === "item" ? recovery[0].disabled : null).toBe(true);
  });

  it("offers neither rename nor close on a protected tab", () => {
    for (const surface of SURFACES) {
      const ids = buildTabMenu(input(surface, { tab: tab({ protected: true }) })).map((entry) => entry.id);
      expect(ids.includes("rename") || ids.includes("close")).toBe(false);
    }
  });

  it("opens the harness switch on the current harness, where a new model changes in place", () => {
    const current = tab({ role: "Manager", role_profile: "general_agent" } as never);
    const entries = buildTabMenu(input("sidebar", { tab: current }));
    const provider = entries.find((entry) => entry.id === "provider");
    expect(provider?.kind).toBe("item");
    expect(provider?.kind === "item" ? provider.label : null).toBe("Switch harness…");
    expect(provider?.kind === "item" ? provider.action : null).toEqual({ type: "switchProvider", providerId: current.agent_type });
  });
});

it.each(["sidebar", "header"] as const)("offers Close without Detach for a shared tab", (surface) => {
  const remote = tab({ id: "mesh:peer/one", remote_peer_id: "peer", remote_peer_name: "PEER-NAME", remote_tab_id: "one" });
  const entries = buildTabMenu(input(surface, { tab: remote }));
  expect(entries.some((entry) => entry.id === "detach")).toBe(false);
  const close = entries.find((entry) => entry.id === "close");
  expect(close).toMatchObject({ action: { type: "close" } });
  expect(close?.kind === "item" ? close.label : null).toContain("PEER-NAME");
  const guarded = buildTabMenu(input(surface, { tab: { ...remote, protected: true } }));
  expect(guarded.some((entry) => entry.id === "close")).toBe(false);
  const local = buildTabMenu(input(surface));
  const localClose = local.find((entry) => entry.id === "close");
  expect(localClose?.kind === "item" ? localClose.label : null).not.toContain("PEER-NAME");
});

it("keeps remote Telegram controls visible with an inert owner-only reason", () => {
  const remote = tab({ id: "mesh:peer/one", remote_peer_id: "peer", remote_tab_id: "one", connected_services: ["telegram"] });
  const entries = buildTabMenu(input("header", { tab: remote }));
  const plugins = submenu(entries, "plugins");
  const open = child(plugins, "telegram-open");
  const close = child(plugins, "telegram-close");
  for (const entry of [open, close]) {
    expect(entry?.kind).toBe("item");
    if (entry?.kind !== "item") throw new Error("Missing remote Telegram control");
    expect(entry.unavailable).toBe(true);
    expect(entry.hint).toBe("Telegram controls are only available on the owning machine.");
    expect(entry.action).toBeNull();
  }
});

it("offers a session fork only for a declaring provider and a bound local tab", () => {
  const forkDescriptor={...CURRENT,supports_session_fork:true};
  const forkInput=input("header",{descriptor:forkDescriptor,tab:tab({agent_session_id:"fixture"})});
  expect(buildTabMenu(forkInput).some(entry=>entry.id==="fork")).toBe(true);
  expect(buildTabMenu({...forkInput,descriptor:CURRENT}).some(entry=>entry.id==="fork")).toBe(false);
  expect(buildTabMenu({...forkInput,tab:tab({agent_session_id:null})}).some(entry=>entry.id==="fork")).toBe(false);
  expect(buildTabMenu({
    ...forkInput,
    descriptor: CURRENT,
    tab: tab({ agent_session_id: "acp-sess", agent_runtime_state: { state: "loaded", epoch: 1, sessionCapabilities: { fork: true } } }),
  }).some(entry => entry.id === "fork")).toBe(true);
  expect(buildTabMenu({
    ...forkInput,
    descriptor: CURRENT,
    tab: tab({ agent_session_id: "acp-sess", agent_runtime_state: { state: "loaded", epoch: 1, sessionCapabilities: { list: true } } }),
  }).some(entry => entry.id === "fork")).toBe(false);
});

for (const surface of SURFACES) {
  it("Curator offers only round closure on " + surface, () => {
    const entries = buildTabMenu({
      ...input(surface),
      tab: tab({ role: "Manager", role_profile: "curator" }),
      canClose: true,
    });
    expect(entries.map(entry => entry.id)).toEqual(["close"]);
  });
}
it("seeds the harness switch with the current harness whatever else is installed, on both menu surfaces", () => {
  for (const surface of SURFACES) {
    for (const descriptors of [[CURRENT, { ...OTHER, availability: "unavailable" as const }], [CURRENT, descriptor("third-provider")]]) {
      const entry = buildTabMenu(input(surface, { descriptors })).find((candidate) => candidate.id === "provider");
      expect(entry?.kind === "item" ? entry.action : null).toEqual({ type: "switchProvider", providerId: CURRENT.id });
    }
  }
});


for (const surface of SURFACES) {
  it("disables locked mutations but retains session inspection and closure on " + surface, () => {
    for (const lock of [
      { locked: true as const, limit: "agent.tabs" as const, label: "own lock reason" },
      { locked: true as const, limit: "workspaces" as const, label: "workspace lock reason" },
    ]) {
      const entries = buildTabMenu(input(surface, {
        lock, descriptor: { ...CURRENT, supports_session_fork: true },
      }));
      for (const id of ["rename", "make-orchestrator", "provider", "restart", "fork"]) {
        const entry = entries.find(candidate => candidate.id === id);
        expect(Boolean(entry)).toBe(true);
        if (!entry || entry.kind === "header" || entry.kind === "separator") throw new Error("Missing action");
        expect(entry.disabled).toBe(true);
        expect(entry.title).toBe(lock.label);
      }
      const close = entries.find(entry => entry.id === "close");
      if (close?.kind !== "item") throw new Error("Missing close");
      expect(Boolean(close.disabled)).toBe(false);
      const session = entries.find(entry => entry.kind === "header");
      expect(session?.kind === "header" && session.copyAction?.type).toBe("copySessionId");
    }
  });
}
it("native compact uses one exact-session control and never sends chat text", async () => {
  const native = tab({ agent_session_id: "own", session_binding_nonce: "nonce", reported_session_binding_nonce: "nonce",
    backing: { kind: "chat_backend", plugin_id: "fixture-provider", session_id: "own" },
    agent_runtime_state: { state: "loaded", epoch: 7, sessionCapabilities: { compact: true } } });
  const entries = buildTabMenu(input("header", { tab: native, descriptor: { ...CURRENT, compact_command: "/compact" } }));
  const compact = entries.find(entry => entry.kind === "item" && entry.id === "compact");
  if (compact?.kind !== "item" || compact.action?.type !== "compact") throw new Error("Native compact action missing");
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  __setInvokeForTest(async <T>(command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args });
    return { ok: true, status: "requested" } as T;
  });
  try { await performTabMenuAction(native.id, compact.action); } finally { __setInvokeForTest(null); }
  expect(calls.length).toBe(1);
  expect(calls[0].command).toBe("agent_runtime_controls");
  const request = calls[0].args?.request as Record<string, unknown>;
  expect({ ...request, operationId: "operation" }).toEqual({ action: "compact", threadId: "own", bindingNonce: "nonce", epoch: 7, operationId: "operation" });
  expect(typeof request.operationId).toBe("string");
  expect(compactTarget({ ...native, reported_session_binding_nonce: "old" }, CURRENT)).toBe(null);
  expect(compactTarget({ ...native, agent_runtime_state: { state: "loaded", epoch: 7 } }, { ...CURRENT, compact_command: "/compact" })).toBe(null);
});

it("advertised compaction follows the exact session command and PTY declarations remain available", () => {
  const native = tab({ agent_session_id: "own", session_binding_nonce: "nonce", reported_session_binding_nonce: "nonce",
    backing: { kind: "chat_backend", plugin_id: "fixture-provider", session_id: "own" },
    agent_runtime_state: { state: "loaded", epoch: 7, sessionCapabilities: { compactCommand: "compact" }, controls: { commands: [{ name: "other", description: "" }] } } });
  expect(compactTarget(native, CURRENT)).toBe(null);
  const advertised = { ...native, agent_runtime_state: { ...native.agent_runtime_state!, controls: { commands: [{ name: "compact", description: "" }] } } };
  expect(compactTarget(advertised, CURRENT)).toEqual({ threadId: "own", bindingNonce: "nonce", epoch: 7 });
  expect(compactTarget(tab({ agent_session_id: "own", session_binding_nonce: "nonce", reported_session_binding_nonce: "nonce" }), { ...CURRENT, compact_command: "/declared" })).toEqual({ threadId: "own", bindingNonce: "nonce" });
});

it("capability-driven composer /compact routes to runtime control, advertises slash suggestion, and refuses truthfully without plain prompt fallback", () => {
  const native = tab({
    agent_session_id: "own",
    session_binding_nonce: "nonce",
    reported_session_binding_nonce: "nonce",
    backing: { kind: "chat_backend", plugin_id: "fixture-provider", session_id: "own" },
    agent_runtime_state: { state: "loaded", epoch: 7, sessionCapabilities: { compact: true } },
  });
  const descriptor = { ...CURRENT, compact_command: "/compact" };
  expect(runtimeCompactCommand(native, descriptor)).toBe("/compact");
  expect(runtimeSlashCommands(native, descriptor, [])).toEqual([
    { name: "/clear", description: "Start a fresh conversation" },
    { name: "/compact", description: "Compact the conversation context" },
  ]);
  expect(resolveComposerCompactCommand(native, descriptor, { text: " /COMPACT ", hasAttachments: false, hasReply: false })).toEqual({
    kind: "compact",
    target: { threadId: "own", bindingNonce: "nonce", epoch: 7 },
  });
  // Custom declared compact_command works without provider-ID checks.
  const custom = { ...CURRENT, compact_command: "/compress" };
  expect(resolveComposerCompactCommand(native, custom, { text: "/compress", hasAttachments: false, hasReply: false })).toEqual({
    kind: "compact",
    target: { threadId: "own", bindingNonce: "nonce", epoch: 7 },
  });
  expect(resolveComposerCompactCommand(native, custom, { text: "/compact", hasAttachments: false, hasReply: false })).toEqual({ kind: "none" });
  // An agent's own command of that name stays its own.
  const own = { ...native, agent_runtime_state: { state: "loaded" as const, epoch: 7, controls: { commands: [{ name: "reset", description: "" }] } } };
  expect(resolveComposerCompactCommand(own, descriptor, { text: "/reset", hasAttachments: false, hasReply: false })).toEqual({ kind: "none" });
  // Ordinary prose, attachments, or replies never hijack into compact.
  expect(resolveComposerCompactCommand(native, descriptor, { text: "explain /compact", hasAttachments: false, hasReply: false })).toEqual({ kind: "none" });
  expect(resolveComposerCompactCommand(native, descriptor, { text: "/compact", hasAttachments: true, hasReply: false })).toEqual({ kind: "none" });
  expect(resolveComposerCompactCommand(native, descriptor, { text: "/compact", hasAttachments: false, hasReply: true })).toEqual({ kind: "none" });
  // Already compacting or unloaded/unsupported runtimes refuse truthfully with typed codes rather than falling through to chat text.
  expect(resolveComposerCompactCommand({ ...native, agent_state: { state: "working", phase: "compacting" } }, descriptor, { text: "/compact", hasAttachments: false, hasReply: false })).toEqual({
    kind: "refused",
    code: "compact_already_running",
    reason: "Context compaction is already in progress.",
  });
  expect(resolveComposerCompactCommand({ ...native, agent_state: { state: "working" } }, descriptor, { text: "/compact", hasAttachments: false, hasReply: false })).toEqual({
    kind: "refused",
    code: "compact_agent_working",
    reason: "The agent is working. Stop it or wait, then compact.",
  });
  expect(resolveComposerCompactCommand({ ...native, agent_state: { state: "question" } }, descriptor, { text: "/compact", hasAttachments: false, hasReply: false })).toEqual({
    kind: "refused",
    code: "compact_waiting_for_answer",
    reason: "Answer the question first, then compact.",
  });
  expect(resolveComposerCompactCommand({ ...native, agent_runtime_state: { state: "loading", epoch: 7 } }, descriptor, { text: "/compact", hasAttachments: false, hasReply: false })).toEqual({
    kind: "refused",
    code: "compact_not_ready",
    reason: "Runtime session is not ready for compaction.",
  });
  expect(resolveComposerCompactCommand({ ...native, agent_runtime_state: { state: "loaded", epoch: 7 } }, descriptor, { text: "/compact", hasAttachments: false, hasReply: false })).toEqual({
    kind: "refused",
    code: "compact_unsupported",
    reason: "Native context compaction is unsupported by this runtime.",
  });
  expect(resolveComposerCompactCommand(native, { ...descriptor, agent_runtime: { requestMethods: { openThread: [] } } } as ProviderDescriptor, { text: "/clear", hasAttachments: false, hasReply: false })).toEqual({
    kind: "refused",
    code: "clear_unsupported",
    reason: "This agent can't clear its context here. Open a new chat instead.",
  });
  // PTY tabs keep sending /compact through PTY input.
  const ptyTab = tab({ agent_session_id: "own", session_binding_nonce: "nonce", reported_session_binding_nonce: "nonce" });
  expect(runtimeCompactCommand(ptyTab, descriptor)).toBe(null);
  expect(resolveComposerCompactCommand(ptyTab, descriptor, { text: "/compact", hasAttachments: false, hasReply: false })).toEqual({ kind: "none" });
});

it("enables Compact on classic chat_backend tabs with declared compact_command at any occupancy", async () => {
  const classicDescriptor: ProviderDescriptor = {
    ...CURRENT,
    transport: "chat_backend",
    compact_command: "/compact",
    agent_runtime: undefined,
  };
  const classicTab = tab({
    agent_session_id: "cb-sess",
    session_binding_nonce: "cb-nonce",
    reported_session_binding_nonce: "cb-nonce",
    backing: { kind: "chat_backend", plugin_id: classicDescriptor.id, session_id: "cb-sess" },
    agent_runtime_state: undefined,
  });
  expect(compactTarget(classicTab, classicDescriptor)).toEqual({
    threadId: "cb-sess",
    bindingNonce: "cb-nonce",
  });
  expect(runtimeCompactCommand(classicTab, classicDescriptor)).toBe("/compact");
  expect(runtimeSlashCommands(classicTab, classicDescriptor, [])).toEqual([
    { name: "/compact", description: "Compact the conversation context" },
  ]);
  expect(resolveComposerCompactCommand(classicTab, classicDescriptor, { text: "/compact", hasAttachments: false, hasReply: false })).toEqual({
    kind: "compact",
    target: { threadId: "cb-sess", bindingNonce: "cb-nonce" },
  });

  const entries = buildTabMenu(input("header", { tab: classicTab, descriptor: classicDescriptor }));
  const compact = entries.find((entry) => entry.kind === "item" && entry.id === "compact");
  if (compact?.kind !== "item" || compact.action?.type !== "compact") {
    throw new Error("Expected enabled classic chat_backend compact menu item");
  }
  expect(compact.disabled).toBe(false);
  expect(compact.action.target).toEqual({ threadId: "cb-sess", bindingNonce: "cb-nonce" });

  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  __setInvokeForTest(async <T>(command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args });
    return { ok: true, status: "completed", compacted: true } as T;
  });
  try { await performTabMenuAction(classicTab.id, compact.action); } finally { __setInvokeForTest(null); }
  expect(calls.length).toBe(1);
  expect(calls[0].command).toBe("agent_runtime_controls");
  const request = calls[0].args?.request as Record<string, unknown>;
  expect({ ...request, operationId: "op" }).toEqual({
    action: "compact",
    threadId: "cb-sess",
    bindingNonce: "cb-nonce",
    operationId: "op",
  });
  expect("epoch" in request).toBe(false);

  const withoutCompact = { ...classicDescriptor, compact_command: undefined };
  expect(compactTarget(classicTab, withoutCompact)).toBe(null);
  const disabledEntries = buildTabMenu(input("header", { tab: classicTab, descriptor: withoutCompact }));
  const disabledCompact = disabledEntries.find((entry) => entry.kind === "item" && entry.id === "compact");
  expect(disabledCompact?.kind === "item" ? disabledCompact.disabled : null).toBe(true);
});

it("offers Sleep for eligible awake idle agent tabs and invokes sleep_tab", async () => {
  const idleAgent = tab({
    agent_type: "fixture-provider",
    agent_session_id: "sess-1",
    session_binding_nonce: "nonce-1",
    reported_session_binding_nonce: "nonce-1",
    boot_stage: "agent_ready",
    frozen: false,
    protected: false,
  });
  const entries = buildTabMenu(input("sidebar", { tab: idleAgent, status: "Idle" }));
  const sleep = entries.find((entry) => entry.kind === "item" && entry.id === "sleep");
  if (sleep?.kind !== "item" || sleep.action?.type !== "sleep") {
    throw new Error("Expected Sleep menu item");
  }
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  __setInvokeForTest(async <T>(command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args });
    return { ok: true } as T;
  });
  try {
    await performTabMenuAction(idleAgent.id, sleep.action);
  } finally {
    __setInvokeForTest(null);
  }
  expect(calls).toEqual([{ command: "sleep_tab", args: { tabId: idleAgent.id } }]);
});

it("omits Sleep for working, waiting, frozen, protected, general, utility, booting, and surface tabs", () => {
  const base = {
    agent_type: "fixture-provider",
    agent_session_id: "sess-1",
    session_binding_nonce: "nonce-1",
    reported_session_binding_nonce: "nonce-1",
    boot_stage: "agent_ready" as const,
    frozen: false,
    protected: false,
  };
  const cases: Array<[string, Partial<Tab>, "Idle" | "Working" | "Waiting"]> = [
    ["working", base, "Working"],
    ["waiting", base, "Waiting"],
    ["frozen", { ...base, frozen: true }, "Idle"],
    ["protected", { ...base, protected: true }, "Idle"],
    ["general", { ...base, role: "Manager", role_profile: "general_agent" }, "Idle"],
    ["utility shell", { agent_type: null, backing: { kind: "pty" } }, "Idle"],
    ["surface", { backing: { kind: "surface", plugin_id: "browser", surface_id: "view", instance_id: "i1" } }, "Idle"],
    ["booting", { ...base, agent_booting: true, boot_stage: "agent_launching" }, "Idle"],
  ];
  for (const [label, overrides, status] of cases) {
    const entries = buildTabMenu(input("sidebar", { tab: tab(overrides), status }));
    if (entries.some((entry) => entry.id === "sleep")) {
      throw new Error(`sleep should be hidden for ${label}`);
    }
  }
});

it("exposes MCP servers only for eligible local interactive tabs and honors locked and read-only protection", () => {
  const mcpDescriptor: ProviderDescriptor = {
    ...CURRENT,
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

  const eligible = buildTabMenu(input("header", { descriptor: mcpDescriptor, canOpenMcpServers: true }));
  const mcpItem = eligible.find((entry) => entry.kind === "item" && entry.id === "mcp-servers");
  expect(mcpItem).toEqual({
    kind: "item",
    id: "mcp-servers",
    testId: "tab-menu-mcp-servers",
    label: "MCP servers",
    icon: "mcpServers",
    action: { type: "openMcpServers" },
  });

  const hiddenCases: Array<[string, Partial<TabMenuInput>]> = [
    ["without surface opt-in", { descriptor: mcpDescriptor }],
    ["unsupported descriptor", { descriptor: CURRENT, canOpenMcpServers: true }],
    ["remote tab", { descriptor: mcpDescriptor, canOpenMcpServers: true, tab: tab({ remote_peer_id: "peer-1" }) }],
    ["read-only curator tab", { descriptor: mcpDescriptor, canOpenMcpServers: true, tab: tab({ role_profile: "curator" }) }],
    ["locked tab", { descriptor: mcpDescriptor, canOpenMcpServers: true, tab: tab({ locked: true }) }],
    ["owned tab", { descriptor: mcpDescriptor, canOpenMcpServers: true, tab: tab({ ownership: { controller_title: "Elgar", peer_id: "peer-a", peer_name: "Peer A" } }) }],
    ["neighbor authority tab", { descriptor: mcpDescriptor, canOpenMcpServers: true, tab: tab({ neighbor_authority: { uid: "uid-1", friendship_id: "friend-1", root_tab_id: null } }) }],
  ];
  for (const [label, overrides] of hiddenCases) {
    const entries = buildTabMenu(input("header", overrides));
    if (entries.some((entry) => entry.id === "mcp-servers")) {
      throw new Error(`mcp-servers should be hidden for ${label}`);
    }
  }

  const billingLocked = buildTabMenu(input("header", {
    descriptor: mcpDescriptor,
    canOpenMcpServers: true,
    lock: { locked: true, limit: "agent.tabs", label: "Upgrade required" },
  }));
  const lockedEntry = billingLocked.find((entry) => entry.kind === "item" && entry.id === "mcp-servers");
  if (lockedEntry?.kind !== "item" || lockedEntry.disabled !== true || lockedEntry.title !== "Upgrade required") {
    throw new Error("mcp-servers should be disabled with lock label when tab is billing-locked");
  }
});

finish();

import "./ChatComposer.composition.harness";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { resetAgentCatalogueVersions, setAgentDescriptors } from "../../lib/agentDescriptorCache";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import type { ExtendedState } from "../../store/multiplexer/tree";
import type { Tab } from "../../lib/types";
import { describeError } from "../../lib/describeError";
import { ChatComposer } from "./ChatComposer";

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
  });
}

function emptyMuxState(tab: Tab): ExtendedState {
  return {
    workspaces: [],
    tabs: { [tab.id]: tab },
    teams: [],
    active_workspace_id: null,
    focused_tab_id: tab.id,
    notifications: [],
    tabStatuses: {},
    toasts: [],
    activeTabIds: {},
    generation: 1,
    pendingCloses: [],
  };
}

function nativeRuntimeTab(overrides: Partial<Tab> = {}): Tab {
  return {
    id: "tab-compact",
    pty_id: null,
    tab_type: "Terminal",
    title: "QAOC",
    cwd: "/workspace",
    agent_type: "fixture-runtime",
    agent_session_id: "ses_123",
    session_binding_nonce: "nonce-1",
    reported_session_binding_nonce: "nonce-1",
    backing: { kind: "chat_backend", plugin_id: "fixture-runtime", session_id: "ses_123" },
    agent_runtime_state: { state: "loaded", epoch: 4, sessionCapabilities: { compact: true } },
    ...overrides,
  };
}

interface Mounted {
  el: HTMLTextAreaElement;
  root: Root;
  host: HTMLDivElement;
  calls: Array<{ command: string; args?: Record<string, unknown> }>;
  errors: string[];
  optimisticCount: () => number;
  unmount: () => Promise<void>;
}

async function mountComposer(
  tab: Tab,
  options: {
    controlResult?: () => Promise<unknown>;
    descriptor?: Record<string, unknown>;
  } = {},
): Promise<Mounted> {
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const errors: string[] = [];
  let optimistic = 0;

  resetAgentCatalogueVersions();
  setAgentDescriptors([
    {
      schema_version: 2,
      id: "fixture-runtime",
      display_name: "Fixture Runtime",
      transport: "chat_backend",
      system_prompt_delivery: "session_config",
      settings_schema: [],
      notifications_schema: [],
      supports_lazy_skills: false,
      has_hooks: false,
      available_models: [],
      compact_command: "/compact",
      ...options.descriptor,
    },
  ]);

  __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args });
    if (command === "agent_runtime_controls") {
      if (options.controlResult) return options.controlResult();
      return { ok: true, status: "requested" };
    }
    if (command === "list_agent_providers") {
      return [
        {
          schema_version: 2,
          id: "fixture-runtime",
          display_name: "Fixture Runtime",
          transport: "chat_backend",
          system_prompt_delivery: "session_config",
          settings_schema: [],
          notifications_schema: [],
          supports_lazy_skills: false,
          has_hooks: false,
          available_models: [],
          compact_command: "/compact",
          ...options.descriptor,
        },
      ];
    }
    if (command === "delayed_send_list" || command === "system_heartbeat_list") return [];
    return {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }) as any);

  __setListenForTest((async () => () => {}) as never);

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const state = emptyMuxState(tab);
  const store = createMuxStateStore(() => state);

  function Harness() {
    const [attachments, setAttachments] = useState<string[]>([]);
    return (
      <MuxStateStoreContext.Provider value={store}>
        <ChatComposer
          tabId={tab.id}
          tabProvider={tab.agent_type ?? null}
          pendingPrompt={null}
          attachments={attachments}
          addAttachments={(paths) => setAttachments((cur) => [...cur, ...paths])}
          removeAttachment={(path) => setAttachments((cur) => cur.filter((p) => p !== path))}
          clearAttachments={() => setAttachments([])}
          handlePasteEvent={() => {}}
          onWillSendMessage={() => {}}
          addOptimistic={() => {
            optimistic += 1;
            return `opt-${optimistic}`;
          }}
          updateOptimistic={() => {}}
          observeChatSendStatus={() => {}}
          showComposerError={(message) => errors.push(message)}
        />
      </MuxStateStoreContext.Provider>
    );
  }

  await act(async () => {
    root.render(<Harness />);
  });
  await flush();

  const el = host.querySelector<HTMLTextAreaElement>('[data-testid="chat-composer"]');
  if (!el) throw new Error("composer textarea missing");
  return {
    el,
    root,
    host,
    calls,
    errors,
    optimisticCount: () => optimistic,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      host.remove();
      setAgentDescriptors([]);
      resetAgentCatalogueVersions();
      __setInvokeForTest(null);
      __setListenForTest(null);
    },
  };
}

function setComposerValue(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function pressEnter(el: HTMLTextAreaElement): void {
  el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
}

describe("ChatComposer /review routing", () => {
  const reviewer = { agent_runtime: { requestMethods: { control: ["review/start"] } } };
  const enter = async (tab: Tab, descriptor?: Record<string, unknown>) => {
    const mounted = await mountComposer(tab, { descriptor });
    try {
      await act(async () => { setComposerValue(mounted.el, "/review branch main"); });
      await flush();
      await act(async () => { pressEnter(mounted.el); });
      await flush();
      const controls = mounted.calls.filter((c) => c.command === "agent_runtime_controls").map((c) => c.args?.request);
      return { controls, errors: mounted.errors, value: mounted.el.value, bubbles: mounted.optimisticCount() };
    } finally {
      await mounted.unmount();
    }
  };

  it("starts the provider's review, keeps the draft while the agent works, and sends plain text elsewhere", async () => {
    expect(await enter(nativeRuntimeTab(), reviewer)).toEqual({
      controls: [{ action: "review", threadId: "ses_123", bindingNonce: "nonce-1", epoch: 4, argument: "branch main" }],
      errors: [], value: "", bubbles: 0,
    });
    const busy = await enter(nativeRuntimeTab({ agent_state: { state: "working" } as Tab["agent_state"] }), reviewer);
    expect([busy.controls, busy.errors.length, busy.value]).toEqual([[], 1, "/review branch main"]);
    const elsewhere = await enter(nativeRuntimeTab());
    expect([elsewhere.controls, elsewhere.bubbles]).toEqual([[], 1]);
  });

  it("keeps the text until the host accepted it, sends it once, and spares what was typed meanwhile", async () => {
    let answer: { resolve: () => void; reject: (reason: Error) => void } | undefined;
    const mounted = await mountComposer(nativeRuntimeTab(), { descriptor: reviewer,
      controlResult: () => new Promise((resolve, reject) => { answer = { resolve: () => resolve({ ok: true }), reject }; }) });
    const type = (value: string) => act(async () => { setComposerValue(mounted.el, value); });
    const send = () => act(async () => { pressEnter(mounted.el); });
    const sent = () => mounted.calls.filter((c) => c.command === "agent_runtime_controls").length;
    try {
      await type("/review look for races"); await flush();
      await send(); await send();
      expect([sent(), mounted.el.value]).toEqual([1, "/review look for races"]);
      await act(async () => { answer!.reject(new Error("opaque")); });
      expect([mounted.errors, mounted.el.value]).toEqual([["opaque"], "/review look for races"]);
      await send();
      await type("next thought");
      await act(async () => { answer!.resolve(); });
      expect([sent(), mounted.el.value]).toEqual([2, "next thought"]);
    } finally {
      await mounted.unmount();
    }
  });
});

describe("ChatComposer /compact routing", () => {
  it("routes /compact to agent_runtime_controls without creating a user bubble or calling chat_send_text", async () => {
    const mounted = await mountComposer(nativeRuntimeTab());
    try {
      await act(async () => {
        setComposerValue(mounted.el, "/compact ");
      });
      await flush();
      await act(async () => {
        pressEnter(mounted.el);
      });
      await flush();

      const controlCalls = mounted.calls.filter((c) => c.command === "agent_runtime_controls");
      const chatSendCalls = mounted.calls.filter((c) => c.command === "chat_send_text");
      expect(controlCalls).toHaveLength(1);
      expect(chatSendCalls).toHaveLength(0);
      expect(mounted.optimisticCount()).toBe(0);
      expect(mounted.errors).toEqual([]);
      expect(mounted.el.value).toBe("");
      const req = controlCalls[0].args?.request as Record<string, unknown>;
      expect({ ...req, operationId: "op" }).toEqual({
        action: "compact",
        threadId: "ses_123",
        bindingNonce: "nonce-1",
        epoch: 4,
        typed: true,
        operationId: "op",
      });
      expect(typeof req.operationId).toBe("string");
    } finally {
      await mounted.unmount();
    }
  });

  it.each(["/clear", "/CLEAR"])("starts a fresh conversation for %s and never sends it as text", async (text) => {
    const mounted = await mountComposer(nativeRuntimeTab());
    try {
      await act(async () => { setComposerValue(mounted.el, `${text} `); });
      await flush();
      await act(async () => { pressEnter(mounted.el); });
      await flush();
      const controls = mounted.calls.filter((c) => c.command === "agent_runtime_controls");
      expect(controls.map((c) => c.args?.request)).toEqual([{ action: "clear", threadId: "ses_123" }]);
      expect(mounted.calls.filter((c) => c.command === "chat_send_text")).toHaveLength(0);
      expect(mounted.optimisticCount()).toBe(0);
      expect(mounted.el.value).toBe("");
    } finally {
      await mounted.unmount();
    }
  });

  it("keeps the text after /clear instead of dropping it", async () => {
    const mounted = await mountComposer(nativeRuntimeTab());
    try {
      await act(async () => { setComposerValue(mounted.el, "/clear now fix the login"); });
      await flush();
      await act(async () => { pressEnter(mounted.el); });
      await flush();
      expect(mounted.calls.filter((c) => ["agent_runtime_controls", "chat_send_text"].includes(c.command))).toHaveLength(0);
      expect(mounted.el.value).toBe("/clear now fix the login");
      expect(mounted.errors).toHaveLength(1);
      expect(describeError(mounted.errors[0], { providerName: "Fixture Runtime" }).title).toBe("/clear takes no text after it");
    } finally {
      await mounted.unmount();
    }
  });

  it("shows one plain reason for refused /clear and /compact by capability and state while keeping the typed command", async () => {
    const cases: Array<[string, Tab, Record<string, unknown> | undefined, string]> = [
      ["/clear ", nativeRuntimeTab({ agent_state: { state: "working" } as Tab["agent_state"] }), undefined, "The agent is working. Stop it or wait, then clear."],
      ["/clear ", nativeRuntimeTab({ agent_state: { state: "question" } as Tab["agent_state"] }), undefined, "Answer the question first, then clear."],
      ["/clear ", nativeRuntimeTab(), { agent_runtime: { requestMethods: { openThread: [] } } }, "Fixture Runtime can't clear its context here. Open a new chat instead."],
      ["/compact ", nativeRuntimeTab({ agent_runtime_state: { state: "loaded", epoch: 4, sessionCapabilities: { compactCommand: "compact" } } }), { compact_command: undefined }, "Fixture Runtime can't compact its context here. Open a new chat instead."],
      ["/compact now", nativeRuntimeTab(), undefined, "/compact takes no text after it"],
    ];
    for (const [text, tab, descriptor, expected] of cases) {
      const mounted = await mountComposer(tab, { descriptor });
      try {
        await act(async () => { setComposerValue(mounted.el, text); });
        await flush();
        await act(async () => { pressEnter(mounted.el); });
        await flush();
        expect(mounted.el.value).toBe(text);
        expect(mounted.errors).toHaveLength(1);
        const described = describeError(mounted.errors[0], { providerName: "Fixture Runtime" });
        expect(described.title).toBe(expected);
        expect(described.raw).toBe("");
        expect(`${described.title} ${described.cause}`).not.toContain("The operation could not finish");
      } finally {
        await mounted.unmount();
      }
    }
  });

  it("surfaces a truthful refusal when runtime compact rejects and never falls back to chat_send_text", async () => {
    const mounted = await mountComposer(nativeRuntimeTab(), {
      controlResult: async () => {
        throw new Error("Runtime operation already in progress");
      },
    });
    try {
      await act(async () => {
        setComposerValue(mounted.el, "/compact ");
      });
      await flush();
      await act(async () => {
        pressEnter(mounted.el);
      });
      await flush();

      expect(mounted.calls.filter((c) => c.command === "agent_runtime_controls")).toHaveLength(1);
      expect(mounted.calls.filter((c) => c.command === "chat_send_text")).toHaveLength(0);
      expect(mounted.optimisticCount()).toBe(0);
      expect(mounted.errors).toEqual(["Runtime operation already in progress"]);
    } finally {
      await mounted.unmount();
    }
  });

  it("refuses truthfully when a runtime tab is not ready for compaction without falling back to chat text", async () => {
    const mounted = await mountComposer(
      nativeRuntimeTab({
        agent_runtime_state: { state: "loading", epoch: 4 },
      }),
    );
    try {
      await act(async () => {
        setComposerValue(mounted.el, "/compact");
      });
      await flush();
      await act(async () => {
        pressEnter(mounted.el);
      });
      await flush();

      expect(mounted.calls.filter((c) => c.command === "agent_runtime_controls")).toHaveLength(0);
      expect(mounted.calls.filter((c) => c.command === "chat_send_text")).toHaveLength(0);
      expect(mounted.optimisticCount()).toBe(0);
      expect(mounted.errors).toHaveLength(1);
      expect(describeError(mounted.errors[0], { providerName: "Fixture Runtime" }).title).toBe("The agent is still starting. Try /compact again in a moment.");
    } finally {
      await mounted.unmount();
    }
  });
});

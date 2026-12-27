import { readFileSync } from "node:fs";
import path from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatBlockHostProvider, ChatBlockMessageProvider, MessageBubble } from "@codeterm/chat-ui";
import { messagesReplyLabel, parseDsCanvasFile, reduceToolEvents, type NormalizedChatMessage, type ToolEvent } from "@codeterm/chat-core";
import { GuideDirective } from "../../packages/chat-ui/src/GuideDirective";
import { ChecklistBlock } from "../../packages/chat-ui/src/blocks/ChecklistBlock";
import { ChoiceBlock } from "../../packages/chat-ui/src/blocks/ChoiceBlock";
import { EntityCard } from "../../packages/chat-ui/src/blocks/EntityCard";
import { CoordinationReportCard } from "../../packages/chat-ui/src/codeterm/CoordinationReportCard";
import { InboundMessageCard } from "../../packages/chat-ui/src/codeterm/InboundMessageCard";
import { InboundReportCard } from "../../packages/chat-ui/src/codeterm/InboundReportCard";
import { OutboundReportCard } from "../../packages/chat-ui/src/codeterm/OutboundReportCard";
import { SentMessageBubble } from "../../packages/chat-ui/src/codeterm/SentMessageBubble";
import { recognize } from "../../packages/chat-ui/src/codeterm/recognize";
import { describeAction } from "../../packages/chat-ui/src/codeterm/templates";
import { AgentActivityCard } from "../../packages/chat-ui/src/toolcard/AgentActivityCard";
import { CodetermActionCard } from "../../packages/chat-ui/src/toolcard/CodetermActionCard";
import { TaskCard } from "../../packages/chat-ui/src/toolcard/TaskCard";
import { ToolActivityStream } from "../../packages/chat-ui/src/toolcard/ToolActivityStream";
import { ToolCardFrame } from "../../packages/chat-ui/src/toolcard/ToolCardFrame";
import { AskButton, GuideAskProvider } from "../help/AskButton";
import { composeSelectionAsk } from "../components/shared/SelectionAsk";
import { ChatAskCard } from "../components/Notifications/ChatAskCard";
import { LiquidFlip } from "../components/shared/LiquidToggle";
import { ComposerStopButton } from "../components/Terminal/ComposerStopButton";
import { ComposerQueueTray } from "../components/Terminal/ComposerQueueTray";
import { PromptSuggestionOverlay } from "../components/Terminal/PromptSuggestionOverlay";
import { MEMORY_KIND_LABELS, memoryKindLabel } from "../components/MemoryPanel/MemoryListTab";
import { diffCapsuleLabel, hunkReference } from "../components/Terminal/changesViewModel";
import { composerInsertionStore } from "../components/Terminal/composerInsertion";
import { composerReplyStore, inlineReplyText, replyMarker } from "../components/Terminal/composerReply";
import { clipboardFileName } from "../components/Terminal/composerTransferModel";
import { mapSaveBridgePayload } from "../components/Terminal/liveTranscriptBridge";
import { askAboutMessages, chatClipNames, quoteMessages, rowClip } from "../components/Terminal/useChatMessageSelection";
import { checklistInfo, GETTING_STARTED } from "../lib/chatBlocks/checklists";
import { entityCardState, type EntitySnapshot } from "../lib/chatBlocks/entityCardState";
import type { TransientChatMount } from "../components/Terminal/transientTabChat";
import type { Notification } from "../lib/types";
import { DEFAULT_LOCALE, setLocaleRuntime, t, type LocaleDictionary } from "./index";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RU_JSON_PATH = path.resolve(__dirname, "./locales/ru.json");
const ruDict = JSON.parse(readFileSync(RU_JSON_PATH, "utf8")) as LocaleDictionary;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  setLocaleRuntime("ru", ruDict);
});

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
  setLocaleRuntime(DEFAULT_LOCALE, null);
});

describe("Property 2 & 3: shown UI translates in Russian while user data and sent payloads stay English", () => {
  it("AskButton translates displayed chrome while keeping the prompt sent to General Agent strictly English", () => {
    let mountedRequest: TransientChatMount | null = null;
    const rawQuestion = "How do I connect a mesh peer?";
    const rawLabel = "Ask the General Agent: Connect a mesh peer";

    // Add translation for the suggestion to prove display translates while sent prompt stays raw English.
    setLocaleRuntime("ru", {
      strings: {
        ...ruDict.strings,
        [rawLabel]: "Спросить главного агента: подключить компьютер",
        "Connect a mesh peer": "Подключить компьютер в сеть",
      },
      plurals: ruDict.plurals,
    });

    act(() => {
      root.render(
        <GuideAskProvider
          expandedId={null}
          onToggle={() => {}}
          onClose={() => {}}
          chat={{
            tabId: "main",
            open: () => {},
            mount: (portal) => { if (portal) mountedRequest = portal; },
          }}
        >
          <AskButton label={rawLabel} question={rawQuestion} />
        </GuideAskProvider>,
      );
    });

    const btn = container.querySelector<HTMLButtonElement>('[data-testid="help-ask"]');
    expect(btn).not.toBeNull();
    // Displayed UI is Russian
    expect(btn!.textContent).toContain("Спросить главного агента");
    expect(btn!.textContent).toContain("Подключить компьютер в сеть");
    expect(btn!.getAttribute("aria-label")).toBe("Спросить главного агента: подключить компьютер");

    // Re-render with expanded popover mounting chat target after click
    let expandedId: string | null = null;
    const renderWithState = () => {
      act(() => {
        root.render(
          <GuideAskProvider
            expandedId={expandedId}
            onToggle={(id) => { expandedId = expandedId === id ? null : id; }}
            onClose={() => { expandedId = null; }}
            chat={{
              tabId: "main",
              open: () => {},
              mount: (portal) => { if (portal) mountedRequest = portal; },
            }}
          >
            <AskButton label={rawLabel} question={rawQuestion} />
          </GuideAskProvider>,
        );
      });
    };
    renderWithState();
    act(() => { container.querySelector<HTMLButtonElement>('[data-testid="help-ask"]')!.click(); });
    renderWithState();

    expect(mountedRequest).not.toBeNull();
    const sentPrompt = mountedRequest!.request.prompt;
    expect(sentPrompt).toContain(rawQuestion);
    expect(sentPrompt).toContain("Connect a mesh peer");
    expect(sentPrompt).not.toContain("Подключить компьютер в сеть");
  });

  it("ChoiceBlock keeps agent-authored option labels verbatim and sends the exact raw option string", async () => {
    const choose = vi.fn(async () => true);
    const options = ["Memory", "Settings", "Open"];

    const openChoiceState = { reply: null };
    act(() => {
      root.render(
        <ChatBlockHostProvider
          value={{
            choice: {
              binding: {
                read: () => openChoiceState,
                subscribe: () => () => {},
                refresh: () => {},
              },
              choose,
            },
          }}
        >
          <ChatBlockMessageProvider messageId="msg-1">
            <ChoiceBlock options={options} source="<ds-choice />" />
          </ChatBlockMessageProvider>
        </ChatBlockHostProvider>,
      );
    });

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("[data-choice-option]"));
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(["Memory", "Settings", "Open"]);

    await act(async () => {
      buttons[0]!.click();
    });
    expect(choose).toHaveBeenCalledWith("msg-1", "Memory");
  });

  it("ChatAskCard keeps agent notification title/body/choice labels untouched and sends the exact raw choice", () => {
    const onAnswer = vi.fn();
    const notification: Notification = {
      id: "notif-1",
      tab_id: "tab-1",
      workspace_id: null,
      title: "Memory",
      body: "Settings changed",
      severity: "Info",
      level: "action_needed",
      timestamp: Date.now(),
      read: false,
      actions: [
        { type: "answer", label: "Open" },
        { type: "answer", label: "Cancel" },
      ],
    };

    act(() => {
      root.render(<ChatAskCard notification={notification} onAnswer={onAnswer} />);
    });

    expect(container.textContent).toContain("Memory");
    expect(container.textContent).toContain("Settings changed");
    const openBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Open");
    expect(openBtn).toBeDefined();
    act(() => { openBtn!.click(); });
    expect(onAnswer).toHaveBeenCalledWith("notif-1", "Open");
  });

  it("PromptSuggestionOverlay translates button chrome while keeping the provider draft verbatim", () => {
    const onAccept = vi.fn();
    act(() => {
      root.render(
        <PromptSuggestionOverlay
          turnKey="turn-1"
          firstLine="Memory"
          fullText="Memory"
          descriptionId="desc-1"
          coarsePointer={true}
          onAccept={onAccept}
        />,
      );
    });

    expect(container.querySelector('[data-testid="prompt-suggestion-text"]')?.textContent).toBe("Memory");
    const acceptBtn = container.querySelector<HTMLButtonElement>('[data-testid="prompt-suggestion-accept"]');
    expect(acceptBtn?.getAttribute("aria-label")).toBe("Применить подсказку");
    expect(acceptBtn?.textContent?.trim()).toBe("Использовать");
  });

  it("ComposerStopButton and ComposerQueueTray translate UI chrome with Russian plurals while preserving user message text", () => {
    act(() => {
      root.render(
        <>
          <ComposerStopButton onStop={() => {}} queued={2} />
          <ComposerQueueTray
            tabId="tab-1"
            editable={true}
            inline={true}
            items={[
              { sendId: "s1", correlationId: "c1", version: 1, preview: "Memory" },
              { sendId: "s2", correlationId: "c2", version: 1, preview: "Settings" },
            ]}
          />
        </>,
      );
    });

    const stopBtn = container.querySelector<HTMLButtonElement>('[data-testid="agent-stop"]');
    expect(stopBtn?.getAttribute("title")).toBe("Остановить и отправить 2 сообщения из очереди (Esc)");
    expect(stopBtn?.getAttribute("aria-label")).toBe("Остановить агента и отправить 2 сообщения из очереди");

    const queueBtn = container.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]');
    expect(queueBtn?.getAttribute("aria-label")).toBe("В очереди · 2");
    expect(queueBtn?.textContent).toContain("В очереди");
  });

  it("LiquidFlip renders toggle-contextual Russian off/on labels", () => {
    act(() => {
      root.render(<LiquidFlip aria-label={t("Neighbors")} checked={true} onCheckedChange={() => {}} />);
    });

    const words = Array.from(container.querySelectorAll(".ct-liquid-flip__word")).map((el) => el.textContent);
    expect(words).toEqual(["выкл", "вкл"]);
    const toggleBtn = container.querySelector<HTMLButtonElement>('button[role="switch"]');
    expect(toggleBtn?.getAttribute("aria-label")).toBe("Контакты");
  });

  it("composeSelectionAsk keeps the outbound agent prompt in English when Russian locale is active", () => {
    const prompt = composeSelectionAsk("Memory panel", "Settings", "Explain this value");
    expect(prompt).toBe("Question about Memory panel:\nExplain this value\n\nQuoted:\n> Settings");
    expect(prompt).not.toContain("Настройки");
    expect(prompt).not.toContain("Память");
  });

  it("Memory filter chips translate displayed labels while preserving raw English filter values", () => {
    expect(Object.keys(MEMORY_KIND_LABELS)).toEqual([
      "skill",
      "fact",
      "note",
      "learning",
      "rule",
      "preference",
      "conversation",
      "peer",
      "script",
      "daily",
      "summary",
    ]);
    expect(memoryKindLabel("skill")).toBe("Навык");
    expect(memoryKindLabel("fact")).toBe("Факт");
    expect(memoryKindLabel("unknown_custom_kind")).toBe("unknown_custom_kind");
  });

  it("diff hunk references and pasted attachment filenames sent to agents stay English in Russian mode", () => {
    const ref = hunkReference("src/app.ts", {
      oldStart: 1,
      oldLines: 1,
      newStart: 1,
      newLines: 2,
      lines: [" const a = 1;", "+const b = 2;"],
    });
    expect(ref.startsWith("Recorded change in `src/app.ts:1-2`:")).toBe(true);

    const pasted = new File(["hello"], "", { type: "text/plain" });
    expect(clipboardFileName(pasted)).toBe("Pasted text.txt");
  });

  it("attachment labels, reply markers, Memory fallback titles, and canvas file errors stay English in Russian mode", () => {
    composerInsertionStore.clear();
    askAboutMessages("tab-1", [{ id: "m1", role: "assistant", author: "Fermi", time: "14:05", source: "Hello" }]);
    const [capsule] = composerInsertionStore.take("tab-1");
    expect(capsule?.label).toBe("msg · Fermi 14:05");
    expect(/[А-Яа-яЁё]/.test(capsule?.label ?? "")).toBe(false);

    const diffLabel = diffCapsuleLabel("src/App.tsx", { additions: 12, deletions: 3 });
    expect(diffLabel).toBe("diff · App.tsx +12 −3");
    expect(/[А-Яа-яЁё]/.test(diffLabel)).toBe(false);

    const replyLabel = messagesReplyLabel([
      { id: "m1", role: "assistant", author: "Fermi", source: "One" },
      { id: "m2", role: "assistant", author: "Fermi", source: "Two" },
    ]);
    expect(replyLabel).toBe("2 messages");
    const marker = replyMarker({ path: "/tmp/q.md", ref: "m1", label: replyLabel, excerpt: "One" });
    expect(marker).toContain('label="2 messages"');
    expect(/[А-Яа-яЁё]/.test(marker)).toBe(false);
    const inline = inlineReplyText({ path: "/tmp/q.md", ref: "m1", label: replyLabel, excerpt: "One" });
    expect(inline).toBe("2 messages:\n> One");

    const saved = mapSaveBridgePayload({ text: "Selected snippet" });
    expect(saved?.title).toBe("Live Transcript selection");
    expect(/[А-Яа-яЁё]/.test(saved?.title ?? "")).toBe(false);

    const badRegion = parseDsCanvasFile(JSON.stringify({ format: "domios.canvas/2", regions: [123], items: [] }));
    const badItem = parseDsCanvasFile(JSON.stringify({ format: "domios.canvas/2", items: [123] }));
    const badView = parseDsCanvasFile(JSON.stringify({ format: "domios.canvas/2", items: [], views: [123] }));
    expect(badRegion.ok ? "" : badRegion.reason).toBe("Region 1 is not an object.");
    expect(badItem.ok ? "" : badItem.reason).toBe("Item 1 is not an object.");
    expect(badView.ok ? "" : badView.reason).toBe("View 1 is not an object.");
  });

  it("all askAbout callers show Russian chrome while sending strictly English title and text", () => {
    const sent: Array<{ title: string; text: string }> = [];
    const checklistData = checklistInfo(GETTING_STARTED, {
      agentSpawned: false,
      phoneConnected: false,
      pluginInstalled: false,
      blueprintCreated: false,
      memorySaved: false,
    });
    const checklistState = { kind: "ready" as const, checklist: checklistData };
    const openChoiceState = { reply: null };
    const entitySnapshot: EntitySnapshot = {
      tabs: {},
      teams: [{ id: "tm-1", name: "", workspace_id: "ws-1", lifecycle: "active", created_at: 0 } as EntitySnapshot["teams"][number]],
      workspaces: [{ id: "ws-1", name: "   ", cwd: "/tmp/ws", tabs: [] } as unknown as EntitySnapshot["workspaces"][number]],
      plans: [],
      planIndex: [],
      plansLoaded: true,
      apps: { active: [], saved: [], loaded: true },
      providerName: () => null,
    };
    const teamEntityState = entityCardState({ kind: "team", id: "tm-1" }, entitySnapshot);
    const workspaceEntityState = entityCardState({ kind: "workspace", id: "ws-1" }, entitySnapshot);
    const hostValue = {
      askAbout: (item: { title: string; text: string }) => { sent.push(item); },
      renderMenu: ({ items }: { items: readonly { label: string; onSelect: () => void }[] }) => (
        <>
          {items.map((item) => (
            <button key={item.label} type="button" data-test-menu={item.label} onClick={item.onSelect}>
              {item.label}
            </button>
          ))}
        </>
      ),
      choice: {
        binding: { read: () => openChoiceState, subscribe: () => () => {}, refresh: () => {} },
        choose: async () => true,
      },
      checklists: {
        binding: { read: () => checklistState, subscribe: () => () => {}, refresh: () => {} },
        open: () => {},
      },
      entities: {
        binding: {
          read: (key: string) => (key.startsWith("team:") ? teamEntityState : workspaceEntityState),
          subscribe: () => () => {},
          refresh: () => {},
        },
        open: () => {},
        openMember: () => {},
      },
    };
    const msg = (id: string, content: string): NormalizedChatMessage => ({ id, type: "user", content });
    const toolEvent = (kind: ToolEvent["kind"], summary: string, command?: string): ToolEvent => ({
      id: `t-${kind}-${command ?? "plain"}`,
      phase: "result",
      status: "success",
      kind,
      summary,
      result: "ok",
      message: { id: `m-${kind}-${command ?? "plain"}`, type: "tool_call", content: "", ...(command ? { toolInput: { command } } : {}) },
    });
    const sendInv = recognize('domios send "hello" --tab worker-1')!;
    const askLabel = t("Ask about this");
    const digestBody = "Opaque digest payload gamma-57";

    const cases: Array<{ name: string; node: ReactNode; expectRussianUi: boolean }> = [
      {
        name: "Inbound digest MessageBubble",
        node: <MessageBubble message={{ ...msg("m-inbound-digest", digestBody), inboundKind: "system", fromContext: "inbound-digest" }} origin={{ kind: "system", context: "inbound-digest" }} />,
        expectRussianUi: true,
      },
      {
        name: "Report command CodetermActionCard",
        node: <CodetermActionCard event={toolEvent("command", "Opaque report", 'domios agent report --text "Opaque report payload lambda-91"')} expanded={false} onToggle={() => {}} />,
        expectRussianUi: true,
      },
      { name: "GuideDirective", node: <GuideDirective sectionId="phone" />, expectRussianUi: true },
      { name: "ChoiceBlock", node: <ChatBlockMessageProvider messageId="m-choice"><ChoiceBlock options={["Yes"]} source="<ds-choice />" /></ChatBlockMessageProvider>, expectRussianUi: true },
      { name: "ChecklistBlock", node: <ChecklistBlock checklistId="getting-started" source='<ds-checklist id="getting-started" />' renderBlock={() => null} />, expectRussianUi: true },
      {
        name: "CoordinationReportCard",
        node: <CoordinationReportCard descriptor={{ kind: "dispatch_startup_failed", event: "task_failed", state: "blocked", task: "task_1", diagnostics: "trace" }} message={msg("m-coord", "diag body")} sender="Worker" expanded={false} onToggle={() => {}} />,
        expectRussianUi: true,
      },
      {
        name: "InboundReportCard",
        node: <InboundReportCard message={msg("m-inrep", "task: task_1\nstatus: done\n\nAll good")} sender="Worker" expanded={false} onToggle={() => {}} />,
        expectRussianUi: true,
      },
      {
        name: "InboundMessageCard",
        node: <InboundMessageCard message={msg("m-inmsg", "Ping from worker")} sender="Worker" expanded={false} onToggle={() => {}} />,
        expectRussianUi: true,
      },
      {
        name: "OutboundReportCard",
        node: <OutboundReportCard report={{ reportId: "r-1", recipient: "Elgar", task: null, status: "progress", sha: null, message: "Halfway done", taskOutcome: null }} />,
        expectRussianUi: true,
      },
      {
        name: "SentMessageBubble",
        node: <SentMessageBubble inv={sendInv} result={JSON.stringify({ ok: true })} activityStatus="success" />,
        expectRussianUi: true,
      },
      {
        name: "ToolCardFrame",
        node: <ToolCardFrame event={toolEvent("read", "src/app.ts")} expanded={false} onToggle={() => {}}><span /></ToolCardFrame>,
        expectRussianUi: true,
      },
      {
        name: "TaskCard",
        node: <TaskCard event={toolEvent("task", "Build module")} expanded={false} onToggle={() => {}} />,
        expectRussianUi: true,
      },
      {
        name: "ToolCardFrame (actionVisual: domios mem list)",
        node: <ToolCardFrame event={toolEvent("command", "domios mem list", "domios mem list")} expanded={false} onToggle={() => {}}><span /></ToolCardFrame>,
        expectRussianUi: true,
      },
      {
        name: "ToolCardFrame (actionVisual: domios --help)",
        node: <ToolCardFrame event={toolEvent("command", "domios --help", "domios --help")} expanded={false} onToggle={() => {}}><span /></ToolCardFrame>,
        expectRussianUi: true,
      },
      {
        name: "EntityCard (unnamed team)",
        node: <EntityCard entity={{ kind: "team", id: "tm-1" }} source='<ds-team id="tm-1" />' />,
        expectRussianUi: true,
      },
      {
        name: "EntityCard (unnamed workspace)",
        node: <EntityCard entity={{ kind: "workspace", id: "ws-1" }} source='<ds-workspace id="ws-1" />' />,
        expectRussianUi: true,
      },
    ];

    for (const entry of cases) {
      sent.length = 0;
      act(() => {
        root.render(<ChatBlockHostProvider value={hostValue}>{entry.node}</ChatBlockHostProvider>);
      });
      if (entry.name === "InboundReportCard") {
        const row = container.querySelector('[data-testid="chat-inbound-report"]');
        expect(row?.getAttribute("role")).toBe("group");
        expect(/[А-Яа-яЁё]/.test(row?.getAttribute("aria-label") ?? "")).toBe(true);
      }
      const disclosure = container.querySelector<HTMLElement>('summary[aria-expanded="false"]');
      if (disclosure) act(() => disclosure.click());
      if (entry.expectRussianUi) {
        expect(/[А-Яа-яЁё]/.test(container.textContent ?? ""), `${entry.name} should render Russian UI`).toBe(true);
      }
      const askBtn = container.querySelector<HTMLButtonElement>(`button[data-test-menu="${askLabel}"]`);
      expect(askBtn, `${entry.name} should expose Ask about this`).not.toBeNull();
      act(() => { askBtn!.click(); });
      expect(sent, `${entry.name} should call askAbout`).toHaveLength(1);
      if (entry.name === "Inbound digest MessageBubble") expect(sent[0].text).toContain(digestBody);
      expect(/[А-Яа-яЁё]/.test(sent[0].title), `${entry.name} askAbout title leaked Russian: ${sent[0].title}`).toBe(false);
      expect(/[А-Яа-яЁё]/.test(sent[0].text), `${entry.name} askAbout text leaked Russian: ${sent[0].text}`).toBe(false);
    }
  });

  it("Ask and Quote through rowClip stay English for agent-activity rows and plan-starting streams while UI renders Russian", () => {
    composerInsertionStore.clear();
    composerReplyStore.clear();
    const names = chatClipNames("Elgar");

    // 1. Agent-activity row
    const agentMsg: NormalizedChatMessage = {
      id: "m-agent-act",
      type: "tool_call",
      content: "",
      toolKind: "agent",
      toolInput: { agent_id: "worker-1", agent_state: "running" },
    };
    const [agentItem] = reduceToolEvents([agentMsg]);
    expect(agentItem?.kind).toBe("tool");
    if (agentItem?.kind !== "tool") throw new Error("expected agent-activity tool item");
    expect(agentItem.event.summary).toBe("Agents");

    act(() => {
      root.render(
        <AgentActivityCard event={agentItem.event} expanded={false} onToggle={() => {}} renderAction={() => null} />,
      );
    });
    expect(/[А-Яа-яЁё]/.test(container.querySelector('[data-testid="chat-agent-activity"]')?.getAttribute("aria-label") ?? "")).toBe(true);

    const agentClip = rowClip({ msg: agentMsg, item: agentItem }, names);
    expect(agentClip.source).toContain("task: Agents");
    expect(/[А-Яа-яЁё]/.test(agentClip.source)).toBe(false);

    askAboutMessages("tab-agent", [agentClip]);
    const agentAsked = composerInsertionStore.take("tab-agent");
    expect(agentAsked).toHaveLength(1);
    expect(agentAsked[0].content).toContain("task: Agents");
    expect(/[А-Яа-яЁё]/.test(agentAsked[0].label ?? "")).toBe(false);
    expect(/[А-Яа-яЁё]/.test(agentAsked[0].content ?? "")).toBe(false);

    quoteMessages("tab-agent", [agentClip]);
    const agentQuoted = composerReplyStore.take("tab-agent");
    expect(agentQuoted).not.toBeNull();
    expect(agentQuoted!.content).toContain("task: Agents");
    expect(/[А-Яа-яЁё]/.test(agentQuoted!.label)).toBe(false);
    expect(/[А-Яа-яЁё]/.test(agentQuoted!.excerpt)).toBe(false);
    expect(/[А-Яа-яЁё]/.test(agentQuoted!.content)).toBe(false);

    // 2. Stream that starts with a plan
    const flowStart: NormalizedChatMessage = {
      id: "flow-start-plan",
      type: "tool_flow",
      content: "start",
      toolFlowId: "turn-plan",
      sourceSessionId: "sess-plan",
    };
    const planFirst: NormalizedChatMessage = {
      id: "m-plan-1",
      type: "tool_call",
      content: "",
      toolName: "update_plan",
      toolFlowId: "turn-plan",
      sourceSessionId: "sess-plan",
      toolInput: { plan: [{ step: "Inspect", status: "in_progress" }, { step: "Fix", status: "pending" }] },
    };
    const planSecond: NormalizedChatMessage = {
      id: "m-plan-2",
      type: "tool_call",
      content: "",
      toolName: "update_plan",
      toolFlowId: "turn-plan",
      sourceSessionId: "sess-plan",
      toolInput: { plan: [{ step: "Inspect", status: "completed" }, { step: "Fix", status: "in_progress" }] },
    };
    const flowEnd: NormalizedChatMessage = {
      id: "flow-end-plan",
      type: "tool_flow",
      content: "end",
      toolFlowId: "turn-plan",
      sourceSessionId: "sess-plan",
    };
    const [streamItem] = reduceToolEvents([flowStart, planFirst, planSecond, flowEnd]);
    expect(streamItem?.kind).toBe("tool");
    if (streamItem?.kind !== "tool") throw new Error("expected plan stream tool item");
    expect(streamItem.event.stream).toBeDefined();
    expect(streamItem.event.summary).toBe("Plan: 1 of 2 done · Now: Fix");

    act(() => {
      root.render(
        <ToolActivityStream event={streamItem.event} expanded={true} onToggle={() => {}} renderAction={() => null} />,
      );
    });
    expect(container.querySelector('[data-testid="chat-tool-stream-title"]')?.textContent).toBe(
      "План: 1 of 2 done · Now: Fix",
    );
    expect(container.textContent).toContain("План: 0 of 2 done · Now: Inspect");

    const planClip = rowClip({ msg: planFirst, item: streamItem }, names);
    expect(planClip.source).toContain("update_plan: Plan: 1 of 2 done · Now: Fix");
    expect(/[А-Яа-яЁё]/.test(planClip.source)).toBe(false);

    askAboutMessages("tab-plan", [planClip]);
    const planAsked = composerInsertionStore.take("tab-plan");
    expect(planAsked).toHaveLength(1);
    expect(planAsked[0].content).toContain("Plan: 1 of 2 done · Now: Fix");
    expect(/[А-Яа-яЁё]/.test(planAsked[0].label ?? "")).toBe(false);
    expect(/[А-Яа-яЁё]/.test(planAsked[0].content ?? "")).toBe(false);

    quoteMessages("tab-plan", [planClip]);
    const planQuoted = composerReplyStore.take("tab-plan");
    expect(planQuoted).not.toBeNull();
    expect(planQuoted!.content).toContain("Plan: 1 of 2 done · Now: Fix");
    expect(/[А-Яа-яЁё]/.test(planQuoted!.label)).toBe(false);
    expect(/[А-Яа-яЁё]/.test(planQuoted!.excerpt)).toBe(false);
    expect(/[А-Яа-яЁё]/.test(planQuoted!.content)).toBe(false);

    // 3. Grouped domios send lead translates cleanly without mixing EN + RU
    const sendDesc = describeAction(recognize('domios send --tab c91a4b58 "hi"')!);
    expect(sendDesc.lead).toBe("Отправлено:");
    expect(sendDesc.object).toBe("вкладка c91a4b58");
  });
});

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, afterEach } from "vitest";
import { reduceToolEvents, type NormalizedChatMessage } from "@codeterm/chat-core";
import { DEFAULT_LOCALE, setLocaleRuntime, type LocaleDictionary } from "../../i18n";
import type { TabActivity } from "../../lib/tabActivity";
import type { ComposerBackgroundWorkItem } from "./composerBackgroundWorkModel";
import {
  LIVE_TURN_CALL_DELAY_MS,
  LIVE_TURN_CALL_REFRESH_MS,
  LIVE_TURN_MIN_HOLD_MS,
  LIVE_TURN_SR_THROTTLE_MS,
  LIVE_TURN_TIME_DELAY_MS,
  liveTurnElapsedText,
  parseProviderRetry,
  plainThoughtHeadline,
  projectChatTurnTail,
  stabilizeChatTurnTail,
  type ChatTurnTailInput,
  type ChatTurnTailRow,
} from "./chatTurnTailModel";

const RU_JSON_PATH = path.resolve(__dirname, "../../i18n/locales/ru.json");
const ruDict = JSON.parse(readFileSync(RU_JSON_PATH, "utf8")) as LocaleDictionary;

const working = (patch: Partial<TabActivity> = {}): ChatTurnTailInput["activity"] => ({
  kind: "working",
  phase: "work",
  label: "Working",
  genericWork: true,
  active: true,
  ...patch,
});

const loadedRuntime = (active_turn_started_at_ms: number | null = 10_000) => ({
  state: "loaded" as const,
  active_turn_started_at_ms,
});

const userMsg = (id: string, content = "go!"): NormalizedChatMessage => ({
  id,
  type: "user",
  content,
});

const assistantMsg = (id: string, content = "Done with step 1."): NormalizedChatMessage => ({
  id,
  type: "assistant",
  content,
});

const thinkingMsg = (id: string, content: string): NormalizedChatMessage => ({
  id,
  type: "thinking",
  content,
});

const toolMsg = (id: string, patch: Partial<NormalizedChatMessage> = {}): NormalizedChatMessage => ({
  id,
  type: "tool_call",
  content: "",
  toolId: id,
  toolStatus: "running",
  ...patch,
});

const asRows = (messages: readonly NormalizedChatMessage[]): ChatTurnTailRow[] =>
  reduceToolEvents([...messages]).map((item) => ({
    msg: item.kind === "tool" ? item.event.message : item.message,
    item,
  }));

afterEach(() => {
  setLocaleRuntime(DEFAULT_LOCALE, null);
});

describe("chatTurnTailModel: pure projection table", () => {
  it.each([
    { name: "question open", activity: working({ kind: "waiting-on-user", active: false, label: "Waiting" }) },
    { name: "idle / finished", activity: working({ kind: "idle", active: false, label: "" }) },
    { name: "asleep / frozen", activity: working({ kind: "idle", active: false, label: "Sleeping" }) },
    { name: "failed", activity: working({ kind: "failed", active: false, label: "Session unavailable" }) },
    { name: "starting without send", activity: working({ kind: "starting", active: false, label: "Starting…" }) },
  ])("returns null when no turn runs: $name", ({ activity }) => {
    expect(projectChatTurnTail({
      activity,
      surfaceReady: true,
      rows: asRows([userMsg("u1"), assistantMsg("a1")]),
      runtimeState: loadedRuntime(),
    })).toBeNull();
  });

  it("returns null when surface is not ready or runtime is degraded/unloaded", () => {
    expect(projectChatTurnTail({ activity: working(), surfaceReady: false, rows: [], runtimeState: loadedRuntime() })).toBeNull();
    expect(projectChatTurnTail({ activity: working(), surfaceReady: true, rows: [], runtimeState: { state: "degraded", active_turn_started_at_ms: 10_000 } })).toBeNull();
    expect(projectChatTurnTail({ activity: working(), surfaceReady: true, rows: [], runtimeState: { state: "unloaded", active_turn_started_at_ms: 10_000 } })).toBeNull();
  });

  it("handles pre-turn Sending and Starting states without elapsed time", () => {
    setLocaleRuntime("ru", ruDict);
    const sending = projectChatTurnTail({
      activity: working({ kind: "idle", active: false, label: "" }),
      surfaceReady: true,
      sendingTurnStart: true,
      rows: [],
      runtimeState: loadedRuntime(10_000),
    });
    expect(sending).toMatchObject({ kind: "sending", text: "Отправляю", shimmer: true, tone: "muted", startedAtMs: null });

    const starting = projectChatTurnTail({
      activity: working({ kind: "starting", active: false, label: "Запуск…" }),
      surfaceReady: true,
      sendingTurnStart: true,
      rows: [],
      runtimeState: loadedRuntime(10_000),
    });
    expect(starting).toMatchObject({ kind: "starting", text: "Запуск…", shimmer: true, tone: "muted", startedAtMs: null });
  });

  it("follows exact priority order 1..7 in both EN and RU", () => {
    const readTool = toolMsg("t-read", { toolKind: "read", toolName: "Read", toolInput: { file_path: "C:/repo/docs/SCRIPT_ru.md" } });
    const editTool = toolMsg("t-edit", { toolKind: "edit", toolName: "Edit", toolInput: { file_path: "/abs/src/SCRIPT_ru.md" } });
    const writeTool = toolMsg("t-write", { toolKind: "edit", toolName: "Write", toolInput: { file_path: "/abs/notes.md" } });
    const searchTool = toolMsg("t-search", { toolKind: "search", toolName: "Grep", toolInput: { pattern: "абзац", path: "docs" } });
    const cmdTool = toolMsg("t-cmd", { toolKind: "command", toolInput: { command: "python scripts/render.py" } });
    const testTool = toolMsg("t-test", { toolKind: "command", toolInput: { command: "npm test" } });
    const unknownTool = toolMsg("t-mcp", { toolKind: "generic", toolName: "browser_snapshot", toolTitle: "Browser snapshot" });
    const subagentA = toolMsg("ag-1", { toolKind: "agent", toolInput: { agent_id: "worker-1", agent_state: "running" } });
    const subagentB = toolMsg("ag-2", { toolKind: "agent", toolInput: { agent_id: "worker-2", agent_state: "started" } });
    const thought = thinkingMsg("th-1", "**Сверяю четыре абзаца с исходным текстом**\nВторая строка");

    type Case = {
      name: string;
      input: Omit<ChatTurnTailInput, "surfaceReady">;
      en: { kind: string; text: string; fullText?: string; shimmer: boolean; tone: "muted" | "warning"; revealMessageId?: string | null };
      ru: { kind: string; text: string; fullText?: string };
    };

    const cases: Case[] = [
      {
        name: "1. compacting beats running tool and retry",
        input: {
          activity: working({ phase: "compacting", label: "Retrying (attempt 1): rate limit", genericWork: false }),
          rows: asRows([userMsg("u1"), readTool, assistantMsg("a1")]),
          runtimeState: loadedRuntime(5_000),
        },
        en: { kind: "compacting", text: "Compacting the conversation…", shimmer: true, tone: "muted" },
        ru: { kind: "compacting", text: "Сжимаю разговор…" },
      },
      {
        name: "2. provider retry with attempt and reason (no shimmer, warning tone)",
        input: {
          activity: working({ label: "Retrying (attempt 1): Free usage exceeded", genericWork: false }),
          rows: asRows([userMsg("u1"), readTool]),
          runtimeState: loadedRuntime(5_000),
        },
        en: { kind: "retry", text: "Retry 1: Free usage exceeded", shimmer: false, tone: "warning" },
        ru: { kind: "retry", text: "Повтор 1: Free usage exceeded" },
      },
      {
        name: "2b. provider retry without attempt number",
        input: {
          activity: working({ label: "Retrying: Provider overloaded", genericWork: false }),
          rows: asRows([userMsg("u1")]),
          runtimeState: loadedRuntime(5_000),
        },
        en: { kind: "retry", text: "Retrying: Provider overloaded", shimmer: false, tone: "warning" },
        ru: { kind: "retry", text: "Повторяю: Provider overloaded" },
      },
      {
        name: "3a. running read buried above reply -> full basename + reveal arrow",
        input: {
          activity: working(),
          rows: asRows([userMsg("u1"), readTool, assistantMsg("a1")]),
          runtimeState: loadedRuntime(5_000),
        },
        en: { kind: "tool", text: "Reading SCRIPT_ru.md", shimmer: true, tone: "muted", revealMessageId: "t-read" },
        ru: { kind: "tool", text: "Читаю SCRIPT_ru.md" },
      },
      {
        name: "3b. running edit at tail -> verb only on line, full object in fullText",
        input: {
          activity: working(),
          rows: asRows([userMsg("u1"), editTool]),
          runtimeState: loadedRuntime(5_000),
        },
        en: { kind: "tool", text: "Editing files", fullText: "Editing SCRIPT_ru.md", shimmer: true, tone: "muted", revealMessageId: null },
        ru: { kind: "tool", text: "Правлю файлы", fullText: "Правлю SCRIPT_ru.md" },
      },
      {
        name: "3c. fast running write only in allMessages (not mounted yet) -> verb-only on line, full basename in fullText",
        input: {
          activity: working(),
          rows: asRows([userMsg("u1")]),
          allMessages: [userMsg("u1"), writeTool],
          runtimeState: loadedRuntime(5_000),
        },
        en: { kind: "tool", text: "Writing files", fullText: "Writing notes.md", shimmer: true, tone: "muted", revealMessageId: null },
        ru: { kind: "tool", text: "Записываю файлы", fullText: "Записываю notes.md" },
      },
      {
        name: "3d. running search with query + path (buried)",
        input: {
          activity: working(),
          rows: asRows([userMsg("u1"), searchTool, assistantMsg("a1")]),
          runtimeState: loadedRuntime(5_000),
        },
        en: { kind: "tool", text: "Searching for абзац in docs", shimmer: true, tone: "muted", revealMessageId: "t-search" },
        ru: { kind: "tool", text: "Ищу «абзац» в docs" },
      },
      {
        name: "3e. running command script (buried)",
        input: {
          activity: working(),
          rows: asRows([userMsg("u1"), cmdTool, assistantMsg("a1")]),
          runtimeState: loadedRuntime(5_000),
        },
        en: { kind: "tool", text: "Running: render.py", shimmer: true, tone: "muted", revealMessageId: "t-cmd" },
        ru: { kind: "tool", text: "Выполняю: render.py" },
      },
      {
        name: "3f. running tests command at tail",
        input: {
          activity: working(),
          rows: asRows([userMsg("u1"), testTool]),
          runtimeState: loadedRuntime(5_000),
        },
        en: { kind: "tool", text: "Running tests", shimmer: true, tone: "muted", revealMessageId: null },
        ru: { kind: "tool", text: "Запускаю тесты" },
      },
      {
        name: "3g. unknown tool (buried)",
        input: {
          activity: working(),
          rows: asRows([userMsg("u1"), unknownTool, assistantMsg("a1")]),
          runtimeState: loadedRuntime(5_000),
        },
        en: { kind: "tool", text: "Using Browser snapshot", shimmer: true, tone: "muted", revealMessageId: "t-mcp" },
        ru: { kind: "tool", text: "Использую Browser snapshot" },
      },
      {
        name: "4. only foreground sub-agents running",
        input: {
          activity: working(),
          rows: asRows([userMsg("u1"), subagentA, subagentB]),
          runtimeState: loadedRuntime(5_000),
        },
        en: { kind: "subagents", text: "Waiting for sub-agents: 2", shimmer: true, tone: "muted" },
        ru: { kind: "subagents", text: "Жду подагентов: 2" },
      },
      {
        name: "5. answer text streams",
        input: {
          activity: working({ phase: "streaming" }),
          rows: asRows([userMsg("u1"), thought, assistantMsg("a1", "Partial answer")]),
          runtimeState: loadedRuntime(5_000),
        },
        en: { kind: "streaming", text: "Writing the answer", shimmer: true, tone: "muted" },
        ru: { kind: "streaming", text: "Пишу ответ" },
      },
      {
        name: "6a. newest thought of THIS turn (not streaming at tail -> verbatim headline)",
        input: {
          activity: working({ phase: "thinking" }),
          rows: asRows([userMsg("u1"), thought]),
          streamingId: null,
          runtimeState: loadedRuntime(5_000),
        },
        en: { kind: "thought", text: "Сверяю четыре абзаца с исходным текстом", shimmer: true, tone: "muted" },
        ru: { kind: "thought", text: "Сверяю четыре абзаца с исходным текстом" },
      },
      {
        name: "6b. streaming thought already at tail -> Thinking (no double headline)",
        input: {
          activity: working({ phase: "thinking" }),
          rows: asRows([userMsg("u1"), thought]),
          streamingId: "th-1",
          runtimeState: loadedRuntime(5_000),
        },
        en: { kind: "thinking", text: "Thinking", shimmer: true, tone: "muted" },
        ru: { kind: "thinking", text: "Думаю" },
      },
      {
        name: "7. fallback when nothing specific is known after a finished assistant sentence",
        input: {
          activity: working(),
          rows: asRows([userMsg("u1"), thinkingMsg("old-th", "Earlier thought"), assistantMsg("a1", "Changing paragraphs 2-4.")]),
          runtimeState: loadedRuntime(5_000),
        },
        en: { kind: "thinking", text: "Thinking", shimmer: true, tone: "muted" },
        ru: { kind: "thinking", text: "Думаю" },
      },
    ];

    for (const entry of cases) {
      setLocaleRuntime(DEFAULT_LOCALE, null);
      const enActual = projectChatTurnTail({ surfaceReady: true, ...entry.input });
      expect(enActual, `EN ${entry.name}`).not.toBeNull();
      expect(enActual!.kind, `EN ${entry.name}`).toBe(entry.en.kind);
      expect(enActual!.text, `EN ${entry.name}`).toBe(entry.en.text);
      expect(enActual!.fullText, `EN ${entry.name}`).toBe(entry.en.fullText ?? entry.en.text);
      expect(enActual!.text.includes("@@"), `EN ${entry.name} leaked context separator`).toBe(false);
      expect(enActual!.fullText.includes("@@"), `EN ${entry.name} leaked context separator`).toBe(false);
      expect(enActual!.shimmer, `EN ${entry.name}`).toBe(entry.en.shimmer);
      expect(enActual!.tone, `EN ${entry.name}`).toBe(entry.en.tone);
      if (entry.en.revealMessageId !== undefined) {
        expect(enActual!.revealMessageId, `EN ${entry.name}`).toBe(entry.en.revealMessageId);
      }

      setLocaleRuntime("ru", ruDict);
      const ruActual = projectChatTurnTail({ surfaceReady: true, ...entry.input });
      expect(ruActual, `RU ${entry.name}`).not.toBeNull();
      expect(ruActual!.kind, `RU ${entry.name}`).toBe(entry.ru.kind);
      expect(ruActual!.text, `RU ${entry.name}`).toBe(entry.ru.text);
      expect(ruActual!.fullText, `RU ${entry.name}`).toBe(entry.ru.fullText ?? entry.ru.text);
    }
  });

  it("isolates the current turn, skips trailing queued messages, and applies newest-row background ownership rules", () => {
    const prevThought = thinkingMsg("th-prev", "Turn 1 thought");
    const currTool = toolMsg("t-curr", { toolKind: "read", toolName: "Read", toolInput: { file_path: "src/app.ts" } });
    const bgTool = toolMsg("t-bg", { sourceSessionId: "thread-1", toolKind: "command", toolInput: { command: "sleep 300" } });
    const bgItem: ComposerBackgroundWorkItem = {
      id: "terminal:thread-1:60344",
      sourceItemId: "t-bg",
      kind: "terminal",
      name: "sleep 300",
      threadId: "thread-1",
      elapsed: "10s",
      status: "running",
    };

    // Previous turn's thought must never appear in turn 2
    const turn2 = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1"), prevThought, assistantMsg("a1"), userMsg("u2")]),
      runtimeState: loadedRuntime(20_000),
    });
    expect(turn2?.kind).toBe("thinking");

    // Queued user messages at the tail do not hide the running turn's buried tool
    const queuedTail = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1"), currTool, assistantMsg("a1"), userMsg("u-queued", "and shorter title")]),
      queuedRowIds: new Set(["u-queued"]),
      runtimeState: loadedRuntime(20_000),
    });
    expect(queuedTail?.kind).toBe("tool");
    expect(queuedTail?.text).toBe("Reading app.ts");
    expect(queuedTail?.revealMessageId).toBe("t-curr");

    // A background-owned running call that is the NEWEST row of the current turn is what the turn waits for -> named
    const waitedOnBg = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1"), bgTool]),
      backgroundWorkItems: [bgItem],
      runtimeState: loadedRuntime(20_000),
    });
    expect(waitedOnBg?.kind).toBe("tool");
    expect(waitedOnBg?.text).toBe("Running a command");
    expect(waitedOnBg?.fullText).toBe("Running: sleep");

    // Once a newer thought or reply stands below the background-owned call, it is excluded
    const bgWithLaterThought = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1"), bgTool, thinkingMsg("th-after", "Checking the next step")]),
      backgroundWorkItems: [bgItem],
      runtimeState: loadedRuntime(20_000),
    });
    expect(bgWithLaterThought?.kind).toBe("thought");
    expect(bgWithLaterThought?.text).toBe("Checking the next step");

    const bgWithLaterReply = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1"), bgTool, assistantMsg("a-after", "Started the background server.")]),
      backgroundWorkItems: [bgItem],
      runtimeState: loadedRuntime(20_000),
    });
    expect(bgWithLaterReply?.kind).toBe("thinking");

    // Same newest-row rule for sub-agents listed in background work
    const bgAgent = toolMsg("ag-bg", {
      toolKind: "agent",
      toolName: "agent_activity",
      toolInput: { agent_id: "worker-bg", agent_call_id: "ag-bg", agent_state: "running" },
    });
    const bgAgentItem: ComposerBackgroundWorkItem = {
      id: "agent:worker-bg",
      rawId: "worker-bg",
      sourceItemId: "ag-bg",
      kind: "agent",
      name: "worker-bg",
      threadId: "worker-bg",
      elapsed: "5s",
      status: "running",
    };
    const waitedOnSubagent = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1"), bgAgent]),
      backgroundWorkItems: [bgAgentItem],
      runtimeState: loadedRuntime(20_000),
    });
    expect(waitedOnSubagent?.kind).toBe("subagents");
    expect(waitedOnSubagent?.text).toBe("Waiting for sub-agents: 1");

    const bgSubagentWithLaterThought = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1"), bgAgent, thinkingMsg("th-bg-ag", "Continuing in foreground")]),
      backgroundWorkItems: [bgAgentItem],
      runtimeState: loadedRuntime(20_000),
    });
    expect(bgSubagentWithLaterThought?.kind).toBe("thought");
    expect(bgSubagentWithLaterThought?.text).toBe("Continuing in foreground");

    // Missing turn start leaves startedAtMs null (never guesses)
    const noStart = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1")]),
      runtimeState: null,
    });
    expect(noStart?.startedAtMs).toBeNull();
  });

  it("names running tools from normalized event status across real provider row shapes (Codex, Claude, OpenCode, ACP)", () => {
    setLocaleRuntime("ru", ruDict);

    // 1. Codex live commandExecution (recorded shape: no toolStatus, toolInput.status === "inProgress", also in backgroundProcesses)
    const codexThreadId = "01a2b19f-a2db-7eb0-8818-a8fe5a5fa8db";
    const codexCmdId = "exec-f2207b4c-8e8f-4c21-a969-93ea1c6f1c4e";
    const codexRunningCmd: NormalizedChatMessage = {
      id: codexCmdId,
      type: "tool_call",
      content: "",
      sourceSessionId: codexThreadId,
      toolId: codexCmdId,
      toolKind: "command",
      toolName: "commandExecution",
      toolDetail: "Start-Sleep -Seconds 10",
      toolSummary: "Start-Sleep -Seconds 10",
      toolInput: {
        type: "commandExecution",
        id: codexCmdId,
        status: "inProgress",
        command: "Start-Sleep -Seconds 10",
        cwd: "C:\\Developer\\codeterm-peer\\target-check\\nora-heavy-chat-ws",
      },
      collapsed: true,
    };
    const codexBgTerminal: ComposerBackgroundWorkItem = {
      id: `terminal:${codexThreadId}:60344`,
      kind: "terminal",
      name: "Start-Sleep",
      threadId: codexThreadId,
      processId: "60344",
      sourceItemId: codexCmdId,
      command: "Start-Sleep -Seconds 10",
      elapsed: "9s",
      status: "running",
    };
    const codexTail = projectChatTurnTail({
      activity: working({ label: "Start-Sleep -Seconds 10", genericWork: false }),
      surfaceReady: true,
      rows: asRows([userMsg("u1"), codexRunningCmd]),
      allMessages: [userMsg("u1"), codexRunningCmd],
      backgroundWorkItems: [codexBgTerminal],
      runtimeState: loadedRuntime(10_000),
    });
    expect(codexTail).toMatchObject({
      kind: "tool",
      text: "Выполняю команду",
      fullText: "Выполняю: Start-Sleep",
      revealMessageId: null,
    });

    // Codex live file read via commandActions (no toolStatus, inProgress)
    const codexRead: NormalizedChatMessage = {
      id: "exec-read-1",
      type: "tool_call",
      content: "",
      sourceSessionId: codexThreadId,
      toolId: "exec-read-1",
      toolKind: "read",
      toolName: "commandExecution",
      toolSummary: "SCRIPT_ru.md",
      toolInput: {
        type: "commandExecution",
        id: "exec-read-1",
        status: "inProgress",
        command: "Get-Content docs/SCRIPT_ru.md",
        commandActions: [{ type: "read", name: "SCRIPT_ru.md", path: "docs/SCRIPT_ru.md" }],
      },
    };
    const codexReadTail = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1"), codexRead]),
      runtimeState: loadedRuntime(10_000),
    });
    expect(codexReadTail).toMatchObject({
      kind: "tool",
      text: "Читаю файлы",
      fullText: "Читаю SCRIPT_ru.md",
    });

    // Codex settled command (no toolStatus, toolError === false) ends an earlier thought and falls back to Думаю
    const codexSettledCmd: NormalizedChatMessage = {
      ...codexRunningCmd,
      toolError: false,
      toolExitCode: 0,
      toolResult: "",
      toolInput: { ...codexRunningCmd.toolInput, status: "completed" },
    };
    const codexBetween = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1"), thinkingMsg("th-old", "Earlier step"), codexSettledCmd]),
      allMessages: [userMsg("u1"), thinkingMsg("th-old", "Earlier step"), codexSettledCmd],
      runtimeState: loadedRuntime(10_000),
    });
    expect(codexBetween).toMatchObject({ kind: "thinking", text: "Думаю" });

    // 2. Claude live stream.mjs row (toolStatus: "running") and settled tool_call + tool_result pair
    const claudeLiveBash: NormalizedChatMessage = {
      id: "toolu_01Bash",
      type: "tool_call",
      content: "",
      toolId: "toolu_01Bash",
      toolName: "Bash",
      toolKind: "command",
      toolStatus: "running",
      toolInput: { command: "sleep 10" },
      collapsed: true,
    };
    const claudeTail = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1"), claudeLiveBash]),
      allMessages: [userMsg("u1"), claudeLiveBash],
      runtimeState: loadedRuntime(10_000),
    });
    expect(claudeTail).toMatchObject({ kind: "tool", text: "Выполняю команду", fullText: "Выполняю: sleep" });

    const claudePairedCall: NormalizedChatMessage = {
      id: "toolu_02Done",
      type: "tool_call",
      content: "",
      toolId: "toolu_02Done",
      toolName: "Read",
      toolKind: "read",
      toolInput: { file_path: "src/app.ts" },
    };
    const claudePairedResult: NormalizedChatMessage = {
      id: "toolu_02Done:result",
      type: "tool_result",
      content: "file contents",
      toolId: "toolu_02Done",
      toolResult: "file contents",
      toolError: false,
    };
    const claudeAfterSettled = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1"), thinkingMsg("th-c", "Reading app"), claudePairedCall, claudePairedResult]),
      allMessages: [userMsg("u1"), thinkingMsg("th-c", "Reading app"), claudePairedCall, claudePairedResult],
      runtimeState: loadedRuntime(10_000),
    });
    expect(claudeAfterSettled).toMatchObject({ kind: "thinking", text: "Думаю" });

    // 3. OpenCode live runtimeProjection / runtimeV2Projection row (toolStatus: "pending")
    const opencodePending: NormalizedChatMessage = {
      id: "msg_1:tool:call_oc1",
      type: "tool_call",
      content: "",
      toolId: "call_oc1",
      toolName: "read",
      toolKind: "read",
      toolSummary: "README.md",
      toolInput: { filePath: "README.md" },
      toolStatus: "pending" as NormalizedChatMessage["toolStatus"],
    };
    const opencodeTail = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1"), opencodePending]),
      allMessages: [userMsg("u1"), opencodePending],
      runtimeState: loadedRuntime(10_000),
    });
    expect(opencodeTail).toMatchObject({ kind: "tool", text: "Читаю файлы", fullText: "Читаю README.md" });

    // 4. Antigravity / ACP live runtimeReduceTools row (toolStatus: "running", toolLocations)
    const acpRunningRead: NormalizedChatMessage = {
      id: "acp-call-1",
      type: "tool_call",
      content: "",
      toolId: "acp-call-1",
      toolName: "view_file",
      toolTitle: "Read SCRIPT_ru.md",
      toolKind: "read",
      toolSummary: "docs/SCRIPT_ru.md",
      toolLocations: [{ path: "docs/SCRIPT_ru.md", line: 1 }],
      toolStatus: "running",
      collapsed: true,
    };
    const acpTail = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1"), acpRunningRead, assistantMsg("a-acp", "Looking at the script.")]),
      allMessages: [userMsg("u1"), acpRunningRead, assistantMsg("a-acp", "Looking at the script.")],
      runtimeState: loadedRuntime(10_000),
    });
    expect(acpTail).toMatchObject({
      kind: "tool",
      text: "Читаю SCRIPT_ru.md",
      revealMessageId: "acp-call-1",
    });
  });

  it("treats raw unmounted tool and agent calls as over when their tool_flow ends after them", () => {
    const flowCall: NormalizedChatMessage = {
      id: "raw-flow-call",
      type: "tool_call",
      content: "",
      sourceSessionId: "sess-1",
      toolId: "raw-flow-call",
      toolFlowId: "flow-1",
      toolKind: "command",
      toolInput: { command: "npm test" },
    };
    const flowEnd: NormalizedChatMessage = {
      id: "flow-1:end",
      type: "tool_flow",
      content: "end",
      sourceSessionId: "sess-1",
      toolFlowId: "flow-1",
    };

    // Call outside projected rows whose flow ended must not come back as running
    const afterFlowEnd = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1")]),
      allMessages: [userMsg("u1"), flowCall, flowEnd],
      runtimeState: loadedRuntime(1_000),
    });
    expect(afterFlowEnd?.kind).toBe("thinking");

    // Same for an unmounted agent call whose flow ended
    const flowAgent: NormalizedChatMessage = {
      id: "raw-flow-agent",
      type: "tool_call",
      content: "",
      sourceSessionId: "sess-1",
      toolId: "raw-flow-agent",
      toolFlowId: "flow-2",
      toolKind: "agent",
      toolName: "agent_activity",
      toolInput: { agent_id: "w-1", agent_state: "running" },
    };
    const flow2End: NormalizedChatMessage = {
      id: "flow-2:end",
      type: "tool_flow",
      content: "end",
      sourceSessionId: "sess-1",
      toolFlowId: "flow-2",
    };
    const afterAgentFlowEnd = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1")]),
      allMessages: [userMsg("u1"), flowAgent, flow2End],
      runtimeState: loadedRuntime(1_000),
    });
    expect(afterAgentFlowEnd?.kind).toBe("thinking");

    // Without flow end, the unmounted call at the tail IS named (e.g. scrolled up on an older page)
    const stillOpen = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1")]),
      allMessages: [userMsg("u1"), flowCall],
      runtimeState: loadedRuntime(1_000),
    });
    expect(stillOpen?.kind).toBe("tool");
    expect(stillOpen?.text).toBe("Running tests");
  });

  it("never reads toolResult of settled calls during the raw allMessages tail scan", () => {
    const withThrowingResult = (msg: NormalizedChatMessage): NormalizedChatMessage => {
      Object.defineProperty(msg, "toolResult", {
        enumerable: true,
        get() {
          throw new Error(`must not read toolResult of settled call ${msg.id}`);
        },
      });
      return msg;
    };

    const earlierSettled = withThrowingResult({
      id: "settled-early",
      type: "tool_call",
      content: "",
      toolId: "settled-early",
      toolKind: "edit",
      toolStatus: "completed",
      toolInput: { file_path: "src/huge.ts" },
    });
    const tailSettledCompleted = withThrowingResult({
      id: "settled-tail-status",
      type: "tool_call",
      content: "",
      toolId: "settled-tail-status",
      toolKind: "edit",
      toolStatus: "completed",
      toolInput: { file_path: "src/huge.ts" },
    });
    const tailSettledNoError = withThrowingResult({
      id: "settled-tail-error-false",
      type: "tool_call",
      content: "",
      toolId: "settled-tail-error-false",
      toolKind: "edit",
      toolError: false,
      toolInput: { file_path: "src/huge.ts" },
    });
    const tailEndedByFlow = withThrowingResult({
      id: "settled-tail-flow",
      type: "tool_call",
      content: "",
      sourceSessionId: "sess-1",
      toolId: "settled-tail-flow",
      toolFlowId: "flow-closed",
      toolKind: "edit",
      toolInput: { file_path: "src/huge.ts" },
    });
    const flowClosed: NormalizedChatMessage = {
      id: "flow-closed:end",
      type: "tool_flow",
      content: "end",
      sourceSessionId: "sess-1",
      toolFlowId: "flow-closed",
    };

    // Earlier settled call behind a newer running call is never visited at all
    const activeTail = toolMsg("live-read", { toolKind: "read", toolName: "Read", toolInput: { file_path: "a.ts" } });
    const activeTailRes = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1")]),
      allMessages: [userMsg("u1"), earlierSettled, activeTail],
      runtimeState: loadedRuntime(1_000),
    });
    expect(activeTailRes).toMatchObject({ text: "Reading files", fullText: "Reading a.ts" });

    // One call = one text: unmounted tail call matches mounted tail call (no swap once card mounts)
    const mountedTailRes = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1"), activeTail]),
      allMessages: [userMsg("u1"), earlierSettled, activeTail],
      runtimeState: loadedRuntime(1_000),
    });
    expect(mountedTailRes?.text).toBe(activeTailRes?.text);
    expect(mountedTailRes?.fullText).toBe(activeTailRes?.fullText);

    // Settled calls at the tail (outside projected rows) decide status without touching toolResult
    expect(projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1")]),
      allMessages: [userMsg("u1"), earlierSettled, tailSettledCompleted],
      runtimeState: loadedRuntime(1_000),
    })?.kind).toBe("thinking");

    expect(projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1")]),
      allMessages: [userMsg("u1"), earlierSettled, tailSettledNoError],
      runtimeState: loadedRuntime(1_000),
    })?.kind).toBe("thinking");

    expect(projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1")]),
      allMessages: [userMsg("u1"), earlierSettled, tailEndedByFlow, flowClosed],
      runtimeState: loadedRuntime(1_000),
    })?.kind).toBe("thinking");
  });

  it("accepts Unicode basenames, paths, queries, and structured spaces/brackets while still hiding secrets, ids, and bidi/control chars", () => {
    setLocaleRuntime("ru", ruDict);

    const projectBuried = (tool: NormalizedChatMessage) => projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1"), tool, assistantMsg("a1")]),
      runtimeState: loadedRuntime(1_000),
    });

    // Cyrillic query + Cyrillic folder
    expect(projectBuried(toolMsg("u-search", {
      toolKind: "search",
      toolName: "Grep",
      toolInput: { pattern: "абзац", path: "Документы" },
    }))?.text).toBe("Ищу «абзац» в Документы");

    // Cyrillic filename (structured Read AND parsed command line)
    expect(projectBuried(toolMsg("u-read-struct", {
      toolKind: "read",
      toolName: "Read",
      toolInput: { file_path: "C:/repo/Документы/Сценарий.md" },
    }))?.text).toBe("Читаю Сценарий.md");
    expect(projectBuried(toolMsg("u-read-cmd", {
      toolKind: "command",
      toolInput: { command: "cat Документы/Сценарий.md" },
    }))?.text).toBe("Читаю Сценарий.md");

    // Structured filename with spaces and brackets -> allowed
    expect(projectBuried(toolMsg("u-read-spaces", {
      toolKind: "read",
      toolName: "Read",
      toolInput: { file_path: "C:/Users/User/Документы/Отчёт за декабрь (2).docx" },
    }))?.text).toBe("Читаю Отчёт за декабрь (2).docx");

    // Parsed command line with spaces and brackets -> NOT allowed (falls back to verb-only)
    expect(projectBuried(toolMsg("u-cmd-spaces", {
      toolKind: "command",
      toolInput: { command: 'cat "Отчёт за декабрь (2).docx"' },
    }))?.text).toBe("Читаю файлы");

    // Umlauts (both precomposed NFC and decomposed NFD combining mark)
    expect(projectBuried(toolMsg("u-umlaut-nfc", {
      toolKind: "read",
      toolName: "Read",
      toolInput: { file_path: "docs/Übung_über_Öl.md" },
    }))?.text).toBe("Читаю Übung_über_Öl.md");
    expect(projectBuried(toolMsg("u-umlaut-nfd", {
      toolKind: "read",
      toolName: "Read",
      toolInput: { file_path: "docs/U\u0308bung.md" },
    }))?.text).toBe("Читаю U\u0308bung.md");

    // Secrets with Cyrillic around them stay hidden
    const fakeSk = ["sk-", "live123456"].join("");
    const fakeGhp = ["ghp_", "1234567890abcdef"].join("");
    expect(projectBuried(toolMsg("sec-cyril-sk", {
      toolKind: "read",
      toolName: "Read",
      toolInput: { file_path: `Документы/ключ (${fakeSk}).txt` },
    }))?.text).toBe("Читаю файлы");
    expect(projectBuried(toolMsg("sec-cyril-ghp", {
      toolKind: "read",
      toolName: "Read",
      toolInput: { file_path: `Документы/секрет_${fakeGhp}.md` },
    }))?.text).toBe("Читаю файлы");
    expect(projectBuried(toolMsg("sec-cyril-query", {
      toolKind: "search",
      toolName: "Grep",
      toolInput: { pattern: ["ключ token=", "секрет123"].join(""), path: "Документы" },
    }))?.text).toBe("Ищу в Документы");

    // Opaque IDs with Cyrillic around them stay hidden
    expect(projectBuried(toolMsg("id-cyril-uuid", {
      toolKind: "read",
      toolName: "Read",
      toolInput: { file_path: "Документы/Отчёт (550e8400-e29b-41d4-a716-446655440000).pdf" },
    }))?.text).toBe("Читаю файлы");
    expect(projectBuried(toolMsg("id-cyril-task", {
      toolKind: "read",
      toolName: "Read",
      toolInput: { file_path: "Документы/Отчёт task_395f6b.md" },
    }))?.text).toBe("Читаю файлы");

    // Bidi and control characters stay hidden
    expect(projectBuried(toolMsg("bidi-file", {
      toolKind: "read",
      toolName: "Read",
      toolInput: { file_path: "Документы/Отчёт \u202Eexe.docx" },
    }))?.text).toBe("Читаю файлы");
    expect(projectBuried(toolMsg("ctrl-query", {
      toolKind: "search",
      toolName: "Grep",
      toolInput: { pattern: "абзац\u0007", path: "Документы" },
    }))?.text).toBe("Ищу в Документы");
  });

  it("appends +N when multiple foreground calls run simultaneously", () => {
    const readA = toolMsg("r1", { toolKind: "read", toolName: "Read", toolInput: { file_path: "a.ts" } });
    const readB = toolMsg("r2", { toolKind: "read", toolName: "Read", toolInput: { file_path: "b.ts" } });
    const res = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1"), readA, readB, assistantMsg("a1")]),
      runtimeState: loadedRuntime(1_000),
    });
    expect(res?.text).toBe("Reading b.ts +1");
  });
});

describe("chatTurnTailModel: calm timing, elapsed threshold, and SR throttle", () => {
  it("delays naming a running call by 750 ms, holds named text for 700 ms across gaps, and applies urgent changes immediately", () => {
    const readCandidate = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1"), toolMsg("r1", { toolKind: "read", toolName: "Read", toolInput: { file_path: "a.ts" } }), assistantMsg("a1")]),
      runtimeState: loadedRuntime(0),
    })!;
    const thinkingCandidate = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1"), assistantMsg("a1")]),
      runtimeState: loadedRuntime(0),
    })!;
    const retryCandidate = projectChatTurnTail({
      activity: working({ label: "Retrying (attempt 1): limit", genericWork: false }),
      surfaceReady: true,
      rows: asRows([userMsg("u1")]),
      runtimeState: loadedRuntime(0),
    })!;

    // t=1000: call just started -> still shows Thinking until 1000 + 750
    const s1 = stabilizeChatTurnTail(null, readCandidate, 1_000);
    expect(s1.shown?.kind).toBe("thinking");
    expect(s1.nextChangeAt).toBe(1_000 + LIVE_TURN_CALL_DELAY_MS);

    // t=1749: 1 ms shy of delay -> still Thinking
    const s2 = stabilizeChatTurnTail(s1.state, readCandidate, 1_749);
    expect(s2.shown?.kind).toBe("thinking");

    // t=1750: delay reached -> names the call
    const s3 = stabilizeChatTurnTail(s2.state, readCandidate, 1_750);
    expect(s3.shown?.kind).toBe("tool");
    expect(s3.shown?.text).toBe("Reading a.ts");

    // t=5000: call finishes and drops back to Thinking -> holds last named label for 700 ms
    const s4 = stabilizeChatTurnTail(s3.state, thinkingCandidate, 5_000);
    expect(s4.shown?.kind).toBe("tool");
    expect(s4.shown?.text).toBe("Reading a.ts");
    expect(s4.shown?.revealMessageId).toBeNull();
    expect(s4.nextChangeAt).toBe(5_000 + LIVE_TURN_MIN_HOLD_MS);

    // t=5700: gap hold expires -> falls back cleanly to Thinking
    const s5 = stabilizeChatTurnTail(s4.state, thinkingCandidate, 5_700);
    expect(s5.shown?.kind).toBe("thinking");
    expect(s5.shown?.text).toBe("Thinking");

    // Urgent retry switches immediately without waiting 700 ms
    const s6 = stabilizeChatTurnTail(s3.state, retryCandidate, 1_800);
    expect(s6.shown?.kind).toBe("retry");
    expect(s6.shown?.shimmer).toBe(false);
    expect(s6.shown?.tone).toBe("warning");

    // Turn end clears immediately
    const s7 = stabilizeChatTurnTail(s3.state, null, 1_800);
    expect(s7.shown).toBeNull();
    expect(s7.state).toBeNull();
  });

  it("throttles screen-reader announcements to at most once every 10 s on kind changes", () => {
    const thoughtCandidate = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      rows: asRows([userMsg("u1"), thinkingMsg("th1", "Checking tests")]),
      runtimeState: loadedRuntime(0),
    })!;
    const streamingCandidate = projectChatTurnTail({
      activity: working({ phase: "streaming" }),
      surfaceReady: true,
      rows: asRows([userMsg("u1")]),
      runtimeState: loadedRuntime(0),
    })!;

    const s1 = stabilizeChatTurnTail(null, thoughtCandidate, 1_000);
    expect(s1.shown?.srText).toBe("Checking tests");

    // 2 seconds later: visual text swaps after 700 ms hold, but SR text stays throttled until 11_000
    const s2 = stabilizeChatTurnTail(s1.state, streamingCandidate, 3_000);
    expect(s2.shown?.text).toBe("Writing the answer");
    expect(s2.shown?.srText).toBe("Checking tests");
    expect(s2.nextChangeAt).toBe(1_000 + LIVE_TURN_SR_THROTTLE_MS);

    // Intermediate sameState tick before 11_000 keeps scheduling the delayed SR announcement
    const s2b = stabilizeChatTurnTail(s2.state, streamingCandidate, 5_000);
    expect(s2b.shown?.srText).toBe("Checking tests");
    expect(s2b.nextChangeAt).toBe(1_000 + LIVE_TURN_SR_THROTTLE_MS);

    // At 11_000: sameState evaluates the delayed SR announcement cleanly
    const s3 = stabilizeChatTurnTail(s2b.state, streamingCandidate, 11_000);
    expect(s3.shown?.srText).toBe("Writing the answer");
  });

  it("never leaks @@ context markers in English or when a Russian translation is missing", () => {
    const partialRu: LocaleDictionary = { strings: {}, plurals: {} };
    const probeInputs: ChatTurnTailInput[] = [
      { activity: working({ phase: "compacting" }), surfaceReady: true, rows: [], runtimeState: loadedRuntime(0) },
      { activity: working({ label: "Retrying (attempt 1): limit", genericWork: false }), surfaceReady: true, rows: [], runtimeState: loadedRuntime(0) },
      {
        activity: working(),
        surfaceReady: true,
        rows: asRows([userMsg("u1"), toolMsg("r1", { toolKind: "read", toolName: "Read", toolInput: { file_path: "a.ts" } }), assistantMsg("a1")]),
        runtimeState: loadedRuntime(0),
      },
      {
        activity: working(),
        surfaceReady: true,
        rows: asRows([userMsg("u1"), toolMsg("c1", { toolKind: "command", toolInput: { command: "python build.py" } })]),
        runtimeState: loadedRuntime(0),
      },
      {
        activity: working(),
        surfaceReady: true,
        rows: asRows([userMsg("u1"), toolMsg("ag-1", { toolKind: "agent", toolInput: { agent_id: "w1", agent_state: "running" } })]),
        runtimeState: loadedRuntime(0),
      },
      { activity: working({ phase: "streaming" }), surfaceReady: true, rows: [], runtimeState: loadedRuntime(0) },
      { activity: working(), surfaceReady: true, rows: [], runtimeState: loadedRuntime(0) },
      { activity: working({ kind: "idle", active: false, label: "" }), surfaceReady: true, sendingTurnStart: true, rows: [], runtimeState: null },
    ];

    for (const localeSetup of [
      () => setLocaleRuntime(DEFAULT_LOCALE, null),
      () => setLocaleRuntime("ru", partialRu),
    ]) {
      localeSetup();
      for (const input of probeInputs) {
        const res = projectChatTurnTail(input);
        expect(res).not.toBeNull();
        expect(res!.text.includes("@@"), `leaked @@ in text: ${res!.text}`).toBe(false);
        expect(res!.fullText.includes("@@"), `leaked @@ in fullText: ${res!.fullText}`).toBe(false);
      }
    }
  });

  it("resets calm hold immediately when a queued turn starts or the session changes", () => {
    const turn1Tool = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      sessionKey: "tab-1:sess-1",
      rows: asRows([userMsg("u1"), toolMsg("r1", { toolKind: "read", toolName: "Read", toolInput: { file_path: "old.ts" }, toolStartedAtMs: 0 }), assistantMsg("a1")]),
      runtimeState: loadedRuntime(1_000),
    })!;
    const s1 = stabilizeChatTurnTail(null, turn1Tool, 2_000);
    expect(s1.shown?.kind).toBe("tool");
    expect(s1.shown?.text).toBe("Reading old.ts");

    // Queued Turn 2 starts immediately (new active_turn_started_at_ms & new user row) — must NOT hold Turn 1's label for 700 ms
    const turn2Thinking = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      sessionKey: "tab-1:sess-1",
      rows: asRows([userMsg("u1"), assistantMsg("a1"), userMsg("u2", "next task")]),
      runtimeState: loadedRuntime(2_100),
    })!;
    const s2 = stabilizeChatTurnTail(s1.state, turn2Thinking, 2_100);
    expect(s2.shown?.kind).toBe("thinking");
    expect(s2.shown?.text).toBe("Thinking");
    expect(s2.shown?.startedAtMs).toBe(2_100);

    // Switching sessions also clears any prior hold immediately
    const otherSessionThinking = projectChatTurnTail({
      activity: working(),
      surfaceReady: true,
      sessionKey: "tab-2:sess-2",
      rows: asRows([userMsg("u1")]),
      runtimeState: loadedRuntime(1_000),
    })!;
    const s3 = stabilizeChatTurnTail(s1.state, otherSessionThinking, 2_100);
    expect(s3.shown?.kind).toBe("thinking");
    expect(s3.shown?.text).toBe("Thinking");
  });

  it("formats elapsed time only from 3 s and returns null when unknown", () => {
    expect(liveTurnElapsedText(null, 10_000)).toBeNull();
    expect(liveTurnElapsedText(10_000, 12_999)).toBeNull();
    expect(liveTurnElapsedText(10_000, 10_000 + LIVE_TURN_TIME_DELAY_MS)).toBe("3s");
    setLocaleRuntime("ru", ruDict);
    expect(liveTurnElapsedText(10_000, 82_000)).toBe("1 мин 12 с");
  });

  it("strips markdown from thought headlines and parses provider retries", () => {
    expect(plainThoughtHeadline("\n### **Checking** `SCRIPT_ru.md` and [docs](https://example.com)\nSecond line")).toBe(
      "Checking SCRIPT_ru.md and docs",
    );
    expect(parseProviderRetry("Retrying (attempt 2): Free usage exceeded")).toEqual({ attempt: 2, reason: "Free usage exceeded" });
    expect(parseProviderRetry("Retrying (attempt 3)")).toEqual({ attempt: 3 });
    expect(parseProviderRetry("Retrying: Rate limited")).toEqual({ reason: "Rate limited" });
    expect(parseProviderRetry("Retrying")).toEqual({});
    expect(parseProviderRetry("Reading files")).toBeNull();
  });
});

it("uses the transient compaction field after the delivery phase ends and clears immediately", () => {
  const runtime = { ...loadedRuntime(), compaction: { started_at: 1_000, generation: 3 } };
  const input: ChatTurnTailInput = { activity: working({ kind: "idle", active: false }), surfaceReady: true, rows: [], runtimeState: runtime };
  const live = projectChatTurnTail(input);
  expect(live?.kind).toBe("compacting");
  expect(live?.startedAtMs).toBe(1_000);
  const shown = stabilizeChatTurnTail(null, live, 197_000);
  expect(shown.shown?.kind).toBe("compacting");
  const cleared = projectChatTurnTail({ ...input, runtimeState: { ...runtime, compaction: null } });
  expect(stabilizeChatTurnTail(shown.state, cleared, 197_001).shown).toBeNull();
  expect(projectChatTurnTail({ ...input, activity: working({ phase: "compacting" }), runtimeState: { ...runtime, compaction: null } })?.kind).toBe("thinking");
});

describe("chatTurnTailModel: continuous running turn", () => {
  const input = (patch: Partial<ChatTurnTailInput> = {}): ChatTurnTailInput => ({
    activity: working(), surfaceReady: true, sessionKey: "tab:session",
    rows: asRows([userMsg("user")]), runtimeState: loadedRuntime(0), ...patch,
  });
  const named = () => projectChatTurnTail(input({ rows: asRows([userMsg("user"), toolMsg("long", {
    toolKind: "read", toolName: "Read", toolInput: { file_path: "first.ts" }, toolStartedAtMs: 0,
  }), assistantMsg("answer")]) }))!;

  it("keeps the line through an inter-step gap and a stale compaction phase", () => {
    let result = stabilizeChatTurnTail(null, named(), 1_000);
    for (const phase of ["work", "compacting", "work"] as const) {
      result = stabilizeChatTurnTail(result.state, projectChatTurnTail(input({
        activity: working({ phase }), runtimeState: { ...loadedRuntime(0), compaction: null },
      })), 1_100);
      expect(result.shown).not.toBeNull();
      expect(result.shown?.startedAtMs).toBe(0);
    }
    const parallel = { ...named(), callId: "parallel", runningCallIds: ["long", "parallel"], callStartedAtMs: 5_000 };
    const stillRunning = stabilizeChatTurnTail(stabilizeChatTurnTail(null, named(), 1_000).state, parallel, 5_000);
    expect(stillRunning.shown?.text).toBe("Reading first.ts");
    expect(stillRunning.nextChangeAt).toBe(5_000 + LIVE_TURN_CALL_DELAY_MS);
  });

  it("refreshes the name at most every three seconds over ten short calls without Thinking between them", () => {
    let result = stabilizeChatTurnTail(null, named(), 1_000);
    const generic = projectChatTurnTail(input())!;
    let lastChangedAt = 1_000;
    let changes = 0;
    for (let index = 0; index < 10; index++) {
      const start = 2_000 + index * 1_300;
      const call = { ...named(), callId: `short-${index}`, runningCallIds: [`short-${index}`], callStartedAtMs: start, text: `Call ${index}` };
      const refreshAt = lastChangedAt + LIVE_TURN_CALL_REFRESH_MS;
      for (const at of [...new Set([start, ...(refreshAt > start && refreshAt < start + 700 ? [refreshAt - 1, refreshAt] : []), start + 699])]) {
        const oldName = result.shown?.text;
        result = stabilizeChatTurnTail(result.state, call, at);
        expect(result.shown?.kind).toBe("tool");
        if (at >= refreshAt) expect(result.shown?.text).toBe(call.text);
        if (result.shown?.text !== oldName) {
          expect(at - lastChangedAt).toBeGreaterThanOrEqual(LIVE_TURN_CALL_REFRESH_MS);
          expect(result.shown?.text).toBe(call.text);
          lastChangedAt = at;
          changes++;
        } else if (at < refreshAt) expect(result.nextChangeAt).toBeLessThanOrEqual(refreshAt);
      }
      result = stabilizeChatTurnTail(result.state, generic, start + 700);
      expect(result.shown?.kind).toBe("tool");
      expect(result.nextChangeAt).toBeGreaterThan(start + 700);
    }
    expect(changes).toBeGreaterThan(0);
    const fallbackAt = result.state!.fallbackAtMs!;
    result = stabilizeChatTurnTail(result.state, generic, fallbackAt);
    expect(result.shown?.kind).toBe("thinking");
    expect(stabilizeChatTurnTail(result.state, generic, fallbackAt + 1_000).shown).toEqual(result.shown);
  });

  it("does not carry the old clock into a new user row with an unknown start time", () => {
    const previous = stabilizeChatTurnTail(null, named(), 1_000);
    const next = projectChatTurnTail(input({ rows: asRows([userMsg("next-user")]), runtimeState: loadedRuntime(null) }));
    expect(stabilizeChatTurnTail(previous.state, next, 1_100).shown).toMatchObject({ kind: "thinking", startedAtMs: null });
  });

  it("preserves the clock and pending naming delay across a missing start timestamp", () => {
    const call = { ...named(), callStartedAtMs: 1_000 };
    let result = stabilizeChatTurnTail(null, call, 1_000);
    result = stabilizeChatTurnTail(result.state, { ...call, startedAtMs: null }, 1_300);
    expect(result.shown?.startedAtMs).toBe(0);
    expect(result.nextChangeAt).toBe(1_750);
    result = stabilizeChatTurnTail(result.state, call, 1_750);
    expect(result.shown?.text).toBe("Reading first.ts");
    result = stabilizeChatTurnTail(result.state, projectChatTurnTail(input({ runtimeState: loadedRuntime(null) })), 1_800);
    expect(result.shown?.text).toBe("Reading first.ts");
    expect(result.shown?.startedAtMs).toBe(0);
    const nextTurn = projectChatTurnTail(input({ runtimeState: loadedRuntime(1_900) }));
    expect(stabilizeChatTurnTail(result.state, nextTurn, 1_900).shown?.kind).toBe("thinking");
  });

  it.each(["idle", "waiting-on-user", "failed"] as const)("clears immediately on %s, including pending names", (kind) => {
    const previous = stabilizeChatTurnTail(null, named(), 1_000);
    const ended = projectChatTurnTail(input({ activity: working({ kind, active: false }) }));
    expect(stabilizeChatTurnTail(previous.state, ended, 1_001)).toEqual({ state: null, shown: null, nextChangeAt: Infinity });
    if (kind !== "idle") expect(projectChatTurnTail(input({ activity: working({ kind, active: false }),
      runtimeState: { ...loadedRuntime(), compaction: { started_at: 0, generation: 1 } },
    }))).toBeNull();
  });
});

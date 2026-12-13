import assert from "node:assert/strict";
import { test } from "node:test";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import type { ProviderDescriptor } from "../../lib/types";
import { chatLiveOperationFullLabel, chatLiveOperationLabel, composerRunningTool, projectChatTranscriptActivity, projectVisibleChatTools } from "./chatTranscriptActivity";
import { chatLiveTailAriaLabel, chatLiveTailLabel, chatLiveTailPresentation } from "./chatLiveTailLabel";
import { conversationEntries } from "./chatPagingModel";

const chatProvider = { transport: "chat_backend" } as Pick<ProviderDescriptor, "transport" | "agent_runtime">;
const runtimeProvider = { agent_runtime: {} } as Pick<ProviderDescriptor, "transport" | "agent_runtime">;
const ptyRuntimeProvider = { transport: "pty", agent_runtime: {} } as Pick<ProviderDescriptor, "transport" | "agent_runtime">;
const ptyProvider = { transport: "pty" } as Pick<ProviderDescriptor, "transport" | "agent_runtime">;
const tool = (id: string, toolStatus: NonNullable<NormalizedChatMessage["toolStatus"]>): NormalizedChatMessage => ({
  id,
  type: "tool_call",
  content: "",
  toolKind: "command",
  toolSummary: "gh run view 39149606573",
  toolStatus,
});

test("the composer names no running tool once its runtime is down", () => {
  const rows = [tool("done", "completed"), tool("cut-off", "running")];
  assert.equal(composerRunningTool(rows, "degraded"), undefined);
  assert.equal(composerRunningTool(rows, "unloaded"), undefined);
  assert.equal(composerRunningTool(rows, "loaded")?.id, "cut-off");
  assert.equal(composerRunningTool(rows, null)?.id, "cut-off");
  assert.equal(composerRunningTool([tool("done", "interrupted")], "loaded"), undefined);
  // A restart can leave an older call "running"; the composer names the newest one.
  assert.equal(composerRunningTool([tool("orphan", "running"), tool("timer", "running")], "loaded")?.id, "timer");
});

test("echoes a running call at the tail once the agent wrote a reply below it", () => {
  const timer = { ...tool("timer", "running"), toolInput: { toolSummary: "Check ubunta after reboot" } };
  const reply = { id: "reply", type: "assistant" as const, content: "Checking in 4 minutes." };
  const buried = projectChatTranscriptActivity([{ msg: timer }, { msg: tool("done", "completed") }, { msg: reply }], "working", chatProvider, undefined, false);
  assert.equal(buried.liveToolId, "timer");
  assert.equal(buried.buriedTool, timer);
  const atTail = projectChatTranscriptActivity([{ msg: reply }, { msg: timer }], "working", chatProvider, undefined, false);
  assert.equal(atTail.buriedTool, undefined);
});

test("enables transcript activity from chat transport capabilities and leaves PTY providers alone", () => {
  assert.equal(projectChatTranscriptActivity([], "working", chatProvider, undefined, false).supported, true);
  assert.equal(projectChatTranscriptActivity([], "working", runtimeProvider, undefined, false).supported, true);
  assert.equal(projectChatTranscriptActivity([], "working", ptyProvider, { kind: "pty" }, false).supported, false);
  assert.equal(projectChatTranscriptActivity([], "working", ptyRuntimeProvider, { kind: "pty" }, true).supported, false);
  assert.equal(projectChatTranscriptActivity([], "working", undefined, { kind: "chat_backend", plugin_id: "fixture", session_id: "thread" }, false).supported, true);
  assert.equal(projectChatTranscriptActivity([], "working", undefined, undefined, true).supported, true);
});

test("marks the latest running tool in place and nothing when no tool row is live", () => {
  const projection = projectChatTranscriptActivity([
    { msg: tool("completed", "completed") },
    { msg: tool("first-running", "running") },
    { msg: tool("latest-running", "running") },
  ], "working", chatProvider, undefined, false);
  assert.deepEqual(projection, { supported: true, liveToolId: "latest-running" });

  assert.deepEqual(projectChatTranscriptActivity([], "working", chatProvider, undefined, false), { supported: true, liveToolId: null });
  assert.deepEqual(projectChatTranscriptActivity([{ msg: tool("stale", "running") }], "idle", chatProvider, undefined, false), {
    supported: true,
    liveToolId: null,
  });
});

test("restored operation labels are deterministic", () => {
  assert.equal(chatLiveOperationLabel(tool("operation", "running")), "gh run view 39149606573");
});

test("full transcript labels retain multiline commands and complete targets", () => {
  const command = "domios plugin browser goto http://127.0.0.1:14997/;\ndomios plugin browser screenshot evidence/chat-running-dark.png";
  assert.equal(chatLiveOperationFullLabel({ ...tool("cmd", "running"), toolInput: { cmd: command } }), command);
  assert.equal(chatLiveOperationFullLabel({ ...tool("read", "running"), toolKind: "read", toolInput: { file_path: "/workspace/components/Terminal/a-very-long-file-name.tsx" } }), "/workspace/components/Terminal/a-very-long-file-name.tsx");
  assert.deepEqual(projectChatTranscriptActivity([{ msg: tool("done", "completed") }], "working", runtimeProvider, undefined, false), { supported: true, liveToolId: null });
});

test("projects short calls as completed rows and keeps a visible command in its slot through settlement", () => {
  const earlier = tool("previous", "completed");
  const running = tool("call", "running");
  const completed = { ...tool("call", "completed"), toolDurationMs: 188, toolResult: "done" };
  const start = projectVisibleChatTools([earlier, running], new Map(), 1000);
  assert.deepEqual(start.rows, [earlier]);
  assert.equal(start.nextChangeAt, 1750);

  const fast = projectVisibleChatTools([earlier, completed], start.running, 1749);
  assert.deepEqual(fast.rows, [earlier, completed]);
  assert.equal(fast.nextChangeAt, Infinity);

  const delta = { ...running, toolResult: "line 1\nline 2" };
  const visible = projectVisibleChatTools([earlier, delta], start.running, 1750);
  assert.deepEqual(visible.rows.map(row => row.id), ["previous", "call"]);
  assert.equal(visible.rows[1].toolResult, delta.toolResult);
  assert.equal(visible.rows[1].toolStartedAtMs, 1000);
  const hold = projectVisibleChatTools([earlier, completed], visible.running, 1760);
  assert.equal(hold.rows[1], visible.rows[1]);
  assert.equal(hold.nextChangeAt, 2150);
  assert.deepEqual(projectVisibleChatTools([earlier, completed], hold.running, 2150).rows, [earlier, completed]);
});

test("a running edit keeps its group slot while details arrive and when it completes", () => {
  const edit = { ...tool("edit", "completed"), toolKind: "edit" as const, toolFlowId: "turn",
    fileDiffs: [{ path: "first.ts", additions: 0, deletions: 0, hunks: [] }], toolSummary: "first.ts" };
  const running = { ...edit, id: "second", toolStatus: "running" as const,
    fileDiffs: undefined, toolSummary: "second.ts", toolLocations: [{ path: "second.ts" }] };
  const pending = projectVisibleChatTools([edit, running], new Map(), 0);
  const visible = projectVisibleChatTools([edit, running], pending.running, 750);
  const before = conversationEntries(pending.rows, undefined, undefined, true);
  const during = conversationEntries(visible.rows, undefined, undefined, true);
  const done = { ...running, toolStatus: "completed" as const,
    fileDiffs: [{ path: "second.ts", additions: 0, deletions: 0, hunks: [] }] };
  const after = conversationEntries(projectVisibleChatTools([edit, done], visible.running, 1150).rows, undefined, undefined, true);
  for (const [rows, expected] of [[before, ["edit"]], [during, ["edit", "second"]], [after, ["edit", "second"]]] as const) {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].msg.id, "edit");
    assert.equal(rows[0].item.kind, "tool");
    if (rows[0].item.kind === "tool") {
      assert.equal(rows[0].item.event.id, "edit:edits");
      assert.deepEqual(rows[0].item.event.editRun?.map(member => member.id), expected);
    }
  }
  assert.equal(projectChatTranscriptActivity(during, "working", runtimeProvider, undefined, false).label, "Editing second.ts");
});

test("live tail labels prefer structured command actions and projected read/search metadata", () => {
  const pwsh = '"C:\\\\Users\\\\User\\\\AppData\\\\Local\\\\Microsoft\\\\WindowsApps\\\\pwsh.exe"';
  const readCmd = `${pwsh} -Command 'Get-Content src/scene.py'`;
  const projectedRead: NormalizedChatMessage = {
    id: "read-action",
    type: "tool_call",
    content: "",
    toolKind: "read",
    toolTitle: "Read scene.py",
    toolSummary: "src/scene.py",
    toolDetail: "src/scene.py",
    toolInput: {
      command: readCmd,
      commandActions: [{ type: "read", name: "scene.py", path: "src/scene.py", command: "Get-Content src/scene.py" }],
    },
    toolStatus: "running",
  };
  assert.deepEqual(chatLiveTailPresentation(projectedRead), { label: "Reading scene.py" });
  assert.equal(chatLiveTailAriaLabel(chatLiveTailLabel(projectedRead)), "Still reading scene.py");

  const multiRead: NormalizedChatMessage = {
    ...projectedRead,
    id: "multi-read",
    toolInput: {
      command: readCmd,
      commandActions: [
        { type: "read", name: "scene.py", path: "src/scene.py" },
        { type: "read", name: "camera.py", path: "src/camera.py" },
      ],
    },
  };
  assert.equal(chatLiveTailLabel(multiRead), "Reading scene.py +1");

  const projectedSearch: NormalizedChatMessage = {
    id: "search-action",
    type: "tool_call",
    content: "",
    toolKind: "search",
    toolTitle: "Search camera_path",
    toolSummary: "camera_path",
    toolDetail: `${pwsh} -Command 'rg -n camera_path src'`,
    toolInput: {
      command: `${pwsh} -Command 'rg -n camera_path src'`,
      commandActions: [{ type: "search", query: "camera_path", path: "src", command: "rg -n camera_path src" }],
    },
    toolStatus: "running",
  };
  assert.deepEqual(chatLiveTailPresentation(projectedSearch), { label: "Searching for camera_path in src" });
  assert.equal(chatLiveTailAriaLabel(chatLiveTailLabel(projectedSearch)), "Still searching for camera_path in src");

  const listAction: NormalizedChatMessage = {
    id: "list-action",
    type: "tool_call",
    content: "",
    toolKind: "search",
    toolDetail: `${pwsh} -Command 'Get-ChildItem src/components'`,
    toolInput: {
      command: `${pwsh} -Command 'Get-ChildItem src/components'`,
      commandActions: [{ type: "listFiles", path: "src/components" }],
    },
    toolStatus: "running",
  };
  assert.equal(chatLiveTailLabel(listAction), "Listing src/components");

  const projectedWithoutActions: NormalizedChatMessage = {
    id: "projected-only",
    type: "tool_call",
    content: "",
    toolKind: "read",
    toolTitle: "Read scene.py",
    toolInput: { command: readCmd },
    toolStatus: "running",
  };
  assert.equal(chatLiveTailLabel(projectedWithoutActions), "Reading scene.py");
});

test("live tail labels strip shell launchers and setup prefixes while falling back safely", () => {
  const pwsh = '"C:\\\\Users\\\\User\\\\AppData\\\\Local\\\\Microsoft\\\\WindowsApps\\\\pwsh.exe"';
  const cmdMessage = (command: string, extra: Partial<NormalizedChatMessage> = {}): NormalizedChatMessage => ({
    id: "cmd",
    type: "tool_call",
    content: "",
    toolKind: "command",
    toolDetail: command,
    toolInput: { command },
    toolStatus: "running",
    ...extra,
  });

  const wrappedScript = `${pwsh} -Command 'Set-Location C:/Developer/blender-agent-layer;$pad='"'C:/Users/User/.domios/pad'"'; python scripts/render_valley.py --samples 64'`;
  assert.equal(chatLiveTailLabel(cmdMessage(wrappedScript)), "Running render_valley.py");

  const wrappedDomios = `${pwsh} -Command 'Set-Location C:/Developer/blender-agent-layer;$pad='"'C:/Users/User/.domios/pad'"'; Set-Content -LiteralPath "$pad/report.md" -Value "ok"; domios agent report --status partial --from-pad report.md'`;
  assert.equal(chatLiveTailLabel(cmdMessage(wrappedDomios)), "domios agent report +1");

  const pipedSearch = "bash -lc 'cd /workspace && rg -n camera_path src | head -n 20'";
  assert.equal(chatLiveTailLabel(cmdMessage(pipedSearch)), "Searching for camera_path in src");

  assert.equal(chatLiveTailLabel(cmdMessage(`${pwsh} -Command "Set-Location 'C:\\repo'; npx tsc --noEmit"`)), "Checking types");
  assert.equal(chatLiveTailLabel(cmdMessage("bash -lc 'cd /repo && pnpm vitest run src/components/Terminal/ChatWindowRow.live.test.tsx'")), "Running ChatWindowRow.live.test.tsx");
  assert.equal(chatLiveTailLabel(cmdMessage('cmd /c "cd /d C:\\repo & git status --short"')), "git status");
  assert.equal(chatLiveTailLabel(cmdMessage(`${pwsh} -Command 'Get-Content -Raw src/scene.py'`)), "Reading scene.py");
  assert.equal(chatLiveTailLabel(cmdMessage("blender --background valley.blend --python scripts/render_preview.py")), "Running render_preview.py");

  const compound = `${pwsh} -Command 'Set-Location C:/repo; if (Test-Path $pad) { python scripts/a.py }'`;
  assert.equal(chatLiveTailLabel(cmdMessage(compound, { toolSummary: "if (Test-Path $pad) { python scripts/a.py }" })), "Running command");

  const truncated = `${pwsh} -Command 'Set-Location C:/Developer/blender-agent-layer;$pad='"'C:/User`;
  assert.equal(chatLiveTailLabel(cmdMessage(truncated)), "Running command");

  const setupOnly = `${pwsh} -Command 'Set-Location C:/repo; $pad="C:/Users/User/pad"'`;
  assert.equal(chatLiveTailLabel(cmdMessage(setupOnly)), "Running command");

  const oversized = `${pwsh} -Command '${"x".repeat(20_000)}'`;
  assert.equal(chatLiveTailLabel(cmdMessage(oversized)), "Running command");
});

test("live tail labels never expand variables, leak credentials or IDs, or alter non-command calls", () => {
  const pwsh = '"C:\\\\Users\\\\User\\\\AppData\\\\Local\\\\Microsoft\\\\WindowsApps\\\\pwsh.exe"';
  const secretCommand = `${pwsh} -Command '$token="ghp_1234567890abcdef1234567890"; $env:OPENAI_API_KEY="sk-secret123456"; curl -H "Authorization: Bearer $token" https://user:secretpass@api.example.com/v1/jobs?api_key=xyz'`;
  const secretLabel = chatLiveTailLabel({
    id: "secret",
    type: "tool_call",
    content: "",
    toolKind: "command",
    toolDetail: secretCommand,
    toolInput: { command: secretCommand },
    toolStatus: "running",
  });
  assert.equal(secretLabel, "Running curl");
  assert.equal(/ghp_|sk-|secret|token|bearer|WindowsApps|pwsh/i.test(secretLabel), false);

  assert.equal(chatLiveTailLabel({
    id: "var-read",
    type: "tool_call",
    content: "",
    toolKind: "command",
    toolInput: { command: 'Get-Content -LiteralPath "$pad/secret.txt"' },
    toolStatus: "running",
  }), "Reading files");

  assert.equal(chatLiveTailLabel({
    id: "id-strip",
    type: "tool_call",
    content: "",
    toolKind: "command",
    toolInput: { command: "domios plan task show task_395f6b" },
    toolStatus: "running",
  }), "domios plan task show");

  assert.equal(chatLiveTailLabel({
    id: "gh-id",
    type: "tool_call",
    content: "",
    toolKind: "command",
    toolInput: { command: "gh run view 39149606573 --repo rollacode/codeterm" },
    toolStatus: "running",
  }), "Running gh");

  assert.deepEqual(chatLiveTailPresentation({
    id: "dedupe-summary",
    type: "tool_call",
    content: "",
    toolKind: "command",
    toolDescription: "Render valley preview",
    toolInput: { command: `${pwsh} -Command 'python scripts/render.py'`, toolSummary: "Render valley preview" },
    toolStatus: "running",
  }), { label: "Render valley preview" });

  const nonCommand: NormalizedChatMessage = {
    id: "timer",
    type: "tool_call",
    content: "",
    toolKind: "generic",
    toolTitle: "Run schedule",
    toolInput: { DurationSeconds: 240, toolSummary: "Check ubunta after reboot" },
    toolStatus: "running",
  };
  assert.deepEqual(chatLiveTailPresentation(nonCommand), { label: "Run schedule", summary: "Check ubunta after reboot" });
  assert.equal(chatLiveTailAriaLabel("Run schedule"), "Still running Run schedule");
});

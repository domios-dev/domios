import assert from "node:assert/strict";
import { test } from "node:test";
import { authoredCause, describeError, describeRuntimeConnectionError, isPendingRuntimeDeadline, isRestartConversationMissing, reportedErrorReason, type ErrorAction } from "./describeError";
import { reorderFailureToast } from "../store/multiplexer/reorderFailure";
import { fullRestartError } from "../components/Terminal/useRestartTab";
import { restartRecovery } from "../components/Terminal/recovery/restartRecovery";
import { getLocale, getLocaleDictionary, setLocaleRuntime } from "../i18n";
import ru from "../i18n/locales/ru.json";

test("untyped reported reasons omit transport prefixes without guessing a refusal code", () => {
  for (const prefix of ["HTTP 400: ", "HTTP 400 Bad Request: ", "/api/mesh/relay-to → HTTP 400: ", "Error: /api/tabs/tab/agent/restart -> HTTP 400: "]) {
    const error = new Error(`${prefix}opaque peer reason`);
    assert.equal(reportedErrorReason(error), "opaque peer reason");
    assert.equal(isRestartConversationMissing(error), false);
  }
  assert.equal(reportedErrorReason(new Error("HTTP 400")), null);
  assert.equal(reportedErrorReason({body:JSON.stringify({error:"HTTP 409: opaque peer reason"})}), "opaque peer reason");
});

test("restart without a conversation chooses human text by code, including transported and native command errors", () => {
  const diagnostic = "Runtime thread identity missing; an explicit --fresh action is required";
  const code = "restart_conversation_missing";
  const inputs = [
    { code, message: "opaque diagnostic" },
    { status: 400, body: JSON.stringify({ code, error: diagnostic }) },
    new Error(`HTTP 400: ${JSON.stringify({ error: { code, message: diagnostic } })}`),
    JSON.stringify({ code, message: diagnostic }),
  ];
  const previous = getLocale(), dictionary = getLocaleDictionary();
  try {
    for (const locale of ["en", "ru"] as const) {
      setLocaleRuntime(locale, locale === "ru" ? ru : null);
      const title = locale === "ru" ? "Пока нет разговора, который можно перезапустить." : "There is no conversation to restart yet.";
      const cause = locale === "ru" ? "Войдите или начните новый сеанс." : "Sign in, or start a new session.";
      for (const input of inputs) {
        assert.equal(isRestartConversationMissing(input), true);
        const view = describeError(input, { operation: "restarting this tab" });
        assert.equal(view.title, title);
        assert.equal(view.cause, cause);
        assert.deepEqual(view.actions, ["sign-in", "start-new-conversation"]);
        assert.deepEqual(describeRuntimeConnectionError(input), view);
        const safe = fullRestartError(input);
        const recovery = restartRecovery("Restart", { title: "ready", details: JSON.stringify({ code, error: diagnostic }) },
          { error: safe, restarting: false, retryInSeconds: null, restart: async () => false },
          { actionError: null, startingNewSession: false, onStartNewSession: async () => {} });
        assert.equal(recovery.title, title);
        assert.equal(recovery.detail, cause);
        assert.equal(recovery.primary, undefined);
        assert.equal(recovery.secondary?.label, locale === "ru" ? "Начать новый сеанс" : "Start new session");
        assert.doesNotMatch([view.title, view.cause, view.raw, safe, recovery.details].join("\n"), /--fresh|Runtime thread identity|\/api\/|HTTP 400/);
      }
      assert.equal(isRestartConversationMissing(diagnostic), false);
      assert.notEqual(describeError(diagnostic).title, title);
    }
  } finally { setLocaleRuntime(previous, dictionary); }
});

test("reorder failures retain their reason through transport and notification serialization", () => {
  const reason = "opaque-reorder-reason-27";
  const body = JSON.stringify({ ok: false, error: { code: "reorder_failed", message: reason } });
  for (const error of [{ body, status: 400 }, new Error(`HTTP 400: ${body}`), new Error(reason), reason]) {
    const notice = reorderFailureToast("workspace", error);
    assert.equal(notice.workspaceId, "workspace");
    const description = describeError(notice.detail);
    assert.equal(description.cause, reason);
    assert.deepEqual(description.actions, ["retry"]);
    assert.equal(description.pending, undefined);
  }
});

const fixtures: { input: unknown; title: string; actions: ErrorAction[] }[] = [
  {input:"ConversationMissing: opaque diagnostic",title:"The agent no longer has this conversation, so it can't continue.",actions:["start-new-conversation"]},
  {input:"Session store unavailable (XDG_DATA_HOME): expected '/tmp/store-a/opencode', current environment points to '/tmp/store-b/opencode' (recorded store directory is missing)",title:"The recorded session store is unavailable",actions:["retry"]},
  {input:{code:"session_store_unavailable",raw:"opaque"},title:"The recorded session store is unavailable",actions:["retry"]},
  {input:"/api/tabs/opaque/chat-raw/start → HTTP 409: ConversationMissing: opaque diagnostic",title:"The agent no longer has this conversation, so it can't continue.",actions:["start-new-conversation"]},
  {input:{kind:"conversationMissing",detail:"opaque diagnostic"},title:"The agent no longer has this conversation, so it can't continue.",actions:["start-new-conversation"]},
  { input: { code: "constructor", raw: "opaque" }, title: "Could not open this file.", actions: ["retry"] },
  { input: { code: "memory_run_incomplete", raw: "opaque" }, title: "The memory run needs attention", actions: ["retry"] },
  { input: { code: "frontend_version_mismatch", raw: "opaque" }, title: "The interface needs an update", actions: ["retry"] },
  { input: { code: "frontend_crash", raw: "opaque" }, title: "The interface could not render", actions: [] },
  { input: { code: "chat_crash", raw: "opaque" }, title: "This chat could not be shown", actions: [] },
  { input: { code: "plugin_load_failed", raw: "opaque" }, title: "The plugin could not load", actions: ["retry"] },
  { input: { code: "plugin_reload_failed", raw: "opaque" }, title: "The plugin could not reload", actions: ["retry"] },
  { input: { code: "plugin_removed", raw: "opaque" }, title: "This chat's plugin was removed", actions: [] },
  { input: { code: "mesh_partial_failure", raw: "opaque" }, title: "Some mesh resources could not be refreshed", actions: ["retry"] },
  { input: { code: "terminal_input_failed", raw: "" }, title: "Terminal input failed", actions: ["retry"] },
  { input: { code: "automation_unavailable", raw: "" }, title: "Automations could not be loaded", actions: ["retry"] },
  { input: { code: "blueprint_unavailable", raw: "" }, title: "The Blueprint is unavailable", actions: ["retry"] },

  { input: { code: "close_failed", raw: "opaque" }, title: "The workspace or Team could not close", actions: ["retry"] },
  { input: { code: "close_inventory_unavailable", raw: "opaque" }, title: "The close status could not be checked", actions: ["retry"] },
  { input: { code: "workspace_cwd_missing", message: "opaque" }, title: "The tab's folder no longer exists", actions: ["choose-folder"] },
  { input: "Failed to spawn powershell: CreateProcessW failed: Неверно задано имя папки. (os error 267)", title: "The tab's folder no longer exists", actions: ["choose-folder"] },
  { input: "spawn shell: ENOTDIR", title: "The tab's folder no longer exists", actions: ["choose-folder"] },
  { input: "spawn shell: cwd /gone does not exist", title: "The tab's folder no longer exists", actions: ["choose-folder"] },
  { input: { code: "attachment_too_large", raw: "opaque" }, title: "The attachment is too large", actions: ["choose-smaller-file"] },
  { input: { status: 413, message: "opaque" }, title: "The attachment is too large", actions: ["choose-smaller-file"] },
  { input: { code: "provider_auth_lost", raw: "opaque" }, title: "Sign in to continue", actions: ["sign-in"] },
  { input: { code: "provider_access_lost", raw: "opaque" }, title: "Access was denied", actions: ["check-access", "retry"] },
  { input: { kind: "runtime_deadline", raw: "opaque" }, title: "The agent is taking longer than usual", actions: [] },
  { input: "Deadline: opaque", title: "The agent is taking longer than usual", actions: [] },
  { input: "Runtime did not respond in time: opaque", title: "The agent is taking longer than usual", actions: [] },
  { input: "opaque: Interrupt completion deadline exceeded; runtime recovery required", title: "The agent stopped responding", actions: ["retry"] },
  { input: "Stale or mismatched first-run consent binding rejected; restart setup to confirm", title: "The setup changed while it was open", actions: ["retry"] },
  { input: "spawn shell: os error 5", title: "Access was denied", actions: ["check-access", "retry"] },
  { input: "spawn shell: EACCES", title: "Access was denied", actions: ["check-access", "retry"] },
  { input: "spawn shell: os error 2", title: "The program could not be found", actions: ["check-executable", "retry"] },
  { input: "spawn shell: ENOENT", title: "The program could not be found", actions: ["check-executable", "retry"] },
  { input: { code: "spawn_failed", raw: "opaque" }, title: "The tab could not start", actions: ["retry"] },
  { input: { code: "provider_auth_lost", raw: "spawn shell: os error 267" }, title: "Sign in to continue", actions: ["sign-in"] },
  { input: { body: 'HTTP 422: {"error":{"code":"workspace_cwd_missing","message":"opaque"}}' }, title: "The tab's folder no longer exists", actions: ["choose-folder"] },
  { input: new Error("opaque unknown"), title: "Could not open this file.", actions: ["retry"] },
  { input: "attachment ENOENT", title: "Could not open this file.", actions: ["retry"] },
];

test("workspace close failure keeps the reason and technical evidence through a notice", () => {
  const raw = 'workspace Team cleanup failed: opaque-team: {"type":"close_scope_busy","message":"A close is already in progress for this scope"}';
  for (const input of [raw, JSON.stringify({ code: "workspace_close_failed", raw })]) {
    const description = describeError(input);
    assert.equal(description.title, "Could not close this workspace.");
    assert.equal(description.cause, "Another close is still in progress. Wait for it to finish, then try again.");
    assert.ok(description.raw.includes("opaque-team"));
    assert.ok(description.raw.includes("close_scope_busy"));
  }
});

for (const [index, fixture] of fixtures.entries()) {
  test(`classifies error fixture ${index + 1}`, () => {
    const view = describeError(fixture.input, { operation: "opening this file" });
    assert.equal(view.title, fixture.title);
    assert.deepEqual(view.actions, fixture.actions);
    // Starting a new conversation is the whole guidance, so its button is not repeated as a cause.
    if (fixture.actions.includes("start-new-conversation")) assert.equal(view.cause, "");
    else assert.ok(view.cause);
  });
}

test("keeps the raw input and folder context available without interpreting them as markup", () => {
  const raw = "CreateProcessW: <opaque> os error 267";
  const cwd = "C:\\deleted\\project";
  const view = describeError(raw, { cwd });
  assert.equal(view.raw, raw);
  assert.ok(view.cause.includes(cwd));
});

test("an explicit typed code takes precedence over JSON-looking raw diagnostics", () => {
  const input = { code: "provider_auth_lost", raw: '{"error":{"code":"workspace_cwd_missing"}}' };
  assert.deepEqual(describeError(input).actions, ["sign-in"]);
  assert.equal(describeError(input).raw, input.raw);
});

test("model switch incidents remain failures when their details mention a deadline", () => {
  for (const input of ["mid-turn model switch incident at effort:UnknownPrompt: an unrecognized confirmation is waiting; deadline expired", {kind:"during_turn_switch_incident",raw:"an unrecognized confirmation is waiting; deadline expired"}]) {
    const view = describeError(input);
    assert.equal(view.title, "An unrecognized confirmation is waiting");
    assert.equal(view.pending, undefined);
    assert.equal(isPendingRuntimeDeadline(input), false);
  }
});


test("provider switch failures name auth deadlines and bound transport details", () => {
  for (const input of ["provider_switch_auth_timeout: opaque", { code: "provider_switch_auth_timeout", message: "opaque" }, new Error("provider_switch_auth_timeout: opaque")]) {
    const view = describeError(input, { operation: "switching providers" });
    assert.match(view.title, /authentication check timed out/);
    assert.deepEqual(view.actions, ["retry"]);
    assert.equal(view.pending, undefined);
  }
  const unavailable = describeError("provider_switch_unavailable: Provider not installed: opaque shell", { operation: "switching providers" });
  assert.equal(unavailable.title, "The target provider is unavailable");
  const unconfirmed = describeError(
    "provider_switch_handoff_failed: target session s1; input will not be replayed: submit_unconfirmed: opaque",
    { operation: "switching providers" },
  );
  assert.match(unconfirmed.title, /Switched harness.*confirmation timed out/);
  assert.deepEqual(unconfirmed.actions, []);
  const handoffFailed = describeError(
    "provider_switch_handoff_failed: target session s1; input will not be replayed: pty closed",
    { operation: "switching providers" },
  );
  assert.match(handoffFailed.title, /Switched harness.*not delivered/);
  assert.deepEqual(handoffFailed.actions, []);
  const failed = describeError("shell spawn failure " + "opaque".repeat(1000), { operation: "switching providers" });
  assert.equal(failed.title, "The provider could not be switched");
  assert.ok(failed.raw.length <= 2048);
});

test("provider switch refusals distinguish cooldown, lifecycle contention and changed binding", () => {
  const context = { operation: "switching providers" } as const;
  for (const raw of ["provider_switch_rate_limited: 19", "Error: provider_switch_in_progress: RateLimited { retry_after_secs: 19 }"]) {
    const view = describeError(raw, context);
    assert.equal(view.retryAfterSeconds, 19);
    assert.equal(view.title, "The tab just restarted");
    assert.match(view.cause, /19 s/);
    assert.ok(!view.raw.startsWith("Error:"));
  }
  assert.equal(describeError("provider_switch_in_progress: occupied", context).retryAfterSeconds, undefined);
  for (const raw of ["Runtime transcript binding is not current", "provider_switch_superseded: opaque"]) {
    const view = describeError(raw, context);
    assert.equal(view.title, "The conversation changed before the switch");
    assert.ok(!view.title.includes(raw));
    assert.equal(view.raw, raw);
  }
});

test("provider switch binding refusals preserve the reason without suggesting a stale-dialog retry", () => {
  for (const reason of ["current task attempt cannot be carried", "current task attempt is ambiguous or unverified", "source task owner changed"]) {
    const raw = `provider_switch_binding_refused: ${reason}`;
    for (const input of [raw, new Error(raw), { code: "provider_switch_binding_refused", message: raw }]) {
      const view = describeError(input, { operation: "switching providers" });
      assert.equal(view.title, "The task binding could not be carried");
      assert.deepEqual(view.actions, []);
      assert.equal(view.raw, raw);
    }
  }
  const missing = describeError("provider_switch_binding_missing: opaque", { operation: "switching providers" });
  assert.equal(missing.title, "The conversation binding is unavailable");
  assert.deepEqual(missing.actions, []);
});

test("provider switch history verification and unavailability distinguish futile vs retryable codes", () => {
  for (const code of ["provider_switch_history_unverified", "provider_switch_resume_unverified"]) {
    const raw = `${code}: opaque detail`;
    for (const input of [raw, new Error(raw), { code, message: raw }]) {
      const named = describeError(input, { operation: "switching providers", providerName: "Claude" });
      assert.equal(named.title, "This chat can't go back to Claude");
      assert.equal(named.cause, "Part of its history can't be confirmed. The chat stays as it is. To use Claude, open a new tab.");
      assert.deepEqual(named.actions, []);
      assert.equal(named.raw, raw);

      const unnamed = describeError(input, { operation: "switching providers" });
      assert.equal(unnamed.title, "This chat can't go back");
      assert.equal(unnamed.cause, "Part of its history can't be confirmed. The chat stays as it is. Open a new tab to use that provider.");
      assert.deepEqual(unnamed.actions, []);
    }
  }
  const unavailable = describeError(
    "provider_switch_history_unavailable: source transcript mirror was not flushed",
    { operation: "switching providers", providerName: "Claude" },
  );
  assert.equal(unavailable.title, "This chat can't go back to Claude");
  assert.equal(unavailable.cause, "Part of its history can't be confirmed. The chat stays as it is. To use Claude, open a new tab.");
  assert.deepEqual(unavailable.actions, ["retry"]);

  for (const code of ["provider_switch_history_unverified", "provider_switch_history_unavailable"]) {
    const stopped = describeError(
      `${code}: opaque detail [source_stopped]`,
      { operation: "switching providers", providerName: "Claude" },
    );
    assert.equal(stopped.title, "This chat can't go back to Claude");
    assert.equal(
      stopped.cause,
      "Part of its history can't be confirmed. The previous agent stopped — start it again in this tab, or open a new tab to use Claude.",
    );
    assert.deepEqual(stopped.actions, []);
  }
  const closing = describeError(
    "provider_switch_source_stopping: the previous agent is still closing (Runtime request timed out)",
    { operation: "switching providers", providerName: "Claude" },
  );
  assert.equal(closing.title, "The previous agent is still closing");
  assert.equal(closing.cause, "Wait a moment and try again once it finishes closing.");
  assert.deepEqual(closing.actions, ["retry"]);
});

test("authored causes keep optional backend raw details and chat-backend refusals classify clearly", () => {
  const plain = describeError(authoredCause("Friendly message only."));
  assert.equal(plain.title, "Friendly message only.");
  assert.equal(plain.cause, "");
  assert.equal(plain.raw, "");

  const withRaw = describeError(authoredCause("Image could not be sent.", "HTTP 409: Image was not sent: missing file"));
  assert.equal(withRaw.title, "Image could not be sent.");
  assert.equal(withRaw.cause, "");
  assert.equal(withRaw.raw, "HTTP 409: Image was not sent: missing file");

  const plainTextOnly = describeError(
    '/api/tabs/t1/chat-send → HTTP 409: {"ok":false,"error":{"code":"tab_busy_refused","message":"chat_backend_inbound_plain_text_required_before_admission"}}',
  );
  assert.equal(plainTextOnly.title, "This harness accepts plain text only");
  assert.ok(plainTextOnly.raw.includes("chat_backend_inbound_plain_text_required_before_admission"));

  const removed = describeError({ code: "chat_backend_plugin_removed", message: "Plugin removed." });
  assert.equal(removed.title, "This chat's plugin was removed");
});

test("classifies stalled interactive-prompt startups by structured kind, state, and recovery capability", () => {
  const question = "opaque-provider-question-42";
  const withQuestion = describeError({
    kind: "agent_startup_failed",
    tab_state: "alive_awaiting_inspection",
    failure_reason: "opaque-failure-reason-1",
    prompt_question: question,
  });
  assert.equal(withQuestion.title, "Waiting for an answer in the terminal");
  assert.equal(withQuestion.cause, question);
  assert.deepEqual(withQuestion.actions, ["open-terminal", "retry"]);
  assert.equal(withQuestion.pending, undefined);

  const aliveNoPrompt = describeError(JSON.stringify({
    kind: "agent_startup_failed",
    tab_state: "alive_awaiting_inspection",
    recovery: { capability: "interactive_child_pty" },
  }));
  assert.equal(aliveNoPrompt.title, "Waiting for an answer in the terminal");
  assert.equal(aliveNoPrompt.cause, "The agent did not finish starting; its terminal may be asking a question. Open the terminal to answer it.");
  assert.deepEqual(aliveNoPrompt.actions, ["open-terminal", "retry"]);

  const capabilityOnly = describeError({
    kind: "worker_ack_startup_failed",
    recovery: { capability: "interactive_child_pty" },
  });
  assert.equal(capabilityOnly.title, "Waiting for an answer in the terminal");
  assert.equal(capabilityOnly.cause, "The agent did not finish starting; its terminal may be asking a question. Open the terminal to answer it.");
  assert.deepEqual(capabilityOnly.actions, ["open-terminal", "retry"]);

  const bareAlive = describeError({ tab_state: "alive_awaiting_inspection" });
  assert.equal(bareAlive.title, "Waiting for an answer in the terminal");
  assert.equal(bareAlive.cause, "The agent did not finish starting; its terminal may be asking a question. Open the terminal to answer it.");
  assert.deepEqual(bareAlive.actions, ["open-terminal", "retry"]);

  const structuredKind = describeError({ code: "startup_awaiting_prompt", question });
  assert.equal(structuredKind.title, "Waiting for an answer in the terminal");
  assert.equal(structuredKind.cause, question);
  assert.deepEqual(structuredKind.actions, ["open-terminal", "retry"]);

  const authKind = describeError({ code: "startup_awaiting_auth", raw: "opaque-auth-deadline" });
  assert.equal(authKind.title, "Sign-in needed in the terminal");
  assert.equal(authKind.cause, "The agent is waiting for sign-in in its terminal. Open the terminal to continue.");
  assert.deepEqual(authKind.actions, ["open-terminal", "retry"]);
  assert.equal(isPendingRuntimeDeadline({ code: "startup_awaiting_auth", raw: "deadline" }), false);

  const authPromptKind = describeError({
    kind: "agent_startup_failed",
    tab_state: "alive_awaiting_inspection",
    prompt_kind: "auth",
    prompt_question: question,
  });
  assert.equal(authPromptKind.title, "Sign-in needed in the terminal");
  assert.equal(authPromptKind.cause, question);
  assert.deepEqual(authPromptKind.actions, ["open-terminal", "retry"]);

  const rateLimited = describeError(
    { kind: "agent_startup_failed", tab_state: "alive_awaiting_inspection", prompt_kind: "rate_limit", raw: "opaque-rate-limit" },
    { operation: "starting this tab" },
  );
  assert.notEqual(rateLimited.title, "Waiting for an answer in the terminal");
  assert.equal(rateLimited.actions.includes("open-terminal"), false);

  // Genuine launch failures keep their specific causes and never classify as awaiting terminal input.
  for (const genuine of ["PtyEof", "spawn shell: ENOENT", "ProcessExited: runtime exited"]) {
    const view = describeError(genuine, { operation: "starting this tab" });
    assert.notEqual(view.title, "Waiting for an answer in the terminal");
    assert.notEqual(view.title, "Sign-in needed in the terminal");
    assert.equal(view.actions.includes("open-terminal"), false);
  }
});

test("a system Domios has no Node.js for is told to install it, not to check the connection", () => {
  const raw = "Runtime could not start: Opaque Agent needs Node.js 18.14.0 or newer, and Domios has no copy that runs on this system. Install Node.js, then try again.";
  for (const view of [describeError(raw, { operation: "starting this tab" }), describeRuntimeConnectionError(raw)]) {
    const shown = `${view.title} ${view.cause}`;
    assert.match(shown, /Opaque Agent needs/);
    assert.match(shown, /18\.14\.0/);
    assert.doesNotMatch(shown, /connection|Runtime could not start/);
    assert.deepEqual(view.actions, ["retry"]);
  }
});

test("tab sleep refusals map typed codes without tab ids or raw transport text", () => {
  const tabId = "QaMt-98765432";
  const cases: Array<[string, string | undefined, string, string]> = [
    ["tab_busy", "tab_busy_working", "This tab can't sleep yet", "The agent is working."],
    ["tab_busy", "tab_busy_background_work", "This tab can't sleep yet", "Background work is running. Stop it or wait for it to finish before sleeping this tab."],
    ["tab_busy", "tab_busy_sending_message", "This tab can't sleep yet", "A message is being sent."],
    ["tab_busy", "tab_busy_awaiting_answer", "This tab can't sleep yet", "It is waiting for your answer."],
    ["protected_tab", undefined, "Pinned tabs stay awake", ""],
    ["already_asleep", undefined, "This tab is already asleep", ""],
    ["not_agent_tab", undefined, "This tab can't sleep", "Only agent tabs can sleep."],
  ];
  for (const [code, reason, expectedTitle, expectedCause] of cases) {
    const body = JSON.stringify({
      ok: false,
      code,
      ...(reason ? { reason } : {}),
      error: `Tab ${tabId} opaque backend error detail`,
    });
    const transport = `/api/tabs/${tabId}/sleep → HTTP 409: ${body}`;
    const view = describeError(transport, { operation: "updating this tab" });
    assert.equal(view.title, expectedTitle, `${code}/${reason}`);
    assert.equal(view.cause, expectedCause, `${code}/${reason}`);
    assert.equal(view.raw, "", `${code}/${reason} must not expose raw error or tab id`);
    assert.doesNotMatch(`${view.title} ${view.cause}`, new RegExp(`${tabId}|/api/|HTTP|opaque`, "i"));
  }
  const namedBg = describeError(`/api/tabs/${tabId}/sleep → HTTP 409: ${JSON.stringify({
    ok: false,
    code: "tab_busy",
    reason: "tab_busy_background_work",
    error: "Background work is running (npm run dev). Stop it or wait for it to finish before sleeping this tab.",
  })}`, { operation: "putting this tab to sleep" });
  assert.equal(namedBg.title, "This tab can't sleep yet");
  assert.equal(namedBg.cause, "Background work is running (npm run dev). Stop it or wait for it to finish before sleeping this tab.");
  assert.equal(namedBg.raw, "");
});

test("a Node.js copy that did not start is tried again, not blamed on the connection or the system", () => {
  const raw = "Runtime could not start: Opaque Agent needs Node.js, and the copy Domios downloaded did not start. A virus scanner may still be checking it. Wait a moment, then try again. (opaque EBUSY)";
  for (const view of [describeError(raw, { operation: "starting this tab" }), describeRuntimeConnectionError(raw)]) {
    const shown = `${view.title} ${view.cause}`;
    assert.match(shown, /Opaque Agent/);
    assert.doesNotMatch(shown, /connection|EBUSY|Runtime could not start/);
    assert.deepEqual(view.actions, ["retry"]);
  }
});

test("a start without Node.js names the agent and the next step, never the download's raw error", () => {
  const raw = "Runtime could not start: Opaque Agent needs Node.js, and Domios could not download its own copy. Check your internet connection, then try again. (opaque spawn ENOENT)";
  for (const view of [describeError(raw, { operation: "starting this tab" }), describeRuntimeConnectionError(raw)]) {
    const shown = `${view.title} ${view.cause}`;
    assert.match(shown, /^(?:Node\.js|Opaque Agent)/);
    assert.match(shown, /Opaque Agent/);
    assert.doesNotMatch(shown, /ENOENT|Runtime could not start/);
    assert.deepEqual(view.actions, ["retry"]);
    assert.equal(view.raw, raw);
  }
});

test("refused /clear and /compact map typed codes to one plain line without generic fallback or raw details", () => {
  const cases: Array<[string, string, string]> = [
    ["clear_extra_input", "Fixture", "/clear takes no text after it"],
    ["clear_agent_working", "Fixture", "The agent is working. Stop it or wait, then clear."],
    ["clear_background_work", "Fixture", "Background work is running. Stop it or wait, then clear."],
    ["clear_waiting_for_answer", "Fixture", "Answer the question first, then clear."],
    ["clear_message_in_flight", "Fixture", "A message is still being sent. Wait for it, then clear."],
    ["clear_conversation_moved", "Fixture", "This chat already shows another conversation. Look at it, then try again."],
    ["clear_task_bound", "Fixture", "This chat works on a task and needs its history. Open a new chat."],
    ["clear_unsupported", "Fixture", "Fixture can't clear its context here. Open a new chat instead."],
    ["compact_extra_input", "Fixture", "/compact takes no text after it"],
    ["compact_agent_working", "Fixture", "The agent is working. Stop it or wait, then compact."],
    ["compact_waiting_for_answer", "Fixture", "Answer the question first, then compact."],
    ["compact_unsupported", "Fixture", "Fixture can't compact its context here. Open a new chat instead."],
    ["compact_not_ready", "Fixture", "The agent is still starting. Try /compact again in a moment."],
    ["compact_already_running", "Fixture", "Context compaction is already in progress."],
    ["compact_conversation_moved", "Fixture", "This chat already shows another conversation. Look at it, then try again."],
  ];
  for (const [code, providerName, expected] of cases) {
    const transport = `/api/tabs/tab-1/agent/runtime/controls -> HTTP 409: ${JSON.stringify({ ok: false, error: { code, message: "opaque" } })}`;
    const view = describeError(transport, { providerName });
    assert.equal(view.title, expected, code);
    assert.equal(view.cause, "", code);
    assert.equal(view.raw, "", `${code} must not expose raw transport`);
    assert.doesNotMatch(`${view.title} ${view.cause}`, /The operation could not finish|\/api\/|HTTP/i);
  }
  const providerRefusal = describeError(
    JSON.stringify({ ok: false, error: { code: "compact_refused", message: "Not enough messages to compact. Nothing was lost." } }),
  );
  assert.equal(providerRefusal.title, "Not enough messages to compact. Nothing was lost.");
  assert.equal(providerRefusal.cause, "");
  assert.equal(providerRefusal.raw, "");

  const sendRouteCompactRefusal = describeError(
    `/api/tabs/tab-1/send -> HTTP 409: ${JSON.stringify({
      ok: false,
      error: {
        code: "tab_busy_refused",
        reason: "compact_agent_working",
        message: "The agent is working. Stop it or wait, then compact.",
      },
    })}`,
  );
  assert.equal(sendRouteCompactRefusal.title, "The agent is working. Stop it or wait, then compact.");
  assert.equal(sendRouteCompactRefusal.cause, "");
  assert.equal(sendRouteCompactRefusal.raw, "");
});

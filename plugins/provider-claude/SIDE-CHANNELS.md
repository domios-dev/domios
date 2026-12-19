# Claude runtime channels and legacy PTY side channels

## Structured Claude Agent SDK runtime (primary path)

Managed Claude Chat tabs run on the pinned `@anthropic-ai/claude-agent-sdk`
stdio JSON-RPC host (`sdk-host/index.mjs`). Interactive decisions, questions,
context, token usage, and rate limits flow through the authenticated runtime
binding (`tab_id`, `epoch`, `binding_nonce`, `thread_id`) without OAuth token
scraping or terminal screen parsing:

- **Permissions (`permission/request`)**: `canUseTool` emits a server-to-client
  JSON-RPC request with tool action, summary, scoped `allowAlways` availability,
  and edit `fileDiffs`. The host enforces deny precedence (`disallowedTools`
  over allow rules and modes), never invents a filesystem sandbox or new auto-allow, and publishes
  one request across Chat, bell, CLI, Telegram, and push (`PromptKind::Permission`).
  The first valid answer wins and spends the remaining surfaces. Timeout,
  interrupt, rebind, or close resolves the request and denies tool execution.
- **Structured questions (`question/request`)**: `AskUserQuestion` emits an
  independent server-to-client JSON-RPC request reduced to
  `PromptKind::Structured` with `elicitation.mode = "questions"` (no permission
  policy or Domios permission notification). Multi-question, multi-select, and
  custom text answers reply in the same turn via `updatedInput.answers`.
- **Plan approval (`question/request` with `document`)**: `ExitPlanMode` is
  asked as one question that carries the finished plan. "Go on" returns to the
  mode before planning, "Go on and accept edits" enters `acceptEdits`, and
  anything typed denies the tool with that text, so planning continues. No allow
  rule or mode answers it. The reply sets the mode inside the running process and
  `session/updated` reports it at once.
- **MCP forms and links (`elicitation/request`)**: `onElicitation` passes an MCP
  server's form or link to the same docks Codex uses. The answer is checked
  against the form before it goes back. A form or link that cannot be shown
  safely offers only Decline and Cancel, with the reason. Stop, close and the
  limit of an unattended run answer `cancel`.
- **Auto mode (`action/denied`)**: an action Auto mode refuses without asking
  becomes an `action_denied` row with the action and Claude's reason. Where its
  safety check is not available, `askWhenAutoModeCannotCheck` turns the refusal
  into a permission request that covers one call and that no allow rule answers.
- **Context, usage, and rate limits (`context/updated`, `usage/updated`, `rateLimits/updated`)**:
  Context usage counts `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`
  from root assistant turns (excluding output tokens), resets on
  `compact_boundary`, and uses only SDK-reported `modelUsage[*].contextWindow`
  (leaving unknown windows as `0`). Per-turn usage uses `runtime_turn`
  accounting keyed by `response_id` so partial/final and subagent updates count
  once. Rate-limit windows come strictly from SDK `rate_limit_event` frames;
  local OAuth credential scraping (`api.anthropic.com/api/oauth/usage`) is
  removed.
- **Account access**: a signed-in Claude subscription runs every tab of its
  owner (General, Team, Worker, project, schedules, paired machines) through
  the unmodified Claude CLI sign-in. The host sends the `owner` scope and an
  owner turn origin; a Neighbor tab or message gets neither and is refused. A
  selected billing method never changes silently, and conflicting credentials
  block the turn until the owner resolves them.
- **Prompt cache (`cache/updated`)**: every root `message_start` reports the
  prompt size, the request's age and the cache lifetime from
  `usage.cache_creation`. Any five-minute write wins over a one-hour write; a
  pure read keeps the lifetime last reported for the same model; otherwise the
  lifetime is omitted. `session/compact` uses the turn's own query options, so
  it reads that cache instead of writing the context again.

## Legacy interactive PTY permission hook side channel

For legacy interactive PTY Claude sessions, decision-returning permission hooks
remain off by default. Enable `agents.claude.permission_hook_decisions = true`
only after the installed owned PermissionRequest command preserves response
stdout. The provider must also declare the `claude-permission-request`
capability and the PermissionRequest hook roster entry. There is no provider-id
branch.

For an authenticated, matching session and binding nonce, the daemon holds the
PermissionRequest response for at most 60 seconds. It publishes one structured
prompt and one action_needed notification with the provider's Allow and Deny
choices. The existing notification system owns bell, Telegram and push routing.
The same request receives answers from every surface; the first answer wins.
Opaque per-request option values protect notification identity against a later
request with identical labels. Numeric CLI option positions remain supported.

An answer produces only the corresponding hook decision. Timeout, close,
rebind, missing authentication or an unavailable daemon produces no decision;
Claude keeps its own permission flow. Notification hook events retain their
previous route. This channel creates no automatic answering policy.

Concurrent requests have independent identities, answers and notification
records. They do not occupy the tab-wide PendingPrompt notification condition.
The composer shows the oldest live request; notification choices can answer any
live request. Resolving or cancelling one request leaves the others pending.

Permission decisions expose one-request Allow and Deny only; they do not change
persistent permissions or permission modes. Session-id injection is disabled.

## Legacy PTY context production

For legacy interactive PTY sessions, context production requires
`agents.claude.context_feed = true`; default is off. For a per-launch
statusline also pass `--codeterm-statusline` in provider args. The provider
consumes that private flag and passes an inline `--settings` JSON containing
only `statusLine`. It reads at most 65537 bytes from the user's settings,
forwards stdin to the authenticated daemon with a two-second curl deadline,
then chains the original command with the same JSON stdin. Original padding is
kept. It never writes global settings. An explicit caller `--settings` takes
precedence; malformed, oversized or unsupported user statuslines leave the
plain PTY launch. Chained command input is capped at 8192 UTF-8 bytes and
padding at 1000 to keep the inline launch argument bounded on Windows as well
as Unix.

The consumer wire location is `tab.context` on the existing mux snapshot:
`{used_tokens, window_tokens, cost_usd, source}`. Tokens are integer counts and
cost is USD or null. Source is `agent-runtime`, `claude-statusline`, or
`claude-jsonl`. Only bounded numeric/provenance fields survive normalization;
cwd, paths, raw model metadata, session ids and credentials do not enter the
context wire. Statusline HTTP input is capped at 65536 bytes. Every write
checks the tab's own session id and binding nonce. Runtime model/session
clearing also clears context.

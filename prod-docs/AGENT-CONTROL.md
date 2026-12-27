# Agent control

To connect an ACP agent and use its non-PTY chat runtime, read `domios docs ACP`.

Skill-driven agent integration, hierarchy, command palette, and session persistence.

## Agent Integration

External agents (personal assistants, gateways, CI/CD) can connect via REST API:

```bash
# Create workspace for agent
curl -X POST http://localhost:7685/api/workspaces \
  -H "Content-Type: application/json" \
  -d '{"name":"Agent"}'

# Create tab
curl -X POST http://localhost:7685/api/workspaces/$WS_ID/tabs

# Send command to a tab (enter: true is default, appends \r automatically)
curl -X POST http://localhost:7685/api/tabs/$TAB_ID/send \
  -H "Content-Type: application/json" \
  -d '{"text":"npm run build"}'

# Press terminal keys / navigation actions
curl -X POST http://localhost:7685/api/tabs/$TAB_ID/send \
  -H "Content-Type: application/json" \
  -d '{"actions":[{"type":"key","key":"esc"},{"type":"delay","ms":200},{"type":"key","key":"enter"}]}'

# Read tab output
curl http://localhost:7685/api/tabs/$TAB_ID/output

# Notify
curl -X POST http://localhost:7685/api/notifications \
  -H "Content-Type: application/json" \
  -d '{"title":"Build complete","severity":"info","level":"action_needed"}'
```

## Agent Hierarchy

Domios has a 2-level role hierarchy: Orchestrator (depth 1) -> Worker (depth 2). Each agent gets its own tab; the hierarchy is a logical chain, not a nested layout. IDs are 8-char hex (e.g. `a3f1b2c7`).

**Roles:**
- **Orchestrator** (was Conductor) -- top-level, spawns Workers.
- **Worker** -- executes one task or an explicit task-less kind, reports back. Cannot spawn. Cannot call `set-orchestrator`, `unlink`, or `agent spawn`.

Backward-compat alias: `Conductor` -> `Orchestrator`.

**Placement rules.** The backend refuses a parent for an Orchestrator (`Orchestrator cannot have a parent`), requires a Worker's `--parent-tab` to be a spawning parent such as its Orchestrator, and refuses to make a tab that already has a parent an Orchestrator (`already in a hierarchy`). There is no middle coordinator: a sub-task that needs its own tree goes to a fresh Orchestrator spawned with `--workspace` in its own workspace, which owns the whole sub-request; a concrete leaf goes to a Worker under you. Workers fan out in parallel, one task each. A spawned Orchestrator starts without a Team (`team_id: null`); its Team forms when it creates its Team Plan, or when the host promotes it with Make Orchestrator, which onboards it into a new Team or refuses with `orchestrator_team_unavailable`. A coordinator without a Team cannot be closed unattributed; release it with `domios agent unlink --tab <id>` first.

A live roleless agent outside any Team can promote itself with `domios agent set-orchestrator`. Its own authenticated tab credential is required. Workers, Planners, concierges, Neighbor agents, remote-controlled tabs, and Team members cannot use this self-promotion path; targeting another tab is refused. Success uses the same promotion and onboarding as the tab menu's Make Orchestrator action.

**Briefs.** Pass a brief with `--task-file PATH` or `--task-file -` fed by a single-quoted heredoc. The CLI refuses a multiline or over-240-character inline `--task`, because the shell has already expanded its backticks, `$`, quotes and newlines; a short scalar such as `--task "run tests"` stays fine. Every Worker brief names its report command, or the Worker finishes without reporting.

**Worker discipline.** A task-bound Worker executes its one task, reports with `domios agent report`, and stops: no spawning, sleeping or polling, and no "also do X" scope creep. A task too big for one Worker is reported `partial` with the needed decomposition, so the Orchestrator splits it. Report a finished part with `domios agent report --status partial --sha <sha>` so the board and Orchestrator see it is waiting, and mark a todo item `blocked` with a reason when waiting on a long background job. A Worker `--status blocked` report proposes an owner decision for an external dependency, persists its reason and evidence, and leaves the task unchanged; only the Plan owner or Planner explicitly blocks the task.

**Task-less Worker kinds.** `qa`, `release_manager` and `reviewer` are still Workers and always sit under their parent in the Team hierarchy, but they own no Plan task. Spawn with `domios agent spawn <provider> --role <type> --parent-tab <tab> [--authorized-gate <command>]`. They cannot spawn children or gain filesystem write access from gate grants. They report to their parent without `--status`. A QA may accept or bounce only an exact in-review task its parent delegates with `domios plan review delegate`; its verdict requires an evidence note, and it cannot hold or dispatch tasks. A `reviewer` carries `read_only` execution intent unless the parent passes `--execution-intent mutating` for that exact assignment, and it never accepts work, closes a review, edits a Plan, publishes or releases.

**Push-based reports:** Reports go to the spawning Orchestrator, auto-injected into its PTY as `[Report from Name] message\r`, so Claude sees them as user input -- no polling needed.

```bash
# Mark current tab as orchestrator
domios agent set-orchestrator --tab $CODETERM_TAB_ID

# View the complete local workspace map (workspaces, Teams, Plans, and nested tabs); --workspace selects the existing one-workspace tree; --agents = agent tabs only
domios tab list

# Get one tab's state (working|question|idle|error|exited, as tab list shows), type, session, prompt;
# a failed restore or degraded runtime adds a `failure:` line with its state, code and reason
domios tab status --tab $WORKER

# Include pending_prompt question and numbered options for an active provider dialog
domios tab status --tab $WORKER --json

# Answer one-based option 1 from the displayed prompt; refuses if it left the screen
domios tab respond 1 --tab $WORKER
# A Worker's question is reported to you with a request key: answer by number or in your own words.
# With the key, an answer that comes too late is refused and never reaches a newer question.
domios tab respond 'Use the second design' --tab $WORKER --request KEY
# A permission request always needs its key. You answer only for tabs that report to you, and
# approve only when you have full access yourself; otherwise the person is asked instead.
# Passwords and other secrets are for the person alone. What you leave unanswered for 10 minutes,
# or when you sleep or stop, is shown to the person too; you may still answer it.
domios tab respond 1 --tab $WORKER --request KEY

# Repair a wrong live provider label from the tab's verified session, no restart
domios tab repair --from-evidence

# The Plan owner can repair an assigned worker through the same evidence boundary
domios tab repair --from-evidence --tab $WORKER

# Adopt a live foreign PTY as an agent send target without restarting it
domios tab adopt-agent --tab $FOREIGN --provider <provider-id>
# A login shell is refused unless the owner passes --force
domios tab adopt-agent --tab $FOREIGN --provider <provider-id> --force

TEAM_ID=$CODETERM_TEAM_ID
# Clear role; a final Orchestrator retains its Team and active Plan for replacement
domios agent unlink --tab $CODETERM_TAB_ID

# Replace that missing Orchestrator while preserving the Team and Plan history
domios agent spawn claude --team "$TEAM_ID" --role orchestrator
```

The `agent.report` webhook event fires when any agent sends a report, enabling async orchestration patterns.

### One-call agent spawn

The `task` field is baked into the launch command via the `-p` flag, so the agent starts working immediately with no delay. Spawn answers once the launch reaches a verdict, bounded at 20 s: `launch_state` `ready`, or `starting` with a warning while the agent is still coming up; a provider that exits before readiness fails the spawn with its output tail (`domios docs API-AGENTS`). Each spawned agent gets its own tab (does NOT auto-switch active tab). Uses socket API for reliability.

```bash
# Spawn a Worker under the Orchestrator
domios agent spawn claude --title "Worker-1" --description "Runs focused tests" --role worker --parent-tab $CODETERM_TAB_ID --task "run tests"

# Spawn defaults to claude if no agent specified
domios agent spawn --title "Helper" --description "Helps with repository work" --role worker --parent-tab $CODETERM_TAB_ID

# Cross-workspace spawn
domios agent spawn claude --workspace WS_ID --title "Remote" --description "Audits the remote workspace" --role worker --parent-tab $CODETERM_TAB_ID
```

Returns: tab_id, tab_id, pty_id, agent, title, role.

The `--agent-name` option (for loading `.claude/agents/<name>.md`) is only available via the REST API (`POST /api/agents/spawn`), not the CLI.

### Batch API (REST and Tauri IPC)

Spawn an Orchestrator and its Workers in one call. The batch API is available via both `POST /api/batch` (REST) and the `mux_batch` Tauri IPC command, with identical semantics and $ref resolution. Both delegate to the unified ServiceContext.

```bash
curl -X POST http://localhost:7685/api/batch \
  -H "Content-Type: application/json" \
  -d '{
    "commands": [
      {"method": "spawn", "id": "boss", "params": {"title": "Boss", "description": "Coordinates repository work", "role": "orchestrator", "can_spawn": true}},
      {"method": "spawn", "params": {"title": "W1", "description": "Analyzes the code", "role": "worker", "parent_tab_id": "$boss", "task": "analyze code", "agent_name": "reviewer"}},
      {"method": "spawn", "params": {"title": "W2", "description": "Runs focused tests", "role": "worker", "parent_tab_id": "$boss", "task": "run tests"}}
    ]
  }'
```

Available batch methods: `spawn`, `send`, `rename`, `close`, `role`, `notify`, `can-spawn`, `report`. Use `$id` references to chain command results (e.g. `"parent_tab_id": "$boss"` resolves to the tab_id from the "boss" spawn).

## General Agent recovery

A connected Supporter Agent helps Domios notice when the General Agent is stuck. It works automatically, with no feature switches. Without a connected adapter, the existing dead-process recovery and normal tab behavior remain. Connect through Settings > Agents > Supporter Agent or `domios supporter use <adapter>`; required adapters first need a token through `token set --adapter <adapter>`. Saved connections keep their own models and tokens when switching. `domios supporter disconnect <adapter>` removes one; removing the active adapter stops the Supporter. Memory ranking, tab observations, the shared budget and sent text are explained in `domios docs MEMORY` and the Guide (`<ds-guide section="supporter-agent" />` on its own paragraph).

The General Agent watchdog reacts to PTY death, provider exit to a shell and launch settlement. It respects shutdown, launch grace and restart limits; screen text alone never authorizes restarting a live agent. Model-authorized recovery remains notify-only until a separate held-out accuracy check passes.

| Observed condition | Required evidence and response |
|---|---|
| Update prompt | An agent-owned tab may answer with one calibrated choice at 0.80 or above among provider-declared options. Owner-launched tabs keep the prompt for the owner. See `domios docs CONFIG`. |
| Crash to shell | The provider is absent from this tab's process tree and its recovery session is verified. Resume in the same tab. |
| Startup failure after its deadline | One restart within the overall episode limit. |
| Error loop | One restart, then an owner notification if the condition continues. |
| Sign-in or unavailable model/quota | Notify the owner with choices; never answer or switch the model automatically. |
| Folder trust | Use the existing trust responder: provenance, the shared trust cache or a live same-provider tab in the exact directory can authorize the declared option. Agent-owned launch and cron prompts may also use one calibrated declared choice. |
| Command/tool permission | An agent-owned tab may use one calibrated provider-declared choice; otherwise the tab's own permission policy applies. |
| `other` | Record the verdict; no recovery or hint. |

Model-authorized automatic actions require two agreeing observations, each at least 0.90 confidence, plus the deterministic evidence above. Owner notifications require two agreeing observations at or above 0.80. Below 0.60 is ignored. The separate held-out check must achieve at least 0.95 precision on automatic-action labels before those actions are enabled; an unqualified row notifies instead.

There are at most two automatic restarts per General Agent episode (the configured maximum is capped at two). After that, Domios sends a failure notification and waits for owner action. Every automatic action is journaled and sends a brief activity notification. All Supporter model calls share the hourly budget; an exhausted budget produces no model observation or model-authorized action.

Trust, permission and login notifications are suppressed for tabs the owner opened directly from the UI; the journal still records the condition. The General Agent, agent-spawned, Team, cron and hidden-worker tabs keep their notifications. After a Domios restart, restored tabs with the same condition produce one grouped notification per condition at restore completion. A durable key for tab, condition and launch prevents reporting the same condition twice across restarts.

Agent-, Team-, worker- and cron-owned tabs, visible or hidden, may answer folder-trust, tool-permission and update prompts with one calibrated Supporter choice at 0.80 or above among provider-declared options. Domios uses the existing prompt response surface and never submits model-authored text. If the model is absent, fails, is capped, selects `other` or is below 0.80, the structural responder decides and unresolved prompts notify the owner. Folder-trust prompts at launch or in cron can use this choice without host provenance; provenance still decides elsewhere. Login, authentication, unavailable-model and quota prompts are never answered automatically. Tabs launched directly by the owner without agent or Team ownership keep owner-facing prompts. Details: `domios docs TAB-LIFECYCLE`.

## Command Palette

`Cmd+K` (macOS) / `Ctrl+K` (Windows/Linux) opens the command palette for quick access to tabs, workspaces, settings, and theme switching.

## Session Persistence

Domios tracks and restores terminal state across sessions:

- **CWD tracking**: Working directory is tracked via OSC 7 escape sequences and saved/restored per tab on restart.
- **Claude Code auto-resume**: Claude Code sessions are detected and automatically resumed with `--resume`. Before injecting the resume flag, Domios checks that the session still exists on disk — missing sessions (cleared cache, machine-synced config without sessions) launch fresh instead of looping on `No conversation found with session ID`.
- **Pre-generated session ids**: For providers that accept an injected session id (Claude today), Domios pre-generates a UUID and passes it via `--session-id` at launch. Each tab gets a unique id even when several tabs share the same cwd.
- **SessionStart hook**: Claude's `SessionStart` matcher POSTs back to `/api/tabs/{id}/hook/session_start`, so `/new` and `/clear` inside the TUI rotate the persisted `agent_session_id` immediately.
- **Cross-provider session search**: `domios sessions search` walks every registered provider's sessions (Claude JSONLs, Codex `~/.codex/sessions/YYYY/MM/DD/*.jsonl`, OpenCode's shared `opencode.db`) and names any provider store it could not fully search. `domios sessions resume` opens the tab in the correct cwd and hands the resume id to the right provider.
- **Already-bound sessions**: `sessions resume` reuses a tab only while its bound agent is ready. A degraded, failed or unverified tab returns a conflict with `domios agent restart --tab ID` as its recovery command. For an `agentRuntime` Chat tab rebound to another session, that restart stops the old runtime and resumes the recorded session and its own history.
- **Auto-save**: Session state is persisted every 30 seconds.

## Domios MCP tools

Agents that negotiate ACP v1 can receive the `domios` stdio tool server from the host. Available tools are `send`, `agent_report`, `agent_startup_ack`, `mem_search`, `mem_get`, `task_show`, `notify_send`, and `messages_check`. They use the same tab authority and CLI checks as commands from that tab. `send`, `agent_report`, and `notify_send` take `from_pad` paths; write the payload into your own pad first. Reports use your own inherited task binding; in a task-bound tab `agent_startup_ack` performs this tab's `agent ack`. No tool accepts caller, instance, URL, credential or mesh overrides.

While a turn runs on a runtime without native mid-turn input, a successful result from these tools can end with an `Inbound messages` block holding reports and owner messages that arrived for this tab, oldest first; `messages_check` runs no command and exists to collect them between long steps. Each message is delivered once and is not repeated at the end of the turn. `send` returns the receipt of a send held for a busy target; do not send it again.

The host supplies the tab-scoped credential, API URL and matching tab binding in the descriptor environment; Domios does not log or persist credential values. The agent receives this tab’s credential in session parameters and may store its session configuration. Missing credentials or a changed tab or binding nonce refuses MCP startup. If session creation or restoration fails with MCP offered, the host retries that session method once without tools and says in the chat that the Domios tools did not start; a second failure remains visible. ACP v1 requires stdio MCP support; `mcpCapabilities` advertises optional HTTP/SSE transports and does not gate this stdio server. Without a host descriptor, the agent receives no server.

<!-- revision: 50 -->

Builtin Worker roles (`worker`, `qa`, `reviewer`, `release_manager`) remain available through `agent spawn --role` and `plan task dispatch --role` even when the Team omits them. Team registrations recommend specialists; unknown roles refuse. Respawn inherits the recorded role; override it with:

```bash
domios plan task respawn <plan> <task> --attempt <attempt> --role qa
```

Role selection leaves the task's executor_role, machine access, execution intent and authority unchanged.

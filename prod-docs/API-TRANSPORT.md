# API transport protocols
Output cursors, streaming and socket JSON-RPC.


### Output Cursor Pattern

Use `offset` to poll without refetching the full buffer:
```bash
# First call — get all output
curl "http://host:7685/api/tabs/$TAB/output"
# Response: {"output": "...", "offset": 1234}
# Subsequent calls — only new data
curl "http://host:7685/api/tabs/$TAB/output?offset=1234"
# Response: {"output": "new stuff", "offset": 1500}
```

### ANSI Stripping

Add `strip_ansi=true` to drop escape codes: `GET /api/tabs/:id/output?strip_ansi=true` or `POST /api/tabs/:id/exec {"command": "...", "strip_ansi": true}`.

### Exec Pattern

Run a command and wait for its output:
```bash
curl -X POST "http://host:7685/api/tabs/$TAB/exec" \
  -H "Content-Type: application/json" \
  -d '{"command": "echo hello", "timeout_ms": 5000}'
# Response: {"output": "hello\r\n...", "offset": 1600, "exit_code": 0, "completion": "command_finished"}
# Timeout is a failure: "completion": "timeout", "timeout": true
# Front-truncated output adds "output_truncated": true
```

### SSE Output Stream

Real-time output via Server-Sent Events:
```bash
curl -N "http://host:7685/api/tabs/$TAB/output/stream"
# data: {"output": "new text", "offset": 1234}
# data: {"output": "more text", "offset": 1300}
```

### Examples

```bash
# Create workspace + tab
WS=$(curl -s -X POST http://host:7685/api/workspaces -H "Content-Type: application/json" -d '{"name":"my-project"}' | python3 -c "import sys,json;print(json.load(sys.stdin)['id'])")
# Get tab and run command
TAB=$(curl -s http://host:7685/api/tabs | python3 -c "import sys,json;print(json.load(sys.stdin)[-1]['id'])")
curl -X POST "http://host:7685/api/tabs/$TAB/exec" -H "Content-Type: application/json" -d '{"command": "npm test", "timeout_ms": 30000}'
# Send with batch (e.g. launch Claude Code)
curl -X POST "http://host:7685/api/tabs/$TAB/send" -H "Content-Type: application/json" -d '{"batch": [{"text": "claude"}, {"text": "", "delay_ms": 8000}]}'

# Register webhook for agent events
curl -X POST http://host:7685/api/webhooks -H "Content-Type: application/json" -d '{"url": "https://my-orchestrator/hook", "events": ["agent.permission_request"]}'

# One-shot webhook (fires once, then deletes itself)
curl -X POST http://host:7685/api/webhooks -H "Content-Type: application/json" -d '{"url": "https://my-orchestrator/done", "events": ["agent.task_complete"], "once": true, "tab_id": "'"$TAB"'"}'
```
The updater and Git surfaces are not transport; they live in API-INTEGRATIONS.

## Socket API (JSON-RPC v2)

### Connection
- **Windows**: Named pipe `\\.\pipe\codeterm-{PID}`
- **macOS/Linux**: Unix socket `/tmp/codeterm-{PID}.sock`
- Auto-discovery: `CODETERM_SOCKET_PATH` env var

### Protocol
Newline-delimited JSON:
```json
{"jsonrpc":"2.0","id":1,"method":"system.identify","params":null,"protocol_version":8,"credential":"<launch-or-host-credential>"}
```

Every local request, even on the same-user socket, carries `credential`: a tab's launch credential or the host's instance credential. Caller fields must match the authenticated tab (filled when omitted) and never turn a tab into a human; ACKs and reports need a tab credential. `api.request` forwards the presented credential.

#### Protocol version skew

Every request envelope carries the control-plane `protocol_version` integer (one value shared by the CLI and the daemon). Dispatch compares it before routing: an older integer, or none (treated as the oldest, never crashed on), gets one typed error instead of method-level parse noise:

```json
{"code": -32002, "message": "client protocol v0, server requires >=1 — run domios update install --auto", "data": {"type": "version_skew", "client_protocol": 0, "server_protocol": 1, "recovery": "domios update install --auto"}}
```

Recovery on release is `domios update install --auto`. The CLI prints the daemon-composed message verbatim. Same-version requests add zero round-trips. `POST /api/mesh/rpc` accepts the field and forwards its typed error unchanged. Newer clients pass this gate against older daemons; a missing method still fails as `-32601`, enriched by the CLI with both app versions.

Missing `protocol_version` is refused, including relayed reports. Update peer CLIs with their daemon using the error's `recovery` command.

### Methods

| Method | Params | Description |
|--------|--------|-------------|
| `system.identify` | — | Version, platform, features |
| `system.capabilities` | — | Local capability inventory. Over mesh RPC, Full-access peers receive granted plugin catalogs, General-scope apps, and the admitted discovery method. Foreign tab and Team scopes are not inferred. |
| `rest_api.status` | — | Local listener state and bind error; works while HTTP is down. |
| `rest_api.restart` | — | Local restart; health-proven state or RPC error with failed state in data. |
| `workspace.list` | — | List workspaces |
| `workspace.create` | `{name}` | Create workspace |
| `workspace.focus` | `{workspace_id}` | Focus workspace |
| `workspace.rename` | `{workspace_id, name}` | Rename workspace |
| `workspace.close` | `{workspace_id, force?, caller_tab_id?, confirm?}` | Close workspace. Agent tabs require `force: true`; coordinators cannot close their own workspace. Without `caller_tab_id`, a Human close requires `confirm` equal to `workspace_id` (`force` separately authorizes agent tabs). Every Team in it goes through Team close before remaining tabs are removed. |
| `workspace.recently_closed` | `{workspace_id}` | List recently-closed tab entries for a workspace. Returns `ClosedTab[]`. |
| `workspace.reopen_closed` | `{workspace_id, index?}` | Reopen the nth recently-closed tab in a workspace (`index` 0 = most recent). Returns `TabInfo`. |
| `workspace.reopen_closed_group` | `{group_id}` | Reopen a closed group by `group_id`. Returns `{workspace_id, tab_id, tab_id}`. |
| `workspace.move_tab` | `{tab_id, from_workspace_id, to_workspace_id}` | Move tab |
| `team.list` | — | Return `{teams: Team[]}` from the live Team registry. |
| `team.show` | `{team_id}` | Return `{team: Team, members: [{tab_id, title, role, role_type, role_profile, anchors_team}]}` (members sorted by tab id) or reject an unknown Team. A Cartographer member reports `role: "cartographer"`, `role_type: "Manager"`, and `role_profile: "cartographer"`. |
| `team.rename` | `{team_id, name, caller_tab_id?}` | Rename a Team and emit `mux-state-changed`. |
| `team.close` | `{team_id, caller_tab_id?, force?, confirm?, force_busy?}` | Cascade-close Team members, remove the registry entry, archive/detach bound plans, finalize open attempts, assess every Team-owned task lane, delete Team crons, retire owner/planner routing, and emit `mux-state-changed`. Returns `{team, inventory}`: `removed` lanes, `kept` lanes with a reason, and worktree-less `orphan_branches`. Only a clean lane already merged into its recorded destination is removed; the rest stay as cleanup debt. With no caller tab, `force: true` and `confirm` equal to `team_id` are required for Human attribution. A busy Team needs `force_busy: true` (ORCHESTRATION-OPERATIONS). |
| `team.adopt_plan` | `{team_id, plan_id, caller_tab_id}` | Atomically activate an existing plan 1:1 under the Team's sole live Orchestrator, replace owner/history, clear stale planner routing, relink hierarchy, and emit `plan-changed` and `mux-state-changed`. The required caller must manage the destination Team. |
| `team.adopt_agent` | `{team_id, tab_id, caller_tab_id}` | Attach an already-running ROLELESS agent tab to a Team, binding it under the Team's live Orchestrator, and emit `mux-state-changed`. Returns `{team_id, tab_id, team}`. |
| `team.release_member` | `{team_id, member, caller_tab_id?}` | Drop one remote member record without contacting its peer; Team Orchestrator or local owner only. Returns `{ok, team_id, tab_id, peer}`. |
| `team.add_member` | `{team_id, provider, role, caller_tab_id?, title?, task?, model?}` | Staff a Team with a `worker`, `planner`, `orchestrator`, or `cartographer` member. The only staffing path (UI add-member, `POST /api/teams/{team_id}/members`, `team attach-cartographer`, `agent spawn --team <id> --role orchestrator`). Returns `{tab_id, team, role_type, role_profile?, plan_takeover?, reused}`. A Cartographer is an optional singleton Manager (repeats return it with `reused: true`). An `orchestrator` is accepted only while the Team has no **live** Orchestrator and takes the retained active Plan over through the tab-gone owner rebind; `plan_takeover` reports `{plan_id, owner_tab_id}`. Takeover failure rolls back the spawned member/lane and keeps Team and Plan owner/history; unlinking the final Orchestrator keeps both nameable. `caller_tab_id` is optional only for a replacement anchor; roles needing a parent refuse without one. Structural refusals carry a stable code: `team_orchestrator_already_live`, `team_member_role_unknown`, `team_role_requires_spawner`, `team_caller_unauthorized`, `team_caller_cannot_spawn`, `team_workspace_unresolved`. |
| `plan.transfer` | `{plan_id, to: OrchestratorRef, reason?, caller_tab_id}` | Transfer atomically to the destination Orchestrator's live Team. The required caller must manage the source Team. |
| `tab.list` | — | List tabs |
| `tab.focus` | `{tab_id}` | Focus tab |
| `tab.close` | `{tab_id, caller_tab_id?, force?}` | Close tab; a caller closing a Worker with an `in_progress` task needs `force` (TAB-LIFECYCLE) |
| `tab.send_text` | `{tab_id, text}` | Send text; returns sent only after confirmed delivery, pending when accepted in background or written without submit confirmation, and a structured pre-write refusal with `bytes_written:false` |
| `tab.get_output` | `{tab_id, max_bytes?}` | Read terminal output |
| `tab.rename` | `{tab_id, title}` | Rename tab (pinned) |
| `mem.stats` | — | Item, vector, entity and relation counts. |
| `mem.search` | `{q, kind?, area?, scope?, project?, limit?, rerank?}` | Search memory and optional project plan index. |
| `mem.get` | `{id}` | Fetch one mem item by id. |
| `mem.save` | `{kind, title, body, scope?, summary?, area?, tags?, importance?, source_path?, replace?, skip_extract?, pinned?}` | Create a mem item; may spawn an extraction worker. |
| `mem.delete` | `{id}` | Delete a mem item by id. |
| `mem.purge_precompact` | `{id, apply?, verified_deleted?, vacuum?}` | Local purge, preview by default; partial errors retain the report. |
| `mem.forget` | `{area}` | Batch-delete every item in an area. |
| `mem.update` | `{id, title?, summary?, area?, tags?, body?, importance?, pinned?, changed_by?}` | Partial update; `pinned` pins/unpins. |
| `mem.pinned` | `{limit?}` | List pinned items |
| `mem.append` | `{id, text, changed_by?}` | Append to body. |
| `mem.restore` | `{id, version?, changed_by?}` | Restore area, body or archived kind (API-MEMORY). |
| `mem.merge` | `{keeper, lesser, body?, conflict?, changed_by?, worker_id?}` | Archive the lesser into the keeper; reversible. |
| `mem.wake_up` | `{budget?, l0_only?, no_l0?, explain?, workspace?}` | L0+L1 wake-up context text. |
| `mem.learn` | `{text, kind?, tags?}` | Capture a quick learning. |
| `mem.learn_promote` | `{id}` | Promote a learning to a fact. |
| `mem.sync` | `{path?}` | Sync source files (Librarian). |
| `mem.reembed` | `{scope?}` | Re-embed mem items and/or graph entities. |
| `mem.extract_pending` | `{limit?}` | Queue un-extracted items. |
| `mem.history` | `{id}` | Full audit trail for one item. |
| `mem.area_merge` | `{from, into, dry_run?, worker_id?}` | Reversible area move (API-MEMORY). |
| `mem.taxonomy` | `{workspace?}` | `{area -> {kind -> count}}` breakdown. |
| `mem.tail` | `{since?, limit?}` | Recent mem writes, newest first. |
| `mem.calibration.log` | `{since?, limit?, count?}` | Calibration audit log (importance/archive changes). |
| `mem.calibration.sweep` | `{force?}` | Trigger the dreamer's importance/archive sweep. |
| `mem.calibration.stale` | `{dry_run?, limit?}` | Stale archive; `dry_run` lists ids and reasons. |
| `mem.worker.spawn` | `{intent, task, agent?, parent?}` | Spawn a hidden graph worker. |
| `mem.worker.list` | — | List all graph workers. |
| `mem.worker.get` | `{id}` | Fetch one graph worker by id. |
| `mem.worker.progress` | `{id, text, status?}` | Report worker progress (called by the worker). |
| `mem.worker.report` | `{id, summary, diary?, finalization?, reason?}` | Record that a worker's execution ended. Diary finalization is a separate fact: pass `diary` plus `finalization` (`succeeded`/`partial`/`failed`) and `reason`. |
| `mem.worker.kill` | `{id}` | Kill a graph worker. |
| `mem.graph.create` | `{id, type, scope?, properties?}` | Create a graph entity. |
| `mem.graph.relate` | `{from, rel, to, valid_from?, valid_to?, confidence?, scope?, reason?}` | Create a relation. |
| `mem.graph.related` | `{id, rel?, as_of?, include_invalidated?}` | List outgoing relations from an id. |
| `mem.graph.invalidate` | `{from, rel, to, ended?}` | Invalidate a relation (preserves history). |
| `mem.graph.timeline` | `{entity, include_invalidated?}` | Full temporal timeline for an entity. |
| `mem.graph.traverse` | `{from, hops?, max_nodes?, as_of?, include_invalidated?}` | BFS traversal from an entity. |
| `mem.graph.path` | `{from, to, max_hops?, include_invalidated?}` | Shortest path between two entities. |
| `mem.graph.tunnels` | `{include_invalidated?}` | List entities bridging 2+ areas. |
| `mem.graph.alias` | `{alias, canonical}` | Merge one entity into another. |
| `mem.graph.repair.find_relations` | `{group_by, limit?}` | Find duplicate relations (read-only). |
| `mem.graph.repair.delete_relations` | `{rowids, actor?}` | Delete relations by rowid (audited). |
| `mem.graph.repair.merge_relations` | `{keep, merge, actor?}` | Merge relations into `keep`. |
| `mem.graph.repair.find_entities` | `{strategy, limit?}` | Find duplicate entities. |
| `mem.graph.repair.augment_entity` | `{id, patch, actor?}` | Patch properties on an entity (audited). |
| `mem.graph.repair.delete_entity` | `{id, force?, purge_history?, actor?}` | Delete an entity (audited). |
| `mem.graph.repair.orphan_vectors` | `{dry_run?, actor?}` | Find/delete orphan `mem_vectors` rows. |
| `mem.graph.repair.prune_thin_vectors` | `{dry_run?, actor?}` | Find/delete bodyless-embedding vectors. |
| `mem.graph.repair.collapse_synonym_edges` | `{dry_run?, actor?}` | Collapse parallel membership-synonym edges. |
| `mem.graph.repair.prune_dream_hub_edges` | `{dry_run?, actor?}` | Invalidate dream-diary backlinks into hubs. |
| `mem.graph.repair.orphan_blobs` | `{dry_run?, actor?}` | Find/delete unreferenced blob files. |

`domios mem` routes its whole surface over these socket methods, never HTTP, so a dead HTTP API does not break `mem`. Some `mem graph` subcommands (route, purge-invalidated, revive-broken, introduce-topic, hubs, islands, orphans, get) open `knowledge.db` directly. `mem secret` is the holdout: `mem.secret.*` is rejected on the socket with `-32004`, because only it can return plaintext credentials and the socket has no auth gate; it stays on the bearer-token-gated `/api/secrets/*` HTTP API.
| `notification.create` | `{title, body?, severity?, caller_tab_id?, tab_id?, level?, event_key?}` | Create notification. Both ids are hints: the caller wins, then `tab_id`; navigation provenance (`tab_id`, `tab_title`, derived `workspace_id`) is kept only for a live tab, so a closed tab leaves no Show Tab target. `level` is `verbose`, `action_needed`, or `failure` (else `-32602`); omitted means local-only (no Telegram push). `severity` (`info`/`warning`/`error`) styles the toast. `event_key` coalesces; derived when absent. Result `{id}`, plus `unseen: {closed:[{surface,reason}]}` when NO surface will show the record (bell hidden by `notifications.show_bell = false`, no toast admitted, no push channel). Informational; absent while any surface is open. |
| `notification.list` | `{unread_only?}` | List notifications |
| `notification.clear` | `{id?}` | Clear notifications |
| `agent.list` | — | List all tabs with roles |
| `agent.hierarchy` | — | Full hierarchy tree |
| `agent.spawn` | `{agent?, title?, cwd?, role?, parent_tab_id?, can_spawn?, task?, args?, workspace_id?}` | Spawn agent (same as REST) |
| `agent.set_role` | `{tab_id, role, parent_tab_id?, can_spawn?}` | Set tab role |
| `agent.clear_role` | `{tab_id}` | Clear tab role |
| `agent.status` | `{tab_id}` | Get tab status + role |
| `agent.children` | `{tab_id}` | List child tabs |
| `agent.link` | `{tab_id, parent_tab_id}` | Link tab under parent tab |
| `agent.report` | `{tab_id, message, caller_tab_id?, caller_session_id?, session_binding_nonce?, plan_id?, task_id?, status?, ...}` | Send a report through authenticated hierarchy resolution. A Plan-authorized task-less reporter supplies `plan_id` without `task_id`/`status`; success includes `plan_report:{persisted,plan_id,stride_id,task_id:null,task_transition:false}`. `kind: "report_refused"` is routed as a refused-report diagnostic and is never stored as a report. |
| `agent.diagnostic` | `{tab_id, kind: "report_refused", message}` | Deliver a locally refused readiness report's reason and original text to its parent in the Worker’s report envelope, without persisting an attempt report or transitioning task status. |
| `agent.ack` | `{tab_id, plan_id?, task_id?}` | A task-bound Worker acknowledges its live task attempt. The attempt assigned to `tab_id` is authoritative over optional plan/task fields. The ACK also resolves task startup supervision. |
| `plan.review.authorize-reporter` | `{plan_id, reporter_tab_id, class, caller_tab_id, session_id, session_binding_nonce}` | Live Plan-owner grant of the `review` or `canonical_qa` plan-evidence capability to the target tab's exact current session/binding. The target must be live and task-less. |
| `agent.restart` | `{tab_id, force?, grace_secs?}` | Restart the agent in a tab: resume a valid session, or fresh-launch from a confirmed bare shell; `session_action` is `resumed` or `fresh_launch`. |
| `agent.startup_ack` | `{caller_tab_id, attempt_id, binding_nonce}` | A supervised non-task spawn acknowledges its startup turn while the caller still owns that PTY attempt and launch nonce. A current non-task caller with no armed startup waiter succeeds with `{accepted:false,state:"not_required"}`. A task-bound tab is refused with `domios agent ack` as its required command. |
| `agent.inbound_claim` | `{caller_tab_id, session_binding_nonce, claim_id}` | Requires this tab's credential. While its own launch has a running turn, durably claims held text input, oldest first and bounded, for one host tool result or terminal command output. Returns `{text}`, null when nothing can be claimed. A claim is never offered again. |
| `agent.inbound_settle` | `{caller_tab_id, session_binding_nonce, claim_id, written}` | `written:true` follows the write of the output holding the claim and confirms delivery. `written:false` means no byte of it went out and returns it to the queue. An unsettled claim becomes `submit_unconfirmed` when the turn ends and is never replayed. |
| `agent.startup_hold` | `{caller_tab_id, tab_id, attempt_id}` | Cancel automatic cleanup for one inspected startup attempt. Authority is the tuple `(creator_tab_id, team_id, child_tab_id, attempt_id)`: only the attempt's recorded creator may hold it, the child must still run that exact attempt, and a pair-leased attempt must still sit in its leased Team. No role bypasses this; a General Agent may hold only children it spawned. The result carries `authority: {creator_tab_id, child_tab_id, attempt_id, team_id}`; a refusal returns `-32603` whose `data` carries `{held:false, reason, caller_tab_id, child_tab_id, attempt_id, authority}` with `reason` one of `unknown_child_tab`, `no_supervised_attempt`, `creator_mismatch`, `attempt_replaced`, `team_mismatch`. |
| `plan.task.attempts` | `{plan_id, task_id}` | List execution attempts for one plan task; each carries the requested and provider-resolved model ids, the bound session's `session_model` (null until detected), and `model_identity_mismatch` when the session reports a different model |
| `plan.task.attempt.show` | `{plan_id, task_id, attempt_id}` | Show one historical task attempt |
| `plan.task.respawn` | `{plan_id, task_id, attempt_id, provider?, model?, parent_tab_id?, workspace_id?, title?}` | Spawn a new Worker from one prior task attempt, inheriting its recorded execution intent, provider, resolved model, and lane unless provider/model are explicitly overridden. Returns `state: "awaiting_dispatch_ready"` and `readiness.awaiting_event: "dispatch_ready"`; runtime readiness precedes the Worker-ACK phase. Respawning a blocked task atomically reopens it, recording its previous block reason; a held review task may be respawned via the review-hold recovery path. |
| `cron.list` | `{workspace_id?}` | List cron jobs |
| `cron.get` | `{id}` | Get cron job by ID |
| `cron.create` | `{name, schedule, task, workspace_id, check?, agent?, model?, cwd?, description?, oneshot?, jitter_max_ms?}` | Create cron job |
| `cron.update` | `{id, name?, schedule?, task?, check?, cwd?, description?, enabled?, agent?, model?, jitter_max_ms?}` | Update cron job |
| `cron.delete` | `{id}` | Delete cron job |
| `cron.enable` | `{id}` | Enable cron job |
| `cron.disable` | `{id}` | Disable cron job |
| `cron.trigger` | `{id}` | Manually trigger cron job |
| `cron.cancel` | `{id}` | Stop currently-running executions (`{cancelled: N}`) without deleting the job |
| `cron.history` | `{id}` | Get run history |
| `cron.complete` | `{run_id, status?, summary?, caller_tab_id?, session_binding_nonce?, human_confirmed?}` | Record `success` (default) or `failed`. The owning tab supplies its binding nonce. A local human without tab identity confirms with `--yes`. |
| `services.list` | `{kind?, enabled?}` | List registered services (cron + daemon). |
| `services.create` | `{name, kind:"daemon", health_mode, ...}` | Register a daemon-kind service. Same body shape as `POST /api/services`. Returns `{service, token}`; rejects non-daemon kinds with `-32602` (use `cron.create` for cron jobs). |
| `services.get` | `{id}` | Get one service (with latest health snapshot). |
| `services.update` | `{id, ...patch}` | Sparse update; same fields as `PUT /api/services/{id}`. |
| `services.delete` | `{id}` | Delete service + its push token + activity. |
| `services.regenerate_token` | `{id}` | Rotate push token. Returns `{token}`. |
| `activity.list` | `{source?, since?, limit?}` | Recent activity events (push / health / peer / cron). Default `limit=500`. |
| `bridge.send` | `{text, chat_id?, service?, append?, type?, file?, caption?, filename?}` | Send message or media to an external service (Telegram). `type`: `text`/`photo`/`document`/`voice`/`animation`/`video`/`sticker`. `file`: absolute media path. `append`: concatenate to the previous message. |

Plan-bound Workers use signed peer routes, never arbitrary Git remotes. `POST /api/mesh/worker-dispatch` provisions after repo/base preflight; `worker-lane-bundle` requires the bound attempt, accepted SHA, and Full access. Origin `plan.task.merge_remote_lane` verifies the bundle after review.

A `team pair` mints its Team with the two launch attempts it reserves and holds a lease on that exact reservation. When a leased attempt starts, is held, or the pair rolls back, the lease retires and the Team becomes ordinary. When a leased attempt reaches its terminal startup deadline, the closing tab sweeps the lease and removes that exact Team, only while it is still forming, empty, and free of any member the reservation never claimed. Normal, active, adopted, manually created, nonempty, and mismatched Teams are never touched, and `team.close` is unchanged.

`team.adopt_agent` and the `agent.spawn` / `tab` creation `{team_id, creator_tab_id}` pair share one membership check: the caller tab must exist, carry that `team_id`, and sit in the Team's workspace, and the Team must have a live anchoring Orchestrator; any failure refuses before the tab is created or mutated. `team.adopt_agent` additionally refuses a missing tab, a tab already bound to a Team, and a role-bearing tab — a role- or plan-task-bound spawn derives its Team from that binding, so `agent.spawn` rejects `team_id` combined with `role` or `plan_task`.

For `team.rename`, the host credential without selected tab context uses the trusted direct-user path; a tab credential always supplies its own caller. Destructive `team.close` requires a caller tab or a matching `force: true` and `confirm` echo; HTTP Team close applies the same body rule without a caller-tab header. `team.adopt_plan` requires a non-empty caller belonging to the destination Team as its Orchestrator or planner-profile Manager; missing callers, Workers, and foreign tabs are rejected before mutation. Adoption keeps the structured `team_already_has_active_plan` conflict when the Team owns another active plan. Events emit only after persistence succeeds.

Plan writes require the live bound session of the Plan owner or Planner. They, and a Planner-authored `plan.create` from a live launch presenting its own nonce, wait on the binding event through the startup deadline without blocking the HTTP runtime. On expiry HTTP returns `503` with `{ "type": "session_binding_pending", "retryable": true }`; the socket error carries the same type and retryability in `data`. A settled launch without a registered session remains the distinct `plan_binding_session_unregistered` error on both transports. Pending status never authorizes the mutation.

<!-- revision: 68 -->

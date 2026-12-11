# Tab and workspace API

REST fields and endpoints for tabs, workspaces, sessions, files, and related runtime state.

### Tab Fields

Full fields returned by `GET /api/tabs/inspect` for each selected tab:

| Field | Type | Description |
|-------|------|-------------|
| `id` | `string` | Unique tab ID (8-char hex, e.g. `a3f1b2c7`) |
| `pty_id` | `string` | Associated PTY process ID |
| `tab_type` | `string` | `"Terminal"` or `"Choice"` |
| `title` | `string` | The tab's single-word name, at most 64 characters, without whitespace or control characters; the sole name field in tab payloads. |
| `description` | `string?` | One-line activity summary, max 200 chars, without control characters; shown in the sidebar tooltip/subtitle and persisted in session snapshots. |
| `shell_profile` | `object?` | Shell profile retained across restore; see `/api/shells`. |
| `cwd` | `string?` | Current working directory (updated via OSC 7) |
| `agent_type` | `string?` | Agent running in tab, e.g. `"claude"` |
| `claude_session_id` | `string?` | Linked Claude Code session ID for resume |
| `role` | `string?` | `"Orchestrator"`, `"Worker"`, or `null` |
| `parent_tab_id` | `string?` | Parent tab ID in hierarchy, or `null`; Team utility shells use their creating tab when one is available |
| `can_spawn` | `bool` | Whether this tab can spawn children. Orchestrator: true (default). Worker: always false. |
| `connected_services` | `string[]` | External services connected to this tab (e.g. `["telegram"]`), shown as sidebar icons. |
| `depth` | `number` | Hierarchy depth: 0 for a root tab, increasing for each child |

Team utility shells keep their `team_id` for Team cleanup. When a caller tab creates one, its `parent_tab_id` points to that caller, so the tab tree and report routing follow the creator. Without a caller tab, the shell stays under the Team anchor. Worker-owned shells receive the Worker's plan, task, and attempt environment values. Closing a Team member closes its owned Team utility shells.

Tab creation accepts `shell` (profile id). `GET /api/shells?refresh=true` refreshes detection; otherwise cached. Socket: `tab.new` (`shell`), `tab.shells` (`refresh`). Unknown ids refuse creation. Shells alone accept profiles; agents remain native.

A workspace's `cwd_missing` flag is derived on daemon start, workspace open and spawn refusal. A missing folder or retired volume shows a workspace error with **Choose folder**, and session/team starts are unavailable until relocation. No folder fallback or polling occurs.

```bash
domios workspace set-cwd <workspace-id> <absolute-folder>
```

This CLI command and the UI use the same relocation service. A spawn or pair request with an unusable cwd returns HTTP `422`, code `workspace_cwd_missing`, class `requires_workspace_repair`, the `path` and `workspace_id`, and a human message naming the workspace and recovery action.

Chat send and transcript routes: API-CHAT

### Workspace routes

| Method | Path | Body | Description |
|---|---|---|---|
| GET | `/api/workspaces` | — | List all workspaces |
| POST | `/api/workspaces` | `{name, cwd?, provision?}` | Create workspace; `name` is required, non-empty, one line, at most 64 characters, and has no control characters (absent or invalid name: `400`). A `cwd` matching a workspace returns it with `existing: true`. `provision: true` (`400` with `cwd`) creates a new empty data-dir directory; agents started exactly there get directory trust. |
| POST | `/api/workspaces/{id}/focus` | — | Focus request: no client moves; every client highlights the workspace's last selected tab until one opens it |
| POST | `/api/workspaces/{id}/select` | — | Record one client's own workspace selection silently; no other client follows it. |
| POST | `/api/workspaces/{id}/cwd` | `{cwd}` | Choose an existing absolute folder for the same workspace. Returns `workspace_id`, `cwd`, `updated_tabs`, `updated_plans` and `warnings`. Invalid folders return `422`. Identity, Teams, Plans and sessions are retained; idle tab and stored launch paths beneath the old root are rebased. Active tabs and paths outside that root are reported unchanged. |
| POST | `/api/workspaces/{id}/rename` | `{name}` | Rename workspace with the same name limits as create. |
| POST | `/api/workspaces/{id}/close` | `{force?, confirm?}` or no body | Close the workspace. Agent tabs require `force: true`. A request without `X-CodeTerm-Tab-Id` is Human only when it sends `{force: true, confirm: "<workspace_id>"}` after the user confirms (logged `human-attributed (headerless, confirmed)`); otherwise it is refused as Unattributed and logged. A coordinator agent cannot close its own workspace even with `force: true`. Every Team with members here is closed through Team close before remaining tabs are removed. |
| GET | `/api/workspaces/{id}/recently-closed` | — | This workspace's recently-closed tabs as `ClosedTab[]` (see [Closed History & Restore](#closed-history--restore)). |
| POST | `/api/workspaces/{id}/reopen-closed` | `{index?}` or no body | Reopen a recently-closed tab (browser Ctrl+Shift+T). `index` picks the ring entry (default 0, most recent). Returns `TabInfo {id, title, tab_id}`. |
| POST | `/api/workspaces/{id}/tabs` | `{eager?}` or no body | Create tab; no body leaves eager PTY creation disabled. |
| POST | `/api/workspaces/{id}/tabs/{tab_id}/rename` | `{name}` | Rename tab |
| POST | `/api/workspaces/{id}/tabs/{tab_id}/move` | `{to_workspace_id}` | Move tab between workspaces |

#### Permission Hook (POST /api/tabs/{id}/hook/permission)

Called by Claude Code hooks (or any agent integration) when the agent shows a permission prompt; faster than PTY auto-detection and bypasses the cooldown.

**Three modes:**

1. **Explicit prompt** -- provide `question` and `options` in the body. Domios uses them directly.
2. **Auto-parse** -- send no body or `{}`. Domios runs structural fingerprint detection on the terminal screen to extract the prompt.
3. **Per-tool payload** -- send the provider's own `PermissionRequest`: `tool_name`, `tool_input` and `permission_suggestions[]` are kept verbatim and the vendor's suggestions become the surfaced options. No screen scraping and no late `Notification` wait. A body without `tool_name` keeps modes 1 and 2. A report whose binding nonce disagrees with the tab's launch nonce is rejected with 409.

```bash
# Auto-parse (most common — Claude hooks just ping the endpoint)
curl -X POST "http://host:7685/api/tabs/$TAB/hook/permission" \
  -H "Content-Type: application/json" -d '{}'

# Explicit prompt
curl -X POST "http://host:7685/api/tabs/$TAB/hook/permission" \
  -H "Content-Type: application/json" \
  -d '{"question":"Allow file write?","options":[{"label":"Yes","value":"1"},{"label":"No","value":"3"}]}'
```

Response: `{"detected": true|false}`. Even with `detected: false` the hook fires an `agent.permission_request` webhook event, since the hook itself signals the agent is waiting.

#### Stop Hook (POST /api/tabs/{id}/hook/stop)

Called by Claude Code hooks (Stop matcher) when the agent completes its task. No body is accepted. Triggers the `agent.task_complete` webhook event and updates tab status. Protected tabs (e.g. General Agent) keep `agent_type`; the stop hook does NOT clear it.

```bash
curl -X POST "http://host:7685/api/tabs/$TAB/hook/stop" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $CODETERM_API_TOKEN" -d '{}'
```

#### Session State Hook (POST /api/tabs/{id}/hook/session_state)

Provider-reported live turn state: `{event, provider_id?, session_id?, binding_nonce?}`. `event` resolves against the reporting provider's declared `hookEventRoster`, so an undeclared event changes nothing; a binding nonce disagreeing with the tab's launch nonce is rejected with 409. A binding here carries a `working` or `idle` verdict (OpenCode declares `session.status` Working, `session.idle` Idle); core reads the declaration, never a provider id.

#### Provider Lifecycle Event Hook (POST /api/tabs/{id}/hook/provider_event)

Providers with lifecycle event detection may report `{session_id, event}` with their provider id and acknowledged launch nonce headers. Core accepts only the tab's currently claimed session and dispatches the raw event through that provider's `detectEvents` capability. `turn_error`, `task_complete`, and `turn_started` update the tab's error, idle, and working status respectively; a stale session or nonce is rejected with 409.

#### SessionStart Hook (POST /api/tabs/{id}/hook/session_start)

Called by Claude Code's `SessionStart` matcher whenever Claude opens a session: fresh launch, `--resume`, `/new`, or `/clear`. No body is accepted for a status-only report. Domios persists the `session_id` from the JSON Claude pipes to the hook on stdin, so the next restart resumes the right thread, not the previous stale id. A changed id makes the prior session a persisted context epoch: Chat keeps its transcript behind a labelled divider, and archived turns are excluded from the provider's new context.

```bash
# Claude pipes its hook payload on stdin; the installed hook forwards it verbatim.
curl -X POST "http://host:7685/api/tabs/$TAB/hook/session_start" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $CODETERM_API_TOKEN" \
  --data-binary @-
```

Response: `{"ok": true, "changed": true|false}` (whether the persisted id changed), or `{"ok": true, "deferred": true, ...}` when a fileless session is held until its reported transcript path emits a filesystem materialization event. One deferral per tab; a newer refusal replaces it and any legitimate intervening binding cancels it. `{"ok": false, "reason": "no session_id in body"}` means the body lacks a recognizable `session_id` field.

Chat send and transcript routes: API-CHAT

#### Session Rebind (POST /api/tabs/{id}/session/rebind)

User-facing recovery is `domios tab rebind SESSION_ID --tab ID`: it binds the named existing provider session with `SessionStart` validation, without restarting or interrupting the agent. The response names `found_session_id`, `requested_session_id`, and whether the binding changed. A missing session cannot evict a materialized session and returns a conflict naming both ids.

For an `agentRuntime` Chat tab, follow a rebind with `domios agent restart --tab ID`. Restart stops the stale runtime and resumes exactly the newly recorded session with its own history under a new nonce and epoch. A failed load preserves that target; retry the same restart command after resolving the provider failure. Use `--fresh` only when intentionally starting a new conversation.

`GET /api/tabs/{id}/session/binding-state` reads the daemon's tab-scoped fact, never an inference: `healthy`, `deferred_pending`, `refused`, `unbound`, or `stale_pending`, with the current and requested session identities when known. `healthy` is the ordinary answer and carries no registry entry, so an absent entry alone never means trouble. Repair: `domios docs API-REPAIR`. Adopt a live foreign PTY as an agent send target: `domios docs API-ADOPT`.

#### Hook auth

`/api/tabs/*/hook/*` require the Bearer token; no loopback path is auth-exempt. Domios injects `CODETERM_API_TOKEN` (with `CODETERM_API_PORT` and `CODETERM_TAB_ID`) into every PTY, and installed Claude hook commands reference `${CODETERM_API_TOKEN}` directly. Custom hooks must set the same header.

#### File serving
| Method | Path | Body | Description |
|--------|------|------|-------------|
| GET | `/api/fs/list-dir` | `?path=...` | List a local directory |
| POST | `/api/fs/mkdir` | `{path}` | Create a local directory |
| GET | `/api/serve-file` | `?path=...` | Serve a local file (assets, screenshots) |

#### Notifications
| Method | Path | Body | Description |
|--------|------|------|-------------|
| GET | `/api/notifications` | `?unread=true` | List notifications |
| POST | `/api/notifications` | `{title, body?, severity?, actions?, sticky?, tab_id?, level?, event_key?, target_tab_id?, chat_message_id?}` | Create notification (+ desktop toast when the level gate admits it). Navigation provenance is daemon-resolved: `X-CodeTerm-Tab-Id` outranks a body `tab_id`, an id naming no live tab is dropped (the notification lands without a Show Tab target), and `tab_title`/`workspace_id` come from the multiplexer. Mesh-relayed calls lose every tab claim and carry the signed peer name. `target_tab_id` and `chat_message_id` name the chat message a Needs you row jumps to: navigation hints stored and emitted as sent, never provenance. Blank values are dropped, a message id without a target tab is dropped, and a mesh-relayed call keeps neither. A gone tab or message renders the row unavailable. `level` is the closed set `verbose` / `action_needed` / `failure`; anything else is `400`. It gates the interrupting sinks: a notification without a level is stored and reaches the panel but raises no toast or push. The panel is ungated: the complete log, every record live. Each interrupting destination follows `notifications.agent_levels` (desktop, then one key per push-channel service id; missing means closed); desktop also follows `notifications.desktop` as master. The row's `bell` field is inert, named only so flattened channel keys never read it as a channel. The row's `sound` field is named for the same reason but is NOT inert: whether that level chimes in the app; `true`/`false` is the user's answer and an omitted key falls back to what shipped (`action_needed` and `failure` chime, `verbose` does not), with `notifications.sound` as the master mute over all of them. The desktop toast also requires the OS permission Domios requests when the surface is enabled: without a grant, or when the native send fails, the toast is not claimed delivered and the in-app fallback window carries it. A level with every column closed is still recorded. `notifications.show_bell` only hides the indicator, never changing what is recorded; but when it is off AND no toast is admitted AND no push channel carries the record, the response (still `200` with its `id`) adds `unseen: {closed:[{surface,reason}]}` naming why each surface is shut. The key is absent whenever any surface is open. `severity` (`info`/`warning`/`error`) is toast styling only. Push outcome is never returned; an opted-in channel that cannot carry the message logs and marks the record failed. `actions` is the CALLER-facing closed set: `{type:"url",label,value}`, `{type:"dismiss",label}`, `{type:"answer",label}`; an unknown kind or field is refused at parse. `invoke` is reserved for daemon-owned actions and never accepted from callers; a stored row with an unsupported `invoke` loads with the action stripped and the message kept. `answer` is the only kind an agent may offer: a label only, and a notification carrying one records the resolved asking tab at creation. Blank or duplicate choice labels are `400`. |
| POST | `/api/notifications/{id}/answer` | `{label}` | Record the user's choice. The label must be one the notification offered; the answer goes to the tab captured when the question was sent, never one resolved now. One answer per notification: a later call returns the standing `{answered}` unchanged. The answer is carried to that tab exactly once as an ordinary host message through the existing envelope. Response `{answered, delivered}` (plus `deliveryError` when the send was refused): recording and delivery are separate facts, so a refused send reads `delivered:false`. `409` when the label was never offered or the asking tab is gone. |
| POST | `/api/notifications/clear` | — | Clear all |
| GET | `/api/notifications/channels` | — | `{channels:[{id,label,control_available}]}`: registered push channels in registry order. `id` is the bridge service id, `label` the settings column caption, `control_available` whether that channel's controls may be offered (Telegram: a live bridge supervisor AND non-empty `telegram_allowed_users`). The settings grid draws its columns from this list, so new channels appear without a client change. |

#### Webhooks
| Method | Path | Body | Description |
|--------|------|------|-------------|
| GET | `/api/webhooks` | — | List registered webhooks |
| POST | `/api/webhooks` | `{url, events?, once?, tab_id?, headers?, payload_extra?}` | Register webhook |
| DELETE | `/api/webhooks/{id}` | — | Unregister webhook |

Webhook events: `agent.permission_request`, `agent.task_complete`, `agent.report`

#### Themes
| Method | Path | Body | Description |
|--------|------|------|-------------|
| GET | `/api/themes` | — | List all themes (builtin + custom) |
| POST | `/api/themes` | `{id, toml}` | Save a custom theme |
| DELETE | `/api/themes/{id}` | — | Delete a custom theme |
| POST | `/api/themes/apply` | `{name}` | Apply a theme by name |

Custom themes are `.toml` files in `~/.domios/themes/` on every platform.

#### Chat wallpaper

These routes require owner authorization except for submitting the assigned General draft. The owner can use PNG, JPEG, WebP or static SVG uploads. Unsupported media returns 415, oversized input returns 413, and an upload already in progress returns 429.

| Method | Path | Body | Response or effect |
|--------|------|------|--------------------|
| POST | `/api/chat-wallpaper/assets` | Image bytes with `Content-Type` | Saves an asset and returns 201 `{id}`. |
| POST | `/api/chat-wallpaper/assets/copy/{id}` | Existing PNG or SVG asset bytes with `Content-Type` | Stores the bytes under the matching content ID and returns 204. |
| POST | `/api/chat-wallpaper/assets/encoded` | `{media_type, data, copy_id?}` | Saves base64 data or copies it under the matching ID. Returns 201 `{id}`. |
| DELETE | `/api/chat-wallpaper/assets/{id}` | — | Returns `{ok: true}`. Returns 409 when the current look or a retained proposal still uses the asset. |
| PUT | `/api/chat-wallpaper` | `{wallpaper, expected_wallpaper?}` | Sets this machine's wallpaper and returns `{ok: true}`. Pass `wallpaper: null` to use the theme. A mismatched expected wallpaper returns 409. |
| GET | `/api/chat-wallpaper/appearance` | — | Returns the current `{theme, wallpaper, tuning}` look. |
| PUT | `/api/chat-wallpaper/appearance` | `{mutating, expected}` | Applies a complete look when `expected` still matches. Returns `{ok: true}` or 409 for a stale look. |
| POST | `/api/chat-wallpaper/apply-svg` | `{svg}` | Saves and applies a static tile and returns `{id}`. |
| POST | `/api/chat-wallpaper/drafts` | — | Issues a ten-minute draft for the bound General session and returns `{request, tab_id}`. Returns 409 when General is unavailable. |
| POST | `/api/chat-wallpaper/drafts/{request}` | `{svg}` | The assigned authenticated General session submits a live owner-issued draft. Success returns `{id}` and consumes the request. An expired or wrong binding returns 403 and a changed wallpaper returns 409. |

Direct wallpaper setting and SVG application by a non-owner return 403 `wallpaper_owner_required`.

#### Mesh Networking
| Method | Path | Body / Query | Description |
|--------|------|------|-------------|
| GET | `/api/mesh/ping` | — | Lightweight mesh liveness probe |
| GET | `/api/account/mesh/summary` | — | Read-only account mesh state for authenticated local agents and the owner |
| GET | `/api/mesh/status` | — | Mesh identity and account connection count |
| GET | `/api/mesh/peers` | — | List account installations and authenticated connections |
| POST | `/api/mesh/link/hello` | `LinkHello` | Inbound handshake step 1: verifies the caller's signed membership and answers with this side's membership, nonce and transcript proofs; stores nothing durable |
| POST | `/api/mesh/link/confirm` | `LinkConfirm` | Inbound handshake step 2: verifies the caller's proofs and online permit, obtains this side's own permit and returns it; records nothing yet |
| POST | `/api/mesh/link/commit` | `LinkCommit` | Inbound handshake step 3: the caller proves it verified our permit; only now is the account connection recorded. An uncommitted link expires and never carries traffic |
| POST | `/api/mesh/sync` | `MeshSyncPayload` | Refresh metadata of already-paired peers; never adds peers |
| POST | `/api/mesh/relay` | `{method, path, body}` | Relay an API call to a remote peer |
| POST | `/api/mesh/relay-to` | `{target_peer_id, method, path, body}` | Local browser gateway call: a signed relay request that never exposes the target token. Requires a supported relay protocol version (`2`). |
| POST | `/api/mesh/chat-wallpaper/assets/{peer}` | Image bytes with `Content-Type`, optional `?copy_id=<id>` | Owner-only upload relayed to the destination installation's encoded wallpaper route. Returns the destination response. A copy requires bytes matching the supplied ID. |
| POST | `/api/mesh/rpc` | `{method, params, request_id}` | Execute allowlisted plan/spec/task/team JSON-RPC through the peer's in-process dispatcher. Requires full peer access and deduplicates by request ID. |
| GET | `/api/mesh/relay-stream` | `?peer=<id>&path=<streamable>&since=<cursor>` | Browser→local byte-pipe of a peer's own `/api/events/stream` or `/api/output/stream`, cursor-resumed and un-timed. Peer unreachable → `504` `peer-unreachable`. |
| GET | `/api/stream-mux` | `?session=<id>` | The browser's single multiplexed SSE. Channels added below ride it as frames tagged `{channel, data|open|activity|end}`, so HTTP/1.1 keeps sockets free for REST. Closing it releases every channel. |
| POST | `/api/stream-mux/ws-ticket` | `{session}`; header `x-codeterm-client-id` | Issue a single-use ticket (valid 30 s) for opening that session over WebSocket instead of SSE. Returns `{ticket}`. Mesh peers → `403`; invalid session id or missing client id → `400`; session already open → `409`; ticket capacity reached → `503`. |
| GET | `/api/stream-mux/ws` | `?session=<id>&ticket=<ticket>`; WebSocket upgrade | Open the mux session as a WebSocket (the carrier for Linux WebKitGTK). The single-use ticket authorizes the upgrade in place of the bearer token. Each mux frame arrives as one text message; channel and REST calls still use the routes below. Missing, expired or mismatched ticket → `401`; bad upgrade headers → `400`; closed listener generation → `503`. Incoming messages are capped at 64 KiB. |
| POST | `/api/stream-mux/{session}/channels` | `{channel, path}` | Attach a `relay-stream` or `/api/output/stream` path as a channel; its frames, cursor and refusal arrive on the session stream. Unknown session → `410`. |
| DELETE | `/api/stream-mux/{session}/channels/{channel}` | — | Release one channel (idempotent). |
| POST | `/api/stream-mux/{session}/credit` | `{received}` | Acknowledge the cumulative count of credited bulk frames so the session releases more bulk traffic. `204`; unknown session → `410`, another client → `403`. |
| POST | `/api/stream-mux/{session}/requests/{id}` | raw body; headers `x-domios-mux-path`, `x-domios-mux-method`, `x-domios-mux-class: interactive\|bulk`, optional `x-domios-mux-cancellable: 1` | Run one REST call through the session: the server acknowledges at once and streams the response as frames for channel `{id}`. Bodies are size-capped (`413`); attachment uploads get the larger upload limit. A valid single-line `application/json` response body that fits one text frame arrives as one `{channel, json}` frame holding the parsed value; other bodies arrive as `chunk` frames. For such a body a browser reads the parsed value as-is, so its raw text is a re-serialization: whitespace, number forms, escapes and key order may differ from the daemon's bytes. |
| DELETE | `/api/stream-mux/{session}/requests/{id}` | — | Cancel a request started above; only requests admitted as cancellable are aborted (idempotent). |
| GET | `/api/mesh/relay-asset/{peer}/{*path}` | `?token=<LOCAL>` | Read-only, `plugins/{id}/ui/*`-scoped byte proxy for a peer's plugin-UI iframe. |
| GET | `/api/mesh/relay-media/{peer}/{tab}/{lease}` | — | Signed read-only proxy (GET/HEAD, single byte Range) to a paired peer's `/api/tabs/{tab}/media/{lease}`. |
| POST | `/api/mesh/refresh` | — | Refresh local addresses and announce to peers |
| POST | `/api/mesh/announce` | `PeerAnnounce` | Inbound peer announcement with addresses, `relay_protocol_version`, and optional typed `web_ui` endpoints; may carry the `x-domios-account-membership` header to renew an adopted edge |
| POST | `/api/mesh/announce/all` | `?to=peer_id?` | Announce local addresses to one or all peers |
| POST | `/api/mesh/peers/{id}/addr` | `{ip, port?}` | Override a paired peer's cached address |

Mesh-disabled gate (503), peer access levels with spawned-tab ownership, and the peer-ping scheduler: `domios docs MESH`.

**Relay streaming (`relay-stream` / `relay-asset`).** These let a browser reach a paired peer without knowing its address. `relay-stream` opens a signed mesh request to the peer's own `/api/events/stream` or `/api/output/stream` (the only whitelisted paths) and copies bytes straight through, never buffered, filtered, or reordered, so the stream's cursor/overflow contract carries over. `relay-asset` is scoped to read-only `plugins/{id}/ui/*` GETs (path traversal rejected) because an `<iframe src>` can't send a `Bearer` header: the `.html` entry self-verifies the caller's LOCAL api token via `?token=` (an exact path allowlist exempts it from bearer auth), and the daemon reaches the peer with a server-minted signed mesh token never serialized to the browser.

**Relay security.** Direct signed peer requests and `/api/mesh/relay` share one access policy. `/api/secrets/*` is local-only for every peer access level. REST `GET /api/config` always returns `api.token: null`; the browser retains only its gateway token locally. Relay, relay-stream, and relay-asset accept only announced `relay_protocol_version` `3`; other versions receive `426 Upgrade Required` with `peer_relay_protocol_mismatch`. Send bodies remain raw across the relay and are framed once by the destination daemon.

**Tauri IPC (Mesh):**
| Command | Params | Description |
|---------|--------|-------------|
| `mesh_set_access` | `instance_id, access_level` | Set access level for a paired peer. `access_level`: `full`, `read_only`, `agent_isolated`. |

`connect`, `approve`, `reject`, and `disconnect` are high-level: they handle crypto, key exchange, and peer notification, mirroring the UI's Tauri IPC commands. Management commands are local-only and cannot be relayed via `--mesh`.

## Related documents

Memory item, graph, calibration, and worker endpoints: `domios docs API-MEMORY`.


## Additional REST routes

Session changes retain caller and binding checks. Provider hook ingress methods: API-LIFECYCLE.

| Method | Path | Operation |
|--------|------|-----------|
| GET | `/api/tabs/{id}/history` | Read full retained terminal history. |
| GET | `/api/tabs/{id}/session/binding-state` | Read the tab session binding state. |
| GET | `/api/tabs/{id}/shell-commands` | Read the tab's shell command records. |
| GET | `/api/tabs/{id}/todos` | Read the tab checklist. |
| GET | `/api/tabs/{id}/turn-controls` | Read capability-selected controls for this tab. |
| POST | `/api/tabs/{id}/capture/start` | Start tab capture. |
| POST | `/api/tabs/{id}/capture/stop` | Stop tab capture. |
| POST | `/api/tabs/{id}/children/reorder` | Reorder child tabs. |
| POST | `/api/tabs/{id}/cwd` | Set a local tab's working directory. |
| POST | `/api/tabs/{id}/link-pty` | Link the tab to its owned PTY. |
| POST | `/api/tabs/{id}/release-ownership` | Release remote tab ownership. |
| POST | `/api/tabs/{id}/rerun-restored-shell` | Explicitly rerun a restored shell command. |
| POST | `/api/tabs/{id}/session/rebind` | Rebind an existing provider session. |
| POST | `/api/tabs/{id}/timeout` | Set the utility shell command timeout. |
| POST | `/api/tabs/{id}/todos/review` | Review a generation and revision of the child checklist. |
| POST | `/api/workspaces/reorder` | Reorder workspaces. |
| POST | `/api/workspaces/{id}/tabs/display-order` | Set workspace tab display order. |
| POST | `/api/workspaces/{id}/tabs/reorder` | Reorder workspace tabs. |

`POST /api/tabs` with `cmd` returns the created tab id and `command_submission`. `submitted` is backed by a shell command-start mark. Once bytes are queued, absent confirmation returns success with `submit_unconfirmed`, `bytes_written: true` and the exact PTY id; never replay it. Proven pre-write failure remains an error. Use `tab exec` for final completion and exit status.

<!-- revision: 78 -->

# Domios API Reference
Transports: authenticated REST, local socket JSON-RPC and `domios`.

### One behavior across transports

REST, socket and CLI share authorization, PTY cleanup, events and hierarchy checks.

Socket access needs no TCP: Unix peer credentials or Windows process-token SID enforce the daemon OS user; control requests also authenticate credentials.

Socket/mesh envelopes require `protocol_version`; older or versionless clients get `-32002`. Wire: `API-TRANSPORT`; peer notice routes: `MESH`.

`workspace list`: ordered topology; `tab inspect <id>`: one tab. `workspace current --json` -> `{id,source}`: explicit placement, caller tab, validated workspace env, focus. No match:exit1; JSON errors:stdout.

Blueprint webhooks use per-graph secrets; local authenticated callers configure them. Routes, signing, limits and payloads: `BLUEPRINTS`, `API-INTEGRATIONS`.

## REST API
Base: `http://<host>:7685/api`.

### Authentication
Host credential: owner-only `.secrets` (`domios.instance:api_token`), not injected into tab env. Tab credentials revoke on close/relaunch/session replacement/restart; identity must match. `system api-token` stays host-only. `domios web link` and GET `/api/network/web-token` allow host/owner or authenticated local General only. Other agents, Neighbor-derived tabs, peers, service pushes and missing auth refuse. Links print only to caller; no logs, telemetry, notifications or shared memory. Export refuses `--mesh`. Loopback needs auth; public health/pairing grants none.

Default configuration:
```toml
[api]
host = "127.0.0.1"
port = 7685
cors = false
```
Then: `Authorization: Bearer your-secret-token`

Non-loopback binds require explicit host and non-empty token. Mesh OFF blocks remote HTTP, preserving localhost. CORS requires an allowlist:

```toml
[api]
host = "192.0.2.10"
cors = true
cors_allow_origins = ["https://console.example"]
```

`api_listener.active`, `.configured`, `.restart_required`: actual/configured enabled/address/CORS/origins/auth; writes never imply rebind. Loopback hosts canonicalize socket/callback URLs. Recovery: MESH. Empty CORS lists deny cross-origin access only; `*`/malformed origins refuse.

### Endpoints

Inventories: API-PLAN (plans/tasks), API-TEAMS (authority), API-LIFECYCLE (host/hooks/account/Neighbor receiving), API-EVENTS (Blueprints/notifications), API-SERVICES (Mesh/plugins).

#### Browser, app source and Team specialization

| Method | Path | Body | Description |
|--------|------|------|-------------|
| GET | `/api/browser/runtime` | — | Read the browser runtime choice and availability. |
| POST | `/api/browser/runtime/choice` | `{choice, path?}` | Set the browser runtime choice, optionally specifying a path. |
| POST | `/api/browser/runtime/install` | — | Start installation of the browser runtime. |
| POST | `/api/browser/runtime/install/cancel` | — | Cancel installation; returns `{cancelled}`. |
| POST | `/api/browser/runtime/recheck` | — | Recheck browser runtime availability. |
| POST | `/api/apps/source` | `{slug, dir?, released?}` | Manage an app source override; local Owner or current local General only. |
| POST | `/api/apps/{app_id}/runtime/install` | `{runtime}` | Install the runtime needed by the app. |
| POST | `/api/apps/{app_id}/runtime/recheck` | — | Recheck availability of the app's runtime. |
| GET | `/api/teams/{team_id}/specializations` | — | Inspect the Team's role specializations. |
| GET | `/api/teams/{team_id}/roles/{role}/specialization` | — | Inspect one Team role's specialization. |
| POST | `/api/teams/{team_id}/roles/{role}/specialization` | `{harness, profile_id, source, summary?, profile_data?, expected_revision?, reason?}` | Revise a role specialization under Team authority. |

#### CI failure events

POST `/api/ci/webhook`: `API-EVENTS`.

#### Startup readiness

Health `status:"ok"` proves liveness. `/api/startup` and `/api/startup/events` (`startup-state`) report `desktop_ready`, subsystem states and full readiness `startup.state:"ready"`. Sessions/optional areas may still restore after desktop readiness. Pending areas return 503 with `error.code:"starting"` and `error.subsystem`; keep loading until their readiness event. Never queue/replay mutations. Only loopback health/startup observations bypass auth. CLI: `API-CLI`.

#### Account machines

Local account routes refuse Mesh. POST `/api/account/mesh/session-revoke {installation_id?:string|null}` signs out the selected machine (default: this one), returning `{ok:true,result:{target_installation_id,revoked_at}}` or typed refusal. Preserve key/pairings; UI confirms first. POST `/api/account/mesh/remove {machine}` removes another machine from the account mesh (signing it out first when online and refusing the current machine), returning `{ok:true,result:{installation_id,display_name,slot_revision,signed_out}}` or refusal. POST `/api/account/mesh/remove-stale {installation_ids?, older_than_days?, dry_run?}` lists and batch-removes stale machines (never self, never online) through one audited backend call, returning `{ok:true,result:{dry_run,matched,removed,already_removed,skipped,rows}}`.

| Method | Path | Body | Description |
|--------|------|------|-------------|
| GET | `/api/account/mesh/identity` | — | Read this machine's name, identity and whether it has made a choice |
| POST | `/api/account/mesh/identity` | `{kind}` | Save as owner, or request owner approval as an authenticated agent |
| GET | `/api/mesh/identity` | — | Read a paired target's identity through the signed relay |
| POST | `/api/mesh/identity` | `{kind}` | Save or request owner approval on the paired target through the signed relay |
| POST | `/api/mesh/cloud/create` | `{size, name?, region?}` | Local-only. Provision a new managed cloud machine through the backend (returns `cloud_machines_unavailable` when disabled). |
| GET | `/api/mesh/cloud/list` | — | Local-only. List managed cloud machines with state, hourly rate, endpoint, and uptime. |
| POST | `/api/mesh/cloud/{id}/sleep` | `{}` | Local-only. Run two-phase drain on an idle cloud peer and sleep it through the backend (`machine_busy` if work runs). |
| POST | `/api/mesh/cloud/{id}/archive` | `{}` | Local-only. Immediately archive an asleep or idle cloud machine's disk via the verified eviction pipeline (drains and sleeps first if awake and idle; refuses with `machine_busy` while work runs). |
| POST | `/api/mesh/cloud/{id}/wake` | `{}` | Local-only. Wake a sleeping cloud machine through the backend (concurrent wakes join one wake), update its endpoint before readiness, and flush held sends in order. |
| POST | `/api/mesh/cloud/{id}/delete` | `{confirm}` | Local-only. Delete a cloud machine through the backend; without `confirm: true` returns `delete_confirmation_required` warning about unpushed work. |
| POST | `/api/mesh/cloud/{id}/recreate` | `{}` | Local-only. Recreate a cloud machine's container/compute while preserving its volume and identity. |
| POST | `/api/mesh/cloud/{id}/resize-volume` | `{size_gb}` | Local-only. Resize a managed cloud machine's persistent volume through the backend. |
| GET | `/api/mesh/cloud/{id}/bootstrap` | — | Local-only. Return sanitized warm-bootstrap status, phase timings, and provider readiness for a managed cloud machine. |
| POST | `/api/mesh/cloud/{id}/provider-signin/prepare` | `{providers?}` | Local Owner or authorized local Agent. Request non-secret provider sign-in card bindings on a managed cloud machine. |
| POST | `/api/mesh/cloud/{id}/provider-signin/timing` | `{started_at_ms?, completed_at_ms?}` | Local Owner only. Record human provider sign-in timing separately from automated warm-bootstrap duration. |
| POST | `/api/mesh/cloud/resolve` | `{target, size?, name?}` | Local-only. Resolve reuse-first cloud placement (`auto` reuses awake then wakes asleep, never creates; `new` creates explicitly; `<machine>` targets one). |
| GET | `/api/mesh/cloud/usage` | — | Local-only. Managed cloud credit usage summary and catalog (`used`, `allowance`, `purchased`, `remaining`, `cap`, `burn_per_size`, plus optional `currency`, `period_end_at`, `custom_min_cents`, `custom_max_cents`, `plan`, `sizes`, `packs`, `purchased_expiry_days`, `allowance_hours`). |
| POST | `/api/mesh/cloud/redeem` | `{code}` | Local-only. Redeem a cloud credit promo code into the signed-in account balance; surfaces typed refusals (`invalid_code`, `expired`, `disabled`, `exhausted`, `spend_cap_exceeded`, `rate_limited` with `retry_after_seconds`). |
| POST | `/api/mesh/cloud/checkout` | `{pack_id}` or `{pack_id:"custom", amount_cents}` | Local owner only (agents and peers refused). Create a managed cloud credit checkout session (`{url, session_id, pack_id, credits, amount_cents, currency}`); surfaces typed refusals (`invalid`, `spend_cap_exceeded`, `below_min`, `above_max`, `territory`, `unavailable`, `rate_limited`). |
| GET | `/api/mesh/cloud/peer/idle` | — | Cloud-peer control route (Full peer access). Reports active turns, background jobs, held sends, attached viewers, and drain state. |
| POST | `/api/mesh/cloud/peer/drain` | `{}` | Cloud-peer control route (Full peer access). Atomically enters draining iff idle (`machine_busy` otherwise); writes during drain return `machine_sleeping` with `bytes_written: false`. |
| POST | `/api/mesh/cloud/peer/hours-exhausted` | `{}` | Cloud-peer control route (Full peer access). Notify a cloud peer that credit hours are exhausted so it drains/stops cleanly. |
| POST | `/api/mesh/cloud/peer/reopen` | `{}` | Cloud-peer control route (Full peer access). Exits draining state back to open. |
| POST | `/api/mesh/cloud/peer/export-archive` | `{}` | Cloud-peer control route (Full peer access). Export an encrypted disk archive during the verified eviction pipeline. |
| POST | `/api/mesh/cloud/peer/warm-bootstrap` | `{projection}` | Cloud-peer control route (Full peer access). Apply a bounded, versioned owner projection once on an empty fresh cloud machine. |
| GET | `/api/mesh/cloud/peer/provider-readiness` | — | Cloud-peer control route (Full peer access). Return non-secret per-provider readiness and supported login capabilities. |
| POST | `/api/mesh/cloud/peer/provider-signin/prepare` | `{providers?}` | Cloud-peer control route (Full peer access). Prepare sign-in card bindings for signed-out supported providers without handling credentials. |

#### Secure input

| Method | Path | Body | Description |
|--------|------|------|-------------|
| GET | `/api/secure-input/requests` | — | Local Owner only. List pending and recent owner-submitted secure input requests (typed metadata only, never values). |
| POST | `/api/secure-input/requests` | `{machine?, target, kind, reason}` | Local Owner or authorized local Tab. Create a flow-bound secure input request for `vault:<NAME>`, `provider-login:<tab>`, `provider-key:<provider>`, or `plugin-input:<plugin-id>:<slot>`. Local `plugin-input` requests validate plugin trust (core/official), enabled state, declared slot, kind, and grant/handler readiness up front and return typed refusal codes on error. |
| GET | `/api/secure-input/requests/{id}` | — | Local Owner or creating Tab. Read typed request status without exposing submitted values. |
| POST | `/api/secure-input/requests/{id}/submit` | `{value}` | Strictly Local Owner only. Submit a secret value once for direct delivery to its declared consumer. |
| POST | `/api/secure-input/requests/{id}/cancel` | `{}` | Local Owner or creating Tab. Cancel a pending secure input request. `refusalCode` is `owner_refused` or `requester_cancelled`; any other refusal is a failed delivery, explained by `reasonDetail`. |
| POST | `/api/secure-input/requests/{id}/retry` | — | Local Owner only. After a failed delivery, open a new request for the same target; the old one reports its id as `retriedAs`. The value is never kept. |
| POST | `/api/secure-input/requests/{id}/browser-action/refresh` | — | Local Owner only. Refresh or clear the verified browser action on the existing request. |
| POST | `/api/secure-input/requests/{id}/provider-login/start` | `{expectedInstallationId?, methodId}` | Local Owner only. Authorize the selected sign-in method for the request's remote target. |
| POST | `/api/secure-input/provider-login/assist/initiate` | `{ownerPeer, tabId, providerId, reason, account?, profile?, loginId?, sessionId?, nonce?, epoch?, methodId?, ttlSecs?}` | Local Owner or authorized Tab. Request help from a paired Full-access owner machine. The requester receives status only. |
| GET | `/api/secure-input/provider-login/assist/status/{owner_peer}/{id}` | — | Read the remote request's status through the local machine. |
| POST | `/api/secure-input/provider-login/assist/cancel/{owner_peer}/{id}` | `{reason?}` | Forward cancellation to the owner machine under the caller's identity. |
| POST | `/api/secure-input/provider-login/assist` | `{tabId, providerId, reason, account?, profile?, loginId?, sessionId?, nonce?, epoch?, methodId?, ttlSecs?, requesterTabId?, awaitingOwnerStart?}` | Active Full-access peer. Create an owner request bound to the calling machine and target tab. |
| GET | `/api/secure-input/provider-login/assist/{id}` | — | Active Full-access peer. Read requester-scoped status without the owner's browser action. |
| POST | `/api/secure-input/provider-login/assist/{id}/cancel` | `{reason?, requesterTabId?}` | Active Full-access peer. Cancel a request within the requesting peer and tab scope. |
| POST | `/api/secure-input/provider-login/start` | `{targetInstallationId, tabId, providerId, expectedAccount?, expectedProfile?, methodId}` | Full-access peer with Owner origin. Start sign-in after verifying the target installation, tab and account scope. |
| POST | `/api/secure-input/provider-login/browser-action` | `{targetInstallationId, tabId, providerId, account?, loginId, nonce, epoch}` | Full-access peer with Owner origin. Retrieve the verified browser action for the exact pending flow. |
| POST | `/api/secure-input/provider-login/notify-changed` | — | Full-access peer with trusted origin. Invalidate pending browser actions for this peer so the owner can refresh them. Carries no URL or secret. |
| POST | `/api/secure-input/deliver` | `{payload}` | Target machine (Local Owner or Full-access Peer with Owner origin). Route an owner-submitted value directly to its declared consumer. |

An identity mutation reports `saved` with the identity or `awaiting_owner` with the notification ID.

#### Neighbor read receipts

`POST /api/account/neighbors/read`: local owner UI only; exactly `{friendship_id,through_message_id}` (64/32 lowercase hex). Reports open-conversation visibility, never history fetches; tab/Mesh callers refuse. Host reports concierge pickup separately. Persist read-up-to before relay dispatch; suppress duplicate/older batches; stop for paused/ended friends or Neighbors off.

Neighbor outgoing history: optional UNIX-ms `delivered_at`, `read_at` (implies delivery). Ticks: accepted 1, delivered 2, read 2 blue. After receipt persistence, `neighbor-history-changed` carries `friendship_id`. Signal/catch-up: `NEIGHBORS`.

#### Plugin media and Neighbor memory

| Method | Path | Body | Description |
|--------|------|------|-------------|
| GET | `/api/plugins/{plugin}/media/{frame}/{handle}` | — | Passive plugin image/audio/video delivery; the opaque live frame/handle pair authorizes access. Also accepts HEAD. Supports one byte Range (206; invalid ranges 416), `no-store` and `nosniff`; unknown, expired or revoked authority returns 404. No filesystem paths. |
| GET | `/api/plugins/tray` | — | Return all enabled plugins declaring `capabilities.titlebarTray` with their current bounded status snapshots (`{plugins}`). |
| POST | `/api/plugins/{id}/tray/action` | `{actionId, itemId?}` | Local Owner only. Execute a plugin-declared titlebar tray action under the plugin's own existing grants and return the refreshed tray state. |
| POST | `/api/mem/neighbor-save` | `{kind,area,title,body,summary?,tags?,importance?}` | Authenticated Neighbor-derived tab only; requires a live matching friendship and a memory write grant for the exact area. Saves `fact` or `note`, plus `skill` under Full machine access. Full with empty write areas grants all current non-secret taxonomy areas; a nonempty list narrows Full. Read_only/folder still require explicit write areas. Saves carry server-derived authorship and global scope; returns `{id}`. Credentials and oversized content refuse. HTTP 403 returns `{code,reason,message}` for denied authority, area, kind, credentials or size. Local owner and ordinary tabs cannot use this route. |

#### Local previews
| Method | Path | Body | Description |
|--------|------|------|-------------|
| POST | `/api/tabs/{id}/preview/prepare` | — | Index the tab's own session transcript for file references; returns `{state: "ready"\|"indexing", index_id}`. Indexing completion arrives as event `preview-index-state-{id}` (`ready` or `failed`); tabs without a transcript are `ready` at once. Rate-limited |
| POST | `/api/tabs/{id}/preview/read` | `{path, kind, canvas?}` | Tab-scoped read; see `API-STATE`. `kind: "canvas"` reads a `.canvas.json`; `canvas` names the canvas file that lists `path` as an item |
| POST | `/api/tabs/{id}/preview/check` | `{paths}` | Tab-scoped existence check |
| POST | `/api/tabs/{id}/media/lease` | `{path, canvas?}` | Mint a tab-scoped playback lease for a referenced passive media file; returns `{lease, url, mime, bytes}`. |
| GET | `/api/tabs/{id}/media/{lease}` | — | Stream a leased passive tab media file (also accepts HEAD; supports one byte Range with `no-store` and `nosniff`). |

#### System
| Method | Path | Body | Description |
|--------|------|------|-------------|
| GET | `/api/health` | — | Health check. Returns `version`, `build` (git short hash), `name`, `platform`, `status`. A server frozen for 5+ seconds answers `503` with `status:"stalled"`, `stalled_secs`, `message`. |
| POST | `/api/automation/blueprints/export` | `{workspace_id, team_id, id}` | Local host `{name, yaml}` authoring file; see BLUEPRINTS. |
| POST | `/api/automation/blueprints/solutions/show` | `{workspace_id, id}` | Local host read-only saved solution, with the same workspace visibility as solutions/list. Accepts a bare ID or `mem:<id>`. Returns `{document, expanded_calls}`; see below. |
| POST | `/api/automation/blueprints/import` | `{caller_tab_id, recipe, assignments, scope?}` | Local host apply by name, stopped; scope is general, workspace:<id>, or team:<id> and must match the caller; recipe is YAML text or the matching document object; see BLUEPRINTS. |
| GET | `/api/automation/blueprints/project` | Query `workspace_id`, optional `path` | Local host read-only repository listing or bounded source view. No execution or approval. |
| GET | `/api/automation/blueprints/viewer/history` | Query `workspace_id`, explicit `team_id` (empty for no Team), `id` | Retained definition versions with actual root/callee semantic diffs. |
| GET | `/api/identify` | — | Version, platform, features |
| POST | `/api/cli/rpc` | `{method, params?, protocol_version}` | Internal CLI fallback for authenticated loopback callers only. It dispatches the same RPC methods as the local socket; mesh peer tokens are refused. See API-CLI. |
| GET | `/api/network` | — | Local IP, Tailscale IP, API URLs |
| GET | `/api/network/web-token` | — | Token-bearing web UI link; host/owner or authenticated local General only. |
| GET | `/api/machine-load` | — | CPU, memory and data-disk load of this machine; numbers only (see MESH-SERVICES, *Machine load*) |
| GET | `/api/keepawake` | — | Get keep-awake status (see below) |
| POST | `/api/keepawake/start` | `{duration_secs?, display?}` | Start / restart keep-awake session |
| POST | `/api/keepawake/stop` | — | Stop keep-awake session |
| POST | `/api/graph/events/{subscription_id}` | `{plugin_id, event_id, payload}` | Plugin event ingress. Uses the subscription's Bearer token, accepts at most 64 KiB, and returns 202 for admission; refusal codes map to 401, 403, 404, 409, 413, 422, 429 or 503. |

REST listener recovery: MESH, *Local REST availability*. Chat/transcript parsing: 4 MiB tail.

Saved show: redacted `document`, recursive `expanded_calls:[{node,pin:{id,hash},graph,children}]`, saved scope/exact hashes. Missing/corrupt/foreign pins:`pinned_revision_unavailable`; 8levels/64calls/256KiB:`budget_exhausted`. Archived/foreign roots and peers refuse.

#### Workspaces
| Method | Path | Body | Description |
|--------|------|------|-------------|
| * | `/api/workspaces/...` | *(per route)* | Workspace and workspace-scoped tab routes: list, create, focus, relocate cwd, rename, close, recently-closed, reopen, and tab create/rename/move — all in API-TABS |

Bodyless POST applies defaults for agent restart, hooks, serve enable, keepawake start, session resume, reopen-closed and workspace tab create. Workspace close requires caller-sensitive confirmation (API-TABS); workspace create requires `name` (400).

#### Closed History & Restore

Closed tabs/workspaces persist in an oldest-evicted bounded ring; opaque `group_id` kinds: `single`, `cascade`, `workspace`.

| Method | Path | Body / Query | Description |
|--------|------|------|-------------|
| POST | `/api/closed-groups/{group_id}/reopen` | — | Reopen `recently_closed` group: recreate missing workspace or reuse live matching `cwd`, never duplicate. Returns activated `{workspace_id,tab_id}`. |

Restore matches normalized `cwd`. `GET /api/mux/state`: newest-first `recently_closed:ClosedTabView[]` adds `index`, `orphaned`, `group_id`, `group_kind` to `ClosedTab`. Socket shapes: API-TRANSPORT.

#### Tabs
| Method | Path | Body / Query | Description |
|--------|------|------|-------------|
| GET | `/api/shells` | `?refresh=true` | Shell profiles; refresh replaces cache. |
| GET | `/api/tabs` | `?workspace_id=<id>&agents=<bool>` or `?all_workspaces=true` | Summaries: `workspace_id` scopes one, `all_workspaces=true` lists all; `focused_workspace=true` uses caller identity, else focus. Rows: `workspace_id`, `workspace_name`, `scope` (`all_workspaces` \| `workspace`), `scope_workspace_id`, `scope_workspace_name`, `other_workspace_tab_count`, `agent_liveness` (`live` \| `absent` \| `unobserved`), `agent_label` (model/provider; `?` unobserved, `!` absent), `status` matching `/status` (`working` \| `question` \| `idle` \| `error` \| `exited`). Writer locks held over 5 s return `503`. |
| POST | `/api/tabs/{id}/wake` | — | Local-owner request to wake a sleeping tab; returns `202 {accepted:true}` immediately. Backend materialization runs off the async runtime; observe tab state for readiness. Repeated requests materialize once while a wake runs. A failed wake publishes `spawn_failed` and `boot_failure_reason`; an explicit new wake request retries it. |
| POST | `/api/tabs/{id}/sleep` | — | Sleep an eligible agent tab; returns tab and session identity, sleep time and frozen state. Busy, already asleep and conflicting requests return `409`; protected and non-agent tabs return `400`. |
| GET | `/api/tabs/inspect` | `?tab_ids=<id>,<id>` | Full tab payload for the selected tab IDs only. |
| POST | `/api/tabs` | `{title?, description?, cwd?, workspace_id?, team_id?, creator_tab_id?, detach_from_team?, cmd?, eager?, chat_backend?, system_prompt?, preset?, model?}` | Create tab: `title` one word, max 64 chars; `description` trimmed one line, max 200 chars, empty clears. Workspace: explicit, creator-owned, then focus. PTY shells inherit the live creator Team unless `detach_from_team`; explicit `team_id` is membership-checked; chat backends never inherit. `cmd` uses `/send` plus Enter. `chat_backend` opens an installed `chatBackend` shell instead of a PTY; only these accept `system_prompt`, `preset` (plugin `defaultPreset` default), and `model`. |
| POST | `/api/tabs/{id}/send` | `{text?, raw?, actions?: [{type:"key", key} \| {type:"delay", ms}], batch?: [{text, delay_ms?}], source_tab?}` | The ordinary write path, also used by mesh relay and service push tokens. Plain text and every batch item submit; `actions`/`raw` are only for explicit low-level terminal input. Delivery results (`sent`, `pending`, or a structured error with `bytes_written`): API-CHAT. |
| POST | `/api/tabs/{id}/chat-send` | *(per route)* | Chat send and transcript routes: API-CHAT |
| POST | `/api/tabs/{id}/attachments` | `{kind: "voice"\|"file", name, size, data}` (`data` is base64, at most 25 MiB decoded) | Target-host mesh ingest: oversized=413; malformed/empty/size mismatch=400. Sanitizes `name`, stores local uploads; returns `{path,kind,size,reference}`. Path is host-local; voice reference is the marker transcribed here. Peers require signed relay and `/send` access. |
| POST | `/api/mesh/attachments/transfer` | `{ordinary_tab_id, peer_id, path, kind}` | Origin-host handoff: sends a local attachment's bytes to the owning peer's `POST /api/tabs/{id}/attachments` and returns that peer's `{path, kind, size, reference}`. Transfer failure is an error, never the original path. Remote sends from this host (`/send`, `/chat-send`, `/delayed-messages`) whose text still names an attachment stored here are refused with `source_attachment_path`. |
| GET | `/api/tabs/{id}/chat-send` | *(per route)* | Chat send and transcript routes: API-CHAT |
| POST | `/api/tabs/{id}/stop` | — | Interrupt an active turn through structured abort or the provider-declared stop sequence. `stopped:true` follows a terminal status event; with no active turn nothing is sent (`{stopped:false, reason:"not_working", status}`), and without a stop capability the response is `{stopped:false, reason:"stop_unsupported"}`. |
| POST | `/api/tabs/{id}/exec` | `{command, timeout_ms?, strip_ansi?}` | Run a shell command until the shell reports it finished or exits: `{output, offset, exit_code, completion}` (`command_finished` \| `shell_exited` \| `timeout`). `timeout_ms` (default 10000) is a failure deadline that adds `timeout:true`. `409` for an agent tab or an exited shell. `domios tab exec` exits with the command's code, `124` on timeout |
| GET | `/api/tabs/{id}/output` | `?offset=N&strip_ansi=true` | Get output buffer (cursor-based) |
| GET | `/api/tabs/{id}/text` | `?formatted=false` | Visible terminal text (VT100-parsed, incl. alternate buffer), backend-served so hidden tabs work. Response: `{"text", "formatted", "tab_id"}`; `?formatted=true` keeps raw ANSI including cursor position and visibility. |
| GET | `/api/tabs/{id}/usage` | — | Latest usage/cost counters for this tab |
| GET | `/api/tabs/{id}/agent/runtime/login` | — | Read the exact runtime's pending URL, user code and `expiresAtMs`; authenticated local callers and permitted paired peers only; `Cache-Control: no-store` |
| POST | `/api/tabs/{id}/agent/runtime/login` | `{method:"device"}` or `{action:"notify"}` or `{action:"cancel"}` | Start a declared login flow, request one phone notification or cancel it. API-key entry stays local. |
| GET | `/api/tabs/{id}/agent/runtime/usage` | — | What the tab's usage pill shows, from its declared limits source: reading, `limits_source`, `context`, `unavailable_reason`, reset credits (API-CLI) |
| POST | `/api/tabs/{id}/agent/runtime/reset-credits` | `{action:"read"}` or `{action:"redeem", idempotencyKey, confirmed:true, creditId?}` | Read support, or redeem one reset credit (UUID v4 key + confirmation; `creditId` omitted = provider picks); returns outcome and before/after counts |
| GET | `/api/tabs/{id}/output/stream` | — | SSE real-time output stream |
| GET | `/api/agent-runs/{tab_id}/log` | — | Agent run log for a tab |
| POST | `/api/tabs/{id}/focus` | — | Focus request: no client moves; every client highlights the tab (snapshot `focus_requested`) until one opens it |
| POST | `/api/tabs/{id}/select` | — | Record one client's own tab selection silently; no other client follows it |
| POST | `/api/presence` | `{window: uuid, sequence, tabs: [id]}` | A window the owner uses names the tabs it shows, on every change and every 10 seconds; `tabs: []` when it is left, covered by a dialog or had no input for 60 seconds. Beyond 64 windows a new one is not counted. Meanwhile questions and permission requests of those tabs stay in the bell without a push. When no window shows a tab, or its last report is 30 seconds old, each still open is pushed once. Reports with an older `sequence` are ignored. Only the owner's own windows, here or on a full-access peer; agents get `403`. It never wakes a sleeping cloud machine. |
| POST | `/api/tabs/{id}/close` | `?force=true` | Close tab + kill PTY. With `X-CodeTerm-Tab-Id`, closing a Worker that executes an `in_progress` task returns `409` unless `force=true`; without it the close proceeds and returns `warnings`. The Orchestrator is notified either way (see `tab.close` in API-TRANSPORT). |
| POST | `/api/tabs/{id}/restart` | `{cwd?}` | Replace a plain shell PTY in the same tab while preserving tab and Team metadata. Agent and chat-backend tabs are rejected, including an agent-role tab whose provider exited (`shell_restart_agent_member`; resume it with `agent restart`). |
| POST | `/api/tabs/{id}/rename` | `{title}` | Rename tab. |
| POST | `/api/tabs/{id}/describe` | `{description}` | Set or clear the tab description. Server trims whitespace, treats empty as clear, and rejects values over 200 chars. |
| POST | `/api/tabs/{id}/resize` | `{cols, rows}` | Resize terminal |
| GET | `/api/tabs/{id}/chat` | *(per route)* | Chat send and transcript routes: API-CHAT |
| GET | `/api/tabs/{id}/agent/runtime/children/{thread}/history` | `rootThreadId`, `bindingNonce`, `epoch`, optional `cursor` | Read one recorded subagent's history under the current parent binding. Returns `child` metadata, `items`, `nextCursor` and echoed binding fields. Foreign, unrecorded and stale children are refused; this grants no send or rebind authority and creates no tab. |
| * | `/api/tabs/{id}/session/...` | *(per route)* | Read binding state or rebind an existing provider session without restart: API-TABS. |
| POST | `/api/tabs/{id}/repair` | `{provider? \| session_id? \| from_evidence? \| from_journal?}` | Repair a live PTY provider/session without restart; self or bound Plan-owner authority. Modes, caller headers, response and refusals: API-REPAIR. |
| POST | `/api/tabs/{id}/adopt-agent` | See API-ADOPT | Adopt a live PTY; see API-ADOPT. |
| * | `/api/tabs/{id}/delayed-messages`, `/api/delayed-messages/{id}` | *(per route)* | List, queue, edit, delete, and send-now for delayed Chat UI messages — all in API-CHAT |
| POST | `/api/tabs/{id}/agent/switch-provider` | `{provider, launch_profile?, model?, reasoning_effort?, resume_session_id?, expect_latest?, expected_source?, force?}` | Daemon-owned in-place handoff (also General/self); 202 + operation id; see PROVIDER-SWITCH |
| GET | `/api/tabs/{id}/agent/switch-provider/sessions` | `?provider=ID&profile=ID` | List this tab's eligible recorded sessions; selection is revalidated on switch. |
| GET | `/api/tabs/{id}/agent/switch-provider/{operation}` | `?wait=true` optional | Read pending/running/completed/failed operation and outcome. |
| GET | `/api/tabs/{id}/agent/provider-history` | `?file=PATH` | Read this tab's archived previous provider transcript. |
| POST | `/api/tabs/{id}/agent/restart` | `{force?: bool, grace_secs?: u64, provider?: string, handoff_history?: bool}` | Restart/resume the owned agent session; guarded fresh launch or optional PTY provider handoff. Full contract: API-AGENTS. |
| POST | `/api/tabs/{id}/agent/model` | `{model: string, reasoning_effort?: string, runtime_mode?: string}` | Capability-selected model control: `next_turn` stages without restart, Live is tab-bound, otherwise idle RestartResume. Preserves provider defaults. Details: API-AGENTS. |
| GET | `/api/tabs/{id}/agent/service-tiers` | none | Reads the exact tab's session-bound model tier catalogue and requested/confirmed service tier selections. Returns typed `no_runtime`, `no_tiers`, or `not_found` refusals. |

#### Agent Hierarchy
| Method | Path | Body / Query | Description |
|--------|------|------|-------------|
| POST | `/api/tabs/{id}/role` | `{role, parent_tab_id?, can_spawn?, plan_id?}` | Orchestrator/Worker (`Conductor` aliases Orchestrator). Manager with `role_profile:"planner"` (the persisted kind) requires `plan_id`; omitted parent resolves to its live Orchestrator owner, explicit parent wins. |
| DELETE | `/api/tabs/{id}/role` | — | Clear role: detach a Worker, or retire an Orchestrator while keeping the final anchor's Team and active Plan for a replacement |
| GET | `/api/tabs/{id}/status` | — | `working`/`question`/`idle`/`error`/`exited` (as in tab list), role, children; active numbered prompt adds `pending_prompt:{question,options}`; a failed boot or degraded runtime adds `failure:{boot_stage?,runtime_state?,code?,reason}` (one-line reason); both also returned by `domios tab status --json`. |
| POST | `/api/tabs/{id}/report` | `{message, caller_tab_id?, caller_session_id?, session_binding_nonce?, plan_id?, task_id?, status?, ...}` | Send an authenticated hierarchy report. A Plan-authorized task-less reporter uses `plan_id` without `task_id`/`status`; success returns `plan_report` and persists a task-less Plan stride before Orchestrator delivery. |
| GET | `/api/tabs/{id}/reports` | `?clear=true` | Read reports from children (optionally clearing them) |
| POST | `/api/tabs/{id}/can-spawn` | `{can_spawn: bool}` | Toggle whether tab can spawn children |
| POST | `/api/tabs/{id}/agent-type` | `{agent_type}` | Mark a tab as running a specific agent provider |
| POST | `/api/tabs/{id}/prompt/respond` | `{value, identity?}`, `{value, request}` or `{text, identity}` | Respond to the active numbered prompt. For an agent's question `value` is also an option's text or a custom answer; `request` is the key from the question's report, and a closed request returns `409 stale_prompt`. A permission request needs its `request` or `identity`; without one the answer is `409` with the open keys. The owner always may answer; an agent only for tabs that report to it, and a permission only when it has full access itself (`403`); a peer below full access answers only questions in tabs it started. A password or another secret is accepted from the owner alone. `domios tab respond <option> --tab <id>` uses the one-based option shown by status and refuses when the prompt is no longer on screen. `text` answers a prompt whose tab reports `pending_prompt_text_entry` (for example a sign-in code); it requires the prompt's `identity` and the provider's live screen. Each prompt occurrence on a launch accepts at most one written answer; a second answer returns `409 stale_prompt` and writes nothing. |
| POST | `/api/tabs/{id}/prompt/clear` | — | Clear a pending permission prompt |
| GET | `/api/agents/providers` | — | Versioned catalog emits change events: `id`, `display_name`, models, reasoning efforts/defaults (model overrides win; API-AGENTS), settings, `kind`: `agent` (PTY) or `shell` (chat backend, presets, Chat UI). `availability`: `available`, `unavailable` (spawn refuses before tab creation), `unknown` (warns). Binary lookup: PTY `binary_name`, backend optional `cli_binary`. Debug-only `stub_replay` reports replacement by `CODETERM_STUB_AGENT_CMD`. |
| POST | `/api/agents/providers/refresh` | `{provider_id}` | Explicitly refreshes a provider's model catalogue before a listing: a catalogue that requires live discovery re-probes; any other catalogue gets the reader-gated re-probe (TTL window, or a changed credential/config/provider binary). Returns `{provider_id, discovery_required, refreshed, reason}`; `reason` names why a probe published nothing and is null after a refresh. |
| GET | `/api/providers` | — | Authenticated provider list alias for selectors |
| POST | `/api/agents/spawn` | *(per route: API-SPAWN)* | One-call agent spawn; roled Team members use `POST /api/teams/{team_id}/members` (API-TEAMS). |
| POST | `/api/agents/helper` | `{title, task}` | UI AI helper spawn (Configure with AI, Mesh setup): General provider/workspace/cwd, regardless of focus; visible, roleless, always with a first turn. Other fields refuse. Missing General workspace, launch failure or undelivered first turn rolls back the tab. `delivery_state`: `confirmed` requires PTY submit evidence; `launched` means provider consumed the turn inline without that evidence. |
| GET | `/api/remote-workers` | `?tab=<id>` | Inbound mesh reports: `?tab=` scopes to that Orchestrator; omitted returns `{tab_id:RemoteWorker[]}`. Fields: `{peer,remote_tab,title,model,status,last_message,last_seen_ms}`. Event: `remote-workers-changed`. |

AI setup, provider install/auto-confirm, Pebble/Blueprint webhooks, plugin receivers: `API-INTEGRATIONS`.

Plugin surfaces (`/api/surfaces/*`): `SURFACES`.

#### Workspace Apps
Local callers and paired Full-access Owner Mesh sessions only; full CLI, bridge, and backend contract: `WORKSPACE-APPS`.

| Method | Path | Body / Query | Description |
|--------|------|--------------|-------------|
| GET | `/api/apps` | `?workspace_id=&scope=&team_id=&tab_id=` | List running Workspace App instances and saved catalog entries. |
| GET | `/api/apps/local-origin?peer=<peer_id>&app=<app_id>[&frame=<frame_id>]` | — | Local owner only. Ensure and return the local origin under which that remote (Mesh) app is shown; each remote app is its own origin. With `frame`, that frame holds the site so it is not evicted while shown. |
| DELETE | `/api/apps/local-origin?peer=<peer_id>&app=<app_id>&frame=<frame_id>` | — | Local owner only. The frame no longer shows the remote app; its site may be evicted again. `400` without a valid `frame`. |
| POST | `/api/apps/{app_id}/remote-frame` | `{peer_id?, ticket?, entry?}` | Local owner only. Mint or renew in-place a ticketed same-host iframe path (`/app-frames/<ticket>/<entry>`) and per-frame bridge nonce for remote web clients (local or paired Mesh peer app). Active 10 min, dormant 24 h (same caller wakes without reload); app close, revoke, sign-out, or remote-access epoch change kills it permanently. |
| POST | `/api/apps/{app_id}/remote-frame/revoke` | `{ticket}` | Local owner only. Immediately revoke a remote app frame ticket (sent in JSON body, never in URLs or logs). |
| ANY | `/app-frames/{ticket}` | — | Ticket-authenticated sandboxed app entry (`CSP sandbox` without `allow-same-origin`, `frame-ancestors 'self'`, `Referrer-Policy: no-referrer`, `Origin: null` CORS only; never opens `/api/*`). |
| ANY | `/app-frames/{ticket}/` | — | Ticket-authenticated sandboxed app entry with trailing slash. |
| ANY | `/app-frames/{ticket}/{*rel_path}` | — | Ticket-authenticated sandboxed app asset, `/__domios/bridge.js`, managed backend proxy (HTTP, range, SSE, WebSocket), or Mesh peer app relay. |
| POST | `/api/apps/open` | `OpenWorkspaceAppRequest` | Open an ephemeral or saved Workspace App (static dir, loopback URL, or managed backend). |
| POST | `/api/apps/launch` | `LaunchWorkspaceAppRequest` | Launch a new independent instance of a saved Workspace App slug in a scope. |
| POST | `/api/apps/open-link` | `OpenAppLinkRequest` | Reuse or launch an installed Workspace App in the caller's scope and deliver `{object, payload?}` to its `open` (or explicit) handle (`404 app_not_available` with `install_hint` if unavailable). |
| POST | `/api/apps/fork` | `{slug, launch?}` | Fork a core or plugin-bundled app into a local copy that shadows its slug everywhere and records its upstream `{slug, revision, version}`. The owner forks directly; an agent caller gets `403 consent_required` and the owner receives a Fork/Deny question for that exact slug and caller, and tapping Fork creates the fork. |
| POST | `/api/apps/unfork` | `{slug}` | Owner only. Delete the fork of a bundled app; every surface falls back to the bundled app and the slug's app data is kept. |
| POST | `/api/apps/export` | `DomappExportRequest` | Export a saved, core, or bundled Workspace App as a `.domapp` (`domios.package/1`) package to disk or inline base64. |
| GET | `/api/apps/saved/{slug}/export` | `?workspace_id=` | Download a saved, core, or bundled Workspace App as a binary `.domapp` (`domios.package/1`) archive. |
| POST | `/api/apps/import/preview` | multipart / binary / `{path\|archive_base64, slug?, scope?, workspace_id?}` | Strictly validate a `.domapp` (`domios.package/1`) archive, return install preview (`SKILL.md` preview, commands, secrets, slug collision), and issue a `new_grants` consent `decision_id` when host commands are present (omitted for confined tabs). |
| POST | `/api/apps/import` | multipart / binary / `{path\|archive_base64, slug?, scope?, workspace_id?, launch?, decision_id?}` | Import a validated `.domapp` (`domios.package/1`) package with staging-then-swap and `new_grants` confirmation for host commands (recording the actor in the consent ledger; confined tabs and non-Full peers refused). |
| POST | `/api/apps/install` | `InstallWorkspaceAppRequest` | Install an existing saved Workspace App slug into a target scope. |
| POST | `/api/apps/uninstall` | `UninstallWorkspaceAppRequest` | Uninstall a saved Workspace App slug from a scope (refuses bundled team/plugin apps). |
| POST | `/api/apps/{app_id}/save` | `SaveWorkspaceAppRequest` | Save or hot-upgrade a running app into the global Apps catalog under a slug. |
| POST | `/api/apps/{app_id}/bind` | `BindWorkspaceAppRequest` | Owner UI only. Rebind a running app's controller tab or scope. |
| POST | `/api/apps/{app_id}/handles` | `{open_handles}` | Replace the running app's declared same-workspace open handles. |
| POST | `/api/apps/{app_id}/post` | `{handle?, payload}` | Deliver a structured message to a running app (same-workspace callers allowed on open handles). |
| GET | `/api/apps/{app_id}/state` | — | Read the app's latest published JSON state snapshot. |
| POST | `/api/apps/{app_id}/state` | `{state}` | Update the running app's JSON state snapshot. |
| GET | `/api/apps/{app_id}/backend-logs` | `?tail=100` | Read bounded captured stdout/stderr lines (1..=200) from a managed backend. |
| POST | `/api/apps/{app_id}/reload` | — | Bump app revision, trigger live reload, and restart any managed backend. |
| POST | `/api/apps/{app_id}/dock` | `{zone}` | Dock controlled app into `top`, `right`, `bottom`, or `bottom-right` (reopens collapsed zone; owner UI unrestricted). |
| POST | `/api/apps/{app_id}/undock` | `{target}` | Undock controlled app to `tab` or `floating` without reload. |
| POST | `/api/apps/{app_id}/focus` | — | Focus controlled app (reopening collapsed dock zone if hidden). |
| POST | `/api/apps/placement-host` | `{host_id, action: upsert\|remove, stream_id?}` | Owner UI only (local owner or a Full-access Mesh viewer; others `403`). Register or remove a window that can carry out dock/undock placements, so those calls complete only after a host confirms them. Returns `{ok: true}`. |
| POST | `/api/apps/{app_id}/placement-result` | `{request_id, host_id, ok, zone?, target?, mode?, reopened_collapsed?, error?}` | Owner UI only, from a registered placement host. Confirm or fail a pending dock/undock request for that app. Missing `request_id` or `host_id` → `400`; body capped at 16 KiB. Returns `{ok: true, delivered}`, where `delivered` is false when no matching request was waiting. |
| POST | `/api/apps/resolve-cli` | `{slug, instance?}` | Resolve how `domios app run` invokes a saved app's shipped `cli.entry` against one running instance visible to the caller. Returns `{app_id, slug, scope, program, prefix_args?, entry_path, payload_dir, env, unset_env?}`. Unknown slug → `404`; not visible → `403`; no `cli.entry` → `400 cli_entry_missing`; no running instance → `404 app_not_running`; several candidates without `instance` → `409 ambiguous_instance` with `candidates`; declared backend down → `503 backend_not_running`. |
| POST | `/api/apps/{app_id}/reveal-path` | `{path}` | Local owner only (refuses agents and Mesh). Validate and canonicalize a file path strictly inside the app instance's own roots for host-side OS reveal. |
| POST | `/api/apps/{app_id}/drop-files` | `{paths, drop_id?, max_bytes?}` | Local owner only (refuses agents and Mesh). Copy dropped OS files off the async runtime into the app's import inbox with unique names, size-cap enforcement, and progress events. |
| DELETE | `/api/apps/{app_id}` | — | Close a running app instance and stop its managed backend. |
| GET | `/api/apps/root` | — | Read the configured apps folder. |
| POST | `/api/apps/root` | — | Move managed apps to a new folder. |
| DELETE | `/api/apps/root/previous` | — | Delete the previous apps folder after a move. |
| GET | `/api/apps/saved/{slug}/embeds` | — | List an installed app's chat embed views. |
| GET | `/api/apps/{app_id}/inspect` | — | Inspect a running app's accessible interface. |
| POST | `/api/apps/{app_id}/ask` | — | Ask about a selected app area. |
| POST | `/api/apps/{app_id}/inspect-frame` | — | Register or update a local app frame. |
| POST | `/api/apps/{app_id}/inspect-result` | — | Submit an app frame inspection result. |
| GET | `/api/apps/saved/{slug}/docs` | — | Read the bundled `SKILL.md` documentation for a visible installed Workspace App (core, bundled, imported, or fork). |
| DELETE | `/api/apps/saved/{slug}` | — | Owner UI only. Delete a standalone saved app from the global catalog. |
| DELETE | `/api/apps/saved/{workspace_id}/{slug}` | — | Owner UI only. Delete a standalone saved app scoped to a workspace. |
| DELETE | `/api/workspaces/{workspace_id}/apps/{slug}` | — | Owner UI only. Workspace-scoped alias to delete a standalone saved app. |
| ANY | `/api/apps/{app_id}/content` | — | Owner UI only. Serve app entrypoint or proxy managed backend root. |
| ANY | `/api/apps/{app_id}/content/` | — | Owner UI only. Trailing-slash entrypoint or managed backend root proxy. |
| ANY | `/api/apps/{app_id}/content/{*rel_path}` | — | Owner UI only. Serve static app asset (GET/HEAD) or proxy managed backend route (any HTTP method). |
| GET | `/api/canvas/boards` | `?scope=&team_id=&tab_id=` | List `domios.canvas/2` boards visible in caller's scope; see `CANVAS`. |
| POST | `/api/canvas/boards` | `{id?, title?, scope?}` | Create an empty `domios.canvas/2` board in `tab`, `team`, or `general` scope. |
| GET | `/api/canvas/boards/{id}` | — | Read a board envelope (`{id, scope, revision, board}`). |
| POST | `/api/canvas/boards/{id}/regions/claim` | `{id?, name?, x?, y?, w?, h?, color?, expected_revision?}` | Claim or resize a region the caller owns: `id` selects one, else a matching `name`; a new name adds a region. |
| POST | `/api/canvas/boards/{id}/layout` | `{expected_revision?, region_id?, sources?, frame?, default_gap?, distribute_equal?, dry_run?, reapply?, force?}` | Solve and apply a revision-checked board layout, or preview it with `dry_run`. |
| POST | `/api/canvas/boards/{id}/regions/place` | `{expected_revision?, id?, name?, w?, h?, color?, place?, source?}` | Place a region relative to another region or using a layout source. |
| POST | `/api/canvas/boards/{id}/ops` | `{expected_revision, ops}` | Atomically apply revisioned board ops (`If-Match` or `expected_revision`; `409` on conflict, `403` on foreign region). |
| GET | `/api/canvas/boards/{id}/export` | — | Export standalone `"domios.canvas/2"` JSON with `"format"` first (also live SSE via app-origin `/events`). |

#### Batch
| Method | Path | Body | Description |
|--------|------|------|-------------|
| POST | `/api/batch` | `{commands: [{method, params, id?}]}` | Host credential only; execute multiple commands sequentially (see below) |

#### Pasteboard (cross-mesh ephemeral payloads)
| Method | Path | Body | Description |
|--------|------|------|-------------|
| POST | `/api/pasteboard` | `{body, content_type?, ttl_ms?, pop_on_read?}` | Memory-only payload; restart clears it. Returns `{id:"paste:NNNNNN",expires_at}`. TTL 1h default/24h max; cap 20, oldest evicted. |
| GET | `/api/pasteboard/{id}` | — | Fetch body. `?pop=true` deletes after read. Returns 404 if expired/unknown. |
| DELETE | `/api/pasteboard/{id}` | — | Explicit delete. |
| GET | `/api/pasteboard` | — | List local pastes (id, size, ttl_remaining_ms, content_type). |

#### Supporter visibility
| Method | Path | Query | Description |
|--------|------|-------|-------------|
| GET | `/api/supporter/activity` | `?limit=N&team_id=...` | Latest redacted decisions, default 50 and maximum 100; optional persisted Team attribution filter. Contract: `domios docs API-MEMORY`. |

#### Plan task mutation authority

Task writes (socket `plan.task.*`, REST `/api/plans/{id}/tasks/{tid}*`) require caller/session/binding/owner-epoch authority, matching `X-CodeTerm-*` REST headers and any recorded owner. `GET /api/tasks`/socket `task.list` return `tasks` and optional `empty_reason.kind`: `plan_not_found`, `plan_archived`, `plan_outside_project`, `no_plans_in_scope`, `no_tasks_in_scope`, `all_tasks_inactive`, `no_match_for_filters`. Tasks present: field absent. Ignore unknown kinds; never invent explanations.

Batch writes (`plan.batch`, `POST /api/plans/{id}/batch`, via `domios plan record`) touching another tab's held task require that holder or plan owner. Credentials establish tab caller; `caller_tab_id` checks consistency, never selects human authority/claims a hold. Refusal writes nothing: `STALE TASK BINDING` (socket `-32003`, REST `403`), `type:"stale_task_binding"`, `attempted_by_tab`, `plan_id`, `task_id`. Bearer permission is not ownership.

Live authenticated Plan owners can recover `update`/`assign`/`respawn`/`close` after tab loss; retirement/recovery is atomic. Canonical/foreign-lane mutation dispatch refuses `-32013`; one lane/competitor. Success includes advisory `safety_nudges`/`_hints`. See `ORCHESTRATION`.

Related: `API-PLAN`, `API-TABS`, `API-CHAT`, `API-MEMORY`, `API-TRANSPORT`, `API-CLI`, `TELEGRAM-SETUP`. Analytics (`/api/analytics/{status,consent,event}`), account and plan routes: `ACCOUNT`.

<!-- revision: 292 -->

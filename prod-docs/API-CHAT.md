# Chat API

REST contracts for chat sends, admissions, transcripts, snapshots, and delayed messages.

### Text input routes: `/send` vs `/chat-send`

Both routes exist as distinct handlers; choosing is route selection.

| Route | Returns |
|-------|---------|
| `POST /api/tabs/{id}/send` | `{ok:true, delivery:"sent"}` after confirmed delivery, `{ok:true, delivery:"pending"}` when a user send or an enveloped/programmatic agent send is accepted by its background queue, or a structured delivery error with its `bytes_written` status. User sends also return `send_id`. Long limited-provider sends add `pad_file`; batches add `pad_files`. |
| `POST /api/tabs/{id}/chat-send` | One `ChatSendStatus` — `send_id`, `state`, `ledger_id`, `sequence`, optional `correlationId`, and optional `pad_file`; accepts an agent tab at any launch stage or a chat-backend tab; a shell-only tab gets `tab_busy_refused`, `bytes_written:false` |
| `GET /api/tabs/{id}/chat-send` | `ChatSendStatus[]` for the tab, reconciled against session-turn evidence on read |
| `POST /api/tabs/{id}/chat-send/admissions` | Read-only lookup: `{clientTokens:[...]}` returns `{correlationId, evidence}[]`, evidence `present`, `absent` or `unknown`; incomplete retention never proves absence |

`POST .../send` carries user text, mesh relays, service push-token writes, and low-level `actions` / `raw` / `batch` input. User text sent while a provider dialog is classified waits in the durable user-send queue until a PTY state change makes delivery safe; agent and programmatic text use the delivery outbox the same way. A failure serializes the delivery taxonomy (`tab_not_reachable_on_peer`, `tab_busy_refused`, `pty_unavailable`, `submit_unconfirmed`).

Local `domios send` uses socket `tab.send_text`: `OK (sent)` after a confirmed write, `OK (pending)` when the route accepted background work, `OK (written; submit unconfirmed)` when it wrote bytes without submit confirmation, a refusal when no bytes were written. A substituted send names its recipient inbox file as `pad_file`; human output prints the path and multi-target JSON reports `pad_files`. With `--json`, `delivery` and any `bytes_written` field carry the same distinction for one target; multi-target JSON includes `pending_written` for accepted writes that still lack submit confirmation. The resolved payload echo is emitted for confirmed delivery or a pending write. A restored PTY-agent send waits for its retained write outcome within the existing readiness bound. Inspect Chat and queued PTY-agent delivery IDs with `domios tab send-status <send-id>` or read the exact own-session transcript; never replay held, written, or uncertain input. Held agent sends expose their release condition and failure deadline; cancel a never-written send with `domios tab send-cancel <send-id>` before replacing it. Claimed or uncertain sends refuse cancellation.

`POST .../chat-send` is the Chat UI user turn. A PTY tab without agent identity is refused before the send transaction so prose never reaches a bare shell. Accepted sends open a ledger entry for later reconciliation; `GET .../chat-send` reads it, `state` one of `accepted`, `unknown`, `confirmed`, `failed`.

Runtime-tab sends retain a Chat send ledger entry. A possible handoff returns
`delivery:"pending"`, `bytes_written:true`, and `send_id`; this is uncertainty,
not permission to replay. `GET .../chat-send` reconciles the receipt against exact
own-session evidence. Other programmatic transports do not open this ledger entry.
A runtime whose submit spans its turn holds a send that arrives during an active
turn: it returns `delivery:"pending"`, `bytes_written:false` and `send_id`, stays
queued, and is written once when that turn settles. Do not resend it.

Neither route promises the recipient *answered*. Replies come through the sender's return-address channel (`domios send --tab ID [--mesh PEER]`, or `domios agent report` for a Worker). The recipient's visible terminal text is never a delivery signal.

### Transcript and send route index

| Method | Path | Body / Query | Description |
|--------|------|------|-------------|
| POST | `/api/tabs/{id}/chat-send` | `{text?, client_token?}` (shares the `/send` body type; only these two are read) | Chat UI user turn. Adds a ledger entry to delivery; returns one `ChatSendStatus` (`send_id`, `state`, `ledger_id`, `sequence`, `correlationId?`). `client_token` is echoed verbatim, never interpreted. The CLI does not use this route. |
| GET | `/api/tabs/{id}/chat-send` | — | This tab's chat-send ledger (`ChatSendStatus[]`), including submitted socket user sends admitted by the same owner; states and reconciliation: API-CHAT. |
| GET | `/api/tabs/{id}/chat-send/dismissals` | — | Durable dismissal receipts `{send_id, send}[]`. Clients keep hidden send correlations to consume later echoes without restoring dismissed rows. |
| POST | `/api/tabs/{id}/chat-send/dismissals` | `{send_id, send:{id, correlationId, content, sentAtMs, echo?}}` | Delete a retained undelivered user bubble. Cancels queued input atomically against claim; a claimed or written send is only dismissed. Returns the durable receipt. Delivered and system sends are refused; never replays input. |
| GET | `/api/tabs/{id}/chat-send/queue` | — | Read editable held chat-send queue items, claimed send IDs, and committed queue edits for this tab. |
| POST | `/api/tabs/{id}/chat-send/queue` | `{sendId, correlationId, version, action:"cancel"\|"append", text?}` | Cancel or append to an unclaimed held chat send at its exact observed version; returns `{outcome:"cancelled"\|"appended"\|"unavailable", edit?}`. |
| GET | `/api/tabs/{id}/chat` | `?since=N` | Stateless transcript read, resolved from the tab's own session record. `{messages, count, pending}`. A tab with no bound session answers `pending: true` with an empty list — never another tab's transcript. Unknown tab → 404 |
| GET | `/api/tabs/{id}/prompt-suggestion` | — | Active predicted next user prompt for this tab (`{tab_id, turn_key, text}`, nullable when none is active). |
| DELETE | `/api/tabs/{id}/prompt-suggestion` | — | Dismiss the active prompt suggestion for this tab and emit `prompt-suggestion-changed` with `null` fields. |
| GET | `/api/tabs/{id}/closed-children` | `?child=TAB&since=N` | A parent's closed child tabs, newest first, as `{parent_tab_id, count, children}`. With `child`, that child's transcript in the closed shape below; a child of another parent is `404`. Answers the owner, the parent itself and the parent's Team. |

#### Closed tabs

Domios keeps which session held each agent tab, including hidden and ACP runtime tabs, after the tab closes. `GET /api/tabs/{id}/chat` falls back to this record only when no live tab answers to the id, so a full id or a unique short id of a closed tab reads its transcript: `{messages, count, pending:false, state:"closed", closed:true, truncated, tab}`. `tab` carries the tab id, provider, session id, cwd, parent, Team, title, role, model label and `closed_at`. `truncated: true` means the source held older records than the read returned.

Authority is unchanged by closing: the owner, the tab's parent and its Team read it. Any other caller, including a mesh peer or remote agent, gets `403` with code `closed_tab_read_refused` and no tab details. An unknown id stays `404` with `chat_snapshot_refused`. A session with no retained transcript returns `404` with `chat_history_missing`.

Runtime tabs with no provider store keep an append-only session log, written off the event path when a turn settles, at most every five seconds during a turn, and when the runtime stops. A daemon crash can lose only the rows since the last append. Each session log rotates once past 32 MiB and keeps its older half, so one session holds about twice that at most. The newest 1000 closed tabs stay indexed; an evicted session's log is removed unless a live tab resumed that session. Providers with their own store, such as PTY agents, keep it there, and a closed tab reads it under that provider's retention.

Sleeping tabs read their own persisted transcript without waking or starting a runtime. A runtime tab awaiting its first session returns `200` with `pending: true` and `state: "waking"`; opening or addressing the tab owns waking it. A newly created, authenticated runtime thread with no turns returns an empty history even before its rollout is materialized. Stored runtime history errors use HTTP 404 with code `chat_history_missing`, HTTP 422 with `chat_history_corrupt`, or HTTP 503 with `chat_history_unavailable`; their states are `missing`, `corrupt`, and `unavailable`. Snapshot failures return JSON `{code, state, error}` with the original reason in `error`; unknown failures use HTTP 500, code `chat_snapshot_failed` and state `failed`. Request refusals preserve their HTTP status with code `chat_snapshot_refused` and state `refused`.

A snapshot that encounters an unsettled runtime binding waits for that tab's runtime state to settle, for up to 60 seconds. Each read revalidates transcript ownership. If the binding is still unsettled when the wait ends, the response is HTTP 503 with code `chat_binding_changed` and state `restoring`.

#### Delayed Chat messages

| Method | Path | Body | Description |
|--------|------|------|-------------|
| GET | `/api/tabs/{id}/delayed-messages` | — | List queued, stashed and failed messages for this tab. Sending messages and system heartbeat projections are excluded. |
| GET | `/api/tabs/{id}/system-heartbeats` | — | Read-only system heartbeat projections, including cadence, reason and delivery ticks. These are separate from delayed messages. |
| POST | `/api/tabs/{id}/delayed-messages` | `{text, scheduledAtMs?, createdByTab?, recurrence?: {everyMs, untilMs?, count?}}` | Past times and times up to one second ahead deliver immediately without entering the queue; later times queue a message. Omit `scheduledAtMs` to stash. Recurrence starts at `scheduledAtMs`, repeats at an anchored interval of at least one minute, with at most one stop condition. After an immediate recurring delivery, only its future occurrence is queued. |
| PATCH | `/api/delayed-messages/{id}` | `{text?, scheduledAtMs?, recurrence?: {everyMs, untilMs?, count?}}` | Edit a queued or failed delayed message, including its recurrence rule |
| DELETE | `/api/delayed-messages/{id}` | — | Delete a queued or failed delayed message |
| POST | `/api/delayed-messages/{id}/send-now` | — | Deliver a queued or failed delayed message immediately |

#### Chat attachment authority

Domios keeps one ordered list of rows for each chat. Every read of it must send `host_transcript: true`; without it the request is refused with 426 `version_unsupported`, and the calling interface or computer needs an update.

The desktop `chat_start` command and web-mirror `POST /api/tabs/{id}/chat-raw/start` return the same answer. Its `transcript` has a `kind`: `page` with `page: {epoch, revision, rows, start, end, older}`, `changes` with `{epoch, revision, changes}`, or `unavailable` with a `reason` (`no_source`, `missing`, `unreadable`, `provider_removed`). `epoch` names one owner of the list: a new epoch replaces the whole list. `revision` grows by one with every change. `older` is `available`, `complete` or `lost`. Row `id` is the only identity of a row; `seq` orders the rows, and `start` and `end` never identify one.

The start request accepts optional `known_cut`: `{epoch, revision}` of the last list the client holds; if the host can still replay from there it answers `changes`, otherwise a `page`. Both `POST /api/tabs/{id}/chat-raw/start` (for any `followTail` value) and `POST /api/tabs/{id}/chat-raw/resume` also accept optional inline stream-interest fields `{eventStreamId?, chatTabGeneration?, chatTabs?}`: when `eventStreamId` names an open `/api/events/stream` owned by the same caller, the daemon adds this tab with monotonic per-chat `chatTabGeneration` (seeding an unfiltered stream with `chatTabs`) before reading the list; unknown or closed streams are ignored so attach and resume never fail.

A live `tab-chat-msg-{id}` event carries `transcript_change: {epoch, revision, upserts, removals, appends}`. Apply it only to the same epoch and only when its revision is the next one; on another epoch or a skipped revision, read the list again.

`appends` in a change replaces the full row for a streaming row already sent in full: `{id, seq, field, base_len, base_hash, append}`, where `field` is `content` or `tool_result`, `base_len` counts UTF-16 code units and `base_hash` is the host's live-row hash of the value being extended. Apply one only when the stored row's field has exactly that length and hash: set the field to the stored value plus `append` and the row's `seq` to the append's `seq`; every other field is unchanged. A stored row that already holds the append after that base needs nothing. Any other case means the row was missed; re-attach for a snapshot instead of applying it. The hash is two 32-bit lanes starting at `a = 0x811c9dc5` and `b = 0x7f4a7c15`; for each code unit `u` in order, `a = (a ^ u) * 0x01000193` and `b = (b ^ u) * 0x9e3779b1; b ^= b >>> 15` with wrapping 32-bit arithmetic, then `a` and `b` as eight lowercase hex digits each.

`pending=true` without session authority means the Tab awaits its own session and never falls back to another; with authority the agent is still loading and its page is empty. Keep the rows already shown; a change event follows when the list is ready. `pending=false` completes attachment, possibly with an empty page. Once activated, a retained mounted Chat keeps its listener and subscription while hidden; eviction releases them. A cached remount attaches from its known cut.

#### Interactive chat prompts

Chat messages may carry an `interactive` array of answerable prompt widgets parsed from the provider's session stream by providers that declare the capability. It rides both chat wire shapes: the `GET /chat` and `chat/start` snapshot (`RichMessage[]`) and live `tab-chat-msg-{tabId}` events (`ChatMsg[]`, on the tool-call message). First element type:

```json
{ "type": "question", "id": "toolu_42-0", "toolUseId": "toolu_42",
  "prompt": "Which database?", "header": "Database",
  "options": [{ "label": "Postgres", "description": "Relational" }], "multiSelect": false }
```

The enum is open for future element types. The frontend renders each as a clickable widget and routes the answer through the tab send path (`/api/tabs/{id}/send`).

Providers declaring native stored runtime history can serve recorded messages before their runtime starts; live updates reconcile by the same native item ids.

#### Older and newer pages

`POST /api/tabs/{id}/chat-raw/page` with `{host_transcript: true, epoch, target}` returns a page next to a row the client holds. `target` is `{kind, id}` with `kind` `before`, `after` or `around` and the `id` of that row. The answer is `{kind: "page", page}` or `{kind: "unavailable", reason, detail?}`. On `epoch_changed` read the list again. On `not_found` or `history_unavailable` keep the rows and let the person try again: only `older: "lost"` says that rows are gone. The other reasons are those of the start request. Clients request one page on scroll to top, or once to fill a short view, never on a timer and never several per scroll.


#### Composer next-prompt suggestions

`GET /api/tabs/{id}/prompt-suggestion` reads and `DELETE /api/tabs/{id}/prompt-suggestion` dismisses the current editable Tab suggestion for an eligible interactive agent tab; updates arrive on `prompt-suggestion-changed`. Global `prompt_suggestions_enabled` governs all prompt suggestions. SDK runtimes that declare `capabilities.agentRuntime.sdkRuntime.nativePromptSuggestions` additionally respect the per-capability toggle `agent.native_prompt_suggestions` (default `true` when omitted, explicit `false` persisted across reload, configurable in Settings → Agents) and deliver at most one filtered post-result native hint for the latest successful interactive user turn without fallback sampling or extra queries.

## Additional REST routes

Chat requests use the target tab's owned session. Bridge thread changes require explicit selection and caller authority.

| Method | Path | Operation |
|--------|------|-----------|
| DELETE | `/api/tabs/{id}/bridge/thread` | Close its bridge thread. |
| GET | `/api/tabs/{id}/bridge/thread` | Read the selected tab's bridge-thread state. |
| POST | `/api/tabs/{id}/bridge/thread` | Open its bridge thread with explicit selection authority. |
| POST | `/api/tabs/{id}/chat-raw/page` | Read the rows before, after or around one row of the chat. |
| POST | `/api/tabs/{id}/chat-raw/resume` | Read the changes since `known_cut` (optional `{eventStreamId?, chatTabGeneration?, chatTabs?}` updates SSE chat interest before reading). |
| POST | `/api/tabs/{id}/chat-send/admissions` | Read admission results for submitted chat sends. |
| POST | `/api/tabs/{id}/agent/runtime/mcp` | Local owner only: inspect sanitized live MCP server status (`status`) or reconnect/toggle an approved named server (`reconnect`, `toggle`) on the tab's existing live SDK session without spawning. |
| POST | `/api/tabs/{id}/agent/mcp-config` | Local owner only: `list` the MCP servers in the harness's own settings files, `plan` and `apply` one add, edit, remove or on/off change, or `check` one server by running it once. `check` needs the listed server's `revision`; for a project entry it first answers `confirm` with what would run, and runs only when sent again with `confirmed`. Values of variables and headers are not returned, except a project entry's env values in that `confirm` answer. |
| GET | `/api/tabs/{id}/prompt-suggestion` | Read the tab's current composer next-prompt suggestion. |
| DELETE | `/api/tabs/{id}/prompt-suggestion` | Dismiss the tab's current or pending composer next-prompt suggestion (optional `?turn_key=...` scopes dismissal to that turn). |

<!-- revision: 28 -->

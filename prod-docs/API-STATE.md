# State, observability, and update API

## Storage authority and recovery

Each instance has one typed Storage owner for migrated desk, cron, and Blueprint state in `storage/state.db` beneath that instance's data directory. Storage opens before restore and schedulers start. Its one-time importer seals and verifies a copy of recognized legacy inputs under `storage/legacy-originals/`; it retains the original files and switches authority only after archive and semantic checks pass. A failed open, import, or verification leaves migrated state unavailable. Storage-dependent API operations return 503 with the Storage-unavailable error; they do not return or create an empty substitute.

For a Storage backup, stop Domios cleanly and copy the complete `storage/` directory, including `state.db`, referenced assets, and the import archive. Restore the complete backup into an empty `storage/` root with a Storage-compatible build. Never downgrade by running an older binary against the retained legacy files: writes made after cutover are absent there. There is no supported in-place downgrade or JSON rollback; preserve both copies and use a reviewed compatible recovery path.

#### Secrets

Pluggable secret-store layer. Active backend is selected by `integrations.secrets.backend` in `config.toml`; built-in backends are `local` (plaintext local file, default), `bitwarden` (Bitwarden CLI, optional Vaultwarden server), and `mock` (in-memory, dev only). All endpoints require the standard Bearer token. **Local-only by design** — secret routes are never relayed across the mesh; the CLI rejects `--mesh` on `mem secret` subcommands with exit code 7.

| Method | Path | Body / Query | Description |
|--------|------|------|-------------|
| GET  | `/api/secrets/status` | — | `{backend, status:{status: "logged_out"\|"locked"\|"unlocked"\|"unavailable", user?, transient?, endpoint?, reason?}, auto_unlock_capable, master_password_saved}`. `auto_unlock_capable` is the active backend's manifest declaration (`secretBackend.autoUnlock`); `master_password_saved` is true only when the capability is declared **and** the backend's own bucket holds its credential. See [SECRETS.md](SECRETS.md#the-auto-unlock-contract). |
| POST | `/api/secrets/unlock` | `{master_password, email?, two_factor_token?, api_key_client_id?, api_key_client_secret?, persist_for_auto_unlock?}` | Unlock the active backend. Master password is consumed and dropped immediately. `persist_for_auto_unlock` (default `false`) is the explicit consent to remember the credential for headless unlock; it is refused with `400 bad_request` when the active backend declares no auto-unlock capability. See [SECRETS.md](SECRETS.md#the-auto-unlock-contract). |
| POST | `/api/secrets/lock` | — | Drop in-process session; persisted creds are kept. |
| POST | `/api/secrets/logout` | — | Drop session AND every persisted credential. |
| POST | `/api/secrets/auto-unlock` | — | Re-run the active backend's `init`, asking it to restore its own session from a credential it persisted itself. Returns `{ok: bool, backend, status}`; `ok=false` means the backend did not reach `unlocked`. No-op for a backend that declares no auto-unlock capability. |
| POST | `/api/secrets/sync` | — | Pull latest from the remote vault. Bitwarden runs `bw sync`. No-op for `local` and `mock`. |
| POST | `/api/secrets/backend` | `{backend, bitwarden_server_url?}` | Atomic backend swap. Persists the choice to `config.toml` immediately, runs `init()` on the new store, and replaces the active store. `bitwarden_server_url` is honored only when `backend == "bitwarden"`. Returns the new `{ok, backend, status}`. |
| GET  | `/api/secrets/items` | `?q=...&folder=...&organization=...&collection=...&limit=N` | List or search items. With `q` runs a search; without it lists everything matching the filter. Returns metadata only — never the value. Bitwarden entries omit the per-key `agent_usable` field. |
| GET  | `/api/secrets/items/{name}` | — | Item metadata by name (or backend item id). |
| POST | `/api/secrets/items/{name}/value` | — | **Reveal endpoint.** Returns `{item_id, name, value, notes}`. POST not GET so the item name doesn't land in URL access logs. |
| POST | `/api/secrets/items/{name}/agent-access` | `{agent_usable}` | Local owner only. Toggles whether local agents on this computer may read the named non-system secret slot. Available for backends with per-key agent permissions. Returns `{ok, name, agent_usable}`. |
| POST | `/api/secrets/items` | `{name, value, folder?, organization?, collection?, notes?, overwrite?}` | Save a secret. `overwrite: false` (default) errors with HTTP 409 if `name` exists. When `organization` / `collection` are omitted, defaults from `integrations.secrets.default_organization` / `default_collection` are applied. |
| DELETE | `/api/secrets/items/{name}` | — | Delete by name. Permanent — no trash. |
| GET  | `/api/secrets/organizations` | — | List Bitwarden organizations the signed-in user belongs to. Empty for `local` / `mock`. |
| GET  | `/api/secrets/collections` | `?organization=ORG_ID` | List collections, optionally scoped to one organization. Empty for `local` / `mock`. |

**Status codes:** `200/201/204` success, `400` bad input, `401` logged out, `404` not found, `409` ambiguous match or already-exists, `423` vault locked, `503` backend unavailable (e.g. `bw` not installed).

**Error body** (every non-2xx from these endpoints):
```json
{"error": {"kind": {"kind": "locked"}, "message": "vault is locked"}}
```
`kind` is the `SecretError` JSON (snake_case `kind` discriminator: `logged_out`, `locked`, `not_found`, `ambiguous`, `already_exists`, `bad_request`, `backend`; payload fields where present — `candidates` for `ambiguous`, `message` for `bad_request` / `backend`). `message` is a human string with C0 control characters stripped (defends against ANSI/OSC injection when the CLI prints the error verbatim).

**Logging discipline:** the daemon never logs the value field, the master password, or session tokens. The reveal endpoint is the only path that emits plaintext.

#### Session Snapshot
| Method | Path | Body / Query | Description |
|--------|------|------|-------------|
| POST | `/api/session/save` | optional `{continue_tab, continue_prompt}` | Flush accepted desk writes through Storage. With `continue_tab`, the next start delivers one system continue to that tab (the supplied prompt or default) after its own resumed session is agent-ready; the response reports `registered` or a refusal reason (`no_agent_session`, `no_pty_agent_session`). A snapshot that would drop workspaces or tabs from the committed desk is refused unless it carries authorized-reduction intent; the committed desk remains authoritative. Storage errors are reported, never replaced by empty state. |
| GET | `/api/session/backups` | — | List rotated full-desk backup projections from Storage, newest first: `{backups: [{name, saved_at_secs, workspaces, tabs}]}`. CLI: `domios sessions backups list`. |
| POST | `/api/session/backups/{name}/restore` | — | Additive desk recovery from one backup: recreates workspaces/tabs missing from the live desk under their original ids; existing ones are never modified or closed. Returns `{restored, workspaces_added, tabs_added, tabs_already_present}`; 404 for an unknown/invalid name. CLI: `domios sessions backups restore <name>`. |

Authenticated snapshot exchange: `GET /api/session/backups/{name}/export`
accepts `latest` or a backup timestamp and returns a version-2 sanitized desk, Plan store, per-tab history shapes (message kinds, groups and
byte sizes, never transcript text), size evidence and hidden-tab metadata. CLI:
`domios sessions backups export latest --sanitize --out /tmp/desk.json`.

#### Web Mirror

The daemon root serves the static web mirror through its fallback when the frontend is available. API requests remain authenticated. `?a11y=1` enables the screen-reader terminal DOM.

| Method | Path | Body / Query | Description |
|--------|------|------|-------------|
| GET | `/api/mux/state` | — | Published multiplexer snapshot (workspaces/tabs + focus). Writers and rebuilds do not delay reads or cause 503. Genuine storage unavailability still returns 503. Publication sends `mux-state-changed`; callers must not poll. |
| POST | `/api/workspaces/{id}/tabs/{tab_id}/focus` | — | Focus request: no client moves; every client highlights that tab until one opens it. |
| POST | `/api/workspaces/{id}/tabs/{tab_id}/select` | — | Record one client's own selection silently; no other client follows it. |
| POST | `/api/workspaces/{id}/tabs/{tab_id}/close` | — | Close a tab. |
| POST | `/api/tabs/{id}/chat-view` | `{enabled}` | Toggle a tab's chat view flag. |
| GET | `/api/events/stream` | `?since=<boot>:<seq>` | SSE of system events (`data: {seq, boot, event_type, data}`) - mux/mesh/tab-status changes; the web bundle's `listen()`. Unfiltered streams emit `placement-stream-ready` with `{stream_id}` and start delivering all `tab-chat-msg-*` until narrowed. `since` replays the retained ring then goes live; absent, it starts live. Loss is signalled by one `{event_type:"overflow"}` frame carrying `{reason: boot-changed|ring-evicted|lagged, boot, next_seq, oldest?}`, never by a silent gap. `?tab_id=` filters to one tab (the web mirror does not use it). |
| POST | `/api/events/stream/{stream_id}/chat-tabs/narrow` | `{tabIds}` | Optional best-effort narrowing of live `tab-chat-msg-{id}` delivery on an open SSE stream owned by the caller. Every stream starts unfiltered; narrowing keeps any chat already added by a newer `chat-raw/start` or `chat-raw/resume` on that stream and falls back to unfiltered above 512 tabs. Answers `200` `{ok, applied}`, `403` for a non-owning or disallowed caller, `404` on older daemons without the route, or `410` when the stream is closed. Losing this request only leaves the stream unfiltered (extra traffic), never drops text. |
| DELETE | `/api/events/stream/{stream_id}/chat-tabs/{tab_id}` | `?generation=N` | Best-effort removal of `tab_id` from a narrowed SSE stream's `tab-chat-msg-*` filter, gated by per-chat start `generation` so a late leave (`generation < current`) never removes a chat opened again. Answers `200` `{ok, applied}`, `403` for a non-owning or disallowed caller, `404` on older daemons without the route, or `410` when the stream is closed. Losing this request only costs extra traffic until the next leave or reconnect, never drops text. |
| GET | `/api/output/stream` | `?since=<b64url cursor>` | Multiplexed SSE: ONE connection carries every Tab's PTY output as tab-tagged frames (`{tab_id, output, offset}`, plus per-tab `{truncated, from}` on ring eviction, `{ended}` on genuine PTY death, and a one-shot `{boot_changed, boot}` on daemon restart), replacing the per-tab long-poll below. `since` is a b64url `{boot, tabs:{id:offset}}` cursor. Killswitch: browser localStorage `codeterm-web-output-stream=off` falls back to `/api/pty/{id}/read`. With a mesh relay target set, the browser streams `/api/mesh/relay-stream?path=/api/output/stream` (same frames, same cursor); browsers carry both as `/api/stream-mux` channels. |
| GET | `/api/pty/{id}/read` | — | Long-poll one chunk of PTY output (JSON byte array) — the browser terminal's read loop; fallback when the output-stream killswitch is off. |
| POST | `/api/pty/{id}/write` | `{data}` | Write input to a PTY. |
| POST | `/api/pty/{id}/resize` | `{cols, rows}` | Resize a PTY. |

Published reads, coalesced refresh and stream event order: `domios docs API-EVENTS`.

#### Debug (test-only capabilities)
| Method | Path | Body / Query | Description |
|--------|------|------|-------------|
| GET | `/api/debug/clock` | — | `{mocked, now_ms}` — whether cron runs on a mock clock, and its current time. |
| POST | `/api/debug/clock/advance` | `{ms}` | Advance the mock cron clock and wake the scheduler so overdue jobs fire immediately. **409** unless the daemon is a debug build started with `CODETERM_TEST_CLOCK=1` (release builds never activate the mock). |

#### Usage Tracker

Per-provider usage snapshots come from each provider plugin's quota-free `fetchUsage` capability. Claude reads its OAuth usage endpoint, Codex reads its account rate-limit endpoint, and Cursor reads its dashboard endpoint. The poller never starts an agent or sends a metered prompt to observe usage. Plugins reduce account responses to meter percentages and reset timestamps before the core persists them; credentials and unrelated account fields are never stored. Each quota metric selects one authoritative source per provider/account, weekly projections track reset-aware spend envelopes, and session token totals exclude cache reads (fresh input + output + cache write) with subscription cost labeled API-equivalent. The snapshots drive the in-app Usage bubble and history modal.

| Method | Path | Body / Query | Description |
|--------|------|------|-------------|
| GET | `/api/usage/latest` | `?provider=claude&account_id=…` | Latest snapshot for one provider/account. `null` when no data yet. |
| GET | `/api/usage/history` | `?provider=…&since=<ms>&limit=200&account_id=…` | Raw snapshots since `since` (epoch ms). `limit` clamped to `[1, 5000]`. |
| GET | `/api/usage/rollup/daily` | `?provider=…&since=<ms>&account_id=…` | Per-day max-used aggregates for the history chart. |
| GET | `/api/usage/projection` | `?provider=…&account_id=…` | Median-baseline projection: per-DOW shape + scale + overspend ETA. |
| POST | `/api/usage/refresh` | `{provider, account_id?}` | Trigger an out-of-band probe immediately. Returns `{queued, probe_id}`; `503` if the poller is not running. |
| POST | `/api/usage/ledger/rebuild` | — | Re-derive KPI `token_usage` rows from the transcript behind every recorded usage cursor: one row per provider response, charged to the tab and plan of the rows it replaces. Idempotent. It also regenerates `usage_fact` from the transcripts (duration and end stamp from the response's own stamps; no transcript or incomplete identity goes to `usage_reject`). Returns `{sources, missing_sources, responses, legacy_rows_removed, unattributed_responses, usage_facts, usage_rejects}`; `503` when the KPI ledger is not recording. CLI: `domios usage rebuild-ledger`. |
| POST | `/api/usage/ledger/clean-history` | — | Analytics history clean: snapshots the ledger beside its file (`kpi_ledger.pre-clean-<unix>.db`), moves `clean_started_at` forward (body `{since: <epoch secs>}`, else now; a cutoff not later than the current one or in the future is a 400), then deletes `kpi_events`/`usage_fact`/`usage_reject`/orphan `unit` rows older than it. Writers and rebuild ignore any response ending before the cutoff; cursors and all other data stay. Without `since` a repeat call changes nothing. Returns `{clean_started_at, cleaned_now, snapshot, deleted_events, deleted_facts, deleted_rejects, deleted_units}`. CLI: `domios usage clean-history [--since RFC3339|epoch]`. |
| POST | `/api/usage/overview` | Analytics query `{range{from,to,tz}, bucket, group_by, filters}` | Overview snapshot folded from `usage_fact` (volumes, time, per-task metrics). CLI: `domios usage overview`. |
| POST | `/api/usage/compare` | Analytics compare query | Per-task × cell comparison for the Analytics Compare view. |
| POST | `/api/usage/quality/record` | `{verb:"minus", reason:"correction"\|"scolding"}` | Records a quality minus on the calling tab's current work unit (`X-CodeTerm-Tab-Id` required). CLI: `domios usage quality record minus --reason …`. |
| POST | `/api/usage/unit/new` | — | Starts a new work unit for the calling tab (`X-CodeTerm-Tab-Id` required). CLI: `domios usage unit new`. |
| GET | `/api/usage/audit` | — | Read-only gate over `usage_fact`: `{passed, facts, rejects, reject_reasons, checks[{name, violations, examples}], unchecked[]}` covering empty required fields, per-turn duration, child-vs-parent consistency, anomalous units and per-session transcript parity; `unchecked` names bound sessions whose provider or transcript could not be read (non-fatal); `503` when the KPI ledger is not recording. CLI: `domios usage audit` (exit 1 when `passed` is false). |

Usage refresh is quota-free, rebuild is idempotent, projections are estimates, and unsupported providers have no automatic usage probe. `/api/usage/overview`, `/api/usage/compare`, `/api/usage/audit`, `/api/usage/quality/record`, `/api/usage/unit/new`, and `/api/usage/ledger/clean-history` are local-only routes (`clean-history` requires the local owner).

Domios keeps structured daemon logs. Settings → Logs is the canonical UI; the REST shape is identical.

| Method | Path | Body / Query | Description |
|--------|------|------|-------------|
| GET | `/api/logs` | `?level=info\|warn\|error\|debug&source=<substr>&since=<ms>&limit=500` | Read recent app-log rows. `limit` is clamped to `[1, 5000]`. |
| DELETE | `/api/logs` | `?before=<ms>` | Purge rows older than `before` in epoch milliseconds. Returns `{deleted: N}`. |

Each row is `{id, ts, level, source, message, context_json}`. `source` is the `tracing` target. Logs are stored in `logs/app_logs.db` in the data directory. A `log-emitted` event fires per record.

#### Past Agent Sessions
| Method | Path | Body / Query | Description |
|--------|------|------|-------------|
| GET | `/api/sessions/search` | `?q=...&provider=<id>\|all&project=...&limit=N&max_snippets=N` | Cross-provider session content search; returns `{hits, warnings}` |
| GET | `/api/sessions/{id}` | — | Resolve a session id to its provider metadata (cwd, file path, timestamps) |
| POST | `/api/sessions/{id}/resume` | `{title?, workspace_id?, workspace_name?}` or no body | Atomic resume with persisted orchestration identity or explicit roleless recovery actions |

Provider-agnostic: every provider with stored sessions contributes them (Claude, Codex, OpenCode); providers without stored sessions contribute nothing.

**GET /api/sessions/search** — whitespace-splits `q` into terms; every term must appear (case-insensitively) in at least one non-meta message of a session for it to match. Hits are sorted most-recently-modified first. `provider=all` (default) walks every registered provider; pass an id (`claude`, `codex`, `opencode`) to scope, and an id no provider owns is refused with 400. `limit` defaults to 10, `max_snippets` to 3. Snippets carry ~80 chars of context before and ~120 after the first matching position, sliced on UTF-8 char boundaries so non-ASCII queries don't panic.

A session's searchable text is bounded to its newest 8 MiB.

The scan is bounded, not exhaustive. Each provider orders its sessions by recency and stops at `limit` hits, and the merged result keeps the newest `limit`. Search may skip or truncate unreadable or large sessions (over 8 MiB) with explicit warnings. `sessions get`/`resume` still resolve a skipped session, since those read metadata only. Each provider logs `[sessions-search] provider=… sessions=… scanned=… parsed=… elapsed_ms=…`.

Nothing is skipped silently. `warnings` lists, per provider, the sessions it could not fully search: `{provider, reason, sessions, message}`, where `reason` is `no_content_source`, `over_byte_cap`, `unreadable`, `content_truncated` (a store session searched only in its newest 8 MiB), or `scan_failed`. The CLI prints each `message` after the hits, also when nothing matched.

Search hits contain session metadata (ID, provider, project path, title, summary, file path, creation/modification timestamps), snippets (role, text, timestamp) and match count, alongside the warnings above.

**GET /api/sessions/{id}** — returns the `SessionMetadata` for whichever provider claims this id. Each provider answers from its own per-session record; session history is never enumerated, so the cost does not grow with the number of stored sessions. The id may also be a closed tab id or a host-kept session id: for the owner, the tab's parent and its Team, the response adds `closed_tab` and `transcript_command`, and a session no provider lists is answered from that record. Returns `404` if no provider knows it and the caller may read no closed tab holding it (gone from disk, never existed, wrong machine).

**POST /api/sessions/{id}/resume** — single call replacing the error-prone "create workspace at guessed cwd → spawn agent with `--resume <id>`" dance. Steps:
1. Locate the session across providers and read its cwd and provider id from the session's own metadata.
2. Reuse the workspace at `workspace_id` if given; otherwise create one at the recorded cwd, named `workspace_name` or the cwd basename.
3. Restore authoritative role, profile, parent, and spawn authority from the exact provider session binding. A Worker or Manager is restored only while its Orchestrator parent is live.
4. Spawn an identity-only agent tab with the provider resume command and no starter. Historical tasks, starter prompts, launch assignments, fallback input, and wake signals are never replayed.
5. If authoritative identity is unavailable, return `identity.status = "roleless"` with exact promotion and relink commands. The CLI prints `resumed roleless` rather than claiming restoration.

Response:
```json
{
  "tab_id": "d5e6f7a8",
  "workspace_id": "b4e2c8d1",
  "provider": "claude",
  "session_id": "0193e1a4-7b2c-7d4e-9f80-1234567890ab",
  "cwd": "/Users/me/code/foo",
  "resume_command": "claude --resume 0193e1a4-...",
  "identity": {
    "status": "restored",
    "role": "Worker",
    "role_profile": "executor",
    "parent_tab_id": "a3f1b2c7",
    "can_spawn": false
  }
}
```

Roleless responses instead include `identity.actions.promotion` and `identity.actions.relink` as directly executable CLI guidance.

Errors: `404` if the session id isn't found; `400` if the located session has no `project_path` (can't decide cwd); `500` on workspace create / agent spawn failure.


#### Configuration
| Method | Path | Body / Query | Description |
|--------|------|------|-------------|
| GET | `/api/config` | `?key=dot.path` | Get full config or a single key (dot-notation) |
| PATCH | `/api/config` | `{key, value}` or partial merge | Set a config value by dot-notation key, or merge a partial config object |

**GET /api/config** — without `key`, returns the full `AppConfig` as JSON. With `?key=integrations.telegram_enabled`, returns `{"key": "...", "value": ...}`.

**PATCH /api/config** — two modes:
1. **Dot-notation key+value:** `{"key": "integrations.telegram_enabled", "value": true}` — sets a single key.
2. **Partial merge:** send top-level config sections as JSON — they are merged into the existing config.

The config is saved to disk and a `config-changed` Tauri event is emitted.

Wallpaper writes through either patch mode return 400 with `error.code: wallpaper_route_required`, `error.method: PUT` and `error.path: /api/chat-wallpaper`. The wallpaper route validates the setting before applying it.

**Where notifications go is not writable here.** Anything under the `notifications`
subtree decides which surfaces a notification may reach, and switching a desktop
toast or a push channel on is a capability the user never granted by typing a
config key. Two shapes are refused with `403`: a dot-notation write naming any
`notifications` path, and a partial merge carrying a `notifications` section from
a caller that sent `X-CodeTerm-Tab-Id` (i.e. from inside a tab). An agent OFFERS
the change instead — `domios notify send --offer <surface> --offer-accept <label>`
— and it applies only when that label is tapped.

#### Updates
| Method | Path | Body / Query | Description |
|--------|------|------|-------------|
| GET | `/api/update/check` | `?force=true` | Check the active channel; cached for one hour, and limited to about twice an hour across restarts, unless forced. A failed check answers 502 with `{error}` and leaves the updater idle. |
| POST | `/api/update/install` | `?method=auto&manifest_url=...&after_update=...&continue_tab=...` | Install as described below. DMG, NSIS, MSI, Debian and AppImage installs apply natively with or without `method=auto`; other installs without it require a prior check and return a package-manager command, browser URL, or `up_to_date`. |
| GET | `/api/update/channel` | — | Active diagnostic channel: normally `{"channel":"stable"}`. |
| POST | `/api/update/channel` | `{channel}` | Disabled; `409 update channel switching is disabled`. |
| GET | `/api/update/status` | — | Updater progress plus durable `native_update` operation ID, sequence and outcome when readable. Unreadable handoffs are logged and omitted. |
| GET | `/api/update/wait` | `?after_phase=applying` | Wait for a phase change, bounded to five minutes. Disconnection and timeout do not confirm installation. |
| POST | `/api/update/holders` | Array of `{pid, created}` | Local-only Windows PTY ownership lookup for install holders; bounded to 256 identities. Returns owning tabs, workspaces, command and busy state. |
| POST | `/api/update/job` | `{tab_id, pty_id, pty_generation, shell, processes}` | Native owner credential only, Windows. Says for up to 64 `{pid, created}` processes whether each one runs in that tab's shell job right now. Reads only; a changed shell answers 409. |
| POST | `/api/update/reserve` | `{tabs, initiating_tab}` | Native owner credential only. Revalidates the holder snapshot and freezes new work admission and PTY writes before shutdown; activity or identity changes refuse without teardown. |
| POST | `/api/update/release` | Reservation ID as a JSON string | Native owner credential only. Releases that exact reservation after a stop refusal before dispatch. |

Native auto-install uses stable, requires an attached application-host updater, returns `{"status":"updating"}` immediately and reports progress through status:
1. Discover the release with a no-cache GitHub request and pin its immutable manifest. `manifest_url` overrides it; HTTPS is required.
2. Download the platform artifact and verify its Ed25519 signature before installation. A wrong-key signature aborts before replacing binaries.
3. The native client durably records the verified target, stops the exact attached server, installs and relaunches the pair.
4. The replacement records `verified` only after enrollment with the expected instance, target version and matching client/server build. Interrupted operations never replay automatically.

Automatic app updates save the desk before stopping its processes. Interrupted agents continue once when their own sessions are ready. A running shell with a recorded command can update even with `updater.require_idle_for_app_update = true`. The same tab restores stopped and offers **Rerun command**. Refusals name the affected tabs, their workspaces, and the reason. The authenticated calling tab is exempt from the idle requirement and its updater command is omitted from restore.

`success` requires a verified replacement running the target version. The CLI exits 2 if its connection ends before verification; run `domios identify` after restart to read the running version. The instance data directory retains `native-update-handoff.json` and `native-update-installer.json`. Logs print the installer evidence path and, on Windows, the expected `%TEMP%\Domios-installer.log` path; the latter records installer preflight and completion with the actual installer path. A relaunched old version reports the expected/running versions and last installer stage.

After restart, valid recorded provider sessions resume; stale or missing sessions launch fresh. `continue_tab` must match the authenticated local caller and uses its continuation owner. A plain shell caller has no agent session to continue and needs no `--no-continue`; agents still require their own resumable session. Full-access peers (or Custom Admin) may install remotely without a local caller continuation, subject to the same updater capability and installation method. `after_update` persists the requester's message and identity for the General Agent continuation; failure to persist refuses installation.

**Debian:** `auto` downloads, verifies and privately stages the package, returning `elevation_required` with a `sudo dpkg -i` command on that file. In a terminal outside Domios, quit Domios, confirm it stopped, run that command and relaunch. `uitting inside a Domios tab terminates its shell, so quit is a separate step. Stop if quitting fails. The daemon never runs sudo. `after_update` is rejected for this manual flow.

**Outcomes:** HTTP 200: `updating`, `up_to_date`/`no_update`, `command` (Homebrew/Scoop), `browser_opened`, `already_in_flight`, `blocked` or `elevation_required`. The last two include an action reason. Applying is single flight across the process; `already_in_flight` differs from `no_update`. Debian staging contention returns 409.
**Errors:** 400: invalid/disabled continuation, missing caller/prior check, or malformed channel; 500: blocking-worker or `update_handoff_write_failed`; 502: discovery, signature verification or staging failure; 503 `native_capability_unavailable`: no attached updater. Authentication/protocol middleware can refuse earlier. Install refusals log route, status and reason.

**Recovery:** use desktop Settings > Updates on macOS/Windows, or the official installer at https://github.com/domios-dev/domios/releases/latest with `domios update install --from-file <installer-path>`. Debian uses the verified staging flow above.

### Tab-scoped local previews

The browser mirror uses `POST /api/tabs/{id}/preview/read` with `{ "path": "/absolute/file.md", "kind": "document" }` and `POST /api/tabs/{id}/preview/check` with `{ "paths": ["/absolute/file.md"] }`. Both require the normal Bearer authentication and an exact live tab ID. Peer access follows the tab's read permissions and ownership policy.

The owner's authenticated desktop, web or phone client may preview any ordinary supported local file, on any local disk, without a transcript reference. This also applies when that client views a chat on another of the owner's computers. The server derives owner authority from the credential and authenticated relay origin; a request body cannot claim it. Owner reads and preparation do not need the transcript reference index. Image, video, audio, PDF, text, Markdown, CSV, HTML, 3D and canvas previews keep their format, size and count limits. Local file URLs decode percent escapes (`file:///B:/folder/image%20name.png`); raw paths keep literal percent signs. A leading drive slash (`/B:/folder/image.png`) normalizes only on the Windows computer that owns the file; Unix hosts keep that directory name.

Every other caller keeps tab-scoped authority: Neighbors, contacts, share guests, plugins, apps, tab credentials and a peer acting by itself gain no owner access. A file must be referenced by that tab's own transcript: a complete canonical `<ds-image src="…" />`, `<ds-document src="…" />` or `<ds-page src="…" />` tag, an attachment, a recorded edit/diff path, or an image result path, with the existing own-folder and upload exceptions. Prose mentions, incomplete/malformed tags, legacy aliases, code, quoted/list/context/handoff examples and another tab's references grant nothing. A gallery uses a JSON `sources` attribute with at most 32 paths. Restricted callers get the same `404` JSON error for unavailable and refused reads; batch checks omit refused paths without exposing their existence.

The tab itself also sees PNG, JPG, JPEG, GIF, WebP and SVG images that another agent tab of this machine sent to the chat in a message, report or reminder, whichever folder or agent pad holds the file. Domios records these pictures when it delivers the message, from the sender it knows; text in a transcript grants none. They grant pictures only, never writes. A Neighbor's tab, another machine, Telegram, a plugin, an app, a system message and a plain shell record nothing, and a Neighbor's tab reading itself gets none. The record stays after the sender closes and ends when the receiving tab closes. A message delivered before this record existed grants nothing. A routed frame in the transcript itself grants any file only as a message, report, reminder or system frame from this machine; Telegram, mesh, plugin, app and other outside frames grant nothing, while copies of files they deliver still open as uploads or as the tab's own pad files. Remote peers keep their reads of what local frames grant. A refusal names its reason: `preview_unshared` for restricted callers (no message here grants the file), `preview_private`, `preview_linked`, `preview_bad_path`. An owner read never needs a message grant and does not return `preview_unshared`.

Read returns `{ "data": "...", "media_type": "..." }`. Images use a base64 data URL. Batch returns `{ "paths": [...], "home": "..." }`. Desktop and browser share the same limits. HTML pages allow up to 200,000 bytes, UTF-8 documents up to 1,000,000 bytes, and GIF, WebP and SVG images up to 10 MiB. PNG and JPEG previews use host thumbnails with bounded source size and dimensions.

A restricted tab may preview referenced files nested inside its own canonical agent pad. An image read can also preview a referenced PNG, JPG, JPEG, GIF, WebP or SVG file in any agent pad. Other restricted reads and writes in foreign pads remain private. Owner preview reads also admit ordinary files in other agent pads, but do not grant writes. For every caller, SSH, cloud and browser profile credentials, mail profiles, local password managers, key stores, `.env` files and Domios secret/state storage stay private; ordinary downloads, Temp and agent scratch folders remain accessible to the owner. Owner reads resolve ordinary local links component by component without following a network or device target. Restricted callers retain their link rules. Hardlinks, traversal, UNC/network and device paths, and alternate streams remain refused. HTML stays sandboxed without network or file access. Use `api.preview_secret_paths = ["/absolute/private"]` to deny additional absolute file or directory roots. Invalid roots fail closed.

Passive playback addresses are unlisted bearer keys valid for at most 30 minutes and until the tab closes; they are redacted from request logs, never published in transcripts or events, and a refused caller cannot obtain an owner's existing key by requesting the same file.

A closed tab's agent pad stays at its path for seven days, then is deleted; media files of 4 MiB or more are removed after one day. A pad is kept while an open chat transcript, a canvas board or an open pad's document names it, or while it holds a `.domios-pin` file at its top level.

Responses carry `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and a restrictive sandbox CSP. HTML is returned inside JSON and rendered in the existing sandboxed preview. Requests are capped at 120 per minute across these routes, four concurrent operations, 64 KiB request bodies and 128 paths per batch. Excess traffic returns `429`; oversized batches return `413`. Reveal in the OS and Open in the OS remain desktop-only.

Related documents — service registration, health, and activity: `domios docs API-SERVICES`. Bridge and cron integrations: `domios docs API-INTEGRATIONS`.

<!-- revision: 66 -->

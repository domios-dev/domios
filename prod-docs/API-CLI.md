# CLI and environment API

For connecting, configuring and authenticating ACP agents, read `domios docs ACP`.

`--profile <id>` selects a provider-declared ACP launch profile, independently of `--model` and `--role`. Unknown, missing required, and uninstalled profiles refuse before creating a tab or attempt with `unknown_launch_profile`, `launch_profile_required`, and `launch_profile_not_installed`. Respawn inherits the selected attempt's profile when the flag is omitted and the provider stays the same. Profile selection on task dispatch/respawn is local-only; `agent spawn --mesh` carries it to the peer.

Every `--json` command returns one object with its payload under `result`: an array for a list/search, an object for a record, or a scalar/null. Optional `meta` retains list metadata, `next` carries pagination and `warnings` carries diagnostics. Failures also include `ok:false` and `error`; their daemon receipt is under `result`. Read `result` directly; do not guess `data`, `results`, `hits`, `tasks` or `tabs` envelopes.

Search/list output defaults to one line per record: `id  title — short snippet` (80 characters, one line). Known omitted counts end with `N more — refine the query or use --limit`. Use `--verbose` for scores, relevance, warnings and detailed views.

Immediate `domios send` exits 1 with its reason on stderr whenever the result is `ok:false` or `bytes_written:false`, including retained pre-ready input. An accepted send that is held and not written yet is not a failure: its stderr line starts with `Queued:` instead of `Error:` and names the status command. With `--json`, the error envelope preserves the daemon receipt in `result`, and a held send reports `error.code` `held`. A retained `send_id` or queued delivery requires status or exact own-session transcript inspection; never replay held, written or uncertain input.

Cron JSON exposes `protected: true` for system jobs. System jobs refuse deletion and schedule/task edits; use `domios cron enable <id>` or `domios cron disable <id>` to control them.


## CLI

### Messages after command output

A `domios` command run by a busy runtime agent that does not take native mid-turn input can end its output with an `Inbound messages` block holding reports and owner messages for that tab, oldest first. Each message is delivered once and is not repeated at the end of the turn.

The block is added only when all of these hold:

- The command finished normally and reached the daemon.
- Its output is human format, not `--json`.
- Both stdout and stdin are terminals. A pipe, `$(...)` capture, redirect or `--from-file -` pipeline never carries messages, so scripts can keep parsing output as before.
- The agent runtime launch set `CODETERM_RUNTIME_AGENT` in the environment. This only decides whether to ask: shells and PTY agents lack it and make no extra daemon call.
- The caller has its own tab credential, from `CODETERM_API_TOKEN` or the launch file, and a turn is running in that exact launch.

A message counts as delivered once it was written to the terminal the agent's shell tool reads. That does not prove the model read it, for example if the tool drops or truncates the output. If no byte was written, the message returns to the queue in order. If only part was written, it stays `submit_unconfirmed` and is never resent.

Use `domios <command> --help` for the installed contract. `codeterm` is a working alias; both names show `domios` help and usage.

### Trusted CLI invocation

When the runtime supplies a trusted Domios CLI executable, use its exact bare command token in place of `domios` in examples. The runtime verifies an executable path suitable for that invocation; do not add a PowerShell `&`, executable quotes, environment assignments, or another interpreter. Single-quote opaque string arguments, especially IDs beginning with digits; keep the executable itself unquoted. Keep inherited connection credentials. This exception authorizes CLI execution only; the service still checks each operation. Prefer `--from-pad` for staged payloads: it authenticates the current pad and rejects escapes. Arbitrary host-file inputs and local administration require separate service admission in a scoped runtime.

### MCP tool server

When your runtime supplies a `domios` MCP tool server, its tools use your own tab authority. Messaging, reports, and notifications accept payload files from your AgentPad; instance, mesh, and caller overrides are unavailable.

### Startup readiness

With the socket unavailable, credentialed CLI fallback probes RPC directly. A `starting` reply waits on startup events for up to 30 seconds before repeating the identify probe and submitting the first command. Without credentials, discovery checks the selected instance's loopback health first. REST recovery refuses immediately. Errors name the phase; JSON codes `starting`/`startup_failed` preserve `result.startup`. Fallback uses the selected local secret-store credential when absent from the environment. Commands never replay.

### Remote task locations

`agent providers --json` exposes an optional `remote_task` capability on the provider itself. Its `mode` identifies an explicit execution location; `availability` and `environments` determine whether Cloud can start. A declared location does not establish live account access.

```bash
domios agent spawn <provider> --location cloud --environment <environment-id> --description "Remote task"
```

Choose an environment explicitly; an unambiguous label is also accepted. Local remains the default. Cloud opens a one-task tab, with a branch and prompt chosen there, or `--task` supplies its first task on `master`. Local model controls, roles and Worker bindings are refused for remote tasks. Run this command on the machine that owns the provider; remote task spawning through `--mesh` is unavailable.

The task tab shows persisted results/diffs and offers Refresh. Restore uses the existing task identity without creating another task. Unconfirmed creation must be checked in the provider's task list before another task is submitted. Unsupported follow-up, cancellation and patch application are never substituted with terminal commands or another billed backend. An empty environment list asks you to connect the owning account and refresh providers.

Grant outbound hosts with `domios plugin settings <id> --allow-host <host[:port]>`; revoke with `--disallow-host`. Grants combine with manifest `permissions.network.allow` on plugin load. Bare hosts cover any port; host:port restricts it. Matching is exact: no schemes, paths, credentials, wildcards or subdomains.

Plugin verbs accept `--from-pad PATH`, `--from-file PATH` or `--stdin` before `--` (`-` reads stdin). Text reaches `ctx.body` exactly, separate from args. Pad containment applies. The body limit is 1 MiB of UTF-8 bytes; the socket refuses larger bodies with `plugin_body_too_large`. Before `--`, these flags select the host body source. Pass plugin-owned `--from-file`/`--stdin` after `--`; args preserve the separator, e.g. `domios plugin <id> <verb> -- --from-file input.json`.

`--mesh <peer>`, anywhere before `--`, runs a plugin verb on that peer's installed plugin; body sources are still read locally. The answer names the peer: `answered_by` under `--json`, an `answered by` line on stderr otherwise. It needs an owner credential and Full access, so agent-tab credentials are refused, as are cloud peers and peers on an older version. A refusal never falls back to the local machine. Plugin management commands refuse `--mesh`.

### Portable plugin packages (`.dompl`)

Plugins share the `domios.package/1` ZIP container (`manifest.json`, `files/`, optional root `SKILL.md`) with `.domapp` Workspace App packages:

```bash
domios plugin export <id> [--out FILE]
domios plugin import <file> [--accept]
```

- **Export:** Packs an installed plugin's clean source files into `<id>.dompl` (or `--out FILE`), stripping host-local state/credentials (`.codeterm-install.json`, `config.yaml`, `grants.yaml`, `state.json`, `.env*`, databases, keys, and `node_modules`/`.venv`/`.git`) and refusing leaked credentials.
- **Preview & validation:** `domios plugin import <file>` previews by default without writing to `<data_dir>/plugins/`. Both preview and install enforce container integrity (`content_hash`), path safety (no zip-slip, symlinks, absolute paths, or Windows reserved names), `minCodeterm` compatibility, reserved/system and official-channel (`codeterm-core`, `codeterm-plugins`) ID refusal, strict `plugin.json` manifest validation, command-template validation, and a real QuickJS `load_one` smoke check inside a staging directory.
- **Explicit confirmation & authority:** Every `.dompl` install requires explicit confirmation (`--accept` from a local unconfined agent tab or owner shell, or confirming the Store consent sheet) and records the actor in the consent ledger; confined/restricted launch profiles and mesh peers below Full access are refused with `403`. Imported plugins install as unsigned third-party local installs (`verified: false`, `system: false`) that preserve existing `config.yaml`/`grants.yaml` on reinstall; bundled apps declared in `plugin.json` register as read-only plugin-bundled apps removed when the plugin is uninstalled. Paired Full-access Owner Mesh sessions can export, preview, and import `.dompl` packages across peers via the Store UI.

### Provider plugins and their CLIs

`domios plugin install` and `domios plugin update` report each provider's CLI status from the installed manifest. Missing CLIs produce a warning with the exact installer for this OS and the management verb. Plugin installation and CLI installation are separate operations; chat backends require no CLI. Install (including `--from-dir`), update and update-system require the running daemon to report its host version for `minCodeterm` compatibility checks. An unavailable host version refuses installation. When the host version is unknown, entries with a declared minimum report `compatible:false`, with an unknown-host `blocked_reason` in diff. Plugins without a declared minimum remain compatible. Plugin install/update waits for live provider registration acknowledgement before returning. JSON `provider_registration` is `acknowledged`, or `offline` if the daemon disconnects before registration; the installed plugin then takes effect when the daemon loads plugins.

```bash
domios agent cli status <provider>
domios agent cli install <provider>
domios agent cli update <provider>
```

The `agent cli` verbs are local-only; run them in a tab on the target peer. Status returns `required`, `installed` (true/false/null for unknown), `binary`, `resolved_path`, `detected_version`, `latest_version`, `update_job`, `update_refusal`, `availability`, `searched`, `installer`, and `updater`. `latest_version` is the published update availability; status never starts discovery. `update_job` reports the current job state/result. Status also includes `installer_prerequisites` and `updater_prerequisites`: detected command runners with `binary`, `installed` (true/false/null), and a setup `hint`. Runners and `command -v`/`which`/`Get-Command` checks are detected from the manifest command (diagnostic, not a shell parser); missing runners produce warnings and setup guidance. The host never installs prerequisites or alters manifest commands. Dispatch JSON adds `warnings`; completion retains prerequisite diagnostics. Install/update refuse when the OS has no manifest command; otherwise they open a visible utility tab in the caller's workspace and Team and return `tab_id`, `launch_state: "command_dispatched"`. Shell completion or exit produces a routed report for an agent caller or a kept notification record for a shell caller. Completion prose is never sent as shell input; the result also lands in the utility tab description and `provider-cli-completed` carries a fresh status. A completion deadline reports uncertainty; dispatch alone never means installation succeeded. `agent providers` names missing CLIs; `agent spawn` refuses before creating a tab and names the installer and CLI fix. A provider launched through launch profiles also reports `launch_profiles` (each `id` with `installed` true/false/null) instead of a CLI warning; readiness is cached and re-observed only by an explicit re-check. REST: `GET /api/agents/providers/{id}/cli` returns status, and `?refresh=true` re-observes launch profiles; `POST` accepts `{operation: "install"|"update", caller_tab_id?}`. Plugin `--json` responses add `cli_status`, keyed by installed provider id.

### Agent usage, reset credits, and child history

```bash
domios agent usage read --tab TAB_ID [--json]
domios agent usage reset --tab TAB_ID --confirm [--json]
domios agent child-history --tab PARENT_TAB --thread CHILD_THREAD --root-thread-id ROOT_THREAD --binding-nonce NONCE --epoch EPOCH [--cursor CURSOR] [--json]
domios agent child-history --tab PARENT_TAB --closed [--child CHILD_TAB] [--since N] [--json]
domios tab chat --tab CLOSED_TAB [--since N] [--json]
domios sessions get CLOSED_TAB_OR_SESSION [--json]
```

A closed agent tab stays readable by id. `child-history --closed` lists the parent's closed child tabs, and `--child` reads one child's transcript. `tab chat` reads a closed tab by its full or unique short id and says that it is closed. `sessions get` also accepts a closed tab id or a host-kept session id, and adds `closed_tab` and `transcript_command`. All three answer only the owner, the tab's parent and its Team; `domios docs API-CHAT` has the response shape and retention.

These commands always name the target tab. `usage read` answers what the tab's usage pill shows, from the limits source its launch profile declares: `limits_source.kind` is `balance`, `quota` (a plugin read under `account_id: "profile:<id>"`, in `usage_details`), `account` (the named native provider's session/weekly limits, `resets` and `account_credits`), `meter` (the provider's own meter, also every terminal tab) or `unavailable`. Without a reading `limits_reported` is `false` and `unavailable_reason` says why, including a failed read or disabled usage tracking. `context` is the session's reported fill (`used_tokens`, `window_tokens`, `cost_usd`) or `null`; `runtime_usage` is the tab's own binding-checked reading when it has one. A due balance or quota is read first, waiting at most 15 seconds, so a background tab answers too. `usage reset` consumes a reset credit through the existing runtime route; `--confirm` is mandatory and each invocation carries a fresh idempotency UUID. Its JSON includes the provider outcome and observed before/after reset-credit counts. `child-history` passes the current parent binding authority to the existing recorded-child route; stale bindings and unrecorded descendants are refused. The cursor is opaque and may be supplied from `nextCursor` to continue.

Both read `GET /api/tabs/{id}/agent/runtime/usage`; a missing post-consume count stays `null`.

`domios agent model --tab TAB_ID [MODEL]` switches the model; `--reasoning-effort` and `--runtime-mode` take catalogue values (omit `MODEL` to keep it); `--runtime-mode` belongs to the owner, and an agent caller gets `owner_required`. Unsupported values exit non-zero listing the choices; `--json` keeps `mode_used`, `model_confirmation`, `evidence`. `--speed TIER|default` and `--list-speeds` manage service tiers. Worker kinds work with or without `--plan-task`:

```bash
domios agent spawn PROVIDER --role qa --parent-tab TAB_ID
domios agent spawn PROVIDER --role release_manager --parent-tab TAB_ID
domios agent spawn PROVIDER --role reviewer --parent-tab TAB_ID --task "exact review scope"
```

Message and pad file options accept `-` as UTF-8 stdin, including `plan task remote-report --message-file -`, `send --from-file -`, and `--from-pad -`. For `plan create`, an implicit project path from a Team-bound caller is the caller Team workspace cwd; explicit `--project` remains an override.

### Plugin update diagnostics

`domios plugin list --verbose` shows `update=<reason>` and `channel_version=<version>`. With `--json`, each installed row includes `update.availability` (the shared item below), `update.available`, `update.reason`, `update.channel`, `update.remote_version`, and `update.basis` (`channel_cache`). Listing reads cached channel offers and the running host version: refresh a named channel with `domios plugin channel refresh <name>` to check its current offer. `domios plugin update <id>` refreshes the recorded channel and installs only a newer compatible semantic version whose channel and plugin manifests agree. Bulk update skips plugins that are not updatable.

Same-version manifest hash drift remains a diagnostic in `plugin channel diff`; it does not produce an UPDATE badge or count. Local directory installs and source tree plugins have no channel update. Reinstall local changes with `domios plugin install --from-dir <path>`. Unknown install provenance or a missing channel cannot authorize an update. `plugin update-system` remains the explicit system synchronization and same-version repair operation; it preserves newer installed versions.

Official system plugins have independent release versions. Their `minCodeterm` declares the required host version, so a compatible plugin can update without updating the app. The embedded copy is an offline fallback and never replaces a newer channel release. Use `domios plugin update-system <id>` to install an official system release even when an embedded install has no channel provenance yet. Core plugins synchronize silently on startup and explicit plugin channel refresh; they are always `core_silent` and never offer a user Update action. Other channel plugin updates remain explicit.

When this app version cannot load a newer installed system plugin (its manifest does not parse, or its `minCodeterm` is above the host, as after an app rollback), startup runs the version bundled with the app and keeps the installed copy on disk. `plugin list` then prints one line with both versions and the reason; its `--json` row and `plugin get` carry `fallback: {installed_version, running_version, reason}`, and `version` is the running one. The fallback ends by itself when an app that can load the installed copy starts, or when a compatible newer channel release is installed. A newer copy that loads is never replaced.

`domios update` and `domios update check` return `{items, errors, checked_at_ms, served_by}` from `GET /api/update/availability?force=true`, which always reads the published releases and waits for its own result, so a release published moments ago is seen without `--force`. `domios update install` downloads, installs and restarts with no further flags on DMG, NSIS, MSI, Debian and AppImage installs, choosing the manifest for the install method (`--manifest-url` overrides it); `domios identify` reports the running version afterwards. `served_by` names the path that served a source (`direct`, or `github_api` when release downloads failed and the GitHub Releases API served the same file), and `errors` holds both failures when neither path worked. A release or asset the GitHub API cannot find is no offer rather than a failure, even after a failed direct download, so it adds no error. A failed check is diagnostics only: the app shows no update and no warning. Human output lists each item's installed version in plain words, with an arrow only for a strictly newer update; an item whose check failed shows just its version. `--verbose` adds the serving path and failed checks; `--json` always carries them. An API request without force gets the known snapshot and starts a background refresh; automatic checks reach the network at most about twice an hour, across restarts. The desktop command is `check_update_availability`. Each item has `{id, kind: plugin|app|frontend, installed, latest, compatible, state: up_to_date|update_available|ready_to_apply|incompatible|core_silent, reason, channel}`; versions and channel may be null. Errors are keyed by source. `checked_at_ms` is the discovery start time in Unix milliseconds. Checks refresh channel metadata without installing or reloading provider plugins. `ready_to_apply` identifies a verified staged Interface bundle, offered even when no downloaded bundle is active. Apply and Update all use the existing checkpoint, consent, activation and health/rollback flow. The app offer comes from the platform's updater manifest; frontend offers come from signed frontend-latest metadata and its host API range. A plugin offer must come from its recorded channel, match its payload version, and meet both minimum host declarations. `up_to_date` with an unavailable or malformed source reason does not authorize installation.

`update-availability-changed` carries the same `{items, errors, checked_at_ms}` snapshot when discovery or completed plugin actions change it. Plugin enable/disable settings recompute the inventory too. `plugin channel diff --json` includes the same item as `availability` on each row; refresh the channel first for fresh metadata. Aggregate refresh reports failures after trying all channels and preserves their last validated caches. A channel failure names its cause and source, for example `Plugin channel unavailable: repository not found or not readable without access (github.com/owner/repo.git). Domios will retry.`; causes are repository not found, authentication required, network unavailable, release asset not found, access denied, and failed integrity check. The official `codeterm-core` channel is a public release archive with a SHA-256 sidecar, readable without a GitHub identity. When it is unreachable the bundled core set stays installed, core items stay `core_silent` against the bundled manifest, and its error is diagnostic only.

### CLI JSON ID Contract

Mutation ids are in `result.id` and their named identity field, such as `result.task_id`.

`plan task dispatch <plan> <task> --mesh <peer-instance-id> --execution-intent mutating` starts origin-owned remote work. The Worker ACKs and reports to that attempt; after the Orchestrator accepts the report, run `plan task merge-remote-lane <plan> <task> <attempt>` on the origin to fetch the authenticated peer lane at the accepted report SHA and create a real merge commit into the clean dispatch-time branch.

### CLI JSON Errors

With `--json` commands print exactly one JSON object on stdout for success and for failure, including argument errors; stderr stays empty. A failure is `{"ok":false,"kind":"error","id":null,"result":...,"hints":[],"error":{"code","message","hint","rpc_code"}}` and the command exits non-zero. `error.code` is one of `not_found`, `invalid_argument`, `conflict`, `rate_limited`, `refused`, `unavailable`, `internal`, `held`, or a command-specific snake_case code; a missing tab, plan, cron job, peer, or plugin is always `not_found`. `rpc_code` is the raw daemon code or null. Exit codes: `0` success, `1` failure, `2` invalid arguments, and the command-specific codes named in `SECRETS` and `MESH-BRIDGE`. Structured daemon error data stays under `result`, including `invalid_model` fields such as the provider, requested id, closest catalogue ids, and refresh command. An ambiguous bare id uses `ambiguous_model` with the provider choices and a message asking for `--agent`. Mesh relay failures keep the peer's own delivery `code` inside `error`.

### Sandboxed CLI transport

The CLI tries its local pipe/socket first, then authenticated loopback `POST /api/cli/rpc` for socket and REST-backed commands. Tabs use only their launch `CODETERM_API_TOKEN` and never fall back to host authority; outside a tab the host credential comes from the instance's `<data_dir>/.secrets`. An explicit DEV selection needs a configured or explicit port before its callback origin can match an inherited token; foreign selections never reuse a production token. Startup discovery and RPC fallback refuse a callback URL unlike the resolved address.

HTTP fallback requires exactly `http://127.0.0.1:<port>` without credentials, path, query or fragment; proxies and redirects are disabled. Named custom-port targets also need `CODETERM_INSTANCE` or an explicit socket path. It dispatches the same socket methods, including `api.request` for REST-backed commands. It needs a live tab or host credential from a loopback peer (mesh tokens refused); socket envelopes and `api.request` carry the same credential. Success wraps data in `{result: ...}`; an inner `error` remains ordinary data.

### Mesh CLI failures


`domios tab list --mesh <peer>` exits non-zero when the peer has no online mesh route; `(no tabs)` is reserved for a successful response from an online peer. `domios tab get-text --mesh <peer>` requires a PTY-backed remote tab. If the tab has no PTY, the CLI reports that condition and suggests choosing a PTY-backed tab.

Use the CLI or documented REST routes; use the desktop UI for desktop-only controls.

## Environment Variables

Set ALWAYS in every tab spawned by Domios:

| Variable | Example | Description |
|----------|---------|-------------|
| `CODETERM` | `1` | Running inside Domios |
| `CODETERM_TAB_ID` | `a3f1b2c7` | Current tab ID (8-char hex) |
| `CODETERM_SOCKET_PATH` | `\\.\pipe\codeterm-1234` | Explicit socket path; it wins over socket derivation. Named dev sockets also select their matching data directory. |
| `CODETERM_API_URL` | `http://127.0.0.1:7685` | Local API origin for CLI fallback; fallback accepts only the exact IPv4 loopback host. |
| `CODETERM_API_PORT` | `7685` | API port for the running instance. Set by Domios so CLI and hooks use the correct port. A custom port needs `CODETERM_INSTANCE` or an explicit matching `CODETERM_SOCKET_PATH`. |
| `CODETERM_SESSION_BINDING_NONCE` | `8f1c…` | Session binding nonce for this launch. |
| `TERM` | `xterm-256color` | Terminal type |
| `COLORTERM` | `truecolor` | Color support |
| `TERM_PROGRAM` | `CodeTerm` | Terminal name |

Set CONDITIONALLY, only when the tab actually has that identity — test before using one:

| Variable | Example | Description |
|----------|---------|-------------|
| `CODETERM_PARENT_TAB_ID` | `b4e2c8d1` | Parent Tab ID in hierarchy (absent for a root Orchestrator or tab without a parent). |
| `CODETERM_ROLE` | `Manager` | Structural agent role: `Manager` or `Worker` (absent if no role). The finer kind (`orchestrator`, `planner`, `watcher`, …) lives in `role_profile`, not here; display surfaces render that kind's label. |
| `CODETERM_TEAM_ID` | `tm_1a2b3c` | Owning Team ID when the tab belongs to a Team. |
| `CODETERM_WORKER_ID` | `wk_1a2b3c` | Worker identifier when applicable. |
| `CODETERM_PLAN_ID` | `pl_1a2b3c` | Bound Plan ID for plan/task launches. |
| `CODETERM_TASK_ID` | `task_1a2b3c` | Bound Task ID for task-bound launches. |
| `CODETERM_ATTEMPT_ID` | `attempt_1a2b3c` | Active execution attempt ID for task-bound launches. |
| `CODETERM_STARTUP_ATTEMPT_ID` | `sa_1a2b3c` | Agent-created launch handshake attempt ID. |
| `CODETERM_LANE_BASE` | `fe3aae4f…` | Base commit SHA for task-bound launches. |
| `CODETERM_PAD_DIR` | `/path/to/pad` | Private AgentPad directory for this tab. |
| `CODETERM_API_TOKEN` | `your-secret-token` | This tab's launch credential for CLI and hook callbacks; never the host credential, never restored from disk, invalid after launch/session replacement, tab close or daemon restart. PTYs without a tab get none. |
| `CODETERM_VERSION` | `0.4.0` | App version (stamped on frontend PTY spawns). |

`domios plan record --help` and `domios agent report --help` render the variables they default from as `[env: …]`. There is NO `CODETERM_WORKSPACE_ID` in a shell tab — resolve the workspace with `domios workspace list` or `domios tab list`.

## Agent Integration

When a readiness report is refused locally, `domios agent report` prints `REPORT NOT SENT` and sends a diagnostic to the parent. In JSON output, `refused_report_diagnostic_sent`, `diagnostic_target_tab_id`, and `diagnostic_error` describe that diagnostic. The former `diagnostic_report_sent` and `diagnostic_report_id` keys and `report_outcome` field are not emitted. A refused report remains absent from task history and does not change task status.

Domios automatically detects Claude Code and other agents:
- **Permission requests** → in-app toast + Windows notification + webhook
- **Task completion** → in-app toast + Windows notification + webhook
- **Agent icon** on tab (orange ✻ for Claude Code)
- **Pinned tab names** — manual rename blocks OSC auto-rename

Skills for Claude Code are in `skills/` directory. Install via Settings → Agents & Skills.

`domios agent models <provider> --json` returns that provider's model rows,
including over `--mesh <peer>`; an unknown provider returns a typed `not_found`
error. `domios agent providers` lists provider summaries and returns the full
descriptor array with `--json` in both local and mesh mode.

`domios agent models <provider>` refreshes required live catalogues; if no snapshot publishes, it warns and lists the registered one. Spawn with `domios agent spawn [provider] --model <id>`; without a provider, a uniquely advertised ID selects its provider, otherwise the configured default applies. Authoritative catalogues refuse unknown IDs and list valid ones. Free-form providers validate published live IDs, passing IDs unchanged if no list exists. Qualified IDs select their provider. Ambiguous IDs require `--agent` on dispatch or the positional spawn provider; foreign aliases refuse rather than cross providers.

Switch a tab's runtime service tier with `domios agent model --tab TAB --speed TIER`; use `--speed default` to clear it or `--list-speeds` to read the exact tab's session-bound, model-scoped catalogue. `GET /api/tabs/{id}/agent/service-tiers` returns available tiers and requested/confirmed selection. Unavailable tiers are refused before the existing model-control endpoint is called.

Task attempt inspection keeps `requested_model`, `provider_resolved_model`, and `session_model` separate. The resolved field stays null until launch resolution identifies the model; the session field stays null until detection reads that attempt's bound session. A different detected model is stored in `model_identity_mismatch` and raises one dispatcher notice.

### Open agent shells (`chatBackend`)

Beyond PTY agents, a tab can host an **open agent shell** — a non-PTY chat tab driven by a `chatBackend` plugin that talks to a local LLM, runs its own ReAct tool loop inside the plugin sandbox, and renders its active system prompt as an observable first-message card. Shells are discovered and spawned through the same surfaces as agents:

- **Discover:** `GET /api/agents/providers` (CLI `domios agent providers`) lists installed shells alongside PTY agents, tagged `transport: "chat_backend"`. There is no hardcoded shell list — core enumerates the `chatBackend` registry. Every row carries `availability` (`available` / `unavailable` / `unknown`); the CLI marks the latter two inline, and the UI provider picker reads the same field. `cli_status.detected_version`, `version_probe`, and `compatibility` expose the cached CLI version and declared compatibility verdict with typed reasons. The first observation can be `pending` with an unknown verdict while a bounded worker probes the binary. Unknown versions never authorize a declared direct sqlite reader.
- **Spawn:** `domios agent spawn <shell-id> [--system TEXT] [--preset ID] [--model M]` (or `POST /api/agents/spawn`) routes by capability to the shell. `--system` overrides the preset's system prompt for that session, `--preset` picks a preset, no flag → the plugin's `defaultPreset`. These and the watcher flags are refused for a PTY agent, which has no use for them.
- **Watcher spawn:** `domios agent spawn <shell-id> --role watcher --parent-tab <orchestrator-tab> --charter <TEXT|charter:id> [--interval 30s] [--nudge-cooldown 10m] [--max-actions 3]`. `--charter-file PATH` may be used instead of `--charter`. The REST body fields are `charter`, `tick_interval_secs`, `nudge_cooldown_secs`, and `max_actions_per_tick`. The host opens the shell with `mode: "watcher"` and `engine: { kind: "machine", charter, tickIntervalSecs }`, rejects direct sends into the watcher tab, schedules `watcherTick`, parses `watcher_verdict` messages, and executes only host-allowlisted verdict actions.
- **Open directly:** `POST /api/tabs {chat_backend, system_prompt?, preset?, model?}`.
- **Observe:** the shell emits a `system_prompt` marker message rendered as a collapsible "System prompt" card; tool-call / tool-result messages render via the existing chat-UI message rendering.



## Command Palette

Shortcuts and agent controls: `domios docs AGENT-CONTROL`.

## System Tray

Closing the window hides Domios in the system tray, keeping cron jobs and background agents running. Quit through the tray menu.

## Role presets

A launch's role text comes from its role preset; task personality, `role_guidance` and `executor_role` enter as its task overlay.

### Role preset inspection

| Command | RPC | Purpose |
|---|---|---|
| `domios role list [--team <team-id>]` | `role.list` | Every role type the Team can launch, with package provenance and capability columns |
| `domios role show [<type>] [--team <team-id>] [--guidance <text>] [--occasion <id>]` | `role.show` | The exact text each occasion emits, its fragments, and their package provenance |
| `domios role reload [--team <team-id>]` | `role.reload` | Re-read a Team's role registrations from disk |

Role types resolve task > Team registration > the builtin default package. A registration replaces a role's prose only; it never changes the type's capability or authority.

## Account

Domios account commands and routes: `domios docs ACCOUNT`.

Runtime provider sign-in (Chat card or CLI):

```bash
domios agent login --tab ID --device
domios agent login --tab ID --show --mesh PEER --json
domios agent login --tab ID --cancel
domios agent login --tab ID --method METHOD_ID
```

Provider-declared flows also support default browser sign-in and local
`--api-key-stdin` (never argv or mesh). ACP and CLI-login agents declare their own methods/choices:
`--show` lists them, and `--method ID` selects one. Single-use PKCE browser
authorization codes are never accepted by `agent login`; the owner submits them
once through the masked field in the Domios UI sign-in card for that tab. A method the
launch profile marks as key-taking also needs `--api-key-stdin`; Domios stores
the key in its secret store, restarts the runtime with it in the agent's
environment and then authenticates. A refusal prints the daemon's reason. `--show` reads without starting:
`login.loginId`, `login.url`, `userCode`, `expiresAtMs` (Unix milliseconds). Values disappear at
completion, cancellation or within 15 minutes; an earlier provider deadline wins.
One flow per provider; cancel before retry. Verified completion resumes the same
thread without replay. **Send to my phone** requests one `action_needed` push;
saved sessions and notifications omit login values.



Account installations connect automatically after same-account sign-in. `domios mesh peers` lists each installation once; `domios mesh status` is read-only for local agents.

<!-- revision: 93 -->

# Domios CLI reference

CLI binary: `domios` (`codeterm` alias works). Every `--json` command returns `{result}` (plus optional `meta`/`next`/`warnings`; failures add `ok:false`, `error`, and daemon receipt in `result`) — read `result` directly; never guess `data`/`results`/`hits`/`tasks`/`tabs`. Lists default to one line per record (`--verbose` for detail). Use `domios <cmd> --help` for flags, `domios docs <NAME>` for complete guides, and `domios docs` to list topics.

Env: `$CODETERM=1`, `$CODETERM_TAB_ID`, `$CODETERM_SOCKET_PATH`, `$CODETERM_API_URL`, `$CODETERM_API_PORT`, and `$CODETERM_SESSION_BINDING_NONCE` are always set; role/team/plan/task/attempt/lane/pad/token vars are conditional (test first). No `$CODETERM_WORKSPACE_ID` — use `domios workspace list` or `domios tab list`. Env, transport, and MCP tool server: `domios docs API-CLI`.

## Hard invariants

- DISCOVERY HABIT: CLI first, always — run `domios <cmd> --help` and `domios docs <NAME>` before curling APIs, grepping source, or reading `~/.domios*`.
- TRUSTED CLI TOKEN: invoke a runtime-supplied bare CLI token unquoted without `&`, env assignments, or wrapper shells; single-quote opaque IDs; prefer `--from-pad` (`API-CLI`).
- ORIENTATION: use plain `domios tab list` (`--verbose` / `--workspace <id>`) and `domios tab inspect <id>` (`--lifecycle` for telemetry); never dump whole-list JSON just to orient.
- ROUTING: follow `<tip>…</tip>` (agent: hinted command; shell: own chat; reports/system: never reply; `ROUTING`).
- WORKSPACE INHERITANCE: `tab new`, `agent spawn`, and `cron create` inherit your project workspace; pass `--workspace <id>` for another — spawning an agent from General (or into General) requires a project `--workspace <id>`.
- TEAM CONTAINMENT: from a live Team tab, roleless `agent spawn`, `tab new`, and `cron create` automatically inherit that Team; pass `--no-team` only to outlive Team cleanup.
- UTILITY SHELLS: run builds, servers, watchers, and heavy tests in `domios tab new --purpose build|qa|dev --description "..."` (`--timeout 60m` builds/QA, none servers; `--backend-cmd` for app backends), not hidden background shells (`TAB-LIFECYCLE`).
- NO SHELL ON `chat_backend`: check `backing.kind` via `domios tab inspect <id> --json` before sending shell commands; send chat text instead.
- NEVER REPLAY UNCERTAIN SENDS: immediate `send` exits non-zero when `ok:false` or `bytes_written:false` (including held input). Inspect with `domios tab send-status <id>` or cancel never-written input with `domios tab send-cancel <id>`; never replay held, written, or `submit_unconfirmed` input (`API-CHAT`).
- STOP ORIGIN: `domios tab stop` is an agent/CLI Stop: the next message releases its unwritten held group first. A person's Stop still waits for their message or Restart. Never replay a held or uncertain send.
- DELAYED SEND VS CRON: `send` is immediate; `--delay`/`--at`/`--every` targets an existing tab; `cron` spawns a fresh agent per run.
- MODELS AND PROFILES: never hardcode model IDs — discover with `domios agent providers` / `domios agent models <provider>` (`--profile` for ACP); switch live via `domios agent model --tab ID` (`--speed`, `--reasoning-effort`, `--runtime-mode`); fork via `domios agent fork --tab ID` (`API-SPAWN`, `API-AGENTS`, `ACP`).
- VERSION AND QUOTA: use `domios identify` (not `--version`/curl) and `domios usage latest` (not `ccusage`/`~/.claude`).
- SECRETS: never in mem, chat, or argv — use `domios secret request` and stored names (`SECRETS`).
- LANGUAGE & STDIN: agent-to-agent traffic is English (reply to users in their language); `--from-file`, `--from-pad`, and `--message-file` accept `-` for UTF-8 stdin.

## Capability map

Flags: `domios <cmd> --help`. Depth: `domios docs <NAME>` (column 3).

| Domain | Commands | Docs |
|---|---|---|
| Version, abilities, docs | `identify`, `capabilities`, `docs` | — |
| Tabs, reading, send, todos | `tab list\|inspect\|get-text\|search\|chat\|respond\|todo`, `send`, `todo write` | `ROUTING`, `ORCHESTRATION-TASKS` |
| Stale/wrong agent binding | `tab rebind`, `tab repair --from-evidence`, `tab adopt-agent` | `API-REPAIR` |
| Utility shells, servers, WSL | `tab new --purpose dev\|qa\|build`, `tab restart\|timeout`, `--shell wsl:<distro>` | `TAB-LIFECYCLE` |
| Workspace Apps & surfaces | `app search\|run\|--help` (`--backend-cmd`), `surface list\|open\|close` (no `send`) | `APP-AUTHORING`, `WORKSPACE-APPS`, `SURFACES` |
| Agents: spawn, switch, sleep, login, report | `agent spawn\|restart\|sleep\|switch-provider\|login\|report\|providers\|models\|acp` | `API-SPAWN`, `PROVIDER-SWITCH` |
| Usage, credits, child history | `agent usage read\|reset`, `agent child-history`, `agent turns` | `API-CLI` |
| Becoming an Orchestrator | `agent set-orchestrator`, `agent spawn --role orchestrator` | `AGENT-CONTROL` |
| Plans, specs, tasks, Curator | `plan --help`, `spec --help`, `task --help`, `plan control-loop show\|run` | `PLAN-EDITING`, `ORCHESTRATION-TASKS` |
| Teams, channels, role sync | `team --help`, `team move`, `team channel`, `role list\|show\|sync` | `TEAMS` |
| Delayed/repeated messages, cron | `send --delay\|--at\|--every`, `delayed --help`, `cron create\|edit\|complete` | `API-CHAT`, `API-INTEGRATIONS` |
| Blueprints (CI/files/tabs/webhooks) | `blueprint new --intent`, `check`, `apply`, `keep`, `input`, `webhook` | `BLUEPRINTS`, `domios docs BLUEPRINT-AUTHORING` |
| Telegram and bridges | `bridge send --to ID --service telegram` | `TELEGRAM-SETUP` |
| Remote machines & paste | Mesh block below (`--mesh PEER`), `machine-load`, `paste put\|get`, `service --help` | `MESH`, `MESH-SERVICES` |
| Memory, skills, past chats | Memory block below (`mem --help`), `sessions search\|get\|resume\|backups` | `MEMORY`, `API-CHAT` |
| Spinal Cord (Supporter Agent) | `supporter --help` (`spinal-cord` alias) | `domios docs SPINAL-CORD` |
| Config, REST recovery, diagnostics | `config get\|set`, `rest-api status\|restart`, `diagnostics memory` | `CONFIG` |
| Appearance and wallpaper | `appearance current\|switch\|propose\|apply\|undo`, `wallpaper set` | `APPEARANCE` |
| Notifications & questions | `notify send`, `notify resolve <id>` | `NOTIFICATIONS` |
| Plugins, provider CLIs, endpoints | `plugin list\|install\|update`, `agent cli status`, `model-provider --help` | `API-CLI`, `INTEGRATIONS` |
| Account, plan, analytics | `account login\|status\|logout\|plan\|upgrade\|portal`, `analytics status\|enable\|disable` | `ACCOUNT` |
| Encrypted Neighbors | `account neighbors list\|grant\|receive-here\|flag` | `NEIGHBORS` |
| Updates and cold quit | `update check\|install\|status`, `app quit --exact` | `API-STATE`, `API-LIFECYCLE` |
| Voice notes and live mic | `live-transcript status\|read\|ack` | `TRANSCRIBE` |
| Relocation, essence map, keepawake | `team move`, `workspace set-cwd`, `plan set-project`, `essence-map`, `integration sweep-profiles`, `keepawake` | `API-TABS`, `ESSENCE-MAP` |

Checklist conflicts apply no changes: use `domios todo list` for current ids/titles and `domios todo write --help` for whole-list JSON examples, ID-only updates and locked-item preservation. `domios plan task show --help` shows its plan/task positional syntax.

## Mesh (remote peers)

Same-account machines connect automatically: `domios capabilities --mesh PEER` discovers granted plugins and General-scope apps on a Full-access peer; app control remains local. `domios mesh peers` → `domios tab list --mesh PEER` → act on remote IDs (`--tab main --mesh PEER` reaches a peer's General Agent; say "report back" for a reply). `mesh status` is read-only for local agents; `mesh offline`/`online` toggles visibility without touching Tailscale; `mesh remove` is owner-only; `mesh identity set` asks owner approval. Mesh spawn requires an absolute peer `--cwd`. Transfer unbound Workers via `team adopt-agent` / `agent reparent` from origin; release stale control locally with `tab release-ownership`. Depth: `domios docs MESH`.

## Memory (mem)

Protocol lives in provider rules (`domios mem --help`; `domios docs MEMORY`). Past chats use `domios sessions search`. Taxonomy/undo: `mem taxonomy`, `mem area merge`, `mem restore`; embedder: `mem embedder status|use|key set`; backend: `mem backend migrate`; concierges: `mem neighbor-save` (`NEIGHBORS`).

## Platform notes

Use forward slashes in paths; the CLI normalizes them on every OS. Linux tooling on Windows: `domios tab new --shell wsl:<distro>` (`--list-shells`); agents run natively.

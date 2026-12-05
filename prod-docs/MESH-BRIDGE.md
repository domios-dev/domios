# Mesh Bridge Migration

How a bridge moves between mesh peers, and what never crosses the wire. The mesh model itself is in MESH.


External-service bridges (Telegram today; Discord/Slack/etc. later) hold an exclusive long-poll lock against their upstream API — only one poller per bot token can be active at a time. `domios bridge migrate --to PEER` hot-relocates that poller from the source machine to a paired mesh peer **without restarting either daemon**. This is the recovery story for "I'm shutting this machine down for the night, please move the Telegram bot to another peer until I'm back."

### CLI

```bash
domios bridge migrate --to PEER \
  [--service telegram] \
  [--announce] [--announce-chat-id <chat-id>] \
  [--no-rollback] [--force] [--claim-timeout-ms 10000]
```

Must run on the **source** machine. Running it through `--mesh PEER` is rejected (exit code `6`) because the orchestration legitimately needs to talk to both daemons in opposite directions.

### Orchestration steps

1. **Source preflight.** Read local `/api/bridge/state` and `/api/identify` to confirm the bridge is reachable and grab the source's `instance_name`. Idempotency check: if `--to` equals the source name, exit `0` with a noop log.
2. **Resolve peer.** Look up the target via `/api/mesh/peers`, pick the first reachable address + `api_port`. Missing peer → exit `5`.
3. **Target preflight (via mesh relay).** `GET /api/health` and `GET /api/bridge/state` against the target through `/api/mesh/relay`. Verify `token_present || has_secret_in_vault` (skipped with `--force`). Missing `telegram_bot_token` in the target's secret store → exit `5`. If the target is already serving and the source is not, exit `0` with `already migrated`.
4. **Disable source config.** `PATCH /api/config integrations.telegram_enabled=false` locally — persisted before stopping the supervisor so a crash during stop doesn't leave config and runtime disagreeing.
5. **Release source.** `POST /api/bridge/stop {timeout_ms: 30000}`. The supervisor's `op_guard()` (a tokio Mutex) serializes this against any concurrent start/stop, including the one that's about to fire on the target.
6. **Enable target config (via relay).** `PATCH /api/config integrations.telegram_enabled=true` on the target so future reboots auto-start the bridge there.
7. **Claim target (via relay).** `POST /api/bridge/start {wait_for_lock_ms: <claim-timeout>}` against the target. The handler resolves `telegram_bot_token` directly from the **target's own** host-local `<data_dir>/.secrets` slot (offline, independent of Bitwarden), starts the poller, then waits for `last_poll_ok >= started_at`.
8. **Verify.** Re-query both states. Source must be `active=false`, target must be `active=true`. Any mismatch triggers rollback.
9. **Rollback (default).** If the target claim or verification fails, re-enable source config and call `POST /api/bridge/start` locally. If the source rollback succeeds, exit `1` (migration failed but cluster is consistent). If rollback also fails, exit `7` and print the manual repair command:
   ```
   domios config set integrations.telegram_enabled true && domios bridge restart
   ```
10. **Optional `--announce`.** When `--announce` is set, post `[Domios] Telegram bridge migrated to <to> from <from>` to `--announce-chat-id` (defaults to the target's first allow-listed bridge user) via `POST /api/bridge/announce` on the target. Failures here are non-fatal — the migration is already done.

### Secret locality guarantee

Each daemon resolves its own host-local `<data_dir>/.secrets` slot (`domios.bridge:telegram_bot_token`). The CLI never reads `telegram_bot_token` from the source machine and never sends it across the wire — the daemon that starts the bridge always reads its own host-local credential directly. This matches the existing local-only contract for `--mesh PEER mem secret …` (which exits `7`) and the daemon's refusal to relay `/api/secrets/*` over mesh transport. Each peer holds its own local credentials, full stop.

### Flags

| Flag | Default | Description |
|------|---------|-------------|
| `--to` | *(required)* | Target peer `instance_name` (or `instance_id`) as shown in `domios mesh peers`. |
| `--service` | `telegram` | Which bridge to migrate. Only `telegram` today. |
| `--announce` | `false` | Post a one-shot blueprint message after success. |
| `--announce-chat-id` | *(first allow-listed user)* | Telegram chat id for `--announce`. Defaults to the target's first allow-listed bridge user. |
| `--no-rollback` | `false` | Skip the source-recovery step on failure (leaves source disabled). |
| `--force` | `false` | Skip the target preflight (`token_present || has_secret_in_vault`) check. |
| `--claim-timeout-ms` | `10000` | How long the target may take to claim the upstream lock before the migration is considered failed. |

### Exit codes

| Code | Meaning |
|------|---------|
| `0` | Success (or no-op: already on target) |
| `1` | Generic failure — rollback completed (cluster consistent) |
| `5` | Preflight (target unreachable, no token + no vault entry, peer not in `/api/mesh/peers`) |
| `6` | Usage error (e.g. ran via `--mesh` — must run on the source machine) |
| `7` | Split-brain (rollback also failed — manual repair needed) |

<!-- revision: 8 -->

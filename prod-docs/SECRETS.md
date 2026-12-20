# Secret store

Domios exposes local secret storage through Settings → Secrets, `domios mem secret`, and `/api/secrets/*`. The active backend is configured in `config.toml` and can be changed without restarting.

Open Settings → Secrets to choose the backend, manage vault access, and see recently saved items. Save secret values through the stdin CLI command below.

| Backend | Use | Storage |
|---|---|---|
| `local` | Default, offline | Plaintext JSON file `<data_dir>/.secrets`, mode `0600`; not encrypted, not the OS keychain |
| `bitwarden` | Shared Bitwarden or Vaultwarden vault | Plugin over the official `bw` CLI |
| `mock` | Tests and screenshots only | Memory; erased on restart |

Secrets are local-only for vault reads (`--mesh PEER mem secret …` is rejected with exit code `7`, and `/api/secrets/*` routes are never relayed over mesh). To collect a secret from the owner for a local or Full-access mesh machine, use an owner-submitted secure input request (`domios secret request`) instead of asking the owner to paste it into chat or a terminal.

The daemon's own instance API credential always uses the local `<data_dir>/.secrets` entry `domios.instance:api_token`, independently of the selected secret backend. Startup rotates an existing `[api].token`, persists its replacement there, then removes the legacy entry from `config.toml`. Retained config backups and corrupt copies keep their original bytes and contain a dead bearer after successful migration. A replacement already persisted before config cleanup is reused. If rotation fails, the old credential stays active, the config is preserved, writes are held until restart, and an error is reported. The daemon reads it once and retains it across config reloads. Secret updates serialize read-modify-write transactions with an OS file lock on the owner-only, empty `.secrets.lock` sidecar; this file holds no credentials. Contended writes fail immediately with a busy error; they never wait while holding the in-process cache lock. Opening a secret bucket does not rewrite data-root ACLs. `domios system api-token` prints only the selected local instance credential without contacting the daemon; `--mesh` is refused. Treat this command and the secrets file as instance authority. DEV and production use separate data directories and credentials.

The Telegram bot bridge token (`telegram_bot_token`) is likewise a reserved host-local credential stored in `<data_dir>/.secrets` (`domios.bridge:telegram_bot_token`), independently of the configured secret backend (Bitwarden or otherwise). Keeping it in `<data_dir>/.secrets` makes bridge startup fast and offline so Telegram never depends on Bitwarden being reachable or unlocked; the file is protected only by OS user-only permissions (`0600` on Unix, owner-only ACL on Windows) and is not encrypted. Secure input (`vault:telegram_bot_token`), Settings, `<ds-connect id="telegram" />`, and `/api/secrets/items` all route `telegram_bot_token` directly to this host-local slot so it cannot land in Bitwarden by accident. On startup, if the host-local slot is empty, Domios migrates once in order: (1) import and readback-verify a non-empty legacy `<data_dir>/secrets/telegram.token` then delete the legacy file (keeping it if the slot write fails), otherwise (2) copy `telegram_bot_token` once from the configured backend.

## Secure input requests

Never ask the owner to paste a password, token, API key, or verification code into chat or a terminal. Create a secure input request instead so Domios renders a masked owner-only card and delivers the value straight to its declared consumer:

```bash
domios secret request --target vault:deploy-token --kind token --reason "Deploy release artifact"
domios secret request --machine rollacodebot --target vault:github-pat --kind token --reason "Push release tag from cloud worker"
domios secret request --machine rollacodebot --target provider-key:anthropic --kind key --reason "Configure provider API key"
domios secret request --target plugin-input:telegram-client:login_password --kind password --reason "Enter Telegram 2FA cloud password"
domios secret status REQUEST_ID
domios secret cancel REQUEST_ID
```

Closed consumers:

- `vault:<NAME>` — saves into the named secret-store slot on the target machine using the same configured default organization and collection as `domios mem secret save`, then confirms a non-empty readback before reporting saved (reserved host prefixes including `domios:*` and `domios:plugin:` are refused or stay host-only; pass `--overwrite` to replace an existing slot). For backends with per-key permissions, the masked card shows a local-owner switch ("Agents on this computer can use this key"), on by default for non-reserved slots: when on, local agents on the target machine can read the key with `domios mem secret get --name <NAME>`; when off, it stays protected until the local owner turns the switch on in Settings → Secrets. Local Bitwarden requests save ordinary keys with agent access and have no switch. Reserved slots (`domios:*`, `telegram_bot_token`) never show the switch and cannot be opened to agents.
- `provider-login:<tab>` — delivers a single-use sign-in code to a waiting provider login flow bound to that tab.
- `provider-key:<provider>` — stores or applies a provider API key on the target machine.
- `plugin-input:<plugin-id>:<slot>` — delivers owner input directly to a declared input slot on an enabled, trusted (core or official) plugin without ever passing the secret through an agent shell or `domios plugin` arguments:
  - **One-shot slots** (`mode: "one_shot"`): Domios invokes the plugin's `onPluginInput({ slot, kind, requestId, value })` host callback once, locks `request_id` against replay, zeroizes the host Rust buffers, and triggers QuickJS garbage collection (the QuickJS VM heap is garbage-collected, not cryptographically wiped, and Domios makes no claim about what the plugin process itself logs).
  - **Persistent slots** (`mode: "persistent"`): Domios saves the value into the plugin-owned vault slot (`domios:plugin:<plugin-id>:<key>`), marks it owner-only (never revealable, writable, or deletable by agents), and lets that exact plugin read it by reference through its declared `secrets` grant (`host.io({ op: "secretGet", name })`).
  - Untrusted (third-party / local `--from-dir` / `.dompl` / unverified), disabled, or missing plugins, undeclared slots, kind mismatches, missing `secrets` grants, and missing `onPluginInput` exports are refused with typed codes (`plugin_target_invalid`, `plugin_not_found`, `plugin_disabled`, `plugin_untrusted`, `plugin_slot_not_declared`, `plugin_slot_kind_mismatch`, `plugin_secrets_grant_missing`, `plugin_vault_name_invalid`, `plugin_input_handler_missing`, `plugin_input_replay_refused`, `plugin_input_delivery_failed`, `plugin_input_delivery_uncertain`).

Never pipe an owner secret through an agent shell or `domios plugin` command when the target plugin declares a `plugin-input` slot; always use `domios secret request --target plugin-input:<plugin-id>:<slot>`.

`domios secret request` and `domios secret status` return only `request_id`, host-verified metadata, `agentUsable` (for delivered `vault:<NAME>` slots, stating whether agents on the target machine may read it), and typed status (`pending`, `delivered`, `refused`, `expired`, `uncertain`) — never the secret value. For remote Full-access machines, the local owner's daemon sends the value and the owner's agent-access choice once over the authenticated encrypted mesh channel (direct Noise for cloud peers, signed Ed25519 otherwise; never the cloud outbox), zeroizes host buffers after delivery, and locks against replay after delivery or uncertainty. A Bitwarden target accepts ordinary keys only when the owner allows agent access. An older target peer that does not recognize the agent-access field keeps the key protected. OAuth sessions are never copied across machines.

## Quick start

Local storage needs no login:

```bash
echo -n "$VALUE" | domios mem secret save --name openai-prod --folder work
domios mem secret get --name openai-prod
domios mem secret search "openai"
domios mem secret list --folder work --limit 20
domios mem secret delete --name openai-prod
```

`get` writes the raw value without a trailing newline. Use `--json` for `{item_id, name, value, notes}`. `search` and `list` return metadata only. Saving an existing name requires `--overwrite`; deleting prompts unless `--yes` is supplied.

## Well-known entries

| Name | Read by | Purpose |
|---|---|---|
| `telegram_bot_token` | Telegram bridge (app start, `bridge restart`, `POST /api/bridge/start`, config reload, reactions) | Reserved host-local Telegram bot token in `<data_dir>/.secrets` (`domios.bridge:telegram_bot_token`; fast/offline, user-only file permissions) |
| `pebble_webhook_secret` | `POST /api/plugins/pebble/webhook` | Bearer secret every inbound Pebble event must present |

Create the Pebble secret from stdin so it never reaches argv or shell history, then read it back once to configure the sender:

```bash
openssl rand -hex 32 | tr -d '\n' | domios mem secret save --name pebble_webhook_secret
domios mem secret get --name pebble_webhook_secret
```

The daemon reads the entry on every request, so a rotation (`save --overwrite`) applies immediately. A missing, empty, or locked entry makes the route answer `503`; the plugin is never called. Route contract: [API-INTEGRATIONS.md](API-INTEGRATIONS.md#inbound-webhooks-pebble).

## Bitwarden

Install `bw`, select Bitwarden in Settings → Secrets, set the server URL before login, then sign in with either a password or API key.

```bash
# macOS
brew install bitwarden-cli

# Linux / cross-platform
npm i -g @bitwarden/cli

# Windows
scoop install bitwarden-cli
```

If `bw` is missing, Settings shows an install action and the CLI exits with code `6`. Custom Vaultwarden servers are supported. Changing the server while logged in requires a new login.

```bash
domios mem secret status
domios mem secret unlock --email user@example.com  # password from stdin
domios mem secret sync
domios mem secret lock
domios mem secret logout
```

Avoid `--password`: command-line arguments may be visible to other processes. A no-input `unlock` asks the active backend to restore its own session; it succeeds only for a backend that declares auto-unlock and has already armed it.

- **Lock** drops the in-process session but keeps persisted credentials.
- **Logout** removes the session, any remembered master password, API credentials, and login email.
- Default organization and collection settings apply when `save` omits `--org` or `--collection`.

Local agents can use ordinary Bitwarden entries whenever the vault is unlocked. Settings → Secrets omits the per-key agent access switch for Bitwarden.

`get` uses an exact Bitwarden item name or item ID. If multiple items have the same name, use the item ID from `list`.

### Save latency and uncertain remote writes

Each Bitwarden `save` executes sequential `bw` CLI calls: an existence lookup (`bw list items --search`), optional folder lookup/creation (`bw list folders` / `bw create folder`), the remote write (`bw create item` or `bw edit item`), and a vault sync (`bw sync`). On Windows and remote/Tailnet vaults, cold-starting `bw` takes ~3–4 s per call, so a single `domios mem secret save` normally takes **~12–15 s** (and longer when creating a new folder or auto-unlocking from a locked state). Allow adequate command timeouts when scripting batch saves.

If a remote backend `save` fails after mutation may have started (timeout, unconfirmed I/O, or a transient backend failure), Domios does not blindly replay the write. Instead, it verifies via read-only readback (`get`, plus one `sync` + `get` retry if the local cache has not caught up). If readback confirms the requested name, value, and notes in the vault, `save` succeeds idempotently. Otherwise it fails with error kind `write_uncertain` (HTTP `503`, CLI exit code `6`) — check the entry with `domios mem secret get --name NAME` before retrying.

## The auto-unlock contract

One statement, binding on the CLI, the Settings UI, the `/api/secrets/status` fields, and every
secret-backend plugin.

**Auto-unlock is a capability the backend declares, and a credential the vault authorizes.**

1. **Declaration decides what is offered.** A backend advertises auto-unlock in its manifest:
   `"capabilities": { "secretBackend": { "autoUnlock": true } }`. The bare `"secretBackend": true`
   form declares a store that never restores its own session. Core never infers the capability from
   a backend id, and no surface offers auto-unlock to a backend that did not declare it.
2. **Declaration never authorizes.** A manifest cannot grant vault access. Every secret operation,
   including the unlock that arms auto-unlock, must pass the vault's own authentication on its own
   evidence. A backend that declares the capability and presents no valid credential is refused
   with its own error discriminant.
3. **The backend owns the credential.** Only the backend persists a master password, in its own
   host-provided bucket (`codeterm.plugin.<id>`, the same location `host.secretSet` writes).
   Domios writes no separate credential file. Startup removes the retired
   `~/.domios/secrets/bitwarden-master.env`; when it warns that the erase could not be proven,
   rotate that master password.
4. **Persisting requires explicit consent, carried on the wire.** `POST /api/secrets/unlock` takes
   `persist_for_auto_unlock` (default `false`), forwarded to the backend as the JS
   `persistForAutoUnlock` argument. It is always serialized as a bool, so a plugin never has to infer
   intent from an absent field. Only `save-master-password` and the Settings "Unlock and remember"
   form send `true`; ordinary password login and API-key login send `false`. Requesting it from a
   backend that declares no auto-unlock capability is refused with `bad_request`. A backend may keep
   a master password only when the bit is true, and logout must delete it.
5. **Every surface reports the same two facts.** `/api/secrets/status` returns
   `auto_unlock_capable` (the declaration) and `master_password_saved` (declared **and** armed).
   `master_password_saved` is false whenever the backend did not declare the capability, even if
   credential bytes exist somewhere, because a backend that cannot use them has saved nothing.
6. **No surface claims more than it did.** `domios mem secret save-master-password` refuses when
   the backend declares nothing, hands the password to the vault when it does, and reports auto-unlock
   as armed only after the status flag says so.

### What a secret-backend plugin must satisfy

- Declare `secretBackend: { autoUnlock: true }` in `plugin.json`, or accept that no surface will
  offer auto-unlock for it.
- Persist a master password only when `secretUnlock` receives `persistForAutoUnlock: true` — not on
  every successful unlock — and store it under `master_password` in the plugin's own bucket. Treat an
  absent or malformed value as `false`.
- Delete that credential in `secretLogout`.
- Keep the credential out of every emitted string: no status field, error message, or log line may
  contain a master password, a session token, or any value derived from one.

## Command reference

```text
status | sync | unlock | lock | logout
save --name NAME [--value VALUE] [--folder FOLDER] [--org ID]
     [--collection ID] [--notes TEXT] [--overwrite]
get --name NAME [--json]
search QUERY
list [--folder FOLDER] [--org ID] [--collection ID] [--limit N]
delete --name NAME [--yes]
```

Exit codes: `0` success, `2` invalid arguments, `3` locked, `4` logged out, `5` not found, `6` unavailable, `7` mesh rejected.

The full REST contract is in `domios docs API-STATE` (Secrets).

## Storage and security

The `local` backend stores values in a plaintext JSON file at `<data_dir>/.secrets` (`~/.domios/.secrets`), Unix mode `0600`, namespaced by service. Values are **not encrypted** and the OS keychain is never used. Treat the file like an `.env`. Names and ids (no values) are indexed at `<data_dir>/secrets/local-index.json`.

Item ids look like `local-0000002a`. They are never reused, so they stay unique across daemon restarts. Names are case-insensitive, and `get`/`delete` accept a name or an item id. `save --overwrite` keeps the existing notes when `--notes` is not given.

`domios mem secret delete` asks for confirmation on a terminal. Without a terminal on stdin it exits non-zero immediately and asks for `--yes`; it never waits for input.

Bitwarden owns vault encryption. Domios passes the master password and session through stdin or environment variables, never argv. A secret-backend plugin's persisted session and any remembered credential live in its own bucket, service `codeterm.plugin.<plugin-id>`, in the same plaintext local file.

A process running as the same OS user can read that file. The mock backend has no security guarantees.

<!-- revision: 26 -->

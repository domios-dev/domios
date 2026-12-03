# Setting up a Telegram bot from scratch

This bot bridge speaks as the Domios bot. To message a contact as the owner from their own Telegram account, use the telegram-client plugin (`domios plugin telegram-client chats <name>`, then `domios plugin telegram-client send <chat-id> <text>`).

When helping the owner wire up the Telegram bridge, walk them through these steps — never ask them to paste the bot token into chat or write it to a plaintext file:

1. **Create the bot in Telegram**:
   Tell the owner to open **@BotFather** in Telegram, send `/newbot`, pick a display name and username ending in `bot`, and copy the HTTP API token (`123456789:AA…`).

2. **Collect the token with a masked card** (saves to the reserved host-local slot in `<data_dir>/.secrets` under `domios.bridge:telegram_bot_token`, never to Bitwarden or a standalone token file):
   - **In chat (recommended):** send a standalone `<ds-connect id="telegram" />` card, or request the secret via a masked secure input card:
     ```bash
     domios secret request --target vault:telegram_bot_token --kind token --reason "Telegram bot bridge token"
     ```
     Wait until `domios secret status <REQUEST_ID>` reports `delivered`. Pass `--overwrite` when rotating an existing token.
   - **In Settings:** **Settings → General → Messengers** → paste the token into the masked Bot token field and click **Connect Telegram** (saves the token to the host-local slot and enables the bridge in one step).

3. **Find the owner's Telegram user ID and set `allowed users`**:
   Tell the owner to message **@userinfobot** (or **@raw_data_bot**) in Telegram to get their numeric user ID (for example `123456789`), then add it to `integrations.telegram_allowed_users` (an empty list blocks all inbound senders):
   ```bash
   domios config set integrations.telegram_allowed_users '["123456789"]'
   ```
   The allow-list accepts quoted strings (`["123456789"]`) or bare integers (`[123456789]`).

4. **Enable the bridge — receiving starts automatically**:
   ```bash
   domios config set integrations.telegram_enabled true
   ```
   Connecting via `<ds-connect id="telegram" />` or Settings, enabling `integrations.telegram_enabled`, submitting `vault:telegram_bot_token` while already enabled, starting the app, and running `domios bridge restart` all resolve `telegram_bot_token` directly from the host-local slot — both sending and receiving start automatically without restarting Domios or unlocking Bitwarden. If the token is missing, bridge start/restart reports:
   `No Telegram bot token. Add it with \`domios secret request --target vault:telegram_bot_token --kind token\`.`

   **Where the token lives and why:** `telegram_bot_token` is a reserved host-local credential stored in `<data_dir>/.secrets` (`~/.domios/.secrets`, entry `domios.bridge:telegram_bot_token`, the same file as `domios.instance:api_token`), regardless of which secret backend (Bitwarden or otherwise) is configured. Keeping it host-local makes bridge startup instant and offline — Telegram never waits for Bitwarden to be reachable or unlocked. The file is plaintext JSON protected only by OS user-only permissions (`0600` on Unix, owner-only ACL on Windows); any process running as the same OS user can read it. On first start after upgrade, if the host-local slot is empty, Domios migrates once in order: first importing and verifying a non-empty legacy `<data_dir>/secrets/telegram.token` (removing the legacy file only after readback succeeds), otherwise copying `telegram_bot_token` once from the configured secret backend.

5. **Have the owner send a test message** to their bot in Telegram. Confirm receipt in `~/.domios/logs/domios.log`:
   Look for `[bridge] inbound from <name>`. If you see `[telegram] rejected user <id>`, add that numeric ID to `integrations.telegram_allowed_users` (step 3).

## Common transient errors

- **409 Conflict** during restart (~1 second window): the previous `getUpdates` poller hasn't released. Normal.
- **Persistent 409**: a second Domios instance is polling the same bot (disconnect it there or use `domios bridge migrate`), OR a webhook URL is set on the bot (clear it via BotFather or Telegram Bot API `deleteWebhook`).

## Telegram HTML formatting

The bridge sends with `parse_mode=HTML`. Allowed tags (Telegram Bot API whitelist):
- `<b>`/`<strong>`, `<i>`/`<em>`, `<u>`/`<ins>`, `<s>`/`<strike>`/`<del>`
- `<code>`, `<pre>`, `<pre><code class="language-XXX">...</code></pre>` (syntax-highlighted on Premium clients)
- `<a href="...">` (also `tg://user?id=N`)
- `<tg-spoiler>`, `<span class="tg-spoiler">`
- `<blockquote>` (with optional `expandable` attribute)

**Markdown is NOT supported.**

### Pitfalls

Any OTHER `<word>` substring fails parsing — Telegram returns 400 and rejects the whole message. Common offenders:

- Placeholders like `<value>`, `<date>`, `<id>` — escape or rewrite as `[value]`.
- Generics like `Vec<T>`, `HashMap<K, V>` in code — escape inside `<code>`: `Vec&lt;T&gt;`.
- HTML examples that mention tag names — escape: "the `&lt;b&gt;` tag means bold".

Inside `<code>` and `<pre>` blocks, escape `<` `>` `&` as `&lt;` `&gt;` `&amp;` — code blocks are NOT a safe haven for raw angle brackets, since Telegram still parses HTML inside them.

The bridge has a sanitizer that auto-fixes most of this transparently: stray `<word>` substrings get escaped, unclosed tags auto-closed, unsafe attributes stripped. But write clean HTML — the sanitizer is a safety net, not a band-aid.

## Long replies & continuation

Send the first chunk normally, then use `--append` for follow-up text. The bridge edits the previous message in place (within 60s) by concatenating new text:

```bash
domios bridge send --to 123456789 --service telegram "Here's what I found:"
domios bridge send --to 123456789 --service telegram --append "1. Item one
2. Item two"
```

The user sees both parts merged into one Telegram message. **Send only the new text** to `--append`, not the full message — concatenation is server-side.

## Escaped newlines from the CLI

`domios bridge send` decodes each literal `\n` in its text argument into a
Telegram newline. This keeps quoted one-line shell commands readable:

```bash
domios bridge send --to 123456789 --service telegram "first line\nsecond line"
```

Use `--raw-text` only when the recipient must receive the literal characters
backslash and `n` instead of a line break. Tabs are unchanged; actual tabs pass
through as supplied by the shell.

## Media and delivery

```bash
domios bridge send --to USER_ID --type photo --file /path/to/image.jpg --caption "Check this"
domios bridge send --to USER_ID --type document --file /path/to/report.pdf --filename "Q1-report.pdf"
```

`--type` is `text` (default), `photo`, `document`, `voice`, `animation`, `video` or `sticker`. Positional text becomes the caption when `--caption` is absent; stickers take no caption. Any tab may `bridge send`, not only the General Agent. Long text is split into HTML-aware chunks on UTF-8 character boundaries, and a failed poller restarts after 5 seconds.

Domios has no screenshot CLI. If the user asks for a screen capture, ask them to paste an image or provide a file path.

## Per-tab topic threads

With topics enabled for the bot in BotFather, each tab talks to the owner in its own topic of the owner's private chat:

- The first notification or `bridge send` from a tab creates one topic named exactly after the tab title. Only while another live tab shares that title does it get a short `#xxxx` suffix from the tab id. Later sends reuse the binding, stored in `~/.domios/bridge/telegram-threads.json` (ids and topic names only).
- Every tab post starts with the sender header `title · role · workspace · machine`, where role is `orchestrator`, `worker`, `planner` or `general`. Tab posts go only to their topic, with no duplicate in General; `--choice` buttons ride the topic post.
- The main chat (no thread, or the general topic) stays the General Agent conversation, and the General Agent's own sends stay there with its header.
- A message in a bound topic reaches that tab with `thread=<id>` in its Telegram `<domios>` tag. A reply to a tab's message reaches that tab even without topics. Everything else reaches the General Agent; `origin=closed_thread|closed_tab|unbound_thread` says when it came from a retired or unknown thread.
- With topics off, sends fall back to the main chat with the header and the owner is told once to enable topics in BotFather. Creation is not retried per message; a bridge restart probes again.
- Closing a tab deletes its topic (history loss is intended) and removes the binding, so a later tab with the same title gets a fresh topic. If deletion fails, the topic gets a closing note and a `[closed]` name, and later messages there reach the General Agent.

Attach a tab to its topic (create or reuse) and print one sentence naming it:

```bash
domios bridge thread open [--tab ID] [--service telegram]
```

Without `--tab` it opens the caller's own topic. Only the General Agent may name another tab: the topic belongs to the target, carries its header, and routes replies to it. Any other caller naming a foreign tab is refused (socket `bridge.thread.open`, code `-32003`) before any Bot API call. The first open posts `you can talk to <tab> here` once, even when opens race; repeated opens create and post nothing. Every attach first checks the bound topic: one the owner closed is reopened, one the owner deleted is recreated with a fresh first message, and a send that hits a missing or closed topic marks the binding stale so the menu offers Attach again. A link is printed only for a supergroup forum (`t.me/c/<id>/<topic>`); Telegram documents no link that opens a topic in a bot's private chat, so there the sentence names the topic to pick from the chat's topic list. **Attach Telegram** and **Detach Telegram** under **Plugins** in the tab actions menu run the same host operations, so menu, CLI and General Agent opens share one binding and one first message; the sidebar tab menu and the tab header menu list them identically.

## Cross-machine bridge migration

To move the active poller to a paired peer without downtime:
```bash
domios bridge migrate --to PEER [--announce] [--no-rollback] [--force] [--claim-timeout-ms 10000]
```

Run on the **source** machine. `--mesh PEER` is rejected (exit 6) because each daemon resolves its own vault and secrets never cross the mesh.

<!-- revision: 20 -->

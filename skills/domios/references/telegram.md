# Telegram bridge

`domios docs TELEGRAM-SETUP` is the reference: setup, sending text and media, HTML formatting and per-tab topic threads. Inbound routing and the Settings toggle are in `domios docs INTEGRATIONS`; moving the poller between machines is in `domios docs MESH-BRIDGE`.

To set up the bridge with the owner:
1. Have them create a bot with **@BotFather** (`/newbot`).
2. Collect the token via a masked card (`domios secret request --target vault:telegram_bot_token --kind token` or `<ds-connect id="telegram" />`) — it saves to the host-local `<data_dir>/.secrets` slot (offline, user-only permissions, never Bitwarden); never ask them to paste it in chat or write a standalone token file.
3. Have them look up their numeric user ID (e.g. via **@userinfobot**) and set `integrations.telegram_allowed_users`.
4. Enable `integrations.telegram_enabled` (or connect from the card / Settings) — both sending and receiving start automatically from the host-local slot without unlocking Bitwarden.

<!-- revision: 4 -->

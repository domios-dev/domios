# Provider switch

Use `domios agent switch-provider TARGET --tab TAB [--profile ID] [--model MODEL] [--reasoning-effort EFFORT] [--session ID]` to continue on another installed provider. On return, Domios selects the latest eligible session previously owned by this tab and sends a bounded handoff of the intervening conversation. `--session` selects an older eligible session shown in this tab's history. A harness with no prior matching session starts normally. The target session must match the tab, provider, account, profile and working folder; an unavailable or unverified return fails rather than opening a replacement session. Targets declaring launch profiles require `--profile ID` and validate that profile's installation before retiring the source tab.

The tab id, title, description, role, Team, parent, lane/cwd, pad and task attempt remain. The old provider process is retired, and the result names its transcript archive. Full history is not transferred. A busy tab refuses; wait for idle or explicitly pass `--force` to stop its current turn first. Unsupported lifecycle capabilities and unavailable installation or authentication refuse honestly.

Inspect this tab's recorded visits with `domios tab inspect --tab TAB --json`. The Session row in Switch harness shows the currently eligible choices; the list is a snapshot and the switch checks ownership again. On success the dialog closes and returns to the conversation.

Self-switch is supported from the tab’s current caller identity, including the protected General (`--tab main`). The daemon owns completion after retiring that process. The General keeps its aliases, role and bridge/Telegram routing; a successful switch also saves its provider/model/effort defaults for restart, restore and fresh General launches. Ordinary tabs never change those defaults.

REST: `POST /api/tabs/{id}/agent/switch-provider` with `{provider, launch_profile?, model?, reasoning_effort?, resume_session_id?, force?}`. The daemon returns HTTP 202 with `operation_id`, `tab_id`, `provider` and `phase: pending` before retiring any caller. Use `domios agent switch-provider-status OPERATION --tab TAB` or `GET /api/tabs/{id}/agent/switch-provider/{operation}` to read `pending`, `running`, `completed` or `failed` plus `error`. A completed `outcome` includes `session_id`, `previous_provider`, `previous_session_id`, `previous_history_path`, `binding_restored: true` and `handoff_delivered: true`. UI clients can pass `?wait=true` to wait for the completion signal (bounded at 180 seconds); a still-pending result is not a failure or permission to retry. A delivery uncertainty never replays the handoff automatically.

Clients that display a latest-session snapshot can include `expect_latest: true` with `resume_session_id`; the switch refuses if that session is no longer the latest eligible one.
Clients can also pass `expected_source: {provider, session_id, nonce}` from the displayed tab binding; a changed source refuses before retirement.

`GET /api/tabs/{id}/agent/switch-provider/sessions?provider=ID` lists eligible recorded sessions in newest-first order. Pass `profile=ID` for a provider requiring a launch profile. This is a read-only snapshot; the switch revalidates the selection.

The optional `stage` records host-owned progress: `preflight`, `source_retirement`, `target_launch`, `target_binding`, `target_ready`, then `handoff`. A status-wait deadline leaves the operation running. A launch observer deadline records uncertainty and preserves a surviving target; late exact binding may update that same operation to target ready, but an unsent handoff remains failed and is never replayed. Inspect the exact operation and its retained source transcript before choosing recovery.

A message sent to the tab while it switches is held, then delivered once and in order after the new provider accepts the handoff. If the switch is refused before the old provider retires, that provider receives it. If it fails later, the message ends as not sent and can be retried; it never opens a conversation that lacks the handoff. Messages already queued before the switch end as not sent.

Read a returned handoff archive with `GET /api/tabs/{id}/agent/provider-history?file=PATH`. It accepts only an inbox archive within that tab's own pad and returns transcript message rows. In the app, earlier turns stay visible in the tab's chat.

<!-- revision: 7 -->

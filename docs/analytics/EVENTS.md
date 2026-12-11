# Product analytics event plan

This is the event inventory for Domios desktop, codeterm-firebase and codeterm-web. Desktop crate paths below are relative to `src-tauri/crates/`; frontend paths start with `src/`. Backend and marketing paths are relative to their respective repositories.

Desktop product analytics is ON by default only when local settings are absent. The local opt-out toggle is at the top of Settings > General and persists OFF across restarts. It gates only desktop-originated events; backend funnel events default ON independently. There is no consent dialog, banner or toast; when the local setting is ON, the first-run screen has only the muted line "Product analytics is on. Turn off in Settings.", linking Settings to General. Event properties are closed enums, bounded numeric versions and counts. No prompts, message bodies, terminal output, paths, file names, email addresses, friendship IDs or arbitrary text may enter event properties. Identity IDs are separate envelope fields. Website `path` is a finite public-route enum, not an arbitrary URL; queries and fragments are discarded. Referrers and campaign parameters are classified into closed categories, never forwarded verbatim.

## Consent and identity

Desktop `service/analytics.rs::set_product_analytics_consent` changes only the local worker. OFF stops desktop delivery and clears queued events and analytics identifiers; it remains OFF after restart. The desktop never calls `analyticsConsent` or `analyticsSignIn`, queues a server withdrawal, or waits for account/server approval. Server-side payment, trial and churn events follow the backend's independent default-ON and OFF/erasure rules.

- Desktop envelope `user_id` is the exact Firebase UID while signed in; sign-out removes it from subsequent events. On daemon restart, `service/analytics.rs::analytics_worker` pre-seeds `user_id` from a valid `StartupAccount` before enqueuing `app_started`, `app_opened`, and `active_day` so returning signed-in users never emit anonymous startup events before `account.refresh()` finishes. Queued events retain the identity that owned them. `device_id` is the installation-scoped analytics UUID v4, created by default and rotated after opt-out. It is distinct from the account enrollment installation ID. Identity is attached locally to desktop events sent to Amplitude; no desktop identity-linking callable runs.
- Every desktop Amplitude event sends `ip: "$remote"` for upload-IP lookup of country, region and city, `platform: "app"`, `os_name`, OS-reported `os_version` and installed numeric `app_version` when available, and `language` (OS language code, or `und` when unavailable). `device_manufacturer` and `device_model` use Windows BIOS registry values, Linux DMI values, or macOS `hw.model` with the Apple manufacturer; unavailable values are omitted. `carrier` is `none`. Versions/context describe the delivering application. These are standard envelope fields, not catalog properties, and remain behind the local opt-out gate. Windows and macOS use the current user locale; Linux uses LC_ALL, LC_MESSAGES or LANG, falling back to `und`.
- Web `domios_did` is a random UUID v4 in a Secure, SameSite=Lax, first-party cookie on `.domios.dev`. It is created under the website default-ON gate unless the visitor opts out or sends a browser privacy signal. It is the web event's envelope `device_id`, including download events; it is not duplicated as a property.
- `hosting/signin/analytics.ts::createSignInAnalytics`, called by `hosting/signin/adapters/firebase.ts` after browser authentication, reads that allowed cookie (missing consent means ON; explicit OFF, malformed/duplicate cookies and browser privacy signals refuse the join) and calls `analyticsSignIn` once per hosted sign-in client. `$identify` links web device ID to the authenticated Firebase UID. Desktop events carry the same UID directly when signed in. No email or other PII is sent as analytics properties.
- Different browsers/profiles, cleared/expired cookies, denied consent, blocked ingestion, or different Firebase accounts break the web join. An installer carries no attribution token. A download does not prove installation. `app_first_run` is the first consented startup, not an installer-completion event. Declined/pre-consent visits and feature actions are intentionally absent.
- Local OFF needs no network or account session and has no server retry. The first-run line reads local status, hides for OFF or unknown, and updates when General changes the setting. Unmounted hook instances cannot publish stale IPC results.

## Desktop events

Every row has source **desktop**.

| Event | Trigger point (file · function) | Trigger | Properties | Funnel step |
|---|---|---|---|---|
| `app_first_run` | `codeterm-analytics/src/engine.rs · Engine::enqueue_on_day` | New install's first consented startup; only once after successful delivery; preserves original first-run timestamp when opting in later. `install` is `new` for a new install that opts in before its next restart, otherwise `late_opt_in`. Upgrades (settings from an earlier version) never emit it and are marked recorded locally; updates are `update_installed` | `version`: Version, `platform`: Platform, `install`: Option&lt;InstallKind&gt; | Activation |
| `app_opened` | `codeterm-analytics/src/engine.rs · Engine::enqueue_on_day` | Derived from app_started | None | Retention |
| `plan_viewed` | `src/components/billing/usePlanViewed.ts · usePlanViewed` | Subscription plan cards requested or observed | None | Purchase intent |
| `app_started` | `codeterm-service-core/src/service/analytics.rs · analytics_worker / app_started` | Daemon startup replayed when consent becomes on | `version`: Version, `platform`: Platform, `mesh_machines`: u32, `workspaces`: u32 | Activation |
| `mesh_peer_paired` | `codeterm-service-core/src/service/analytics.rs · mesh_observer` | Pairing accepted | `mesh_machines`: u32 | Adoption |
| `workspace_created` | `codeterm-service-core/src/service/workspace.rs · create_workspace` | Workspace creation committed | `workspaces`: u32 | Adoption |
| `signed_in` | `codeterm-neighbors-service/src/service/account.rs · AnalyticsIdentity::changed` | Local account identity accepted | `auth_provider`: AuthProvider | Sign-in |
| `checkout_started` | `codeterm-billing/src/cache.rs · checkout_browser_opened → service/analytics.rs · billing_observer` | Checkout browser launch succeeded | `plan`: PlanKey | Checkout |
| `subscription_changed` | `codeterm-billing/src/cache.rs · finish_refresh → service/analytics.rs · subscription_event` | Verified subscription projection changes | `plan`: PlanKey, `status`: SubscriptionStatus | Conversion/retention |
| `analytics_opted_in` | `codeterm-analytics/src/worker.rs · run / Command::Consent` | Off → on consent change | None | Consent |
| `agent_spawned` | `codeterm-service-core/src/service/analytics.rs · record_product_agent_spawned_with` (General first run, General new session, atomic tab spawn, Team/orchestrator spawn, and local-attributed remote spawns via mesh relay / worker dispatch) | User-visible agent start accepted once per start; daemon restore and watchdog restart excluded; remote target suppresses duplicate local emission. The General first run goes through `record_product_first_general_agent`: before consent it is kept as a local provider+time marker and delivered after `app_first_run` once consent is on | `provider_id`: ProviderId, `role`: Role | Adoption |
| `update_installed` | `codeterm-service-core/src/service/analytics/update_confirm.rs · confirm` | Confirmed updater receipt | `kind`: UpdateKind | Retention |
| `plan_created` | `codeterm-service-core/src/service/analytics.rs · analytics_worker plan observer` | Plan store creates a plan | None | Adoption |
| `active_day` | `codeterm-analytics/src/worker.rs · record_activity_on_day` | First product activity of a local day | `mesh_machines`: u32, `workspaces`: u32 | Retention |
| `feature_used` | `codeterm-service-core/src/service/analytics.rs · record_product_feature; src/lib/productAnalytics.ts · emitFeatureUsed` | Bounded long-tail feature action (table below) | `feature`: Feature | Adoption |
| `limit_reached_shown` | `src/components/billing/freeLimitGate.ts · setPrompt` | New resource limit prompt published | `resource`: Resource | Limit |
| `upgrade_clicked` | `src/components/billing/freeLimitGate.ts · upgradePlan` | Upgrade action begins, before checkout request | `source`: UpgradeSource | Upgrade |
| `checkout_opened` | `codeterm-service-core/src/service/analytics.rs · billing_observer` | Successful checkout browser launch | `outcome`: CheckoutOutcome | Checkout |
| `checkout_returned` | `codeterm-billing/src/cache.rs · begin_refresh → service/analytics.rs · billing_observer` | First focus/explicit return refresh after a checkout launch; portal excluded | `outcome`: CheckoutOutcome | Return |
| `friend_added` | `src/components/Neighbors/neighborClient.ts · apply` | Incoming friendship acceptance succeeds | `count`: u32 | Adoption |
| `neighbor_message_sent` | `src/components/Neighbors/neighborRuntimeClient.ts · neighborRuntimeClient.send; neighborFilesClient.ts · send` | Confirmed relay submission; excludes refused/unconfirmed submission | `count`: u32 | Adoption |
| `file_shared` | `src/components/Neighbors/neighborFilesClient.ts · send` | Confirmed file-message submission | `count`: u32 | Adoption |
| `read_receipt_shown` | `src/components/Neighbors/useReadReceiptAnalytics.ts · useReadReceiptAnalytics` | Read indicator intersects visible viewport in a visible document, once per mounted indicator | `count`: u32 | Adoption |
| `chat_message_submitted` | `codeterm-service-core/src/service/chat_send_transaction/service_context.rs` · admitted human send, durable user-send admission, or question answer | Submission accepted locally; includes held sends, does not claim delivery | None | Activation/engagement |
| `memory_searched` | `codeterm-api/src/mem_routes/search.rs` · mem_search | Search completed successfully, including zero hits | None | Adoption |
| `canvas_opened` | `src/components/Canvas/CanvasView.tsx` · CanvasView / useProductViewEvent | View mounted once; StrictMode replay does not duplicate | None | Adoption |
| `onboarding_completed` | `src/components/AgentPicker/useFirstRunStart.ts` · settle | Selected first-run General reaches agent_ready | None | Activation |
| `settings_viewed` | `src/hooks/useSettingsNavigation.ts · useSettingsNavigation` | Settings route section changes | `section`: SettingsSection | Adoption |
| `agent_provider_changed` | `codeterm-agent-lifecycle/src/service/agent_restart/provider_switch/operations.rs` · complete → core analytics/lifecycle | First terminal operation result for the current target session; duplicate terminal publication, stale session, refusal and failure excluded | `provider_id`: ProviderId, `outcome`: applied/pending | Agent configuration |
| `agent_model_changed` | `codeterm-agent-lifecycle/src/service/agent_restart/model_switch.rs` · agent_switch_model_with_fallback; staging.rs · settle_staged_model_switch → core analytics/lifecycle | Successful PTY execution result; staged AfterTurn acknowledgement excluded. Existing staged claim enforces once-only completion. Current session/nonce or successful own restart PTY required; restored-source account, failure and unchanged model excluded | `mode`: live/restart/next_turn, `outcome`: observed/pending | Agent configuration |
| `agent_tab_selected` | `src/store/multiplexer/index.tsx` · setActiveTab | Explicit human agent-tab selection acknowledged by the selection command; shell tabs, no-op selection, restore and programmatic focus excluded | None | Engagement |
| `mesh_request_completed` | `codeterm-api/src/mesh_routes/rpc.rs` · handle_mesh_rpc | One completed owner-dispatched RPC; cached duplicate results emit nothing; invalid authority/request admission excluded | `operation`: MeshOperation, `outcome`: RequestOutcome | Mesh use |
| `canvas_element_saved` | `codeterm-plan/src/service_plan/canvas_elements.rs` · commit_element_change, with row receipt from element_rows; `codeterm-service-core/src/service/local_preview.rs` · write_canvas → analytics/actions::canvas_file_events | Committed plan elements or post-rename file-backed canvas create/content update/delete; layout/frame-only writes, no-op content, conflicts and failed saves excluded | `operation`: CanvasOperation, `kind`: CanvasKind | Canvas use |
| `ds_block_interacted` | `packages/chat-ui/src/blocks/ChatBlockHost.tsx` · observeBlockInteraction, forwarded by AppChatBlockServices | Explicit supported block open or accepted submit; no render/mount, declined choice, disabled action or failed submit | `kind`: DsBlockKind, `action`: DsBlockAction | Block use |
| `blueprint_run_completed` | `codeterm-storage/src/repositories/sentinel/pipeline.rs` · CloseRun receipt → codeterm-sentinel pipeline_journal observer | First committed terminal pipeline close after a step claim on the current definition; done/failed/skipped map to success/failure/cancelled. Held, unstarted, superseded and duplicate terminal closes excluded | `outcome`: BlueprintOutcome | Automation use |
| `plugin_enabled_changed` | `codeterm-config/src/lib.rs` · commit_config → per-config product_observer | Successfully persisted explicit plugin enabled boolean differs from its prior configured value; no-op and failed saves excluded | `enabled`: bool | Plugin use |
| `update_checked` | `codeterm-api/src/updater_routes.rs` · check_update, availability / checked_event | Explicit app check succeeds (0/1 app offers), or forced aggregate check succeeds with no source errors (compatible update_available/ready_to_apply user offers). Background/cache reads and failed/partial checks excluded | `offers`: u32 | Updates |
| `cloud_paywall_shown` | `src/components/billing/CloudTopUpDialog.tsx` · mount/mode effect | Cloud top-up / paywall dialog displayed once per open/mode | `mode`: CloudPaywallMode (`free`/`wake`/`topup`) | Cloud monetization |
| `cloud_hours_purchased` | `src/components/MeshPanel/MeshPanel.tsx` & `src/components/Settings/AccountTab.tsx` · pendingCheckout balance-increase confirmation | Cloud hour balance rises after a pack/custom checkout launched from this client; pack id and dollar bucket only | `pack_id`: CloudPackId, `amount_bucket`: CloudAmountBucket | Cloud monetization |
| `cloud_machine_created` | `codeterm-service-core/src/service/cloud_machines/controller.rs` · create | Cloud machine provisioning and enrollment committed | None | Cloud adoption |
| `cloud_machine_woken` | `codeterm-service-core/src/service/cloud_machines/controller.rs` · wake & `controller_storage.rs` · recreate_from_archive | Sleeping or archived cloud machine woken to awake; already-awake no-ops excluded | None | Cloud engagement |
| `cloud_machine_slept` | `codeterm-service-core/src/service/cloud_machines/controller.rs` & `controller_idle.rs` | Cloud machine transitions to asleep or out_of_credits with explicit sleep reason; already-asleep no-ops excluded | `reason`: CloudSleepReason (`idle`/`exhausted`/`manual`) | Cloud lifecycle |
| `promo_redeemed` | `codeterm-api/src/cloud_routes.rs` · redeem_promo | Cloud promo code redeemed with `already_redeemed == false`; promo code text never sent | None | Cloud activation |

`checkout_returned.outcome=returned` proves the application regained focus following a checkout launch. It does not claim payment success. Only the backend verified-payment event is authoritative for conversion. `subscription_changed` exists in both sources: filter by envelope/available properties when inspecting it; never add desktop and backend counts as unique purchases. `friend_added` measures acceptance on this device; the requesting person's later remote acceptance is not a second local button event. File counts are selected attachment counts following relay acceptance, not proof that the recipient saved them.

### Feature actions

These are values of `feature_used.feature`, not separate event names. Each meaningful action emits one event; repeated actions are retained, including across restarts. Only `active_day` is deduplicated by local calendar day. The dispatch brief's older standalone long-tail event list does not match the current catalog.

| Feature | Trigger point | Source | Funnel step |
|---|---|---|---|
| `dreaming_run` | `codeterm-api/src/mem_routes/dream.rs` · mem_dream | desktop | Adoption |
| `cron_created` | `codeterm-service-core/src/service/cron.rs` · cron_create | desktop | Adoption |
| `blueprint_created` | `codeterm-sentinel-host/src/blueprint_apply.rs` · apply_document | desktop | Adoption |
| `theme_changed` | `codeterm-api/src/config_routes.rs` · patch_config_api | desktop | Adoption |
| `telegram_bridge_used` | `codeterm-service-core/src/bridge_host.rs` · ServiceBridgeTabPort::telegram_used | desktop | Adoption |
| `voice_input_used` | `codeterm-service-core/src/service/local_recording/admission.rs` · local_recording_commit | desktop | Adoption |
| `plugin_installed` | `codeterm-commands/src/commands/plugins/action.rs` · run_action | desktop | Adoption |
| `team_created` | `codeterm-orchestration/src/orchestration_pair.rs`, `orchestrator_onboard.rs` · orchestration_pair / deliver_orchestrator_onboarding | desktop | Adoption |
| `memory_saved` | `codeterm-api/src/mem_routes/items/mod.rs` · mem_save | desktop | Adoption |
| `web_ui_opened` | `src/App.tsx` · web-client initialization effect | desktop service via web client | Adoption |

Desktop enum definitions and count bounds are authoritative in `src-tauri/crates/codeterm-analytics/catalog.schema.json`. Generated Rust, TypeScript and the in-app privacy catalog come from `node scripts/check-analytics-catalog.mjs --write`. The plan enum currently maps paid desktop plans to `pro`; Sponsor segmentation is unavailable in this catalog.

## Lifecycle completion integration

Provider switching records the existing operation's first terminal success, with its catalog provider
and applied/pending result. Model switching records the completed execution result, including a
committed next-turn request or successful restart whose model confirmation remains pending.
A staged AfterTurn response is admission, so it emits nothing; the claimed execution emits once.
Later confirmation does not repeat that action. No raw model identifier enters either payload.
The Accounts lane is integrated. Runtime/OpenCode-specific control completion remains deferred
until its owner supplies the integration pin. The catalog reserves no separate account-switch event.

## Backend events

Every row below has source **backend**. Production business emitters currently use empty event properties unless stated. The contract permits additional reviewed dimensions, but an allowlist is not evidence of an emitter. All delivery is fenced by current server consent and erasure state; business transactions stage analytics atomically via `analytics/atomic.ts::prepareProductEvent`.

| Event | Trigger point (functions/src unless prefixed shared/) | Emitted properties | Funnel step/status |
|---|---|---|---|
| `$identify` | `analytics/product.ts` · signInAnalytics, exposed by `analytics/firebase.ts::analyticsSignIn` | None; UID and device UUID in envelope | Identity join |
| `sign_in_completed` | `analytics/product.ts` · signInAnalytics | None | Hosted/desktop identity bridge |
| `account_created` | `analytics/account-created-trigger.ts` · accountCreated → account-created/creation; Firebase Auth first-create trigger with durable UID receipt | `auth_provider`: firebase | Account creation; fenced delivery, separate backend rollout |
| `neighbor_invite_created` | `analytics/account-created-trigger.ts` · neighborInviteCreated → neighbor-invite-created/creation; committed friendInvites creation from registry transaction | None | Invitation creation; duplicate server events reuse receipt; sent, mail results and document updates excluded |
| `checkout_created` | `billing/index.ts` · callable checkout participant using prepareProductEvent | None | Checkout created by backend |
| `subscription_started` | `billing/adapters/firestore.ts` · FirestoreBillingStore.apply | None | Initial subscription projection |
| `subscription_changed` | `billing/adapters/firestore.ts` · FirestoreBillingStore.apply | None | Subscription projection changes |
| `subscription_canceled` | `billing/adapters/firestore.ts` · FirestoreBillingStore.apply | None | Cancellation |
| `first_verified_payment` | `billing/trial-admission.ts` · prepareTrialPublication; `billing/adapters/firestore.ts` · createFirestoreTrialJournal / createFirestoreTrialWebhookHandler | None | Authoritative first positive verified payment |
| `trial_started` | Same committed trial publication path | None | Authoritative trial start |
| `first_charge_failed` | Same committed trial publication path | None | First charge failure |
| `renewal` | Same committed trial publication path | None | Verified paid renewal |
| `churn` | Same committed trial publication path | None | Committed churn transition |
| `gift_redeemed` | `gift-keys/store.ts` · createGiftKeyStore stage callback | `plan`: paid-plan enum | Gift conversion |
| `referral_signup` | `referral-trial/service.ts` · createReferralTrialService / decide | None | Referral trial admission |
| `referral_rewarded` | `referral-trial/reward.ts` · createReferralRewardApplier | None | Referral reward |
| `limit_reached_shown` | `shared/analytics-contract.ts::ANALYTICS_KINDS`, `analytics/events.ts::PROPERTY_KEYS` | Contract: plan, app_version, platform, resource | Reserved backend contract; desktop emitter above |
| `upgrade_clicked` | Same contract/allowlist | Contract: plan, app_version, platform, source | Reserved backend contract; desktop emitter above |
| `checkout_opened` | Same contract/allowlist | Contract: common dimensions | Reserved backend contract; desktop emitter above |
| `checkout_returned` | Same contract/allowlist | Contract: common dimensions, outcome (completed/cancelled/unknown) | Reserved backend contract; desktop returned outcome differs |
| `referral_link_shared` | Same contract/allowlist | Contract: plan, app_version, platform, referral_id | Reserved; no production emitter found |
| `referral_reward_revoked` | Same contract/allowlist | Contract: plan, app_version, platform, referral_id | Reserved; no production emitter found |
| `payment_received` | `billing/index.ts` · stripeWebhook / paddleWebhook; `billing/cloud-credits/stripe-packs.ts` · dispatchStripePackWebhook; `billing/adapters/firestore.ts` · createFirestoreTrialWebhookHandler | None; Amplitude revenue envelope (`price` > 0, `quantity`, `revenueType` in `subscription_new`/`subscription_renewal`/`cloud_hours_pack`/`cloud_hours_custom`, `currency`, `productId`) with `insert_id` = provider event id | Confirmed provider revenue (Stripe subscriptions/packs/custom amounts, Paddle subscriptions) |
| `payment_refunded` | Same verified Stripe/Paddle webhook paths (full/partial refunds and finalized chargebacks) | None; Amplitude revenue envelope (`price` < 0, `quantity`, `revenueType: "refund"`, `currency`, `productId`) with `insert_id` = provider event id | Confirmed provider refunds and chargebacks |

`account_created` and `neighbor_invite_created` are backend-only emitters. Creation receipts and existing bounded retry intents commit atomically after the server creation event; OFF and erasure fence delivery. Their triggers have no request IP/device context, so none is fabricated. They require separately reviewed backend rollout; a desktop sign-in never creates either event.

Backend common dimensions: plan, catalogued price_id/discount_id, bounded trial_length_days, via_trial boolean, catalogued app_version/platform. Provider-transition contracts additionally allow catalogued country. `analytics/events.ts::properties` rejects arbitrary values and unknown keys. `PRODUCT_CATALOGUE` currently has empty optional dimension lists, so do not assume live segmentation by those dimensions. Business provider IDs and journal evidence are not sent as arbitrary properties.

`analytics/sender.ts::sendProductEvents` delivers through the consent/erasure gate; retryAnalytics handles bounded retries. `analytics/vendor.ts::createVendor` validates our envelope before Node SDK enrichment. Sign-in identity/sign-in-completed, checkout-created, gift-redeemed and referral-signup events attach known request context: real IP, User-Agent and its parsed OS/device fields, Accept-Language, and numeric client app version when supplied by a version header or Domios User-Agent. The ingress-appended forwarded IP takes precedence over the request IP. Failed sends retain the context in the bounded retry record. Webhooks, scheduled jobs and committed provider transitions omit unknown context; the Node SDK preserves absent IP rather than substituting the server IP. The backend envelope always sets `platform: "Web"`, including events without request context; it never sends `$remote` or a placeholder IP. No keys or live Amplitude queries are required for local verification.

## Marketing website events

Every row has source **web**, from codeterm-web. `analytics/controller.ts::createAnalytics` loads the configured browser SDK under the default-ON gate; explicit opt-out and browser privacy signals stop it. Our event properties are validated before SDK tracking; the transport passes the complete SDK payload through unchanged, including device, OS, browser, language, platform, IP/location, library and session context. IP-address, language and platform tracking are enabled. Amplitude derives country, region and city from the upload IP. Autocapture, SDK identity persistence and remote config remain disabled, with no referrer header or cookies sent to ingestion. Withdrawal aborts requests, opts out and removes the visitor cookie. There is one website event stream. The application passes events directly to the SDK, which owns batching and retries; no application queue or separate aggregate endpoint remains. The footer opt-out persists across reloads.

| Event | Trigger point | Properties | Funnel step |
|---|---|---|---|
| `page_viewed` | `src/analytics/controller.ts` · page, via ConsentBanner; browser.ts supplies attribution | path: /, /checkout variants, /billing/return variants; referrer/utm_source/utm_medium/utm_campaign closed enums below | Visit |
| `video_started` | `src/analytics/useFilmAnalytics.ts` · film subscription reports playing | None | Engagement |
| `video_progress` | Same hook · numeric Seek control value changes, or ended state | quartile: 25/50/75/100; seconds_watched: 0/15/30/60/120/300 lower-bound buckets | Engagement |
| `download_clicked` | `src/download/useDownload.ts` · createDownloadFlow change callback after download lookup resolves | platform: mac/windows/linux; arch: arm64/x64; validated numeric release version or null; device_id in envelope | Download initiated |
| `pricing_viewed` | `src/checkout/CheckoutPage.tsx` · Compare intersection; optional landing #pricing intersection in useLandingAnalytics | None | Pricing viewed (landing currently has no pricing section) |
| `cta_clicked` | `src/analytics/useLandingAnalytics.ts` · delegated anchor click | cta: download/github/explore/pricing/discord/telegram | Intent |
| `scroll_depth` | Same hook · passive scroll handler | depth: 25/50/75/100 | Engagement |
| `checkout_viewed` | `src/analytics/controller.ts` · page for checkout routes | None | Checkout page |
| `checkout_completed` | `src/checkout/CheckoutPage.tsx` · checkout callback | plan: pro | Client-reported checkout completion; not verified payment |

Web attribution enums: referrer = direct/domios.dev/google.com/github.com/youtube.com/other; utm_source = direct/google/github/youtube/discord/telegram/other; utm_medium = none/organic/social/email/cpc/referral/other; utm_campaign = none/launch/other. Unrecognized values become other; no arbitrary domains or campaign text escape. Video progress uses the film's accessible numeric Seek control because its current subscription omits numeric time; the hook stops observing the whole film once that control appears. Only positive playing deltas below two seconds accumulate watched time; seeks do not inflate watched seconds. The vendored film renders its Seek control inside an open shadow root while playing, including responsive layouts; completion is read from the subscription when controls unmount. A future numeric FilmState contract would remove this adapter dependency.

## Funnels for the owner to configure

1. Web acquisition: page_viewed (path=/) → download_clicked. Break down by platform, arch and bounded attribution categories. Inspect video_progress and scroll_depth as engagement segments.
2. Joined acquisition, for consented users with a shared hosted-auth browser: page_viewed → download_clicked → app_first_run → signed_in → feature_used or a key Neighbor event → limit_reached_shown → upgrade_clicked → checkout_started or checkout_opened → checkout_returned → first_verified_payment or trial_started. A person who opts in after signing in may lack an earlier signed_in event. Use sign_in_completed as the identity-bridge alternative, and allow optional steps rather than treating missing pre-consent events as drop-offs.
3. Payment retention: first_verified_payment → renewal; analyze churn separately. Client checkout_completed and desktop checkout_returned are intent/return evidence, never payment or trial authority.

Use Amplitude's identity merge on the UID, not device equality across browsers/installations. Use ordered steps with a conversion window appropriate to download/install delays, and compare unique users rather than raw event sums. The two checkout-launch events describe one action; configure an OR step rather than counting them as two required actions.

## Local proof and live readback

Local checks cover catalog regeneration, typed property rejection, worker consent/UID/device payloads, injected callable ordering, causal backend consent and erasure, queued identity envelopes, synthetic localhost callable persistence and web SDK transport stripping. Rust tests run only through the canonical owner's authorized gate. Test fixtures use synthetic identities and transport credentials; no Amplitude key lookup or live ingestion query is part of verification.

After reviewed deployments, the owner should use the Amplitude UI to confirm a consenting test user's page_viewed/download_clicked under the browser device ID, `$identify` linking that ID to the Firebase UID, a signed-in desktop event carrying its own stable device ID and that same UID, and verified backend payment/trial events on that user. Confirm no events after explicit opt-out or when browser privacy signals apply, and inspect event properties for only the documented enums/counts. Check US project/environment alignment, anonymous history merge, one checkout-return per launch, and no duplicate verified payments on webhook replay. Repeat once with declined consent and once with a cleared browser cookie to confirm the intended privacy and attribution limits.

The owner must also check the Amplitude project's IP/location ingestion settings: a project-level setting can discard IP and location despite the envelope. Application code cannot inspect that setting. Confirm country and platform on consented desktop/web events after reviewed rollout.

<!-- revision: 7 -->

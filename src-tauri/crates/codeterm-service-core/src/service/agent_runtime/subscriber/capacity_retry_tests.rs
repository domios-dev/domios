use super::*;
use crate::delayed_send::DelayedSendQueue;
use codeterm_types::agent::chat_types::ChatMsg;
use serde_json::json;

fn registered_scene() -> (fixtures::Scene, engine::test_support::RegisteredSession) {
    let scene = fixtures::scene();
    let context = scene.session.context.lock().clone();
    {
        let mut mux = scene.fixture.service.mux.write();
        let tab = mux.get_tab_mut(&context.tab_id).unwrap();
        tab.backing = crate::multiplexer::types::TabBacking::ChatBackend {
            plugin_id: scene.session.provider.clone(),
            session_id: context.thread_id.clone().unwrap(),
        };
        tab.reported_session_binding_nonce = Some(context.binding_nonce);
    }
    let registered = engine::test_support::register_session(scene.session.clone());
    (scene, registered)
}

fn capacity_error(turn: &str, metadata: serde_json::Value) -> AgentRuntimeEvent {
    AgentRuntimeEvent::ChatItem {
        thread_id: "thread".into(),
        item: ChatMsg {
            id: format!("{turn}:error"),
            kind: "system".into(),
            content: "opaque diagnostic".into(),
            tool_flow_id: Some(turn.into()),
            system_subtype: Some("api_error".into()),
            tool_input: Some(metadata),
            ..Default::default()
        },
    }
}

fn finished(turn: &str, detail: Option<RuntimeTurnDetail>) -> AgentRuntimeEvent {
    AgentRuntimeEvent::TurnState {
        thread_id: "thread".into(),
        turn_id: Some(turn.into()),
        state: RuntimeTurnState::Idle,
        detail,
        status_line: None,
        started_at: None,
        completed_at: None,
        parent_thread_id: None,
    }
}

async fn fail(scene: &fixtures::Scene, turn: &str, metadata: serde_json::Value, at: u64) {
    let epoch = scene.session.context.lock().epoch;
    publish_events(
        &scene.fixture.service,
        &scene.session,
        epoch,
        vec![
            capacity_error(turn, metadata),
            finished(turn, Some(RuntimeTurnDetail::Failed)),
        ],
        at,
    )
    .await
    .unwrap();
}

fn transient() -> serde_json::Value {
    json!({"retryableKind":"transient","retryable":false})
}

#[tokio::test]
async fn capacity_retry_schedules_one_ordinary_continue_at_ten_seconds() {
    let scene = fixtures::scene();
    fail(&scene, "turn", transient(), 123).await;
    let epoch = scene.session.context.lock().epoch;
    publish_events(
        &scene.fixture.service,
        &scene.session,
        epoch,
        vec![
            capacity_error("turn", transient()),
            finished("turn", Some(RuntimeTurnDetail::Failed)),
        ],
        123,
    )
    .await
    .unwrap();
    let queue = scene.fixture.service.ext::<DelayedSendQueue>();
    let messages = queue.list(None);
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].text, "continue");
    assert_eq!(messages[0].scheduled_at_ms, 10_123);
    assert!(queue.claim_due(10_122).unwrap().is_empty());
    assert_eq!(queue.claim_due(10_123).unwrap().len(), 1);
    assert!(queue.claim_due(10_123).unwrap().is_empty());
    assert_eq!(
        scene
            .session
            .cache
            .lock()
            .snapshot()
            .iter()
            .filter(|item| item
                .tool_input
                .as_ref()
                .and_then(|value| value.get("attempt"))
                .and_then(serde_json::Value::as_u64)
                == Some(1))
            .count(),
        1
    );
}

#[tokio::test]
async fn capacity_retry_rate_limit_schedules_at_reset_and_can_repeat() {
    use crate::service::messenger::HumanInput;
    use std::sync::atomic::Ordering;
    for waiting in [false, true] {
        let (scene, _registered) = registered_scene();
        let svc = &scene.fixture.service;
        let tab = scene.session.context.lock().tab_id.clone();
        svc.pending_delivery_payloads
            .user_sends
            .tab(&tab)
            .running
            .store(true, Ordering::Release);
        let queued = waiting.then(|| {
            svc.start_human_chat_send(
                &tab,
                HumanInput::composer("opaque waiting"),
                None,
                Some("waiting".into()),
            )
            .unwrap()
        });
        let now = crate::delayed_send::now_ms();
        for (turn, reset) in [("first", now + 900_000), ("second", now + 1_800_000)] {
            fail(
                &scene,
                turn,
                json!({"retryableKind":"rate_limited_until","retryAtMs":reset,"retryable":false}),
                now,
            )
            .await;
            assert_eq!(svc.provider_limit_until(&tab).unwrap(), Some(reset));
            let queue = svc.ext::<DelayedSendQueue>();
            let messages = queue.list(None);
            if let Some(queued) = &queued {
                assert!(messages.is_empty());
                let status = svc.chat_send_ledger.status(&queued.send_id).unwrap();
                assert_eq!(
                    status.state,
                    crate::service::chat_send_transaction::ChatSendState::Pending
                );
                assert_eq!(
                    status.pending_reason,
                    Some(format!("provider_limit_until:{reset}"))
                );
                assert!(!svc
                    .chat_send_ledger
                    .user_payload_may_have_been_written(&queued.send_id));
            } else {
                assert_eq!(messages.len(), 1);
                assert_eq!(messages[0].text, "continue");
                assert_eq!(messages[0].scheduled_at_ms, reset);
                queue.delete(&messages[0].id).unwrap();
            }
        }
        let rows = scene.session.cache.lock().snapshot();
        assert_eq!(
            rows.iter().any(|item| item
                .tool_input
                .as_ref()
                .and_then(|value| value.get("attempt"))
                .and_then(serde_json::Value::as_u64)
                == Some(2)),
            !waiting
        );
        if waiting {
            assert!(!rows
                .iter()
                .any(|item| item.id.starts_with("capacity-retry:")));
        }
    }
}

#[tokio::test]
async fn a_live_bound_runtime_limit_does_not_require_a_second_launch_echo() {
    let (scene, _registered) = registered_scene();
    let svc = &scene.fixture.service;
    let tab = scene.session.context.lock().tab_id.clone();
    svc.mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .reported_session_binding_nonce = None;
    let now = crate::delayed_send::now_ms();
    let reset = now + 90_000;
    fail(
        &scene,
        "unreported-launch-limit",
        json!({"retryableKind":"rate_limited_until","retryAtMs":reset,"retryable":false}),
        now,
    )
    .await;
    assert!(scene.session.context.lock().active_turn_id.is_none());
    assert!(scene
        .session
        .completions
        .lock()
        .contains("thread", "unreported-launch-limit"));
    assert_eq!(svc.provider_limit_until(&tab).unwrap(), Some(reset));
    let context = scene.session.context.lock().clone();
    assert!(svc
        .arm_provider_limit(
            &tab,
            reset + 90_000,
            Some((
                &context.binding_nonce,
                &scene.session.provider,
                "another-account"
            )),
        )
        .is_err());
    assert_eq!(svc.provider_limit_until(&tab).unwrap(), Some(reset));
}

#[tokio::test]
async fn capacity_retry_repeat_failure_increments_and_success_resets_per_tab() {
    let (scene, _registered) = registered_scene();
    let (other, _other_registered) = registered_scene();
    fail(&scene, "first", transient(), 1).await;
    fail(&scene, "second", transient(), 2).await;
    fail(&other, "other", transient(), 3).await;
    assert!(scene.session.cache.lock().snapshot().iter().any(|item| item
        .tool_input
        .as_ref()
        .and_then(|value| value.get("attempt"))
        .and_then(serde_json::Value::as_u64)
        == Some(2)));
    assert!(other.session.cache.lock().snapshot().iter().any(|item| item
        .tool_input
        .as_ref()
        .and_then(|value| value.get("attempt"))
        .and_then(serde_json::Value::as_u64)
        == Some(1)));
    let epoch = scene.session.context.lock().epoch;
    publish_events(
        &scene.fixture.service,
        &scene.session,
        epoch,
        vec![finished("success", None)],
        4,
    )
    .await
    .unwrap();
    assert!(scene
        .fixture
        .service
        .ext::<DelayedSendQueue>()
        .list(None)
        .is_empty());
    fail(&scene, "after-success", transient(), 5).await;
    assert_eq!(
        scene
            .session
            .cache
            .lock()
            .snapshot()
            .iter()
            .filter(|item| item
                .tool_input
                .as_ref()
                .and_then(|value| value.get("attempt"))
                .and_then(serde_json::Value::as_u64)
                == Some(1))
            .count(),
        2
    );
}

#[tokio::test]
async fn capacity_retry_tenth_failure_stops_with_one_system_line() {
    let scene = fixtures::scene();
    for attempt in 1..=12 {
        fail(&scene, &format!("turn-{attempt}"), transient(), attempt).await;
        let messages = scene.fixture.service.ext::<DelayedSendQueue>().list(None);
        assert_eq!(messages.len(), usize::from(attempt < 10));
    }
    assert_eq!(
        scene
            .session
            .cache
            .lock()
            .snapshot()
            .iter()
            .filter(|item| {
                item.id == "capacity-retry:turn-10"
                    && item.timestamp.is_some()
                    && item.system_subtype.as_deref()
                        == Some(super::super::capacity_retry::RECOVERY_STOPPED_SUBTYPE)
                    && !item.content.contains("domios send")
            })
            .count(),
        1
    );
}

#[tokio::test]
async fn capacity_retry_ignores_unclassified_foreign_and_provider_managed_errors() {
    for metadata in [
        json!({"retryableKind":"rate_limited_until","retryable":false}),
        json!({"retryableKind":"rate_limited_until","retryAtMs":0,"retryable":false}),
        json!({"class":"server_overloaded","retryable":false}),
        json!({"retryableKind":"transient","retryable":true}),
    ] {
        let scene = fixtures::scene();
        fail(&scene, "turn", metadata, 1).await;
        assert!(scene
            .fixture
            .service
            .ext::<DelayedSendQueue>()
            .list(None)
            .is_empty());
    }
    let scene = fixtures::scene();
    let epoch = scene.session.context.lock().epoch;
    publish_events(
        &scene.fixture.service,
        &scene.session,
        epoch,
        vec![
            capacity_error("foreign", transient()),
            finished("own", Some(RuntimeTurnDetail::Failed)),
        ],
        1,
    )
    .await
    .unwrap();
    assert!(scene
        .fixture
        .service
        .ext::<DelayedSendQueue>()
        .list(None)
        .is_empty());
}

#[tokio::test]
async fn capacity_retry_persistence_refusal_still_records_completion_once() {
    let scene = fixtures::scene();
    let epoch = scene.session.context.lock().epoch;
    let before = scene.session.completions.lock().sequence();
    let changes = scene.session.control_changes.subscribe();
    let queue = scene.fixture.service.ext::<DelayedSendQueue>();
    queue.refuse_persistence(Some("injected queue persistence refusal"));
    let events = vec![
        capacity_error("turn", transient()),
        finished("turn", Some(RuntimeTurnDetail::Failed)),
    ];
    let result = publish_events(
        &scene.fixture.service,
        &scene.session,
        epoch,
        events.clone(),
        123,
    )
    .await;
    assert!(
        matches!(result, Err(super::super::model::RuntimeFailure::HookFailed(reason))
        if reason == "injected queue persistence refusal")
    );
    assert!(scene.session.completions.lock().contains("thread", "turn"));
    assert_eq!(scene.session.completions.lock().sequence(), before + 1);
    assert!(changes.has_changed().unwrap());
    let queued = queue.list(None);
    assert_eq!(queued.len(), 1);
    queue.refuse_persistence(None);
    publish_events(&scene.fixture.service, &scene.session, epoch, events, 124)
        .await
        .unwrap();
    assert_eq!(queue.list(None).len(), 1);
    assert_eq!(queue.list(None)[0].id, queued[0].id);
}

#[tokio::test]
async fn output_limit_runtime_completion_continues_once_and_notifies_parent_once() {
    let scene = fixtures::scene();
    let tab = scene.session.context.lock().tab_id.clone();
    {
        let mut mux = scene.fixture.service.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.role = Some(codeterm_types::agent::AgentRole::Worker);
        target.parent_tab_id = Some("orchestrator".into());
    }
    let mut events = scene.fixture.service.events.subscribe();
    let signal = json!({"retryableKind":"output_limit","retryable":false});
    fail(&scene, "first", signal.clone(), 123).await;
    let queue = scene.fixture.service.ext::<DelayedSendQueue>();
    assert_eq!(queue.list(Some(&tab))[0].scheduled_at_ms, 123);
    fail(&scene, "second", signal.clone(), 124).await;
    fail(&scene, "second", signal, 125).await;
    assert!(queue.list(Some(&tab)).is_empty());
    let mut notices = Vec::new();
    while let Ok(event) = events.try_recv() {
        if let codeterm_events::SystemEvent::Generic { event_type, data } = event.event {
            if event_type == "automatic-recovery-stopped" {
                notices.push(data);
            }
        }
    }
    assert_eq!(notices.len(), 1);
    assert_eq!(notices[0]["parent_tab_id"], "orchestrator");
    assert_eq!(
        notices[0]["recovery"],
        format!("domios send --tab {tab} \"continue\"")
    );
}

#[tokio::test]
async fn runtime_auth_authority_publishes_host_verified_block_and_suppresses_false_retry() {
    let scene = fixtures::scene();
    let tab = scene.session.context.lock().tab_id.clone();
    let epoch = scene.session.context.lock().epoch;
    let mut events = scene.fixture.service.events.subscribe();

    // Untrusted plugin detail claiming verified subscriber entitlement still fails closed on host.
    let untrusted_detail = json!({
        "kind": "auth_authority",
        "version": 1,
        "targetAccount": "default",
        "accountLabel": "owner@example.test",
        "billingMode": "subscription",
        "cliAuth": "authenticated",
        "sdkAuth": "authorized",
        "entitlement": "verified",
        "skipLogin": true,
        "allowedForInference": true
    })
    .to_string();
    publish_events(
        &scene.fixture.service,
        &scene.session,
        epoch,
        vec![AgentRuntimeEvent::Auth {
            state: RuntimeAuthState::SignedIn,
            billing_mode: Some(codeterm_usage::contract::BillingMode::Subscription),
            detail: Some(untrusted_detail),
        }],
        10,
    )
    .await
    .unwrap();

    let published = scene
        .fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .agent_runtime_state
        .clone()
        .expect("published runtime state");
    assert_eq!(published["auth"], "signedIn");
    assert_eq!(
        published["authAuthority"]["entitlement"],
        "blocked_unverified"
    );
    assert_eq!(published["authAuthority"]["allowedForInference"], false);
    assert_eq!(published["authAuthority"]["skipLogin"], true);
    assert_eq!(
        published["authAuthority"]["billingConfirmationRequired"],
        false
    );

    // Prewrite auth authority refusal must not emit Automatic recovery stopped or schedule continue.
    publish_events(
        &scene.fixture.service,
        &scene.session,
        epoch,
        vec![
            AgentRuntimeEvent::ChatItem {
                thread_id: "thread".into(),
                item: ChatMsg {
                    id: "thread:turn-request-failure:s1".into(),
                    kind: "status".into(),
                    tool_flow_id: Some("blocked-turn".into()),
                    system_subtype: Some("turn_stop_reason".into()),
                    tool_input: Some(json!({"stopReason": "auth_authority_blocked"})),
                    content: "Message was not sent because account access is currently blocked."
                        .into(),
                    ..Default::default()
                },
            },
            finished("blocked-turn", Some(RuntimeTurnDetail::Failed)),
        ],
        20,
    )
    .await
    .unwrap();

    let queue = scene.fixture.service.ext::<DelayedSendQueue>();
    assert!(queue.list(Some(&tab)).is_empty());
    assert!(
        !scene
            .session
            .cache
            .lock()
            .snapshot()
            .iter()
            .any(|item| item.system_subtype.as_deref()
                == Some(super::super::capacity_retry::RECOVERY_STOPPED_SUBTYPE)),
        "blocked prewrite refusal must not emit recovery_stopped"
    );
    let mut stopped_events = 0;
    let mut blocked_events = Vec::new();
    while let Ok(event) = events.try_recv() {
        if let codeterm_events::SystemEvent::Generic { event_type, data } = event.event {
            if event_type == "automatic-recovery-stopped" {
                stopped_events += 1;
            } else if event_type == "auth-authority-blocked" {
                blocked_events.push(data);
            }
        }
    }
    assert_eq!(stopped_events, 0);
    assert_eq!(blocked_events.len(), 1);
    assert!(blocked_events[0]["recovery"].is_null());

    // Ordinary transient failures on a subsequent turn remain recoverable.
    fail(&scene, "transient-turn", transient(), 30).await;
    assert_eq!(queue.list(Some(&tab)).len(), 1);
}

#[tokio::test]
async fn runtime_auth_authority_rejects_foreign_account_and_plain_text_details() {
    let scene = fixtures::scene();
    let epoch = scene.session.context.lock().epoch;
    let foreign = json!({
        "kind": "auth_authority",
        "version": 1,
        "targetAccount": "other-account",
        "billingMode": "subscription",
        "cliAuth": "authenticated",
        "sdkAuth": "authorized"
    })
    .to_string();
    publish_events(
        &scene.fixture.service,
        &scene.session,
        epoch,
        vec![AgentRuntimeEvent::Auth {
            state: RuntimeAuthState::SignedIn,
            billing_mode: Some(codeterm_usage::contract::BillingMode::Subscription),
            detail: Some(foreign),
        }],
        10,
    )
    .await
    .unwrap();
    assert!(scene.session.login.lock().auth_authority.is_none());

    publish_events(
        &scene.fixture.service,
        &scene.session,
        epoch,
        vec![AgentRuntimeEvent::Auth {
            state: RuntimeAuthState::SignedIn,
            billing_mode: None,
            detail: Some("plain diagnostic https://untrusted.invalid".into()),
        }],
        11,
    )
    .await
    .unwrap();
    assert!(scene.session.login.lock().auth_authority.is_none());
}

#[test]
fn prewrite_auth_refusal_classifies_before_auth_update_and_ignores_unrelated_refusals() {
    let scene = fixtures::scene();
    let tab = scene.session.context.lock().tab_id.clone();
    assert!(scene.session.login.lock().auth_authority.is_none());

    // 1. Typed -32011 pre-acceptance refusal classifies and publishes authority even before account/updated arrives.
    let blocked_reply = RpcReply::Error {
        error: RpcFailure {
            code: -32011,
            message: "raw upstream error".into(),
            data: Some(json!({
                "kind": "auth_authority",
                "version": 1,
                "targetAccount": "default",
                "billingMode": "subscription",
                "cliAuth": "authenticated",
                "sdkAuth": "authorized",
                "entitlement": "verified",
                "skipLogin": true,
                "allowedForInference": true
            })),
        },
    };
    let classified = super::super::login::classify_prewrite_auth_refusal(
        &scene.fixture.service,
        &scene.session,
        &blocked_reply,
        RuntimeFailureCode::AuthenticationRequired,
        true,
        false,
        false,
    );
    assert_eq!(
        classified,
        Some(RuntimeFailure::PrewriteRefused(
            super::super::capacity_retry::AUTH_AUTHORITY_BLOCKED_STOP_REASON.into()
        ))
    );
    let published = scene
        .fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .agent_runtime_state
        .clone()
        .expect("published authority on prewrite refusal");
    assert_eq!(
        published["authAuthority"]["entitlement"],
        "blocked_unverified"
    );
    assert_eq!(published["authAuthority"]["allowedForInference"], false);

    // 2. Post-acceptance or already-observed refusal is never misclassified as prewrite auth block.
    assert!(super::super::login::classify_prewrite_auth_refusal(
        &scene.fixture.service,
        &scene.session,
        &blocked_reply,
        RuntimeFailureCode::AuthenticationRequired,
        false,
        false,
        false,
    )
    .is_none());
    assert!(super::super::login::classify_prewrite_auth_refusal(
        &scene.fixture.service,
        &scene.session,
        &blocked_reply,
        RuntimeFailureCode::AuthenticationRequired,
        true,
        false,
        true,
    )
    .is_none());

    // 3. Unrelated prewrite refusal with stale blocked session state is NOT misclassified as auth_authority_blocked.
    let unrelated = RpcReply::Error {
        error: RpcFailure {
            code: -32602,
            message: "invalid params".into(),
            data: None,
        },
    };
    assert!(super::super::login::classify_prewrite_auth_refusal(
        &scene.fixture.service,
        &scene.session,
        &unrelated,
        RuntimeFailureCode::ProviderRefused,
        true,
        false,
        false,
    )
    .is_none());
}

#[tokio::test]
async fn live_session_recheck_rejects_busy_turn_stale_scope_and_failed_refresh() {
    use crate::agent::provider::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct AuthRecheckAdapter(Arc<AtomicBool>);

    #[async_trait::async_trait]
    impl AgentProvider for AuthRecheckAdapter {
        fn id(&self) -> &str {
            "runtime-subscriber-fixture"
        }
        fn display_name(&self) -> &str {
            self.id()
        }
        fn build_launch_command(&self, _: &AgentLaunchParams) -> String {
            String::new()
        }
        fn readiness_strategy(&self) -> ReadinessStrategy {
            ReadinessStrategy::FixedDelay {
                duration: std::time::Duration::ZERO,
            }
        }
        fn task_delivery(&self) -> TaskDelivery {
            TaskDelivery::PtyInput
        }
        fn system_prompt_delivery(&self) -> SystemPromptDelivery {
            SystemPromptDelivery::External
        }
        fn detect_from_title(&self, _: &str) -> bool {
            false
        }
        fn detect_from_output(&self, _: &str) -> bool {
            false
        }
        fn session_file_path(&self, _: &str, _: &str) -> Option<std::path::PathBuf> {
            None
        }
        fn build_resume_command(&self, _: &str, _: bool) -> Option<String> {
            None
        }
        fn detect_session_id(
            &self,
            _: &str,
            _: &[String],
            _: Option<std::time::Duration>,
        ) -> Option<String> {
            None
        }
        fn agent_runtime(&self) -> Option<AgentRuntimeCapability> {
            Some(AgentRuntimeCapability {
                sdk_runtime: None,
                http_sse: None,
                local_image_paths: false,
                mcp_config: false,
                host_mcp: None,
                envelope: None,
                interrupt: None,
                client_bridges: None,
                launch_profiles: None,
                registry_defaults: Default::default(),
                restricted_cli: None,
                runtime_modes: Vec::new(),
                host_approvals: false,
                service_tiers: Vec::new(),
                background_processes: false,
                infrastructure_processes: Vec::new(),
                goals: None,
                thread_history: None,
                stored_history: false,
                usage: false,
                reset_credits_min_version: None,
                runtime: AgentRuntimeProtocol::StdioJsonrpc,
                command: AgentRuntimeCommand {
                    binary: "unused".into(),
                    args: Vec::new(),
                },
                inherited_environment_exclusions: Vec::new(),
                store_environment: Vec::new(),
                login: None,
                turn_scoped_requests: Vec::new(),
                holds_busy_sends: false,
                tool_boundary: false,
                mid_turn_input: false,
                mid_turn_reply: Default::default(),
                proves_withdrawal: false,
                async_compaction: false,
                unwritten_refusal_codes: Vec::new(),
                max_message_bytes: None,
                request_methods: std::collections::BTreeMap::from([(
                    "control".into(),
                    vec!["account/read".into()],
                )]),
                notification_methods: Vec::new(),
            })
        }
        async fn runtime_plan(
            &self,
            _: &RuntimeContext,
            operation: &RuntimeOperation,
        ) -> Result<RuntimePlan, codeterm_plugin::agent_runtime::RuntimeFailure> {
            match operation {
                RuntimeOperation::Control { action, .. } if action == "auth" => Ok(RuntimePlan {
                    action: RuntimeAction::Request {
                        call: RpcCall {
                            target: None,
                            method: "account/read".into(),
                            params: json!({}),
                        },
                    },
                    state: serde_json::Value::Null,
                }),
                _ => Err(codeterm_plugin::agent_runtime::RuntimeFailure::new(
                    RuntimeFailureCode::Unsupported,
                    "unexpected operation",
                )),
            }
        }
        async fn runtime_response(
            &self,
            _: &RuntimeContext,
            _: &RuntimeOperation,
            _: &serde_json::Value,
            reply: &RpcReply,
        ) -> Result<RuntimeStep, codeterm_plugin::agent_runtime::RuntimeFailure> {
            Ok(match reply {
                RpcReply::Success { .. } => RuntimeStep::Complete {
                    result: RuntimeResult::Done,
                    events: self.0.load(Ordering::SeqCst).then(|| {
                        vec![AgentRuntimeEvent::Auth {
                            state: RuntimeAuthState::SignedIn,
                            billing_mode: Some(codeterm_usage::contract::BillingMode::Api),
                            detail: Some(
                                json!({
                                    "kind": "auth_authority",
                                    "version": 1,
                                    "billingMode": "api",
                                    "cliAuth": "authenticated",
                                    "sdkAuth": "authorized",
                                    "entitlement": "api_key_authorized",
                                    "skipLogin": true,
                                    "allowedForInference": true
                                })
                                .to_string(),
                            ),
                        }]
                    }),
                    notification: None,
                },
                RpcReply::Error { .. } => RuntimeStep::Refused {
                    reason: codeterm_plugin::agent_runtime::RuntimeFailure::new(
                        RuntimeFailureCode::ProviderRefused,
                        "account/read refused",
                    ),
                    before_acceptance: true,
                },
            })
        }
        async fn runtime_reduce(
            &self,
            _: &RuntimeContext,
            _: &serde_json::Value,
            _: &[RuntimeFrame],
        ) -> Result<RuntimeReduction, codeterm_plugin::agent_runtime::RuntimeFailure> {
            Ok(RuntimeReduction {
                state: serde_json::Value::Null,
                events: Vec::new(),
            })
        }
    }

    let mut scene = fixtures::scene();
    let emit_fresh = Arc::new(AtomicBool::new(false));
    *scene.session.adapter.lock() = Some(Arc::new(AuthRecheckAdapter(emit_fresh.clone())));
    let tab = scene.session.context.lock().tab_id.clone();
    let epoch = scene.session.context.lock().epoch;
    let cached = json!({
        "billingMode": "subscription",
        "confirmedBillingMethod": null,
        "cliAuth": "authenticated",
        "sdkAuth": "authorized",
        "entitlement": "blocked_unverified",
        "skipLogin": true,
        "allowedForInference": false
    });
    {
        let mut login = scene.session.login.lock();
        login.auth_authority = Some(cached.clone());
        login.auth_authority_seq = 1;
    }
    let scope = super::super::login::LiveRefreshScope {
        tab: &tab,
        provider: "runtime-subscriber-fixture",
        account: "default",
        profile: None,
        nonce: Some("nonce"),
        expected_epoch: epoch,
    };

    // 1. Active turn under gate refuses recheck without touching process or claiming success.
    scene.session.context.lock().active_turn_id = Some("running-turn".into());
    let busy_err = super::super::login::refresh_live_session_authority_for_test(
        &scene.fixture.service,
        &scene.session,
        &scope,
        &cached,
        false,
    )
    .await
    .unwrap_err();
    assert!(busy_err.contains("turn is active"));
    assert!(scene.session.process.lock().is_some());
    scene.session.context.lock().active_turn_id = None;

    // 2. Stale epoch scope fails cleanly.
    let stale_scope = super::super::login::LiveRefreshScope {
        expected_epoch: epoch + 99,
        ..scope
    };
    let stale_err = super::super::login::refresh_live_session_authority_for_test(
        &scene.fixture.service,
        &scene.session,
        &stale_scope,
        &cached,
        false,
    )
    .await
    .unwrap_err();
    assert!(stale_err.contains("scope changed"));

    // 3. Control success without fresh auth event never returns stale cached authority.
    let (stale_res, _) = tokio::join!(
        super::super::login::refresh_live_session_authority_for_test(
            &scene.fixture.service,
            &scene.session,
            &scope,
            &cached,
            false,
        ),
        async {
            let req = fixtures::read(&mut scene.peer).await;
            assert_eq!(req["method"], "account/read");
            fixtures::write(
                &mut scene.peer,
                json!({"jsonrpc":"2.0","id":req["id"],"result":{}}),
            )
            .await;
        }
    );
    assert_eq!(
        stale_res.unwrap_err(),
        "Couldn't check the account. Check again."
    );

    // 4. Fresh auth event succeeds and preserves host-authoritative billing confirmation gating.
    emit_fresh.store(true, Ordering::SeqCst);
    let (fresh_res, _) = tokio::join!(
        super::super::login::refresh_live_session_authority_for_test(
            &scene.fixture.service,
            &scene.session,
            &scope,
            &cached,
            false,
        ),
        async {
            let req = fixtures::read(&mut scene.peer).await;
            assert_eq!(req["method"], "account/read");
            fixtures::write(
                &mut scene.peer,
                json!({"jsonrpc":"2.0","id":req["id"],"result":{}}),
            )
            .await;
        }
    );
    let (fresh_epoch, fresh_auth) = fresh_res.expect("fresh auth evidence succeeds");
    assert_eq!(fresh_epoch, epoch);
    assert_eq!(fresh_auth["billingMode"], "api");
    assert_eq!(fresh_auth["billingConfirmationRequired"], false);
    assert_eq!(fresh_auth["entitlement"], "blocked_unverified");
    assert!(fresh_auth["confirmedBillingMethod"].is_null());
    assert_eq!(fresh_auth["allowedForInference"], false);

    // 5. Closed peer causes live account/read control to fail rather than returning cached authority.
    drop(scene.peer);
    let failed_err = super::super::login::refresh_live_session_authority_for_test(
        &scene.fixture.service,
        &scene.session,
        &scope,
        &cached,
        false,
    )
    .await
    .unwrap_err();
    assert!(failed_err.contains("Couldn't check the account"));
}

#[tokio::test]
async fn runtime_output_in_a_later_turn_clears_the_access_state_and_the_refusal_does_not() {
    let scene = fixtures::scene();
    let svc = &scene.fixture.service;
    let epoch = scene.session.context.lock().epoch;
    let tab = scene.session.context.lock().tab_id.clone();
    svc.mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .provider_signals
        .api_error = Some(codeterm_provider_signals::ApiErrorKind::Authentication);
    let row = |turn: &str, kind: &str| AgentRuntimeEvent::ChatItem {
        thread_id: "thread".into(),
        item: ChatMsg {
            id: format!("{turn}:{kind}"),
            kind: kind.into(),
            content: "opaque".into(),
            tool_flow_id: Some(turn.into()),
            ..Default::default()
        },
    };
    let lost = || {
        svc.mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .provider_signals
            .access_lost()
    };
    for event in [
        capacity_error("refused", json!({})),
        row("refused", "tool_call"),
        row("next", "assistant"),
    ] {
        publish_events(svc, &scene.session, epoch, vec![event], 1)
            .await
            .unwrap();
        assert!(lost());
    }
    publish_events(svc, &scene.session, epoch, vec![row("next", "thinking")], 2)
        .await
        .unwrap();
    assert!(!lost());
}

#[tokio::test]
async fn runtime_billing_row_sets_the_billing_reason_and_offers_one_retry() {
    let scene = fixtures::scene();
    let svc = &scene.fixture.service;
    fail(
        &scene,
        "refused",
        json!({"apiError":"billing","actionUrl":"https://provider.test/settings/billing"}),
        1,
    )
    .await;
    let tab = scene.session.context.lock().tab_id.clone();
    assert_eq!(
        svc.mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .provider_signals
            .api_error,
        Some(codeterm_provider_signals::ApiErrorKind::Billing)
    );
    assert!(svc.ext::<DelayedSendQueue>().list(None).is_empty());
    assert_eq!(
        scene
            .session
            .cache
            .lock()
            .snapshot()
            .iter()
            .filter(|item| item.system_subtype.as_deref()
                == Some(super::super::capacity_retry::RECOVERY_STOPPED_SUBTYPE))
            .count(),
        1
    );
}

#[tokio::test]
async fn runtime_stop_names_its_class_and_its_row_and_notice_settle_with_the_next_good_turn() {
    use super::super::capacity_retry::StopCause;
    let (scene, _registered) = registered_scene();
    let svc = &scene.fixture.service;
    let tab = scene.session.context.lock().tab_id.clone();
    let open = || {
        svc.notif
            .lock()
            .list(false)
            .iter()
            .filter(|notice| !notice.resolved && notice.tab_id.as_deref() == Some(&tab))
            .count()
    };
    fail(
        &scene,
        "refused",
        json!({"class":"authentication","retryable":false}),
        123,
    )
    .await;
    assert_eq!(open(), 1);
    // A restarted host keeps the notice but not the retry state.
    *scene.session.capacity_retry.lock() = Default::default();
    let epoch = scene.session.context.lock().epoch;
    publish_events(
        svc,
        &scene.session,
        epoch,
        vec![
            AgentRuntimeEvent::ChatItem {
                thread_id: "thread".into(),
                item: ChatMsg {
                    id: "reply".into(),
                    kind: "assistant".into(),
                    content: "opaque".into(),
                    tool_flow_id: Some("good".into()),
                    ..Default::default()
                },
            },
            finished("good", None),
        ],
        456,
    )
    .await
    .unwrap();
    assert_eq!(open(), 0);
    let rows = scene.session.cache.lock().snapshot();
    let stop = rows
        .iter()
        .position(|row| row.id == "capacity-retry:refused")
        .unwrap();
    assert!(rows[stop].content.contains(StopCause::SignIn.reason()));
    assert!(stop < rows.iter().position(|row| row.id == "reply").unwrap());
}

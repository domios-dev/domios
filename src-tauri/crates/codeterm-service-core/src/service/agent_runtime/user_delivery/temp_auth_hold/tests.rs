use super::*;
use crate::service::{
    agent_runtime::{
        engine::{self, CredentialStamp},
        login::AUTH_REFUSED_BEFORE_WRITE,
        subscriber, transport,
    },
    chat_send_transaction::ChatSendState,
    messenger::{Delivery, MessageEnvelope, Messenger},
    parked_user_delivery::test_support::await_owner_idle,
};
use codeterm_plugin::agent_runtime::{AgentRuntimeEvent, RuntimeAuthState, RuntimeTurnState};
use codeterm_usage::contract::BillingMode;
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream};

const OWNER: &str = "owner@example.test";

fn auth_detail(label: &str) -> String {
    json!({
        "kind": "auth_authority",
        "version": 1,
        "targetAccount": "default",
        "accountLabel": label,
        "billingMode": "subscription",
        "cliAuth": "authenticated",
        "sdkAuth": "authorized",
        "entitlement": "not_required",
        "allowedForInference": true,
    })
    .to_string()
}

fn provider_source() -> String {
    engine::sync_fixture::RUNTIME_FIXTURE_SOURCE
        .replace(
            "initialize:'fixture/initialize'",
            "control:'fixture/control',initialize:'fixture/initialize'",
        )
        .replace(
            "if (op.kind === 'initialize')",
            "if (op.kind === 'control') return {kind:'complete',result:{kind:'done'},events: reply.value.events}; if (op.kind === 'initialize')",
        )
}

async fn read_rpc(peer: &mut BufReader<DuplexStream>) -> Value {
    let mut line = String::new();
    tokio::time::timeout(
        std::time::Duration::from_secs(10),
        peer.read_line(&mut line),
    )
    .await
    .unwrap()
    .unwrap();
    serde_json::from_str(&line).unwrap()
}

async fn write_rpc_reply(peer: &mut BufReader<DuplexStream>, request: &Value, result: Value) {
    let frame = json!({"jsonrpc":"2.0", "id":request["id"], "result":result});
    peer.get_mut()
        .write_all(format!("{frame}\n").as_bytes())
        .await
        .unwrap();
}

async fn answer_probe(peer: &mut BufReader<DuplexStream>, label: Option<&str>) {
    let probe = read_rpc(peer).await;
    assert_eq!(probe["method"], "fixture/control");
    let events = label
        .map(|label| {
            vec![json!({
                "kind":"auth", "state":"signedIn", "billingMode":"subscription",
                "detail":auth_detail(label),
            })]
        })
        .unwrap_or_default();
    write_rpc_reply(peer, &probe, json!({"events":events})).await;
}

async fn answer_submit(peer: &mut BufReader<DuplexStream>, turn_id: &str) -> String {
    let submit = read_rpc(peer).await;
    assert_eq!(submit["method"], "fixture/submit");
    let text = submit["params"]["input"]["text"]
        .as_str()
        .unwrap()
        .to_string();
    write_rpc_reply(peer, &submit, json!({"turnId": turn_id})).await;
    text
}

async fn prepare_rotated_working_session(
    fixture: &crate::service::test_fixture::ServiceFixture,
    tab: &str,
) -> Arc<engine::Session> {
    let session = engine::for_tab(tab).unwrap();
    let path = fixture.temp.path().join("synthetic-login");
    std::fs::write(&path, "original").unwrap();
    *session.credential_stamp.lock() = Some(CredentialStamp::for_test(path.clone()));
    let epoch = session.context.lock().epoch;
    subscriber::publish_events(
        &fixture.service,
        &session,
        epoch,
        vec![
            AgentRuntimeEvent::Auth {
                state: RuntimeAuthState::SignedIn,
                billing_mode: Some(BillingMode::Subscription),
                detail: Some(auth_detail(OWNER)),
            },
            AgentRuntimeEvent::TurnState {
                thread_id: "own-thread".into(),
                turn_id: Some("turn-running".into()),
                state: RuntimeTurnState::Working,
                detail: None,
                status_line: None,
                started_at: None,
                completed_at: None,
                parent_thread_id: None,
            },
        ],
        1_700_000_000_000,
    )
    .await
    .unwrap();
    std::fs::write(&path, "rotated-while-working").unwrap();
    session
}

#[test]
fn should_hold_only_temporary_auth_while_turn_is_active() {
    let mk = |code: &str| DeliveryError::TabBusyRefused {
        tab: "t".into(),
        detail: format!("{AUTH_REFUSED_BEFORE_WRITE}{code}: detail"),
    };
    assert!(should_hold(true, true, &mk("access_temporary")));
    assert!(!should_hold(true, false, &mk("access_temporary")));
    assert!(!should_hold(false, true, &mk("access_temporary")));
    for permanent in ["access_sign_in", "access_account", "access_settings"] {
        assert!(
            !should_hold(true, true, &mk(permanent)),
            "{permanent} must refuse immediately"
        );
    }
}

#[test]
fn sender_tab_from_envelope_parses_tab_frame_and_rejects_self() {
    let frame = Messenger::from(MessageEnvelope::tab("Elgar", "a1b2c3d4"))
        .framed_delivery("opaque")
        .to_message();
    assert_eq!(
        sender_tab_from_envelope(&frame, "deadbeef").as_deref(),
        Some("a1b2c3d4")
    );
    assert_eq!(sender_tab_from_envelope(&frame, "a1b2c3d4"), None);
    let hyphenated = "<domios from=\"tab\" label=\"Peer\" tab=\"remote-tab-1\">opaque</domios>";
    assert_eq!(
        sender_tab_from_envelope(hyphenated, "deadbeef").as_deref(),
        Some("remote-tab-1")
    );
}

#[test]
fn active_turn_temporary_auth_holds_envelopes_in_order_and_delivers_once_after_probe() {
    let (fixture, tab, peer, _cleanup) =
        engine::sync_fixture::sdk_subscription_general_fixture(&provider_source());
    let session = crate::async_runtime::block_on(prepare_rotated_working_session(&fixture, &tab));

    let first = Messenger::from(MessageEnvelope::tab("Orchestrator", "orch-1"))
        .framed_delivery("first-opaque");
    let second = Messenger::from(MessageEnvelope::tab("Orchestrator", "orch-1"))
        .framed_delivery("second-opaque");
    let first_delivery =
        transport::send_envelope(&fixture.service, &tab, &first, "tok-1", None).unwrap();
    let second_delivery =
        transport::send_envelope(&fixture.service, &tab, &second, "tok-2", None).unwrap();

    let (Delivery::Pending { delivery_id: id1 }, Delivery::Pending { delivery_id: id2 }) =
        (first_delivery, second_delivery)
    else {
        panic!("expected both envelopes to be held pending during active turn");
    };
    assert!(is_held(&fixture.service, &id1));
    assert!(is_held(&fixture.service, &id2));
    let queued = fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .queued(&tab)
        .unwrap();
    assert_eq!(
        queued
            .iter()
            .map(|r| r.send_id.as_str())
            .collect::<Vec<_>>(),
        vec![id1.as_str(), id2.as_str()]
    );

    // End the active turn; the idle re-probe succeeds and writes both held envelopes once in FIFO order.
    let epoch = session.context.lock().epoch;
    let peer_task = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        answer_probe(&mut peer, Some(OWNER)).await;
        let first_text = answer_submit(&mut peer, "turn-after-probe-1").await;
        assert!(
            first_text.starts_with("<domios from=\"tab\""),
            "envelope must remain intact: {first_text}"
        );
        assert!(first_text.contains("first-opaque"), "{first_text}");
        let submitted = if first_text.contains("second-opaque") {
            assert!(
                first_text.find("first-opaque").unwrap()
                    < first_text.find("second-opaque").unwrap(),
                "FIFO order must be preserved: {first_text}"
            );
            vec![first_text]
        } else {
            let second_text = answer_submit(&mut peer, "turn-after-probe-2").await;
            assert!(
                second_text.starts_with("<domios from=\"tab\""),
                "envelope must remain intact: {second_text}"
            );
            assert!(second_text.contains("second-opaque"), "{second_text}");
            vec![first_text, second_text]
        };
        (peer, submitted)
    });

    crate::async_runtime::block_on(subscriber::publish_events(
        &fixture.service,
        &session,
        epoch,
        vec![AgentRuntimeEvent::TurnState {
            thread_id: "own-thread".into(),
            turn_id: Some("turn-running".into()),
            state: RuntimeTurnState::Idle,
            detail: None,
            status_line: None,
            started_at: None,
            completed_at: None,
            parent_thread_id: None,
        }],
        1_700_000_001_000,
    ))
    .unwrap();
    let (_peer, submitted) = crate::async_runtime::block_on(peer_task).unwrap();
    await_owner_idle(&fixture, &tab);
    let combined = submitted.join("\n");
    assert_eq!(combined.matches("first-opaque").count(), 1, "{combined}");
    assert_eq!(combined.matches("second-opaque").count(), 1, "{combined}");

    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .queued(&tab)
        .unwrap()
        .is_empty());
    assert!(session.login.lock().temporary_subscription_scope.is_none());
}

#[test]
fn persistent_temporary_auth_after_turn_end_fails_and_notifies_sender() {
    let (fixture, tab, peer, _cleanup) =
        engine::sync_fixture::sdk_subscription_general_fixture(&provider_source());
    let sender = {
        let mut mux = fixture.service.mux.write();
        let ws = mux.find_workspace_for_tab(&tab).unwrap();
        mux.create_tab(&ws).unwrap()
    };
    let sender_deliveries =
        fixture.bind_recorded_agent_recipient(&sender, "sender-session", "sender-nonce");
    let session = crate::async_runtime::block_on(prepare_rotated_working_session(&fixture, &tab));

    let msg =
        Messenger::from(MessageEnvelope::tab("Orchestrator", &sender)).framed_delivery("opaque");
    let Delivery::Pending { delivery_id } =
        transport::send_envelope(&fixture.service, &tab, &msg, "tok-fail", None).unwrap()
    else {
        panic!("expected held pending envelope during active turn");
    };
    assert!(is_held(&fixture.service, &delivery_id));

    let epoch = session.context.lock().epoch;
    let peer_task = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        answer_probe(&mut peer, None).await;
        peer
    });

    crate::async_runtime::block_on(subscriber::publish_events(
        &fixture.service,
        &session,
        epoch,
        vec![AgentRuntimeEvent::TurnState {
            thread_id: "own-thread".into(),
            turn_id: Some("turn-running".into()),
            state: RuntimeTurnState::Idle,
            detail: None,
            status_line: None,
            started_at: None,
            completed_at: None,
            parent_thread_id: None,
        }],
        1_700_000_002_000,
    ))
    .unwrap();
    let _peer = crate::async_runtime::block_on(peer_task).unwrap();
    await_owner_idle(&fixture, &tab);

    let status = fixture
        .service
        .chat_send_ledger
        .status(&delivery_id)
        .unwrap();
    assert_eq!(status.state, ChatSendState::Failed);
    assert!(status
        .error
        .as_deref()
        .is_some_and(|e| e.contains("access_temporary")));
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .queued(&tab)
        .unwrap()
        .is_empty());

    sender_deliveries.wait_for_submit();
    let notices = sender_deliveries.texts.lock().clone();
    assert_eq!(notices.len(), 1, "{notices:?}");
    assert!(notices[0].contains("[delivery failed]"), "{}", notices[0]);
    assert!(notices[0].contains("access_temporary"), "{}", notices[0]);
}

#[test]
fn sign_in_required_during_active_turn_refuses_immediately_and_is_not_held() {
    let (fixture, tab, _peer, _cleanup) =
        engine::sync_fixture::sdk_subscription_general_fixture(&provider_source());
    let session = crate::async_runtime::block_on(prepare_rotated_working_session(&fixture, &tab));
    session.login.lock().lost_subscription_scope = Some(json!({"subscriptionScope":"owner"}));

    let msg = Messenger::from(MessageEnvelope::tab("Orchestrator", "orch-1"))
        .framed_delivery("opaque-signed-out");
    let err =
        transport::send_envelope(&fixture.service, &tab, &msg, "tok-sign-in", None).unwrap_err();
    assert!(err.contains("access_sign_in"), "{err}");
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .queued(&tab)
        .unwrap()
        .is_empty());
}

#[test]
fn cancelled_temporary_auth_held_send_is_removed_and_never_written() {
    let (fixture, tab, _peer, _cleanup) =
        engine::sync_fixture::sdk_subscription_general_fixture(&provider_source());
    let _session = crate::async_runtime::block_on(prepare_rotated_working_session(&fixture, &tab));

    let msg = Messenger::from(MessageEnvelope::tab("Orchestrator", "orch-1"))
        .framed_delivery("cancel-me");
    let Delivery::Pending { delivery_id } =
        transport::send_envelope(&fixture.service, &tab, &msg, "tok-cancel", None).unwrap()
    else {
        panic!("expected held pending envelope during active turn");
    };
    assert!(is_held(&fixture.service, &delivery_id));

    let (_, cancelled) = fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .cancel_or_dismiss_queued(
            &tab,
            crate::service::pending_delivery_payloads::user_sends::dismissal::UserSendDismissal {
                send_id: delivery_id.clone(),
                send: crate::service::pending_delivery_payloads::user_sends::dismissal::DismissedBubble {
                    id: delivery_id,
                    correlation_id: "corr-cancel".into(),
                    content: "cancel-me".into(),
                    sent_at_ms: 1,
                    echo: None,
                },
            },
        )
        .unwrap();
    assert!(cancelled);
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .queued(&tab)
        .unwrap()
        .is_empty());
}

#[test]
fn drain_hold_returns_idle_so_concurrent_idle_generation_bump_is_not_swallowed() {
    use crate::service::agent_runtime::user_delivery;
    use crate::service::parked_user_delivery::UserDrain;
    use std::sync::atomic::Ordering;

    let (fixture, tab, peer, _cleanup) =
        engine::sync_fixture::sdk_subscription_general_fixture(&provider_source());
    let session = crate::async_runtime::block_on(prepare_rotated_working_session(&fixture, &tab));

    let msg = Messenger::from(MessageEnvelope::tab("Orchestrator", "orch-1"))
        .framed_delivery("wake-race-message");
    let Delivery::Pending { delivery_id } =
        transport::send_envelope(&fixture.service, &tab, &msg, "tok-wake-race", None).unwrap()
    else {
        panic!("expected held pending envelope during active turn");
    };
    assert!(is_held(&fixture.service, &delivery_id));

    // Simulate an Idle wake bumping dispatch_generation while drain evaluates the active-turn hold.
    let owner = fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .tab(&tab);
    let before = owner.dispatch_generation.fetch_add(1, Ordering::AcqRel);
    let drain = user_delivery::drain(&fixture.service, &tab).unwrap();
    assert!(
        matches!(drain, UserDrain::Idle),
        "drain during temporary-auth hold must return UserDrain::Idle so a concurrent Idle wake (gen > {before}) is never swallowed"
    );

    // Once Idle completes and the re-probe succeeds, the held message delivers once.
    let epoch = session.context.lock().epoch;
    let peer_task = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        answer_probe(&mut peer, Some(OWNER)).await;
        let submitted = answer_submit(&mut peer, "turn-after-wake").await;
        (peer, submitted)
    });
    crate::async_runtime::block_on(subscriber::publish_events(
        &fixture.service,
        &session,
        epoch,
        vec![AgentRuntimeEvent::TurnState {
            thread_id: "own-thread".into(),
            turn_id: Some("turn-running".into()),
            state: RuntimeTurnState::Idle,
            detail: None,
            status_line: None,
            started_at: None,
            completed_at: None,
            parent_thread_id: None,
        }],
        1_700_000_003_000,
    ))
    .unwrap();
    let (_peer, submitted) = crate::async_runtime::block_on(peer_task).unwrap();
    await_owner_idle(&fixture, &tab);
    assert!(submitted.contains("wake-race-message"), "{submitted}");
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .queued(&tab)
        .unwrap()
        .is_empty());
}

#[test]
fn capture_required_send_meeting_access_temporary_stays_queued_with_capture_ticket() {
    use crate::service::agent_runtime::capture;
    use crate::service::local_recording::chat::CapturedChat;
    use std::sync::atomic::AtomicBool;
    use std::time::{Duration, Instant};

    let (fixture, tab, peer, _cleanup) =
        engine::sync_fixture::sdk_subscription_general_fixture(&provider_source());
    let session = crate::async_runtime::block_on(prepare_rotated_working_session(&fixture, &tab));
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .boot_stage = Some(codeterm_types::pty::BootStage::AgentReady);

    let identity = fixture
        .service
        .captured_chat_identity(&tab)
        .expect("captured chat identity");
    let captured = CapturedChat {
        identity,
        active: Arc::new(AtomicBool::new(true)),
        expires_at: Instant::now() + Duration::from_secs(60),
    };
    let status = capture::admit(
        &fixture.service,
        captured,
        "recorded-voice-note",
        Some("tok-capture".into()),
    )
    .unwrap();

    // Admission drain hits access_temporary during active turn: must hold, not drop as capture failure.
    await_owner_idle(&fixture, &tab);
    assert!(is_held(&fixture.service, &status.send_id));
    let held_status = fixture
        .service
        .chat_send_ledger
        .status(&status.send_id)
        .unwrap();
    assert_eq!(held_status.state, ChatSendState::Pending);
    assert!(
        held_status
            .error
            .as_deref()
            .is_none_or(|e| !e.contains("recording_recipient_changed_before_write")),
        "{:?}",
        held_status.error
    );
    assert!(
        capture::valid(&fixture.service, &tab, &status.send_id),
        "capture ticket must remain live while held for temporary auth"
    );
    assert_eq!(
        fixture
            .service
            .pending_delivery_payloads
            .user_sends
            .queued(&tab)
            .unwrap()
            .len(),
        1
    );

    // Turn ends -> re-probe succeeds -> captured send delivers once.
    let epoch = session.context.lock().epoch;
    let peer_task = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        answer_probe(&mut peer, Some(OWNER)).await;
        let submitted = answer_submit(&mut peer, "turn-after-capture").await;
        (peer, submitted)
    });
    crate::async_runtime::block_on(subscriber::publish_events(
        &fixture.service,
        &session,
        epoch,
        vec![AgentRuntimeEvent::TurnState {
            thread_id: "own-thread".into(),
            turn_id: Some("turn-running".into()),
            state: RuntimeTurnState::Idle,
            detail: None,
            status_line: None,
            started_at: None,
            completed_at: None,
            parent_thread_id: None,
        }],
        1_700_000_004_000,
    ))
    .unwrap();
    let (_peer, submitted) = crate::async_runtime::block_on(peer_task).unwrap();
    await_owner_idle(&fixture, &tab);
    assert!(submitted.contains("recorded-voice-note"), "{submitted}");
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .queued(&tab)
        .unwrap()
        .is_empty());
}

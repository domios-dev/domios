use super::*;
use crate::chatbackend::{ChatBackendError, ChatBackendProvider};
use crate::service::chat_send_transaction::{ChatSendState, ChatSendStatus};
use crate::service::messenger::HumanInput;
use crate::service::parked_user_delivery::test_support::{await_owner_idle, queue_fixture};
use codeterm_plugin::chatbackend_provider::inbound::{InboundBoundary, InboundBoundaryReady};
use codeterm_types::agent::chat_types::{ChatMsg, StructuredChat};
use std::collections::HashMap;

#[derive(Clone, Copy)]
enum Outcome {
    Consumed,
    LostReply,
    PendingReceipt,
    Unknown,
    FinishRace,
    FinishRaceEmpty,
    ForeignReceipt,
    MetadataUnavailable,
}

struct ProviderState {
    boundary: Option<InboundBoundaryIdentity>,
    receipts: HashMap<String, InboundBoundaryReceipt>,
    rows: Vec<ChatMsg>,
    consumed: Vec<ConsumeInboundBoundary>,
    done: bool,
    outcome: Outcome,
    invocations: usize,
}

struct Backend {
    state: Mutex<ProviderState>,
    attachments: codeterm_plugin::provider::AttachmentCapabilities,
}

impl ChatBackendProvider for Backend {
    fn id(&self) -> &str {
        "boundary-fixture"
    }
    fn attachment_capabilities(&self) -> codeterm_plugin::provider::AttachmentCapabilities {
        self.attachments
    }
    fn open_session(&self, _: serde_json::Value) -> Result<String, ChatBackendError> {
        unreachable!()
    }
    fn send_message(&self, _: &str, _: &str) -> Result<(), ChatBackendError> {
        panic!("queued input must use the exact boundary port")
    }
    fn close_session(&self, _: &str) -> Result<(), ChatBackendError> {
        Ok(())
    }
    fn list_models(&self) -> Result<Vec<crate::agent::provider::ModelInfo>, ChatBackendError> {
        Ok(vec![])
    }
    fn supports_inbound_boundary(&self) -> bool {
        true
    }
    fn inbound_boundary(&self, _: &str) -> Result<Option<InboundBoundary>, ChatBackendError> {
        if matches!(self.state.lock().outcome, Outcome::MetadataUnavailable) {
            return Err(ChatBackendError::Call("metadata unavailable".into()));
        }
        Ok(self
            .state
            .lock()
            .boundary
            .clone()
            .map(|identity| InboundBoundary {
                identity,
                state: InboundBoundaryReady::Ready,
            }))
    }
    fn inbound_boundary_status(
        &self,
        _: &str,
        boundary: &str,
    ) -> Result<InboundBoundaryReceipt, ChatBackendError> {
        self.state
            .lock()
            .receipts
            .get(boundary)
            .cloned()
            .ok_or_else(|| ChatBackendError::Call("unknown".into()))
    }
    fn consume_inbound_boundary(
        &self,
        session: &str,
        input: ConsumeInboundBoundary,
    ) -> Result<InboundBoundaryReceipt, ChatBackendError> {
        let mut state = self.state.lock();
        state.invocations += 1;
        let identity = state
            .boundary
            .clone()
            .expect("only a ready boundary accepts input");
        assert_eq!(identity.session_id, session);
        assert_eq!(input.binding_nonce, identity.binding_nonce);
        assert_eq!(input.boundary_id, identity.boundary_id);
        assert_eq!(input.run, identity.run);
        assert_eq!(input.round, identity.round);
        assert_eq!(input.kind, identity.kind);
        assert_eq!(input.call_id, identity.call_id);
        assert_eq!(input.result_id, identity.result_id);
        let ids = input
            .claims
            .iter()
            .map(|claim| claim.send_id.clone())
            .collect::<Vec<_>>();
        let mut receipt = InboundBoundaryReceipt {
            identity: identity.clone(),
            send_ids: ids,
            state: if input.claims.is_empty() {
                InboundBoundaryState::Released
            } else {
                InboundBoundaryState::Consumed
            },
        };
        if matches!(
            state.outcome,
            Outcome::FinishRace | Outcome::FinishRaceEmpty
        ) {
            if matches!(state.outcome, Outcome::FinishRaceEmpty) {
                receipt.send_ids.clear();
            }
            state.boundary = Some(idle(
                &identity.session_id,
                &identity.binding_nonce,
                identity.run + 1,
            ));
            state.done = true;
            state.outcome = Outcome::Consumed;
            receipt.state = InboundBoundaryState::RefusedBeforeAcceptance;
            return Ok(receipt);
        }
        state.boundary = None;
        if !input.claims.is_empty() {
            state.done = false;
        }
        if matches!(state.outcome, Outcome::Unknown | Outcome::ForeignReceipt) {
            state.consumed.push(input);
            if matches!(state.outcome, Outcome::ForeignReceipt) {
                receipt.identity.binding_nonce = "foreign".into();
                return Ok(receipt);
            }
            return Err(ChatBackendError::Call("save outcome unknown".into()));
        }
        for claim in &input.claims {
            state.rows.push(ChatMsg {
                id: claim.send_id.clone(),
                kind: "user".into(),
                content: claim.text.clone(),
                ..Default::default()
            });
        }
        state.consumed.push(input);
        state.receipts.insert(identity.boundary_id, receipt.clone());
        if matches!(state.outcome, Outcome::PendingReceipt) {
            receipt.state = InboundBoundaryState::Unknown;
            return Ok(receipt);
        }
        if matches!(state.outcome, Outcome::LostReply) {
            return Err(ChatBackendError::Call("response lost".into()));
        }
        Ok(receipt)
    }
    fn poll(&self, _: &str, cursor: Option<&str>) -> Result<StructuredChat, ChatBackendError> {
        let state = self.state.lock();
        let from = cursor
            .and_then(|cursor| cursor.parse::<usize>().ok())
            .unwrap_or_default();
        Ok(StructuredChat {
            messages: state.rows.iter().skip(from).cloned().collect(),
            cursor: Some(state.rows.len().to_string()),
            done: Some(state.done),
            ..Default::default()
        })
    }
}

fn idle(session: &str, nonce: &str, run: u64) -> InboundBoundaryIdentity {
    InboundBoundaryIdentity {
        session_id: session.into(),
        binding_nonce: nonce.into(),
        boundary_id: format!("idle-{run}"),
        run,
        round: 0,
        kind: InboundBoundaryKind::Idle,
        call_id: None,
        result_id: None,
    }
}

fn fixture() -> (
    crate::service::test_fixture::ServiceFixture,
    String,
    String,
    Arc<Backend>,
) {
    fixture_with_attachments(Default::default())
}

fn fixture_with_attachments(
    attachments: codeterm_plugin::provider::AttachmentCapabilities,
) -> (
    crate::service::test_fixture::ServiceFixture,
    String,
    String,
    Arc<Backend>,
) {
    let (fixture, tab) = queue_fixture(true, None);
    let session = format!("boundary-{}", uuid::Uuid::new_v4());
    let nonce = "boundary-nonce";
    {
        let mut mux = fixture.service.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.pty_id = None;
        target.backing = crate::multiplexer::types::TabBacking::ChatBackend {
            plugin_id: "boundary-fixture".into(),
            session_id: session.clone(),
        };
        target.agent_type = Some("boundary-fixture".into());
        target.agent_session_id = Some(session.clone());
        target.session_binding_nonce = Some(nonce.into());
        target.reported_session_binding_nonce = Some(nonce.into());
    }
    let backend = Arc::new(Backend {
        state: Mutex::new(ProviderState {
            boundary: None,
            receipts: HashMap::new(),
            rows: vec![],
            consumed: vec![],
            done: false,
            outcome: Outcome::Consumed,
            invocations: 0,
        }),
        attachments,
    });
    fixture
        .service
        .chatbackend_registry
        .register("boundary-fixture", backend.clone());
    fixture
        .service
        .ext::<Arc<super::super::TabReopenGuards>>()
        .sessions
        .lock()
        .insert(
            ("boundary-fixture".into(), session.clone()),
            Arc::new(BoundSession::new(
                tab.clone(),
                backend.clone(),
                nonce.into(),
            )),
        );
    (fixture, tab, session, backend)
}

fn send(
    fixture: &crate::service::test_fixture::ServiceFixture,
    tab: &str,
    text: &str,
) -> ChatSendStatus {
    let pending = fixture
        .service
        .start_human_chat_send(tab, HumanInput::composer(text), None, None)
        .unwrap();
    await_owner_idle(fixture, tab);
    pending
}

fn native(backend: &Backend, session: &str, include_result: bool) {
    let mut state = backend.state.lock();
    state.rows.push(ChatMsg {
        id: "call-row".into(),
        kind: "tool_call".into(),
        tool_id: Some("own-call".into()),
        ..Default::default()
    });
    if include_result {
        state.rows.push(ChatMsg {
            id: "result-row".into(),
            kind: "tool_result".into(),
            tool_id: Some("own-call".into()),
            ..Default::default()
        });
    }
    state.boundary = Some(InboundBoundaryIdentity {
        session_id: session.into(),
        binding_nonce: "boundary-nonce".into(),
        boundary_id: "native-1".into(),
        run: 1,
        round: 1,
        kind: InboundBoundaryKind::DomiosResult,
        call_id: Some("own-call".into()),
        result_id: Some("result-row".into()),
    });
}

fn poll(fixture: &crate::service::test_fixture::ServiceFixture, tab: &str, session: &str) {
    fixture
        .service
        .chatbackend_poll("boundary-fixture", session, None)
        .unwrap();
    await_owner_idle(fixture, tab);
}

#[test]
fn two_ordered_inputs_require_the_real_own_result_and_persisted_consumption() {
    let (fixture, tab, session, backend) = fixture();
    let authority = fixture.service.user_send_authority(&tab).unwrap();
    assert!(authority.pty_id.is_none());
    assert!(fixture.service.user_authority_is_current_session(
        &authority,
        &session,
        "boundary-nonce"
    ));
    assert!(!fixture.service.user_authority_is_current_session(
        &authority,
        "foreign-session",
        "boundary-nonce"
    ));
    assert!(!fixture.service.user_authority_is_current_session(
        &authority,
        &session,
        "foreign-nonce"
    ));
    let first = send(&fixture, &tab, "opaque-a");
    let second = send(&fixture, &tab, "opaque-b");
    assert!(backend.state.lock().consumed.is_empty());
    native(&backend, &session, false);
    poll(&fixture, &tab, &session);
    assert_eq!(
        backend.state.lock().invocations,
        0,
        "ready metadata without the own result is not a boundary"
    );
    backend.state.lock().rows.push(ChatMsg {
        id: "result-row".into(),
        kind: "tool_result".into(),
        tool_id: Some("own-call".into()),
        ..Default::default()
    });
    poll(&fixture, &tab, &session);
    let state = backend.state.lock();
    assert_eq!(state.consumed.len(), 1);
    assert_eq!(
        state.consumed[0]
            .claims
            .iter()
            .map(|claim| (&claim.send_id, claim.text.as_str()))
            .collect::<Vec<_>>(),
        vec![(&first.send_id, "opaque-a"), (&second.send_id, "opaque-b")]
    );
    assert!(
        !state.done,
        "native boundary does not finish foreground execution"
    );
    drop(state);
    for send in [&first, &second] {
        let status = fixture
            .service
            .chat_send_ledger
            .status(&send.send_id)
            .unwrap();
        assert_eq!(status.state, ChatSendState::Sent);
        let source = status.matched_row.unwrap().source;
        assert_eq!(source.source_session_id, session);
        assert!(
            matches!(source.record, crate::service::chat_send_transaction::SourceRecord::Structured { thread_id, item_id }
            if thread_id == session && item_id == send.send_id)
        );
    }
    poll(&fixture, &tab, &session);
    assert_eq!(backend.state.lock().invocations, 1);
}

#[test]
fn a_no_tool_terminal_wakes_the_original_input_once_into_a_fresh_run() {
    let (fixture, tab, session, backend) = fixture();
    let pending = send(&fixture, &tab, "opaque-idle");
    {
        let mut state = backend.state.lock();
        state.done = true;
        state.boundary = Some(idle(&session, "boundary-nonce", 2));
    }
    poll(&fixture, &tab, &session);
    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&pending.send_id)
            .unwrap()
            .state,
        ChatSendState::Sent
    );
    assert_eq!(backend.state.lock().consumed[0].run, 2);
    assert_eq!(
        backend.state.lock().consumed[0].kind,
        InboundBoundaryKind::Idle
    );
    poll(&fixture, &tab, &session);
    assert_eq!(backend.state.lock().invocations, 1);
}

#[test]
fn a_definite_boundary_finish_race_retains_the_original_until_authoritative_idle() {
    for outcome in [Outcome::FinishRace, Outcome::FinishRaceEmpty] {
        let (fixture, tab, session, backend) = fixture();
        let pending = send(&fixture, &tab, "opaque-race");
        native(&backend, &session, true);
        backend.state.lock().outcome = outcome;
        poll(&fixture, &tab, &session);
        assert_eq!(
            fixture
                .service
                .chat_send_ledger
                .status(&pending.send_id)
                .unwrap()
                .state,
            ChatSendState::Pending
        );
        poll(&fixture, &tab, &session);
        assert_eq!(
            fixture
                .service
                .chat_send_ledger
                .status(&pending.send_id)
                .unwrap()
                .state,
            ChatSendState::Sent
        );
        assert_eq!(backend.state.lock().consumed.len(), 1);
        assert_eq!(
            backend.state.lock().consumed[0].claims[0].send_id,
            pending.send_id
        );
        assert_eq!(backend.state.lock().consumed[0].run, 2);
    }
}

#[test]
fn lost_response_uses_the_receipt_and_uncertain_foreign_or_rebound_claims_never_replay() {
    for outcome in [
        Outcome::LostReply,
        Outcome::PendingReceipt,
        Outcome::Unknown,
        Outcome::ForeignReceipt,
    ] {
        let (fixture, tab, session, backend) = fixture();
        backend.state.lock().outcome = outcome;
        let pending = send(&fixture, &tab, "opaque-uncertain");
        native(&backend, &session, true);
        poll(&fixture, &tab, &session);
        let expected = if matches!(outcome, Outcome::LostReply | Outcome::PendingReceipt) {
            ChatSendState::Sent
        } else {
            ChatSendState::Unknown
        };
        assert_eq!(
            fixture
                .service
                .chat_send_ledger
                .status(&pending.send_id)
                .unwrap()
                .state,
            expected
        );
        fixture
            .service
            .mux
            .write()
            .get_tab_mut(&tab)
            .unwrap()
            .session_binding_nonce = Some("replacement".into());
        poll(&fixture, &tab, &session);
        assert_eq!(backend.state.lock().invocations, 1);
        assert_eq!(
            fixture
                .service
                .chat_send_ledger
                .status(&pending.send_id)
                .unwrap()
                .state,
            expected
        );
    }
}

#[test]
fn repeated_unconfirmed_boundaries_do_not_exhaust_idle_admission() {
    let (fixture, tab, session, backend) = fixture();
    for run in 1..=40 {
        {
            let mut state = backend.state.lock();
            state.boundary = Some(idle(&session, "boundary-nonce", run));
            state.done = true;
            state.outcome = Outcome::Unknown;
        }
        let pending = send(&fixture, &tab, &format!("opaque-{run}"));
        assert_eq!(
            fixture
                .service
                .chat_send_ledger
                .status(&pending.send_id)
                .unwrap()
                .state,
            ChatSendState::Unknown
        );
        assert!(fixture
            .service
            .pending_delivery_payloads
            .user_sends
            .queued(&tab)
            .unwrap()
            .is_empty());
    }
    let bound = fixture
        .service
        .chatbackend_bound_session("boundary-fixture", &session)
        .unwrap();
    assert!(bound.inbound.state.lock().uncertain.len() <= RETAINED_BOUNDARIES);
    {
        let mut state = backend.state.lock();
        state.boundary = Some(idle(&session, "boundary-nonce", 41));
        state.outcome = Outcome::Consumed;
    }
    let pending = send(&fixture, &tab, "opaque-new-primary");
    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&pending.send_id)
            .unwrap()
            .state,
        ChatSendState::Sent
    );
    assert_eq!(backend.state.lock().invocations, 41);
}

#[test]
fn a_real_empty_result_boundary_releases_and_close_fails_only_never_written_input() {
    let (fixture, tab, session, backend) = fixture();
    native(&backend, &session, true);
    poll(&fixture, &tab, &session);
    assert_eq!(backend.state.lock().invocations, 1);
    assert!(backend.state.lock().consumed[0].claims.is_empty());
    let pending = send(&fixture, &tab, "opaque-held-at-close");
    fixture
        .service
        .chatbackend_close("boundary-fixture", &session)
        .unwrap();
    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&pending.send_id)
            .unwrap()
            .state,
        ChatSendState::Failed
    );
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .queued(&tab)
        .unwrap()
        .is_empty());
    assert_eq!(backend.state.lock().invocations, 1);
}

#[test]
fn boundary_metadata_failure_refuses_unwritten_input_without_ending_the_original_run() {
    let (fixture, tab, session, backend) = fixture();
    backend.state.lock().outcome = Outcome::MetadataUnavailable;
    let pending = send(&fixture, &tab, "opaque-not-written");
    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&pending.send_id)
            .unwrap()
            .state,
        ChatSendState::Failed
    );
    poll(&fixture, &tab, &session);
    assert_eq!(backend.state.lock().invocations, 0);
    assert!(!backend.state.lock().done);
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .agent_state
            .as_ref()
            .unwrap()
            .state,
        codeterm_types::pty::TimelineState::Working
    );
}

#[test]
fn slash_neighbor_and_live_transcript_inputs_keep_their_ids_through_idle_consumption() {
    use crate::service::messenger::{Delivery, MessageEnvelope, Messenger};
    let (fixture, tab, session, backend) = fixture();
    let slash = send(&fixture, &tab, "/opaque-command-text");
    let mut ids = vec![slash.send_id];
    for (token, neighbor) in [("neighbor:opaque", true), ("live-transcript:opaque", false)] {
        let frame = Messenger::from(MessageEnvelope {
            from_neighbor: neighbor.then(|| "a".repeat(64)),
            ..Default::default()
        })
        .framed_delivery("opaque-routed-text");
        let Delivery::Pending { delivery_id } =
            crate::service::agent_runtime::transport::send_envelope(
                &fixture.service,
                &tab,
                &frame,
                token,
                None,
            )
            .unwrap()
        else {
            panic!("busy input must retain its original ID")
        };
        ids.push(delivery_id);
    }
    {
        let mut state = backend.state.lock();
        state.boundary = Some(idle(&session, "boundary-nonce", 2));
        state.done = true;
    }
    poll(&fixture, &tab, &session);
    assert_eq!(
        backend.state.lock().consumed[0]
            .claims
            .iter()
            .map(|claim| claim.send_id.clone())
            .collect::<Vec<_>>(),
        ids
    );
    for id in ids {
        assert_eq!(
            fixture.service.chat_send_ledger.status(&id).unwrap().state,
            ChatSendState::Sent
        );
    }
    poll(&fixture, &tab, &session);
    assert_eq!(backend.state.lock().invocations, 1);
}

#[test]
fn unsupported_input_is_refused_before_queue_admission() {
    let (fixture, tab, _, backend) = fixture();
    for text in [
        String::new(),
        "\u{1b}[31m\u{1b}[0m".into(),
        "x".repeat(MAX_INBOUND_BYTES + 1),
        r#"<domios type="attachment" kind="image" path="C:/opaque.png"/>"#.into(),
    ] {
        let error = fixture
            .service
            .start_human_chat_send(&tab, HumanInput::composer(text), None, None)
            .unwrap_err();
        assert_eq!(
            error,
            "chat_backend_inbound_plain_text_required_before_admission"
        );
    }
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .queued(&tab)
        .unwrap()
        .is_empty());
    assert_eq!(backend.state.lock().invocations, 0);
}

#[test]
fn rebind_expires_old_never_written_input_before_busy_or_failed_metadata() {
    for outcome in [Outcome::Consumed, Outcome::MetadataUnavailable] {
        let (fixture, tab, session, backend) = fixture();
        let pending = send(&fixture, &tab, "opaque-old-generation");
        {
            let mut mux = fixture.service.mux.write();
            let target = mux.get_tab_mut(&tab).unwrap();
            target.session_binding_nonce = Some("new-nonce".into());
            target.reported_session_binding_nonce = Some("new-nonce".into());
        }
        fixture
            .service
            .ext::<Arc<super::super::TabReopenGuards>>()
            .sessions
            .lock()
            .insert(
                ("boundary-fixture".into(), session.clone()),
                Arc::new(BoundSession::new(
                    tab.clone(),
                    backend.clone(),
                    "new-nonce".into(),
                )),
            );
        backend.state.lock().outcome = outcome;
        let result = fixture.service.drain_chatbackend_inbound(&tab);
        assert_eq!(
            result.is_err(),
            matches!(outcome, Outcome::MetadataUnavailable)
        );
        let status = fixture
            .service
            .chat_send_ledger
            .status(&pending.send_id)
            .unwrap();
        assert_eq!(status.state, ChatSendState::Failed);
        assert_eq!(
            status.error.as_deref(),
            Some("chat_backend_recipient_changed_before_write")
        );
        assert!(fixture
            .service
            .pending_delivery_payloads
            .user_sends
            .queued(&tab)
            .unwrap()
            .is_empty());
        assert_eq!(backend.state.lock().invocations, 0);
    }
}

#[test]
fn refused_queue_append_preserves_the_deliverable_original() {
    use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
    for typed_follow_up in [false, true] {
        let (fixture, tab, session, backend) = fixture();
        let original = if typed_follow_up {
            "opaque-original".into()
        } else {
            "x".repeat(MAX_INBOUND_BYTES - 2)
        };
        let reservation = fixture
            .service
            .reserve_user_send(&tab, Some("edit-token".into()))
            .unwrap();
        let send_id = reservation.send_id.clone();
        fixture
            .service
            .prepare_and_admit_user_send(reservation, HumanInput::composer(&original), false)
            .unwrap();
        await_owner_idle(&fixture, &tab);
        if typed_follow_up {
            let manifest = PluginManifest::from_json_str(
                &serde_json::json!({
                    "id":"boundary-fixture", "version":"1.0.0", "displayName":"Boundary Fixture",
                    "spawn":{"readinessStrategy":{"kind":"fixed_delay","durationMs":0},"taskDelivery":"pty_input","verifySubmit":{"kind":"none"},"paste":{"untrustedAboveLines":0,"typedFollowUp":"opaque-typed-tail"}}
                })
                .to_string(),
            )
            .unwrap();
            let vm = Arc::new(
                PluginVm::from_source("boundary-fixture", "module.exports.default={};".into())
                    .unwrap(),
            );
            fixture
                .service
                .agent_registry
                .register_provider(Box::new(JsProvider::new(manifest, vm)));
        }
        let queue =
            serde_json::to_value(fixture.service.composer_send_queue(&tab).unwrap()).unwrap();
        let mut action = queue["items"][0].clone();
        action["action"] = "append".into();
        action["text"] = "opaque-addition".into();
        let error = fixture
            .service
            .change_composer_send_queue(&tab, serde_json::from_value(action).unwrap())
            .err()
            .expect("unsupported addition refused");
        assert_eq!(
            error,
            "chat_backend_inbound_plain_text_required_before_admission"
        );
        let store = &fixture.service.pending_delivery_payloads.user_sends;
        let retained = store.queued(&tab).unwrap();
        assert_eq!(retained.len(), 1);
        assert_eq!(retained[0].send_id, send_id);
        assert!(retained[0].typed_follow_up.is_none());
        assert_eq!(store.prepared(&retained[0]).unwrap(), original);
        let unchanged =
            serde_json::to_value(fixture.service.composer_send_queue(&tab).unwrap()).unwrap();
        assert_eq!(unchanged["items"][0], queue["items"][0]);
        {
            let mut state = backend.state.lock();
            state.boundary = Some(idle(&session, "boundary-nonce", 2));
            state.done = true;
        }
        poll(&fixture, &tab, &session);
        assert_eq!(backend.state.lock().consumed[0].claims[0].send_id, send_id);
        assert_eq!(backend.state.lock().consumed[0].claims[0].text, original);
        assert_eq!(
            fixture
                .service
                .chat_send_ledger
                .status(&send_id)
                .unwrap()
                .state,
            ChatSendState::Sent
        );
        assert_eq!(backend.state.lock().invocations, 1);
    }
}

#[test]
fn image_capable_chat_backend_delivers_paths_in_text_without_copying_or_inlining() {
    use codeterm_plugin::provider::AttachmentCapabilities;
    use codeterm_wire::envelope::{parse_envelope, MessageSegment};

    let (fixture, tab, session, backend) = fixture_with_attachments(AttachmentCapabilities {
        file_paths: true,
        inline_text: true,
        image_paths: true,
    });
    let workspace_dir = tempfile::tempdir().unwrap();
    let external_dir = tempfile::tempdir().unwrap();
    fixture.service.mux.write().get_tab_mut(&tab).unwrap().cwd =
        Some(workspace_dir.path().to_string_lossy().into_owned());

    let png_bytes = b"\x89PNG\r\n\x1a\nfake-image-payload";
    let external_png = external_dir.path().join("shot.png");
    std::fs::write(&external_png, png_bytes).unwrap();
    let workspace_png = workspace_dir.path().join("diagram.png");
    std::fs::write(&workspace_png, png_bytes).unwrap();

    let reservation = fixture
        .service
        .reserve_user_send(&tab, Some("img-token-1".into()))
        .unwrap();
    let send_id = reservation.send_id.clone();
    let original = format!(
        r#"<domios type="attachment" kind="image" path="{}" label="image1" /> <domios type="attachment" kind="image" path="{}" label="image2" /> describe both"#,
        external_png.display(),
        workspace_png.display()
    );
    fixture
        .service
        .prepare_and_admit_user_send(reservation, HumanInput::composer(original), false)
        .unwrap();
    await_owner_idle(&fixture, &tab);
    {
        let mut state = backend.state.lock();
        state.done = true;
        state.boundary = Some(idle(&session, "boundary-nonce", 2));
    }
    poll(&fixture, &tab, &session);

    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&send_id)
            .unwrap()
            .state,
        ChatSendState::Sent
    );
    let consumed = backend.state.lock().consumed.clone();
    assert_eq!(consumed.len(), 1);
    let delivered_text = &consumed[0].claims[0].text;
    assert!(delivered_text.contains("describe both"));
    assert!(
        consumed[0].claims[0].attachments.is_empty(),
        "path-backed images travel as tags in text with no separate attachment payload"
    );
    let paths: Vec<String> = parse_envelope(delivered_text)
        .into_iter()
        .filter_map(|segment| match segment {
            MessageSegment::Attachment { kind, path, .. } if kind == "image" => Some(path),
            _ => None,
        })
        .collect();
    assert_eq!(paths.len(), 2);
    assert_eq!(
        std::fs::canonicalize(&paths[0]).unwrap(),
        std::fs::canonicalize(&external_png).unwrap(),
        "external image keeps its path without copying into agent pad inbox"
    );
    assert_eq!(
        std::fs::canonicalize(&paths[1]).unwrap(),
        std::fs::canonicalize(&workspace_png).unwrap()
    );
    let inbox = fixture
        .temp
        .path()
        .join("runtime")
        .join("agent-pads")
        .join(&tab)
        .join("inbox");
    assert!(
        !inbox.exists(),
        "chatBackend must not copy attachments into agent pad inbox"
    );
}

#[test]
fn file_path_only_chat_backend_delivers_image_as_saved_file_path_without_inline_data() {
    use codeterm_plugin::provider::AttachmentCapabilities;
    use codeterm_wire::envelope::{parse_envelope, MessageSegment};

    let (fixture, tab, session, backend) = fixture_with_attachments(AttachmentCapabilities {
        file_paths: true,
        inline_text: true,
        image_paths: false,
    });
    let external_dir = tempfile::tempdir().unwrap();
    let png_bytes = b"\x89PNG\r\n\x1a\nfallback-image-bytes";
    let external_png = external_dir.path().join("fallback.png");
    std::fs::write(&external_png, png_bytes).unwrap();

    let reservation = fixture
        .service
        .reserve_user_send(&tab, Some("img-fallback-1".into()))
        .unwrap();
    let send_id = reservation.send_id.clone();
    let original = format!(
        r#"<domios type="attachment" kind="image" path="{}" label="image1" /> inspect file"#,
        external_png.display()
    );
    fixture
        .service
        .prepare_and_admit_user_send(reservation, HumanInput::composer(original), false)
        .unwrap();
    await_owner_idle(&fixture, &tab);
    {
        let mut state = backend.state.lock();
        state.done = true;
        state.boundary = Some(idle(&session, "boundary-nonce", 2));
    }
    poll(&fixture, &tab, &session);

    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&send_id)
            .unwrap()
            .state,
        ChatSendState::Sent
    );
    let consumed = backend.state.lock().consumed.clone();
    assert_eq!(consumed.len(), 1);
    assert!(
        consumed[0].claims[0].attachments.is_empty(),
        "host delivers saved file path in text without inline image bytes"
    );
    let paths: Vec<String> = parse_envelope(&consumed[0].claims[0].text)
        .into_iter()
        .filter_map(|segment| match segment {
            MessageSegment::Attachment { kind, path, .. } if kind == "image" => Some(path),
            _ => None,
        })
        .collect();
    assert_eq!(paths.len(), 1);
    assert_eq!(std::fs::read(&paths[0]).unwrap(), png_bytes);
}

#[test]
fn plain_text_only_chat_backend_rejects_image_attachment_before_admission() {
    let (fixture, tab, _session, backend) = fixture_with_attachments(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let img = dir.path().join("shot.png");
    std::fs::write(&img, b"\x89PNG").unwrap();
    let reservation = fixture
        .service
        .reserve_user_send(&tab, Some("plain-only-1".into()))
        .unwrap();
    let err = fixture
        .service
        .prepare_and_admit_user_send(
            reservation,
            HumanInput::composer(format!(
                r#"<domios type="attachment" kind="image" path="{}" /> check"#,
                img.display()
            )),
            false,
        )
        .err()
        .expect("chat backend without attachment capabilities must refuse image attachment");
    assert_eq!(
        err,
        "chat_backend_inbound_plain_text_required_before_admission"
    );
    assert_eq!(backend.state.lock().invocations, 0);
}

#[test]
fn top_level_missing_attachment_is_refused_while_nested_and_vanished_queued_files_stay_tolerant() {
    use codeterm_plugin::provider::AttachmentCapabilities;

    let (fixture, tab, session, backend) = fixture_with_attachments(AttachmentCapabilities {
        file_paths: true,
        inline_text: true,
        image_paths: true,
    });
    let dir = tempfile::tempdir().unwrap();

    // 1. Top-level missing image is refused before admission; missing voice with transcript is accepted.
    let missing_top = dir.path().join("missing-top.png");
    let res_missing = fixture
        .service
        .reserve_user_send(&tab, Some("top-missing-1".into()))
        .unwrap();
    let err = fixture
        .service
        .prepare_and_admit_user_send(
            res_missing,
            HumanInput::composer(format!(
                r#"<domios type="attachment" kind="image" path="{}" /> describe"#,
                missing_top.display()
            )),
            false,
        )
        .err()
        .expect("missing top-level attachment must be refused at admission");
    assert!(err.contains("missing or unreadable"), "{err}");
    assert_eq!(backend.state.lock().invocations, 0);

    let res_voice = fixture
        .service
        .reserve_user_send(&tab, Some("missing-voice-1".into()))
        .unwrap();
    let voice_send_id = res_voice.send_id.clone();
    fixture
        .service
        .prepare_and_admit_user_send(
            res_voice,
            HumanInput::composer(codeterm_wire::message_markers::voice(
                &dir.path().join("missing-audio.ogg").to_string_lossy(),
                Some("spoken words"),
                None,
            )),
            false,
        )
        .unwrap();

    // 2. Nested missing attachment inside a forwarded/quoted frame stays tolerant.
    let missing_nested = dir.path().join("deleted-quoted.png");
    let nested_input = format!(
        r#"<domios from="tab" tab="other">quoted <domios type="attachment" kind="image" path="{}" /></domios> follow up"#,
        missing_nested.display()
    );
    let res_nested = fixture
        .service
        .reserve_user_send(&tab, Some("nested-missing-1".into()))
        .unwrap();
    let nested_send_id = res_nested.send_id.clone();
    fixture
        .service
        .prepare_and_admit_user_send(res_nested, HumanInput::composer(nested_input), false)
        .unwrap();

    // 3. File that exists at admission but disappears while queued must not block or drop the batch.
    let transient = dir.path().join("vanishes-in-queue.png");
    std::fs::write(&transient, b"\x89PNG").unwrap();
    let res_vanished = fixture
        .service
        .reserve_user_send(&tab, Some("vanished-queued-1".into()))
        .unwrap();
    let vanished_send_id = res_vanished.send_id.clone();
    fixture
        .service
        .prepare_and_admit_user_send(
            res_vanished,
            HumanInput::composer(format!(
                r#"<domios type="attachment" kind="image" path="{}" /> queued"#,
                transient.display()
            )),
            false,
        )
        .unwrap();
    std::fs::remove_file(&transient).unwrap();

    await_owner_idle(&fixture, &tab);
    {
        let mut state = backend.state.lock();
        state.done = true;
        state.boundary = Some(idle(&session, "boundary-nonce", 2));
    }
    poll(&fixture, &tab, &session);

    for send_id in [&voice_send_id, &nested_send_id, &vanished_send_id] {
        assert_eq!(
            fixture
                .service
                .chat_send_ledger
                .status(send_id)
                .unwrap()
                .state,
            ChatSendState::Sent
        );
    }
    let consumed = backend.state.lock().consumed.clone();
    assert_eq!(consumed.len(), 1);
    assert_eq!(consumed[0].claims.len(), 3);
    assert!(consumed[0].claims[0].text.contains("spoken words"));
    assert!(consumed[0].claims[1]
        .text
        .contains(&missing_nested.display().to_string()));
    assert!(consumed[0].claims[2]
        .text
        .contains(&transient.display().to_string()));
}

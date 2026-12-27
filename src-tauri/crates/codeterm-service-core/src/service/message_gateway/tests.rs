use std::cell::{Cell, RefCell};

use super::*;

#[derive(Default)]
struct FakeSeam {
    enveloped: RefCell<Vec<(String, String)>>,
    texts: RefCell<Vec<(String, String)>>,
    batches: RefCell<Vec<(String, usize)>>,
    keys: RefCell<Vec<(String, String, Vec<KeyStroke>)>>,
    error: Option<String>,
    pad_file: Option<std::path::PathBuf>,
    refuse_system_notice: Cell<bool>,
}

impl FakeSeam {
    fn failing(err: &str) -> Self {
        Self {
            error: Some(err.to_string()),
            ..Default::default()
        }
    }

    fn guard(&self) -> Result<(), String> {
        match &self.error {
            Some(e) => Err(e.clone()),
            None => Ok(()),
        }
    }
}

impl DeliverySeam for FakeSeam {
    fn deliver_enveloped(
        &self,
        to_tab: &str,
        envelope: MessageEnvelope,
        body: &str,
    ) -> Result<Delivery, String> {
        let text = Messenger::from(envelope).wrap(body);
        self.enveloped
            .borrow_mut()
            .push((to_tab.to_string(), text.clone()));
        self.guard()?;
        Ok(Delivery::Pty { text })
    }

    fn deliver_enveloped_with_path(
        &self,
        to_tab: &str,
        envelope: MessageEnvelope,
        body: &str,
    ) -> Result<(Delivery, Option<std::path::PathBuf>), String> {
        self.deliver_enveloped(to_tab, envelope, body)
            .map(|delivery| (delivery, self.pad_file.clone()))
    }

    fn deliver_text(&self, tab: &str, text: &str) -> Result<(), String> {
        self.texts
            .borrow_mut()
            .push((tab.to_string(), text.to_string()));
        self.guard()
    }

    fn deliver_batch(&self, tab: &str, batch: Vec<SendBatchItem>) -> Result<(), String> {
        self.batches
            .borrow_mut()
            .push((tab.to_string(), batch.len()));
        self.guard()
    }

    fn deliver_keys(&self, tab: &str, text: &str, strokes: &[KeyStroke]) -> Result<(), String> {
        self.keys
            .borrow_mut()
            .push((tab.to_string(), text.to_string(), strokes.to_vec()));
        self.guard()
    }

    fn accepts_system_notice(&self, _target: &str) -> bool {
        !self.refuse_system_notice.get()
    }
}

#[test]
fn delivery_receipt_keeps_enveloped_pad_file_path() {
    let path = std::path::PathBuf::from("runtime/agent-pads/tab/inbox/token.md");
    let seam = FakeSeam {
        pad_file: Some(path.clone()),
        ..Default::default()
    };
    let receipt = MessageGateway::new()
        .submit(
            &seam,
            OutboundMessage {
                target: "tab".into(),
                body: MessageBody::Text {
                    body: "body".into(),
                },
                envelope: Some(MessageEnvelope::tab("sender", "source")),
                class: DeliveryClass::AgentTraffic,
                origin: MessageOrigin::LocalTab,
                idempotency_key: None,
            },
        )
        .unwrap();
    assert_eq!(receipt.pad_file, Some(path));
}

fn text_msg(target: &str, body: &str, key: Option<&str>) -> OutboundMessage {
    OutboundMessage {
        target: target.to_string(),
        body: MessageBody::Text {
            body: body.to_string(),
        },
        envelope: None,
        class: DeliveryClass::UserTurn,
        origin: MessageOrigin::ServiceToken,
        idempotency_key: key.map(|k| k.to_string()),
    }
}

#[test]
fn enveloped_submit_forwards_envelope_and_body_byte_identical() {
    let gateway = MessageGateway::new();
    let fake = FakeSeam::default();
    let envelope = MessageEnvelope::tab("Edison", "e8a0ac20");

    let msg = OutboundMessage {
        target: "p1".to_string(),
        body: MessageBody::Text {
            body: "hello".to_string(),
        },
        envelope: Some(envelope.clone()),
        class: DeliveryClass::AgentTraffic,
        origin: MessageOrigin::LocalTab,
        idempotency_key: None,
    };

    let receipt = gateway.submit(&fake, msg).unwrap();

    let calls = fake.enveloped.borrow();
    assert_eq!(calls.len(), 1, "exactly one enveloped delivery");
    assert_eq!(calls[0].0, "p1", "target forwarded unchanged");
    let parsed = codeterm_wire::domios::parse_message(&calls[0].1).expect("complete route frame");
    assert_eq!(parsed.attr("from"), Some("tab"));
    assert_eq!(parsed.body, "hello");
    assert!(fake.texts.borrow().is_empty(), "not routed to plain text");
    assert!(!receipt.dedup_hit);
    assert!(matches!(receipt.delivery, Some(Delivery::Pty { .. })));
}

#[test]
fn inbound_webhook_pebble_event_replay_is_a_noop_after_the_first_enveloped_delivery() {
    let gateway = MessageGateway::new();
    let fake = FakeSeam::default();
    let msg = OutboundMessage {
        target: "general".into(),
        body: MessageBody::Text {
            body: "focus enabled".into(),
        },
        envelope: Some(MessageEnvelope::pebble()),
        class: DeliveryClass::SystemNotice,
        origin: MessageOrigin::ServiceToken,
        idempotency_key: Some("pebble:pebble:event-1".into()),
    };

    let first = gateway.submit(&fake, msg.clone()).unwrap();
    let replay = gateway.submit(&fake, msg).unwrap();

    assert!(!first.dedup_hit);
    assert!(matches!(first.delivery, Some(Delivery::Pty { .. })));
    assert!(replay.dedup_hit);
    assert_eq!(fake.enveloped.borrow().len(), 1);
    assert_eq!(
        fake.enveloped.borrow()[0].1,
        "<domios from=\"pebble\" source=\"Pebble\">focus enabled</domios>"
    );
}

#[test]
fn plain_text_submit_matches_direct_send_text() {
    let gateway = MessageGateway::new();
    let fake = FakeSeam::default();

    gateway
        .submit(&fake, text_msg("p1", "raw body", None))
        .unwrap();

    let calls = fake.texts.borrow();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0], ("p1".to_string(), "raw body".to_string()));
    assert!(fake.enveloped.borrow().is_empty(), "not routed to envelope");
}

#[test]
fn batch_submit_forwards_to_batch_path() {
    let gateway = MessageGateway::new();
    let fake = FakeSeam::default();
    let msg = OutboundMessage {
        target: "p2".to_string(),
        body: MessageBody::Batch(vec![
            SendBatchItem {
                text: "one".to_string(),
                delay_ms: None,
            },
            SendBatchItem {
                text: "two".to_string(),
                delay_ms: Some(5),
            },
        ]),
        envelope: None,
        class: DeliveryClass::AgentTraffic,
        origin: MessageOrigin::Ui,
        idempotency_key: None,
    };

    gateway.submit(&fake, msg).unwrap();

    let calls = fake.batches.borrow();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0], ("p2".to_string(), 2));
}

#[test]
fn keys_submit_forwards_strokes() {
    let gateway = MessageGateway::new();
    let fake = FakeSeam::default();
    let msg = OutboundMessage {
        target: "p3".to_string(),
        body: MessageBody::Keys {
            text: "cmd".to_string(),
            strokes: vec![KeyStroke::Key("enter".to_string()), KeyStroke::Delay(10)],
        },
        envelope: None,
        class: DeliveryClass::RawKeys,
        origin: MessageOrigin::LocalTab,
        idempotency_key: None,
    };

    gateway.submit(&fake, msg).unwrap();

    let calls = fake.keys.borrow();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].1, "cmd");
    assert_eq!(calls[0].2.len(), 2);
}

#[test]
fn duplicate_key_returns_cached_receipt_without_second_delivery() {
    let gateway = MessageGateway::new();
    let fake = FakeSeam::default();

    let first = gateway
        .submit(&fake, text_msg("p1", "hi", Some("k1")))
        .unwrap();
    assert!(!first.dedup_hit);

    let second = gateway
        .submit(&fake, text_msg("p1", "hi", Some("k1")))
        .unwrap();
    assert!(second.dedup_hit, "replay flagged as dedup hit");

    assert_eq!(
        fake.texts.borrow().len(),
        1,
        "duplicate submit performed NO second delivery"
    );
}

#[test]
fn idempotency_scope_includes_origin_target_and_key() {
    let gateway = MessageGateway::new();
    let fake = FakeSeam::default();
    let mut different_origin = text_msg("p1", "hi", Some("k1"));
    different_origin.origin = MessageOrigin::Ui;

    gateway
        .submit(&fake, text_msg("p1", "hi", Some("k1")))
        .unwrap();
    gateway
        .submit(&fake, text_msg("p1", "hi", Some("k2")))
        .unwrap();
    gateway
        .submit(&fake, text_msg("p2", "hi", Some("k1")))
        .unwrap();
    gateway.submit(&fake, different_origin).unwrap();

    assert_eq!(
        fake.texts.borrow().len(),
        4,
        "distinct key, target, and origin scopes each deliver"
    );
}

#[test]
fn cached_error_replays_without_second_delivery() {
    let gateway = MessageGateway::new();
    let fake = FakeSeam::failing("Tab p9 not found or has no PTY");

    let first = gateway
        .submit(&fake, text_msg("p9", "hi", Some("k1")))
        .unwrap_err();
    let second = gateway
        .submit(&fake, text_msg("p9", "hi", Some("k1")))
        .unwrap_err();

    assert_eq!(first, second, "same typed error replayed");
    assert_eq!(fake.texts.borrow().len(), 1, "no second delivery attempt");
}

#[test]
fn tab_not_found_and_delivered_unverified_are_distinct() {
    let gateway = MessageGateway::new();

    let not_found = gateway
        .submit(
            &FakeSeam::failing("Tab p9 not found or has no PTY"),
            text_msg("p9", "hi", None),
        )
        .unwrap_err();
    assert!(matches!(not_found, DeliveryError::TabNotFound { .. }));

    let unverified = gateway
        .submit(
            &FakeSeam::failing("submit not confirmed after 5s; screen_tail=\"> hi\""),
            text_msg("p1", "hi", None),
        )
        .unwrap_err();
    assert!(matches!(
        unverified,
        DeliveryError::DeliveredUnverified { .. }
    ));

    assert_ne!(
        std::mem::discriminant(&not_found),
        std::mem::discriminant(&unverified),
        "the two error variants are distinct"
    );
}

#[test]
fn classify_maps_structural_markers() {
    assert!(matches!(
        classify("p", "curator_read_only: opaque".into()),
        DeliveryError::ReadOnly { .. }
    ));
    assert!(matches!(
        classify("p", "Tab p not found or has no PTY".to_string()),
        DeliveryError::TabNotFound { .. }
    ));
    assert!(matches!(
        classify("p", "Tab p closed before PTY link".to_string()),
        DeliveryError::TabNotFound { .. }
    ));
    assert!(matches!(
        classify("p", "submit not confirmed after 5s".to_string()),
        DeliveryError::DeliveredUnverified { .. }
    ));
    assert!(matches!(
        classify("p", "some other failure".to_string()),
        DeliveryError::Transport { .. }
    ));
    assert_eq!(
        classify("p", "tab_busy_refused: opaque".to_string()).to_string(),
        "tab_busy_refused: opaque"
    );
}

#[test]
fn idempotency_store_evicts_beyond_capacity() {
    let mut store = IdempotencyStore::new(2);
    let ok = |t: &str| {
        Ok(DeliveryReceipt {
            delivery: None,
            pad_file: None,
            dedup_hit: false,
            idempotency_key: Some(t.to_string()),
        })
    };
    store.put("a".to_string(), ok("a"));
    store.put("b".to_string(), ok("b"));
    store.put("c".to_string(), ok("c"));

    assert!(store.get("a").is_none(), "oldest entry evicted");
    assert!(store.get("b").is_some());
    assert!(store.get("c").is_some());
}

#[test]
fn system_notice_target_refusal_requires_a_live_agent_surface() {
    for has_identity in [false, true] {
        for booting in [false, true] {
            for chat_backend in [false, true] {
                let refused =
                    system_notice_target_refusal(has_identity, booting, chat_backend).is_some();
                assert_eq!(
                    refused,
                    !(has_identity || booting || chat_backend),
                    "identity={has_identity} booting={booting} chat_backend={chat_backend}"
                );
            }
        }
    }
}

fn notice_msg(target: &str, class: DeliveryClass, key: Option<&str>) -> OutboundMessage {
    OutboundMessage {
        target: target.to_string(),
        body: MessageBody::Text {
            body: "notice".to_string(),
        },
        envelope: Some(MessageEnvelope::codeterm_reminder("worker-lost")),
        class,
        origin: MessageOrigin::System,
        idempotency_key: key.map(str::to_string),
    }
}

#[test]
fn system_notice_to_agentless_target_is_refused_without_writing() {
    let gateway = MessageGateway::new();
    let fake = FakeSeam::default();
    fake.refuse_system_notice.set(true);

    let error = gateway
        .submit(
            &fake,
            notice_msg("shell", DeliveryClass::SystemNotice, None),
        )
        .unwrap_err();

    assert_eq!(
        error,
        DeliveryError::AgentUnavailable {
            target: "shell".into()
        }
    );
    assert!(
        !crate::service::delivery_error::DeliveryError::from_opaque("shell", error.to_string())
            .bytes_written(),
        "flattened refusal stays a zero-write classification"
    );
    assert!(fake.enveloped.borrow().is_empty());
    assert!(fake.texts.borrow().is_empty());
}

#[test]
fn curator_system_notices_are_framed_once_or_refused_without_plain_fallback() {
    for context in ["curator:round_started:7", "curator"] {
        for accepts in [false, true] {
            let gateway = MessageGateway::new();
            let seam = FakeSeam::default();
            seam.refuse_system_notice.set(!accepts);
            let body = "opaque notice payload";
            let result = gateway.submit(
                &seam,
                OutboundMessage {
                    target: "orchestrator".into(),
                    body: MessageBody::Text { body: body.into() },
                    envelope: Some(MessageEnvelope::codeterm_reminder(context)),
                    class: DeliveryClass::SystemNotice,
                    origin: MessageOrigin::System,
                    idempotency_key: None,
                },
            );
            assert!(seam.texts.borrow().is_empty());
            assert!(seam.batches.borrow().is_empty());
            assert!(seam.keys.borrow().is_empty());
            let writes = seam.enveloped.borrow();
            if accepts {
                assert!(result.is_ok());
                assert_eq!(writes.len(), 1);
                let parsed = codeterm_wire::domios::parse_message(&writes[0].1).unwrap();
                assert_eq!(parsed.attr("from"), Some("system"));
                assert_eq!(parsed.attr("context"), Some(context));
                assert_eq!(parsed.body, body);
            } else {
                assert!(result.unwrap_err().is_agent_unavailable());
                assert!(writes.is_empty());
            }
        }
    }
}

#[test]
fn agent_traffic_to_agentless_target_still_delivers() {
    let gateway = MessageGateway::new();
    let fake = FakeSeam::default();
    fake.refuse_system_notice.set(true);

    gateway
        .submit(
            &fake,
            notice_msg("shell", DeliveryClass::AgentTraffic, None),
        )
        .unwrap();

    assert_eq!(fake.enveloped.borrow().len(), 1);
}

#[test]
fn refused_system_notice_is_not_cached_for_its_idempotency_key() {
    let gateway = MessageGateway::new();
    let fake = FakeSeam::default();
    fake.refuse_system_notice.set(true);
    let msg = notice_msg("orch", DeliveryClass::SystemNotice, Some("worker-lost:k"));

    let refused = gateway.submit(&fake, msg.clone()).unwrap_err();
    assert!(refused.is_agent_unavailable());
    fake.refuse_system_notice.set(false);
    let delivered = gateway.submit(&fake, msg.clone()).unwrap();
    let replayed = gateway.submit(&fake, msg).unwrap();

    assert!(!delivered.dedup_hit, "the resubmit really delivered");
    assert!(replayed.dedup_hit, "the delivery itself is cached");
    assert_eq!(fake.enveloped.borrow().len(), 1);
}

#[test]
fn gateway_deliver_clears_waiting_for_orchestrator_only_for_parent_or_owner() {
    use crate::multiplexer::state::MultiplexerState;
    use crate::multiplexer::types::{AgentRole, TaskBinding};
    use crate::service::test_fixture::ServiceFixture;
    use serde_json::json;

    let (mut mux, orch_id) = MultiplexerState::new();
    let ws = mux.list_workspaces()[0].id.clone();
    let worker_id = mux.create_tab(&ws).unwrap();
    let peer_id = mux.create_tab(&ws).unwrap();
    mux.set_orchestrator_role(&orch_id).unwrap();
    mux.set_tab_role_kind(&worker_id, AgentRole::Worker, None, Some(&orch_id))
        .unwrap();
    mux.set_tab_role_kind(&peer_id, AgentRole::Worker, None, Some(&orch_id))
        .unwrap();
    let fixture = ServiceFixture::new(mux);
    let _worker_deliveries =
        fixture.bind_recorded_agent_recipient(&worker_id, "worker-session", "worker-nonce");

    let mut plan = crate::plan::Plan::new(
        "waiting plan".into(),
        fixture.temp.path().display().to_string(),
        crate::plan::OrchestratorRef::from_tab(&orch_id),
    );
    let mut task: crate::plan::Task = serde_json::from_value(
        json!({"id":"task-w","name":"waiting task","type":"code","status":"in_progress"}),
    )
    .unwrap();
    task.assigned_tab_id = Some(worker_id.clone());
    task.status_changed_at = 10;
    task.waiting_for_orchestrator_since = Some(20);
    plan.tasks.push(task);
    fixture.service.plan_store.save(&mut plan, 1).unwrap();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&worker_id)
        .unwrap()
        .task_binding = Some(TaskBinding {
        plan_id: Some(plan.id.clone()),
        task_id: Some("task-w".into()),
        ..Default::default()
    });

    // Unrelated peer send must not clear the waiting mark.
    fixture
        .service
        .gateway_deliver_explicit_send(
            &worker_id,
            MessageEnvelope::tab("Peer", peer_id),
            "hello",
            DeliveryClass::AgentTraffic,
            None,
        )
        .unwrap();
    assert_eq!(
        fixture.service.plan_store.get(&plan.id).unwrap().tasks[0].waiting_for_orchestrator_since,
        Some(20)
    );

    // Orchestrator reply through the shared gateway clears it.
    fixture
        .service
        .gateway_deliver_explicit_send(
            &worker_id,
            MessageEnvelope::tab("Orchestrator", orch_id),
            "go ahead",
            DeliveryClass::AgentTraffic,
            None,
        )
        .unwrap();
    assert_eq!(
        fixture.service.plan_store.get(&plan.id).unwrap().tasks[0].waiting_for_orchestrator_since,
        None
    );
}

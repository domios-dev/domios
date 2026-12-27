use super::*;

fn queued() -> (tempfile::TempDir, DelayedSendQueue, DelayedMessage) {
    let dir = tempfile::tempdir().unwrap();
    let queue = DelayedSendQueue::open(dir.path().join("delayed_send.json")).unwrap();
    let message = queue
        .enqueue(
            "tab".into(),
            None,
            None,
            "opaque body".into(),
            Some(100),
            ReminderCreator::default(),
        )
        .unwrap();
    (dir, queue, message)
}

#[test]
fn restart_returns_only_claims_that_have_not_reached_a_delivery_owner() {
    for (phase, expected) in [
        (ClaimPhase::Waiting, DelayedMessageState::Queued),
        (ClaimPhase::RuntimeWaiting, DelayedMessageState::Queued),
        (ClaimPhase::Gateway, DelayedMessageState::Unconfirmed),
        (
            ClaimPhase::RuntimeOwned {
                send_id: "send".into(),
            },
            DelayedMessageState::Sending,
        ),
        (
            ClaimPhase::NativeOwned {
                delivery_id: "delivery".into(),
            },
            DelayedMessageState::Sending,
        ),
    ] {
        let (dir, queue, message) = queued();
        let claim = DelayedClaim::for_message(&queue.claim_due(100).unwrap().remove(0));
        queue.set_claim_phase(&claim, phase.clone()).unwrap();
        let returned = queue.release_waiting_claim(&claim).unwrap();
        assert_eq!(
            returned,
            matches!(phase, ClaimPhase::Waiting | ClaimPhase::RuntimeWaiting)
        );
        drop(queue);
        let queue = DelayedSendQueue::open(dir.path().join("delayed_send.json")).unwrap();
        let restored = queue.list(None).remove(0);
        assert_eq!(restored.id, message.id);
        assert_eq!(restored.text, message.text);
        assert_eq!(restored.state, expected, "{phase:?}");
        assert_eq!(
            queue.claim_due(100).unwrap().len(),
            usize::from(expected == DelayedMessageState::Queued)
        );
    }
}

#[test]
fn waiting_for_wake_survives_two_restarts_with_the_original_identity() {
    let (dir, queue, message) = queued();
    let path = dir.path().join("delayed_send.json");
    let claim = DelayedClaim::for_message(&queue.claim_due(100).unwrap().remove(0));
    queue
        .set_claim_phase(&claim, ClaimPhase::RuntimeWaiting)
        .unwrap();
    drop(queue);
    let queue = DelayedSendQueue::open(path.clone()).unwrap();
    assert_eq!(queue.claim_due(100).unwrap()[0].id, message.id);
    drop(queue);
    let queue = DelayedSendQueue::open(path).unwrap();
    let claimed = queue.claim_due(100).unwrap().remove(0);
    assert_eq!(claimed.id, message.id);
    assert_eq!(claimed.text, message.text);
    assert!(!claimed.last_tick_unconfirmed);
    queue.finish_claimed_tick(&claim, 100, None, None).unwrap();
    assert!(queue.list(None).is_empty());
}

#[test]
fn legacy_sending_is_visible_uncertainty_and_only_explicit_resend_gets_a_new_identity() {
    let (dir, queue, message) = queued();
    queue.claim_due(100).unwrap();
    let path = dir.path().join("delayed_send.json");
    let mut file: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    file.as_object_mut().unwrap().remove("claims");
    std::fs::write(&path, serde_json::to_vec(&file).unwrap()).unwrap();
    drop(queue);
    let queue = DelayedSendQueue::open(path).unwrap();
    let uncertain = queue.list(None).remove(0);
    assert_eq!(uncertain.state, DelayedMessageState::Unconfirmed);
    assert!(uncertain.last_tick_unconfirmed);
    assert_eq!(uncertain.text, message.text);
    assert!(queue.claim_due(u64::MAX).unwrap().is_empty());
    assert!(queue
        .update(&message.id, None, Some(100), Some(false))
        .is_err());
    let explicit = queue.claim_now(&message.id).unwrap();
    assert_ne!(explicit.id, message.id);
    assert_eq!(explicit.text, message.text);
    assert!(queue.claim_now(&message.id).is_err());
    assert_eq!(queue.list(None).len(), 1);
}

#[test]
fn runtime_owner_is_sticky_and_late_completion_cannot_advance_a_new_tick() {
    let (_dir, queue, message) = queued();
    let claim = DelayedClaim::for_message(&queue.claim_due(100).unwrap().remove(0));
    queue
        .set_claim_phase(
            &claim,
            ClaimPhase::RuntimeOwned {
                send_id: "original".into(),
            },
        )
        .unwrap();
    assert_eq!(
        queue
            .set_claim_phase(&claim, ClaimPhase::RuntimeWaiting)
            .unwrap()
            .as_deref(),
        Some("original")
    );
    assert!(!queue.release_waiting_claim(&claim).unwrap());
    assert!(queue
        .set_claim_phase(
            &claim,
            ClaimPhase::RuntimeOwned {
                send_id: "replacement".into()
            }
        )
        .is_err());
    queue
        .unconfirm_claim(&claim, "opaque uncertainty".into())
        .unwrap();
    queue.finish_claimed_tick(&claim, 100, None, None).unwrap();
    assert_eq!(queue.list(None)[0].state, DelayedMessageState::Unconfirmed);
    let resent = queue.claim_now(&message.id).unwrap();
    queue.finish_claimed_tick(&claim, 100, None, None).unwrap();
    assert_eq!(queue.list(None)[0].id, resent.id);
}

#[test]
fn recurring_write_callback_and_gateway_outcome_settle_one_exact_tick() {
    let (_dir, queue, message) = queued();
    let message = queue
        .update_with_recurrence(
            &message.id,
            None,
            Some(100_000),
            None,
            Some(RecurrenceRule {
                every_ms: 60_000,
                until_ms: None,
                count: Some(3),
            }),
        )
        .unwrap();
    let claim = DelayedClaim::for_message(&queue.claim_due(100_000).unwrap().remove(0));
    queue
        .finish_claimed_tick(&claim, 100_000, None, Some(1))
        .unwrap();
    queue
        .finish_claimed_tick(&claim, 100_000, None, Some(1))
        .unwrap();
    let next = queue.list(None).remove(0);
    assert_eq!(next.tick_index, 1);
    assert_eq!(next.scheduled_at_ms, 160_000);
    assert_ne!(
        DelayedClaim::for_message(&next).delivery_key,
        claim.delivery_key
    );
    assert_eq!(next.id, message.id);
}

#[test]
fn missing_owned_receipt_after_restart_is_listed_without_re_admission() {
    let (mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let service = std::sync::Arc::new(fixture.service.clone());
    let queue = service.ext::<DelayedSendQueue>();
    let message = queue
        .enqueue(
            tab,
            None,
            None,
            "opaque body".into(),
            Some(100),
            ReminderCreator::default(),
        )
        .unwrap();
    let claim = DelayedClaim::for_message(&queue.claim_due(100).unwrap().remove(0));
    queue
        .set_claim_phase(
            &claim,
            ClaimPhase::RuntimeOwned {
                send_id: uuid::Uuid::new_v4().to_string(),
            },
        )
        .unwrap();
    let reopened = DelayedSendQueue::open(queue.path.clone()).unwrap();
    *queue.inner.lock() = std::mem::take(&mut *reopened.inner.lock());
    recover_runtime_claims(&service).unwrap();
    let listed = list_views(&service, Some(message.tab_id.clone())).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].message.id, message.id);
    assert_eq!(listed[0].message.text, message.text);
    assert_eq!(listed[0].message.state, DelayedMessageState::Unconfirmed);
    assert!(queue.claim_due(u64::MAX).unwrap().is_empty());
    assert!(service
        .pending_delivery_payloads
        .user_sends
        .records(&message.tab_id)
        .unwrap()
        .is_empty());
}

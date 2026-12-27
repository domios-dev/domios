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
        (ClaimPhase::Admitting, DelayedMessageState::Unconfirmed),
    ] {
        let (dir, queue, message) = queued();
        let claim = DelayedClaim::for_message(&queue.claim_due(100).unwrap().remove(0));
        queue.set_claim_phase(&claim, phase.clone()).unwrap();
        let returned = queue.release_waiting_claim(&claim).unwrap();
        assert_eq!(returned, matches!(phase, ClaimPhase::Waiting));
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
    queue.set_claim_phase(&claim, ClaimPhase::Waiting).unwrap();
    drop(queue);
    let queue = DelayedSendQueue::open(path.clone()).unwrap();
    assert_eq!(queue.claim_due(100).unwrap()[0].id, message.id);
    drop(queue);
    let queue = DelayedSendQueue::open(path).unwrap();
    let claimed = queue.claim_due(100).unwrap().remove(0);
    assert_eq!(claimed.id, message.id);
    assert_eq!(claimed.text, message.text);
    assert_eq!(claimed.admission_incarnation, message.admission_incarnation);
    assert!(!claimed.last_tick_unconfirmed);
    queue.finish_claimed_tick(&claim, 100, None, None).unwrap();
    assert!(queue.list(None).is_empty());
}

#[test]
fn one_damaged_claim_does_not_drop_a_neighbours_waiting_proof_and_original_is_preserved() {
    let (dir, queue, first) = queued();
    let second = queue
        .enqueue(
            "tab".into(),
            None,
            None,
            "healthy".into(),
            Some(100),
            ReminderCreator::default(),
        )
        .unwrap();
    queue.claim_due(100).unwrap();
    let path = dir.path().join("delayed_send.json");
    let mut document: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    document["claims"][&first.id]["phase"] = serde_json::json!({"invalid":true});
    let original = serde_json::to_vec(&document).unwrap();
    std::fs::write(&path, &original).unwrap();
    drop(queue);
    let queue = DelayedSendQueue::open(path.clone()).unwrap();
    let rows = queue.list(None);
    assert_eq!(
        rows.iter().find(|row| row.id == first.id).unwrap().state,
        DelayedMessageState::Unconfirmed
    );
    assert_eq!(
        rows.iter().find(|row| row.id == second.id).unwrap().state,
        DelayedMessageState::Queued
    );
    assert!(matches!(
        queue.claim_phase(&DelayedClaim::for_message(&second)),
        Some(ClaimPhase::Waiting)
    ));
    assert!(queue
        .release_waiting_claim(&DelayedClaim::for_message(&second))
        .unwrap());
    let copies = queue_file(&path).corrupt_copies();
    assert!(copies
        .iter()
        .any(|copy| std::fs::read(copy).unwrap() == original));
    let reopened = DelayedSendQueue::open(path).unwrap();
    let due = reopened.claim_due(100).unwrap();
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].id, second.id);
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
fn a_late_proven_write_settles_the_original_uncertain_record() {
    let (_dir, queue, message) = queued();
    let claim = DelayedClaim::for_message(&queue.claim_due(100).unwrap().remove(0));
    queue
        .set_claim_phase(&claim, ClaimPhase::Admitting)
        .unwrap();
    queue
        .unconfirm_claim(&claim, "opaque uncertainty".into())
        .unwrap();
    queue.finish_claimed_tick(&claim, 100, None, None).unwrap();
    assert!(queue.list(None).is_empty());
    assert!(queue.claim_now(&message.id).is_err());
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

use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::{
    messenger::{DeliveryWriteObserver, InputProvenance},
    pending_delivery_payloads::user_sends::UserSendAuthority,
    test_fixture::ServiceFixture,
};
use sha2::Digest;
use std::sync::{atomic::Ordering, Arc};

fn authority(tab: &str) -> UserSendAuthority {
    UserSendAuthority {
        tab_id: tab.into(),
        pty_id: None,
        binding_nonce: "nonce".into(),
        pty_session_generation: None,
        provider_id: "opaque".into(),
        session_id: Some("thread".into()),
        observed_session_id: Some("thread".into()),
        prelaunch: false,
    }
}

fn admit(svc: &ServiceState, claim: &DelayedClaim, tab: &str, native: bool) -> String {
    admit_text(svc, claim, tab, native, "opaque body")
}

fn admit_text(
    svc: &ServiceState,
    claim: &DelayedClaim,
    tab: &str,
    native: bool,
    text: &str,
) -> String {
    let observer = DeliveryWriteObserver::Delayed {
        claim: claim.clone(),
    };
    if native {
        let payload = crate::service::messenger::AgentDeliveryPayload {
            durable_delivery: None,
            trace_id: None,
            transport: crate::service::messenger::Messenger::from(
                crate::service::messenger::MessageEnvelope::from_codeterm()
                    .id(Some(claim.delivery_key.clone())),
            )
            .framed_delivery(text),
            observer: Some(observer),
            idempotency_key: Some(claim.delivery_key.clone()),
            expected_pty_id: None,
            expected_session_id: None,
            expected_binding_nonce: None,
        };
        svc.pending_delivery_payloads
            .agent_deliveries
            .enqueue(
                tab,
                &serde_json::to_string(&payload).unwrap(),
                Some(format!("message:{}", claim.delivery_key)),
            )
            .unwrap()
    } else {
        let store = &svc.pending_delivery_payloads.user_sends;
        let reservation = store
            .reserve(
                authority(tab),
                Some(format!("runtime-envelope:{}", claim.delivery_key)),
                || svc.chat_send_ledger.reserve_identity(),
            )
            .unwrap();
        let record = store
            .admit_runtime_envelope(&reservation, text, Some(observer), InputProvenance::Local)
            .unwrap();
        record.send_id
    }
}

mod mutation;
mod review;

#[test]
fn crash_after_durable_admission_without_any_later_delayed_save_adopts_the_one_runtime_or_native_owner(
) {
    for native in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let (mux, tab) = MultiplexerState::new();
        let (message, claim, owner, snapshot) = {
            let fixture = ServiceFixture::new_at(mux, dir.path());
            let svc = Arc::new(fixture.service.clone());
            let queue = svc.ext::<DelayedSendQueue>();
            let message = queue
                .enqueue(
                    tab.clone(),
                    None,
                    None,
                    "opaque body".into(),
                    Some(100),
                    ReminderCreator::default(),
                )
                .unwrap();
            let claim = DelayedClaim::for_message(&queue.claim_due(100).unwrap().remove(0));
            queue
                .set_claim_phase(&claim, ClaimPhase::Admitting)
                .unwrap();
            let before = std::fs::read(&queue.path).unwrap();
            let owner = admit(&svc, &claim, &tab, native);
            assert_eq!(std::fs::read(&queue.path).unwrap(), before);
            let snapshot = svc.mux.read().to_session_snapshot();
            (message, claim, owner, snapshot)
        };
        let fixture = ServiceFixture::new_at(
            MultiplexerState::from_session_snapshot(&snapshot),
            dir.path(),
        );
        let svc = Arc::new(fixture.service.clone());
        svc.pending_delivery_payloads
            .user_sends
            .tab(&tab)
            .running
            .store(true, Ordering::Release);
        assert!(svc
            .pending_delivery_payloads
            .agent_deliveries
            .start_worker(&tab));
        let queue = svc.ext::<DelayedSendQueue>();
        assert_eq!(queue.list(None)[0].state, DelayedMessageState::Unconfirmed);
        assert!(claim_manual(&svc, &message.id).unwrap().is_none());
        recover(&svc);
        assert_eq!(queue.list(None)[0].id, message.id);
        assert_eq!(queue.list(None)[0].state, DelayedMessageState::Sending);
        assert!(claim_manual(&svc, &message.id).unwrap().is_none());
        if native {
            let store = &svc.pending_delivery_payloads.agent_deliveries;
            let records = store.records(&tab).unwrap();
            assert_eq!(records.len(), 1);
            assert_eq!(records[0].id, owner);
            assert!(store.claim(&tab, &owner).unwrap());
            assert!(!store.claim(&tab, &owner).unwrap());
            assert!(store.complete_written(&tab, &owner).unwrap());
        } else {
            let store = &svc.pending_delivery_payloads.user_sends;
            let records = store.records(&tab).unwrap();
            assert_eq!(records.len(), 1);
            assert_eq!(records[0].send_id, owner);
            let carried = store
                .carry_held_send(&records[0], authority(&tab))
                .unwrap()
                .unwrap();
            assert_eq!(carried.send_id, owner);
            assert!(store.claim(&carried, Some("thread")).unwrap());
            assert!(!store.claim(&carried, Some("thread")).unwrap());
        }
        queue
            .unconfirm_claim(&claim, "late transport uncertainty".into())
            .unwrap();
        svc.record_runtime_delivery_written(&tab, &owner, DeliveryWriteObserver::Delayed { claim });
        assert!(queue.list(None).is_empty());
        assert!(claim_manual(&svc, &message.id).is_err());
    }
}

#[test]
fn recovery_failure_keeps_that_record_visible_and_does_not_skip_the_next_owner() {
    let dir = tempfile::tempdir().unwrap();
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new_at(mux, dir.path());
    let svc = Arc::new(fixture.service.clone());
    let queue = svc.ext::<DelayedSendQueue>();
    let bad = queue
        .enqueue(
            "corrupt-owner".into(),
            None,
            None,
            "first".into(),
            Some(100),
            ReminderCreator::default(),
        )
        .unwrap();
    let good = queue
        .enqueue(
            tab.clone(),
            None,
            None,
            "second".into(),
            Some(100),
            ReminderCreator::default(),
        )
        .unwrap();
    for message in queue.claim_due(100).unwrap() {
        queue
            .set_claim_phase(&DelayedClaim::for_message(&message), ClaimPhase::Admitting)
            .unwrap();
    }
    let key = sha2::Sha256::digest(b"corrupt-owner");
    let path = dir
        .path()
        .join("user-send-payloads")
        .join(format!("{key:x}"))
        .join("index.json");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, b"invalid fixture index").unwrap();
    let claim = DelayedClaim::for_message(&good);
    let owner = admit(&svc, &claim, &tab, true);
    assert!(svc
        .pending_delivery_payloads
        .agent_deliveries
        .start_worker(&tab));
    recover(&svc);
    let rows = queue.list(None);
    assert_eq!(
        rows.iter().find(|row| row.id == bad.id).unwrap().state,
        DelayedMessageState::Unconfirmed
    );
    assert_eq!(
        rows.iter().find(|row| row.id == good.id).unwrap().state,
        DelayedMessageState::Sending
    );
    assert!(claim_manual(&svc, &bad.id).is_err());
    assert_eq!(
        svc.pending_delivery_payloads
            .agent_deliveries
            .records(&tab)
            .unwrap()[0]
            .id,
        owner
    );
    assert_eq!(rows.len(), 2);
}

#[test]
fn in_flight_runtime_preparation_also_blocks_an_independent_resend() {
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let svc = Arc::new(fixture.service.clone());
    let queue = svc.ext::<DelayedSendQueue>();
    let message = queue
        .enqueue(
            tab.clone(),
            None,
            None,
            "opaque".into(),
            Some(100),
            ReminderCreator::default(),
        )
        .unwrap();
    let claim = DelayedClaim::for_message(&queue.claim_due(100).unwrap().remove(0));
    queue
        .set_claim_phase(&claim, ClaimPhase::Admitting)
        .unwrap();
    queue
        .unconfirm_claim(&claim, "pending admission".into())
        .unwrap();
    let reservation = svc
        .pending_delivery_payloads
        .user_sends
        .reserve(
            authority(&tab),
            Some(format!("runtime-envelope:{}", claim.delivery_key)),
            || svc.chat_send_ledger.reserve_identity(),
        )
        .unwrap();
    assert!(claim_manual(&svc, &message.id).unwrap().is_none());
    assert_eq!(queue.list(None)[0].id, message.id);
    assert_eq!(queue.list(None)[0].state, DelayedMessageState::Unconfirmed);
    drop(reservation);
    assert!(claim_manual(&svc, &message.id).unwrap().is_some());
    assert_ne!(queue.list(None)[0].id, message.id);
}

#[test]
fn native_owner_remains_discoverable_after_its_payload_is_retired_and_store_reopened() {
    let dir = tempfile::tempdir().unwrap();
    let (mux, tab) = MultiplexerState::new();
    let (message, owner, snapshot) = {
        let fixture = ServiceFixture::new_at(mux, dir.path());
        let svc = Arc::new(fixture.service.clone());
        let queue = svc.ext::<DelayedSendQueue>();
        let message = queue
            .enqueue(
                tab.clone(),
                None,
                None,
                "opaque body".into(),
                Some(100),
                ReminderCreator::default(),
            )
            .unwrap();
        let claim = DelayedClaim::for_message(&queue.claim_due(100).unwrap().remove(0));
        queue
            .set_claim_phase(&claim, ClaimPhase::Admitting)
            .unwrap();
        let owner = admit(&svc, &claim, &tab, true);
        let store = &svc.pending_delivery_payloads.agent_deliveries;
        assert!(store.claim(&tab, &owner).unwrap());
        assert!(store.complete_written(&tab, &owner).unwrap());
        assert!(store.records(&tab).unwrap().is_empty());
        let snapshot = svc.mux.read().to_session_snapshot();
        (message, owner, snapshot)
    };
    let fixture = ServiceFixture::new_at(
        MultiplexerState::from_session_snapshot(&snapshot),
        dir.path(),
    );
    let svc = Arc::new(fixture.service.clone());
    let retained = lookup(&svc, &message).unwrap().unwrap();
    assert!(!retained.live);
    let status = retained.status.unwrap();
    assert_eq!(status.send_id, owner);
    assert_eq!(status.state, ChatSendState::Unknown);
    recover(&svc);
    assert_eq!(
        fixture.service.ext::<DelayedSendQueue>().list(None)[0].state,
        DelayedMessageState::Unconfirmed,
    );
}

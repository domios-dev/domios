use super::*;
use crate::service::stop_execution::StopOrigin;

fn report(store: &UserSendStore, sequence: u64) -> UserSendRecord {
    let reservation = store
        .reserve(
            authority(),
            Some(format!("runtime-envelope:{sequence}")),
            || (uuid::Uuid::new_v4().to_string(), sequence),
        )
        .unwrap();
    let record = store.admit(&reservation, "opaque", "opaque", None).unwrap();
    assert!(!record.is_person_message());
    record
}

#[test]
fn agent_hold_and_its_release_survive_restart_with_the_same_ids_and_order() {
    let dir = tempfile::tempdir().unwrap();
    let store = UserSendStore::open(dir.path()).unwrap();
    let first = report(&store, 1);
    let second = report(&store, 2);
    store.record_stop_origin("tab", StopOrigin::Agent).unwrap();
    assert_eq!(
        store
            .hold_queued_envelopes_on_stop_from("tab", StopOrigin::Agent)
            .unwrap(),
        [first.send_id.clone(), second.send_id.clone()]
    );
    drop(store);
    let store = UserSendStore::open(dir.path()).unwrap();
    assert!(store
        .queued("tab")
        .unwrap()
        .iter()
        .all(|r| r.held_after_stop && r.stop_reason() == "stopped_by_agent"));
    let correction = admit(&store, 3);
    drop(store);
    let store = UserSendStore::open(dir.path()).unwrap();
    let queue = store.queued("tab").unwrap();
    assert_eq!(
        queue.iter().map(|r| &r.send_id).collect::<Vec<_>>(),
        [&first.send_id, &second.send_id, &correction.send_id]
    );
    assert!(queue.iter().all(|r| !r.held_after_stop));
    for r in &queue[..2] {
        assert!(r.released_agent_stop());
    }
    assert!(!queue[2].released_agent_stop());
    let carried = store
        .carry_held_send(&queue[0], next_launch())
        .unwrap()
        .unwrap();
    assert!(carried.released_agent_stop());
    assert!(store.claim(&carried, "session").unwrap());
    assert!(!store.claim(&carried, "session").unwrap());
}

#[test]
fn legacy_or_person_hold_is_not_weakened_by_an_agent_stop_or_a_new_agent_message() {
    for explicit in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let store = UserSendStore::open(dir.path()).unwrap();
        let legacy = report(&store, 1);
        if explicit {
            store.record_stop_origin("tab", StopOrigin::Person).unwrap();
        }
        store.hold_queued_envelopes_on_stop("tab").unwrap();
        drop(store);
        let store = UserSendStore::open(dir.path()).unwrap();
        store.record_stop_origin("tab", StopOrigin::Agent).unwrap();
        report(&store, 2);
        let held = store
            .queued("tab")
            .unwrap()
            .into_iter()
            .find(|r| r.send_id == legacy.send_id)
            .unwrap();
        assert!(held.held_after_stop);
        assert_eq!(held.stop_reason(), "stopped_by_person");
        assert!(!held.released_agent_stop());
        assert_eq!(
            store.release_held_after_stop("tab").unwrap(),
            [legacy.send_id.clone()]
        );
        store.record_stop_origin("tab", StopOrigin::Agent).unwrap();
        assert!(store
            .hold_queued_envelopes_on_stop_from("tab", StopOrigin::Agent)
            .unwrap()
            .contains(&legacy.send_id));
        report(&store, 3);
        assert!(store
            .queued("tab")
            .unwrap()
            .iter()
            .all(|r| !r.held_after_stop));
    }
}

#[test]
fn person_stop_upgrades_an_agent_hold_and_a_correction_racing_the_hold_is_not_held_again() {
    for origin in [StopOrigin::Agent, StopOrigin::Person] {
        let dir = tempfile::tempdir().unwrap();
        let store = UserSendStore::open(dir.path()).unwrap();
        let first = report(&store, 1);
        store.record_stop_origin("tab", StopOrigin::Agent).unwrap();
        store
            .hold_queued_envelopes_on_stop_from("tab", StopOrigin::Agent)
            .unwrap();
        if origin == StopOrigin::Person {
            store.record_stop_origin("tab", origin).unwrap();
        }
        let correction = report(&store, 2);
        store
            .hold_queued_envelopes_on_stop_from("tab", origin)
            .unwrap();
        let queue = store.queued("tab").unwrap();
        let old = queue.iter().find(|r| r.send_id == first.send_id).unwrap();
        let fresh = queue
            .iter()
            .find(|r| r.send_id == correction.send_id)
            .unwrap();
        assert_eq!(old.held_after_stop, origin == StopOrigin::Person);
        assert_eq!(fresh.held_after_stop, origin == StopOrigin::Person);
    }
}

#[test]
fn late_unread_proof_keeps_the_origin_and_observes_a_correction_already_admitted() {
    for corrected in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let store = UserSendStore::open(dir.path()).unwrap();
        let old = report(&store, 1);
        assert!(store.claim(&old, "session").unwrap());
        store.finish_handoff(&old, false).unwrap();
        store.record_stop_origin("tab", StopOrigin::Agent).unwrap();
        if corrected {
            report(&store, 2);
        }
        let result = store
            .commit_withdrawn_requeue("tab", &old.send_id, "old-nonce")
            .unwrap();
        let WithdrawnRequeue::HeldEnvelope(record) = result else {
            panic!("proven unread report")
        };
        assert_eq!(record.stop_reason(), "stopped_by_agent");
        assert_eq!(record.held_after_stop, !corrected);
        assert_eq!(record.released_agent_stop(), corrected);
        if !corrected {
            report(&store, 2);
        }
        let restored = UserSendStore::open(dir.path()).unwrap();
        assert!(restored
            .queued("tab")
            .unwrap()
            .iter()
            .all(|r| !r.held_after_stop));
    }
}

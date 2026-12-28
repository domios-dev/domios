use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::chat_send_transaction::ChatSendState;
use crate::service::messenger::InputProvenance;
use crate::service::pending_delivery_payloads::user_sends::queue::{
    QueuedSendAction, QueuedSendKey, QueuedSendOutcome,
};
use crate::service::test_fixture::ServiceFixture;

fn fixture(mux: MultiplexerState, dir: &Path, tab: &str) -> ServiceFixture {
    let fixture = ServiceFixture::new_at(mux, dir);
    fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .tab(tab)
        .running
        .store(true, Ordering::Release);
    assert!(fixture
        .service
        .pending_delivery_payloads
        .agent_deliveries
        .start_worker(tab));
    fixture
}

fn admit(svc: &ServiceContext, tab: &str, report: bool, seq: u64) -> UserSendRecord {
    let store = &svc.pending_delivery_payloads.user_sends;
    let authority = UserSendAuthority {
        tab_id: tab.into(),
        pty_id: None,
        binding_nonce: "nonce".into(),
        pty_session_generation: None,
        provider_id: "opaque".into(),
        session_id: Some("thread".into()),
        observed_session_id: Some("thread".into()),
        prelaunch: false,
    };
    let token = if report {
        format!("runtime-envelope:report-{seq}")
    } else {
        format!("owner-{seq}")
    };
    let mut reservation = store
        .reserve(authority, Some(token), || {
            svc.chat_send_ledger.reserve_identity()
        })
        .unwrap();
    if !report {
        reservation.composer_pipeline = Some(false);
    }
    let record = store
        .admit_runtime_envelope(
            &reservation,
            &format!("opaque-{seq}"),
            None,
            InputProvenance::Local,
        )
        .unwrap();
    svc.chat_send_ledger.admit_user(&record);
    svc.provider_limit_joined(tab).unwrap();
    record
}

#[test]
fn old_and_new_owner_messages_and_reports_keep_the_hold_and_reason_after_restart() {
    let dir = tempfile::tempdir().unwrap();
    let (mux, tab) = MultiplexerState::new();
    let until = crate::delayed_send::now_ms() + 90_000;
    let (snapshot, ids) = {
        let fixture = fixture(mux, dir.path(), &tab);
        let svc = &fixture.service;
        let first = admit(svc, &tab, false, 1);
        svc.arm_provider_limit(&tab, until, None).unwrap();
        let report = admit(svc, &tab, true, 2);
        let owner = admit(svc, &tab, false, 3);
        let records = [first, report, owner];
        for record in &records {
            let status = svc.chat_send_ledger.status(&record.send_id).unwrap();
            assert_eq!(status.state, ChatSendState::Pending);
            assert_eq!(
                status.pending_reason,
                Some(format!("provider_limit_until:{until}"))
            );
            assert!(!svc
                .pending_delivery_payloads
                .user_sends
                .claim(record, Some("thread"))
                .unwrap());
        }
        assert!(
            matches!(svc.drain_user_owner(&tab).unwrap(), crate::service::parked_user_delivery::UserDrain::LimitHold(at) if at == until)
        );
        let snapshot = svc.mux.read().to_session_snapshot();
        (snapshot, records.map(|record| record.send_id))
    };
    let restored = fixture(
        MultiplexerState::from_session_snapshot(&snapshot),
        dir.path(),
        &tab,
    );
    let svc = &restored.service;
    svc.restore_durable_user_statuses(&tab).unwrap();
    let store = &svc.pending_delivery_payloads.user_sends;
    let records = store.records(&tab).unwrap();
    assert_eq!(
        records
            .iter()
            .map(|record| record.send_id.clone())
            .collect::<Vec<_>>(),
        ids
    );
    for record in &records {
        assert_eq!(
            svc.chat_send_ledger
                .status(&record.send_id)
                .unwrap()
                .pending_reason,
            Some(format!("provider_limit_until:{until}"))
        );
    }
    assert!(svc
        .change_composer_send_queue_with_origin(
            &tab,
            QueuedSendAction::SendNow { until },
            crate::service::messenger::WorkOrigin::Foreign
        )
        .is_err());
    assert_eq!(svc.provider_limit_until(&tab).unwrap(), Some(until));
    assert!(matches!(
        svc.change_composer_send_queue(&tab, QueuedSendAction::SendNow { until })
            .unwrap(),
        QueuedSendOutcome::Released
    ));
    for record in &records {
        let record = store
            .carry_held_send(record, record.authority.clone())
            .unwrap()
            .unwrap();
        assert!(store.claim(&record, Some("thread")).unwrap());
        assert!(!store.claim(&record, Some("thread")).unwrap());
    }
}

#[test]
fn take_back_cancels_only_its_original_and_stop_converts_the_remaining_hold_durably() {
    let dir = tempfile::tempdir().unwrap();
    let (mux, tab) = MultiplexerState::new();
    let snapshot = {
        let fixture = fixture(mux, dir.path(), &tab);
        let svc = &fixture.service;
        svc.arm_provider_limit(&tab, crate::delayed_send::now_ms() + 90_000, None)
            .unwrap();
        let first = admit(svc, &tab, false, 1);
        let report = admit(svc, &tab, true, 2);
        let key = QueuedSendKey {
            send_id: first.send_id.clone(),
            correlation_id: first.client_token.clone().unwrap(),
            version: 0,
        };
        assert!(matches!(
            svc.change_composer_send_queue(&tab, QueuedSendAction::Cancel { key })
                .unwrap(),
            QueuedSendOutcome::Cancelled
        ));
        assert!(svc.provider_limit_until(&tab).unwrap().is_some());
        assert!(!svc
            .pending_delivery_payloads
            .user_sends
            .claim(&first, Some("thread"))
            .unwrap());
        assert_eq!(
            svc.pending_delivery_payloads
                .user_sends
                .records(&tab)
                .unwrap()[0]
                .send_id,
            report.send_id
        );
        svc.release_provider_limit(&tab, crate::service::stop_execution::StopOrigin::Person)
            .unwrap();
        assert!(
            svc.pending_delivery_payloads
                .user_sends
                .records(&tab)
                .unwrap()[0]
                .held_after_stop
        );
        let snapshot = svc.mux.read().to_session_snapshot();
        snapshot
    };
    let restored = fixture(
        MultiplexerState::from_session_snapshot(&snapshot),
        dir.path(),
        &tab,
    );
    let store = &restored.service.pending_delivery_payloads.user_sends;
    assert!(store.provider_limit(&tab).unwrap().is_none());
    assert!(store.records(&tab).unwrap()[0].held_after_stop);
    assert_eq!(store.release_held_after_stop(&tab).unwrap().len(), 1);
}

#[test]
fn stale_deadline_cannot_clear_a_newer_limit_and_expired_hold_releases_without_replay() {
    let dir = tempfile::tempdir().unwrap();
    let (mux, tab) = MultiplexerState::new();
    let fixture = fixture(mux, dir.path(), &tab);
    let svc = &fixture.service;
    let until = crate::delayed_send::now_ms() + 90_000;
    svc.arm_provider_limit(&tab, until, None).unwrap();
    let record = admit(svc, &tab, false, 1);
    let store = &svc.pending_delivery_payloads.user_sends;
    let old = store.provider_limit(&tab).unwrap().unwrap();
    svc.arm_provider_limit(&tab, until + 90_000, None).unwrap();
    assert!(!store
        .set_provider_limit(&tab, None, None, Some(&old), None)
        .unwrap());
    assert_eq!(
        svc.provider_limit_until(&tab).unwrap(),
        Some(until + 90_000)
    );
    assert!(matches!(
        svc.change_composer_send_queue(&tab, QueuedSendAction::SendNow { until })
            .unwrap(),
        QueuedSendOutcome::Unavailable
    ));
    assert_eq!(
        svc.provider_limit_until(&tab).unwrap(),
        Some(until + 90_000)
    );
    let mut expired = store.provider_limit(&tab).unwrap().unwrap();
    expired.until = 1;
    store
        .set_provider_limit(&tab, Some(expired), None, None, None)
        .unwrap();
    assert_eq!(svc.project_provider_limit(&tab).unwrap(), None);
    assert!(store.claim(&record, Some("thread")).unwrap());
    assert!(!store.claim(&record, Some("thread")).unwrap());
}

#[test]
fn a_selected_account_or_provider_change_releases_only_after_session_authentication() {
    for account_switch in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let (mux, tab) = MultiplexerState::new();
        let fixture = fixture(mux, dir.path(), &tab);
        let svc = &fixture.service;
        {
            let mut mux = svc.mux.write();
            let target = mux.get_tab_mut(&tab).unwrap();
            target.agent_type = Some("opaque".into());
            target.agent_session_id = Some("thread".into());
            target.session_binding_nonce = Some("nonce".into());
            target.reported_session_binding_nonce = Some("nonce".into());
        }
        let until = crate::delayed_send::now_ms() + 90_000;
        let account = crate::service::provider_accounts::selected_account(
            svc.mux.read().get_tab(&tab).unwrap(),
        )
        .to_owned();
        svc.arm_provider_limit(&tab, until, Some(("nonce", "opaque", &account)))
            .unwrap();
        {
            let mut mux = svc.mux.write();
            let target = mux.get_tab_mut(&tab).unwrap();
            target.reported_session_binding_nonce = None;
            if account_switch {
                target.restorable_launch.account_id = Some("other".into());
            } else {
                target.agent_type = Some("other".into());
            }
        }
        assert_eq!(svc.provider_limit_until(&tab).unwrap(), Some(until));
        svc.mux
            .write()
            .get_tab_mut(&tab)
            .unwrap()
            .reported_session_binding_nonce = Some("nonce".into());
        assert_eq!(svc.provider_limit_until(&tab).unwrap(), None);
        assert!(svc
            .arm_provider_limit(&tab, until, Some(("retired-nonce", "opaque", "other")))
            .is_err());
        assert_eq!(svc.provider_limit_until(&tab).unwrap(), None);
    }
}

#[test]
fn closing_the_tab_wakes_its_parked_deadline_owner_and_revokes_the_payload() {
    let dir = tempfile::tempdir().unwrap();
    let (mux, tab) = MultiplexerState::new();
    let fixture = fixture(mux, dir.path(), &tab);
    let svc = &fixture.service;
    svc.arm_provider_limit(&tab, crate::delayed_send::now_ms() + 90_000, None)
        .unwrap();
    let record = admit(svc, &tab, false, 1);
    let store = &svc.pending_delivery_payloads.user_sends;
    let owner = store.tab(&tab);
    let events = owner.dispatch_events.subscribe();
    store.purge_closed_tab(&tab).unwrap();
    assert!(events.has_changed().unwrap());
    assert!(owner.revoked.load(Ordering::Acquire));
    assert!(store.claim(&record, Some("thread")).is_err());
}

#[test]
fn wall_clock_forward_or_resume_releases_but_backward_preserves_the_armed_deadline() {
    let dir = tempfile::tempdir().unwrap();
    let (mux, tab) = MultiplexerState::new();
    let fixture = fixture(mux, dir.path(), &tab);
    let svc = &fixture.service;
    let now = crate::delayed_send::now_ms();
    let until = now + 90_000;
    svc.arm_provider_limit(&tab, until, None).unwrap();
    let record = admit(svc, &tab, false, 1);
    let store = &svc.pending_delivery_payloads.user_sends;
    let before = store.provider_limit(&tab).unwrap();
    assert_eq!(
        svc.provider_limit_until_at(&tab, now - 8 * 24 * 60 * 60 * 1000)
            .unwrap(),
        Some(until)
    );
    assert_eq!(store.provider_limit(&tab).unwrap(), before);
    assert!(!store.claim(&record, Some("thread")).unwrap());
    assert_eq!(
        svc.provider_limit_until_at(&tab, until + 3_600_000)
            .unwrap(),
        None
    );
    assert!(store.claim(&record, Some("thread")).unwrap());
    assert!(!store.claim(&record, Some("thread")).unwrap());
}

#[test]
fn a_limit_converted_by_stop_keeps_its_actor_and_only_an_agent_stop_releases_on_admission() {
    use crate::service::stop_execution::StopOrigin;
    for origin in [StopOrigin::Person, StopOrigin::Agent] {
        let dir = tempfile::tempdir().unwrap();
        let (mux, tab) = MultiplexerState::new();
        let fixture = fixture(mux, dir.path(), &tab);
        let svc = &fixture.service;
        let first = admit(svc, &tab, false, 1);
        let report = admit(svc, &tab, true, 2);
        svc.arm_provider_limit(&tab, crate::delayed_send::now_ms() + 90_000, None)
            .unwrap();
        let store = &svc.pending_delivery_payloads.user_sends;
        store.record_stop_origin(&tab, origin).unwrap();
        svc.release_provider_limit(&tab, origin).unwrap();
        assert!(store.provider_limit(&tab).unwrap().is_none());
        assert!(store
            .queued(&tab)
            .unwrap()
            .iter()
            .all(|r| r.held_after_stop));
        admit(svc, &tab, false, 3);
        for id in [&first.send_id, &report.send_id] {
            let records = store.queued(&tab).unwrap();
            let held = records.iter().find(|r| &r.send_id == id).unwrap();
            assert_eq!(held.held_after_stop, origin == StopOrigin::Person);
            assert_eq!(
                held.stop_reason(),
                if origin == StopOrigin::Agent {
                    "stopped_by_agent"
                } else {
                    "stopped_by_person"
                }
            );
        }
    }
}

use super::super::sync_fixture::{runtime_fixture_without_remote_history, RUNTIME_FIXTURE_SOURCE};
use super::*;
use std::sync::atomic::Ordering;
use std::time::Duration;

fn last_runtime_state_payload(fixture: &crate::service::test_fixture::ServiceFixture) -> Value {
    fixture
        .ui
        .0
        .lock()
        .iter()
        .rev()
        .find(|(event, _)| event == "agent-runtime-state")
        .map(|(_, payload)| payload.clone())
        .expect("agent-runtime-state event emitted")
}

fn last_runtime_state_event(fixture: &crate::service::test_fixture::ServiceFixture) -> Value {
    last_runtime_state_payload(fixture)["state"].clone()
}

#[test]
fn a_retired_login_publication_cannot_overwrite_the_replacement_runtime_epoch() {
    let (fixture, id, _peer, _cleanup) =
        runtime_fixture_without_remote_history(RUNTIME_FIXTURE_SOURCE);
    let session = for_tab(&id).unwrap();
    let next_epoch = session.context.lock().epoch + 1;
    let (entered, release) = hold_publication_for_test(&id);
    let owner = fixture.service.clone();
    let target = id.clone();
    let old = session.clone();
    let publisher = std::thread::spawn(move || publish(&owner, &target, &old));
    entered.recv_timeout(Duration::from_secs(10)).unwrap();
    session.gate.close();
    let replacement = serde_json::json!({"state":"loginPending","epoch":next_epoch,"login":{"status":"pending","loginId":"replacement"}});
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&id)
        .unwrap()
        .agent_runtime_state = Some(replacement.clone());
    release.send(()).unwrap();
    publisher.join().unwrap();
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&id)
            .unwrap()
            .agent_runtime_state
            .as_ref(),
        Some(&replacement)
    );
}

#[test]
fn stale_masked_loading_publication_cannot_overwrite_newer_degraded() {
    let (fixture, id, _peer, _cleanup) =
        runtime_fixture_without_remote_history(RUNTIME_FIXTURE_SOURCE);
    let session = for_tab(&id).unwrap();
    let epoch = session.state.lock().epoch;
    session
        .state
        .lock()
        .degrade(epoch, &RuntimeFailure::Deadline);
    session
        .update_recovery_available
        .store(true, Ordering::Release);

    let (entered, release) = hold_publication_for_test(&id);
    let owner = fixture.service.clone();
    let target = id.clone();
    let stale_session = session.clone();
    let stale_publisher = std::thread::spawn(move || {
        publish(&owner, &target, &stale_session);
    });
    entered.recv_timeout(Duration::from_secs(10)).unwrap();

    session
        .update_recovery_available
        .store(false, Ordering::Release);
    publish_degraded(&fixture.service, &id, &session);

    release.send(()).unwrap();
    stale_publisher.join().unwrap();

    let tab = fixture.service.mux.read().get_tab(&id).unwrap().clone();
    let state = tab.agent_runtime_state.as_ref().unwrap();
    assert_eq!(state["state"], "degraded");
    assert!(state["reason"]
        .as_str()
        .is_some_and(|reason| !reason.is_empty()));
    assert!(!tab.agent_booting);
    assert_eq!(last_runtime_state_event(&fixture)["state"], "degraded");
}

#[test]
fn stale_working_turn_publication_cannot_overwrite_finished_idle_turn() {
    let (fixture, id, _peer, _cleanup) =
        runtime_fixture_without_remote_history(RUNTIME_FIXTURE_SOURCE);
    let session = for_tab(&id).unwrap();
    session.state.lock().working(false, 10_000, None);

    let (entered, release) = hold_publication_for_test(&id);
    let owner = fixture.service.clone();
    let target = id.clone();
    let stale_session = session.clone();
    let stale_publisher = std::thread::spawn(move || {
        publish(&owner, &target, &stale_session);
    });
    entered.recv_timeout(Duration::from_secs(10)).unwrap();

    assert!(session.state.lock().completed(12_500, None));
    publish(&fixture.service, &id, &session);

    release.send(()).unwrap();
    stale_publisher.join().unwrap();

    let tab = fixture.service.mux.read().get_tab(&id).unwrap().clone();
    let state = tab.agent_runtime_state.as_ref().unwrap();
    assert_eq!(state["state"], "loaded");
    assert!(state["active_turn_started_at_ms"].is_null());
    assert_eq!(state["last_turn_duration_ms"], 2500);
    let emitted = last_runtime_state_event(&fixture);
    assert_eq!(emitted["state"], "loaded");
    assert!(emitted["active_turn_started_at_ms"].is_null());
    assert_eq!(emitted["last_turn_duration_ms"], 2500);
}

#[test]
fn lifecycle_publication_overtaken_by_two_controls_commits_final_snapshot_and_booting() {
    let (fixture, id, _peer, _cleanup) =
        runtime_fixture_without_remote_history(RUNTIME_FIXTURE_SOURCE);
    let session = for_tab(&id).unwrap();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&id)
        .unwrap()
        .agent_booting = true;
    let epoch = session.state.lock().epoch;
    session
        .state
        .lock()
        .degrade(epoch, &RuntimeFailure::Deadline);

    let (entered, release) = hold_publication_for_test(&id);
    let owner = fixture.service.clone();
    let target = id.clone();
    let lifecycle_session = session.clone();
    let lifecycle_publisher = std::thread::spawn(move || {
        publish(&owner, &target, &lifecycle_session);
    });
    entered.recv_timeout(Duration::from_secs(10)).unwrap();

    session.state.lock().notice = Some("controls-1".into());
    publish_controls(&fixture.service, &id, &session);
    session.state.lock().notice = Some("controls-2".into());
    publish_controls(&fixture.service, &id, &session);
    assert!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&id)
            .unwrap()
            .agent_booting
    );

    release.send(()).unwrap();
    lifecycle_publisher.join().unwrap();

    let tab = fixture.service.mux.read().get_tab(&id).unwrap().clone();
    let state = tab.agent_runtime_state.as_ref().unwrap();
    assert!(!tab.agent_booting);
    assert_eq!(state["state"], "degraded");
    assert_eq!(state["notice"], "controls-2");
    let emitted = last_runtime_state_event(&fixture);
    assert_eq!(emitted["state"], "degraded");
    assert_eq!(emitted["notice"], "controls-2");
    let (latest, latest_lifecycle) = *session.publish_commit.lock();
    assert_eq!(latest_lifecycle, latest);
}

#[test]
fn stale_question_publication_after_newer_idle_or_degraded_does_not_restore_old_state() {
    for degrade in [false, true] {
        let (fixture, id, _peer, _cleanup) =
            runtime_fixture_without_remote_history(RUNTIME_FIXTURE_SOURCE);
        let session = for_tab(&id).unwrap();
        session.state.lock().working(false, 10_000, None);
        let questions = serde_json::json!([{"itemId": "q-1"}]);

        let (entered, release) = hold_publication_for_test(&id);
        let owner = fixture.service.clone();
        let target = id.clone();
        let stale_session = session.clone();
        let sent_questions = questions.clone();
        let question_publisher = std::thread::spawn(move || {
            publish_questions(&owner, &target, &stale_session, sent_questions).unwrap();
        });
        entered.recv_timeout(Duration::from_secs(10)).unwrap();

        if degrade {
            let epoch = session.state.lock().epoch;
            session
                .state
                .lock()
                .degrade(epoch, &RuntimeFailure::Deadline);
            publish_degraded(&fixture.service, &id, &session);
        } else {
            assert!(session.state.lock().completed(12_500, None));
            publish(&fixture.service, &id, &session);
        }

        release.send(()).unwrap();
        question_publisher.join().unwrap();

        let tab = fixture.service.mux.read().get_tab(&id).unwrap().clone();
        assert_eq!(tab.agent_runtime_questions.as_ref(), Some(&questions));
        let payload = last_runtime_state_payload(&fixture);
        assert_eq!(payload["questions"], questions);
        if degrade {
            assert_eq!(
                tab.agent_runtime_state.as_ref().unwrap()["state"],
                "degraded"
            );
            assert_eq!(payload["state"]["state"], "degraded");
        } else {
            assert_eq!(tab.agent_runtime_state.as_ref().unwrap()["state"], "loaded");
            assert!(
                tab.agent_runtime_state.as_ref().unwrap()["active_turn_started_at_ms"].is_null()
            );
            assert_eq!(payload["state"]["state"], "loaded");
            assert!(payload["state"]["active_turn_started_at_ms"].is_null());
            assert_eq!(payload["state"]["last_turn_duration_ms"], 2500);
        }
    }
}

#[test]
fn controls_publication_paused_across_question_still_commits_controls() {
    let (fixture, id, _peer, _cleanup) =
        runtime_fixture_without_remote_history(RUNTIME_FIXTURE_SOURCE);
    let session = for_tab(&id).unwrap();
    {
        let mut context = session.context.lock();
        context.settings.model = Some("old-model".into());
        context.settings.mode = Some("old-mode".into());
    }
    publish(&fixture.service, &id, &session);

    {
        let mut context = session.context.lock();
        context.settings.model = Some("new-model".into());
        context.settings.mode = Some("new-mode".into());
    }
    let (entered, release) = hold_publication_for_test(&id);
    let owner = fixture.service.clone();
    let target = id.clone();
    let controls_session = session.clone();
    let controls_publisher = std::thread::spawn(move || {
        publish_controls(&owner, &target, &controls_session);
    });
    entered.recv_timeout(Duration::from_secs(10)).unwrap();

    let questions = serde_json::json!([{"itemId": "q-2"}]);
    publish_questions(&fixture.service, &id, &session, questions.clone()).unwrap();

    release.send(()).unwrap();
    controls_publisher.join().unwrap();

    let tab = fixture.service.mux.read().get_tab(&id).unwrap().clone();
    assert_eq!(tab.agent_runtime_questions.as_ref(), Some(&questions));
    let state = tab.agent_runtime_state.as_ref().unwrap();
    assert_eq!(state["controls"]["model"], "new-model");
    assert_eq!(state["controls"]["mode"], "new-mode");
    let emitted = last_runtime_state_event(&fixture);
    assert_eq!(emitted["controls"]["model"], "new-model");
    assert_eq!(emitted["controls"]["mode"], "new-mode");
}

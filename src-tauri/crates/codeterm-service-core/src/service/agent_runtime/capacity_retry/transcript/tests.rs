use super::*;
use crate::service::test_fixture::ServiceFixture;
use codeterm_provider_signals::SessionObservations;

fn scene() -> (ServiceFixture, String, std::path::PathBuf) {
    let (mut mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let workspace = mux.create_workspace("Fixture".into(), None).id;
    let tab = mux.create_tab(&workspace).unwrap();
    let target = mux.get_tab_mut(&tab).unwrap();
    target.agent_session_id = Some("own".into());
    target.session_binding_nonce = Some("nonce".into());
    let fixture = ServiceFixture::new(mux);
    let path = fixture.temp.path().join("session.jsonl");
    std::fs::write(&path, "opaque\n").unwrap();
    register(&fixture.service, &tab, "own", "nonce", &path);
    (fixture, tab, path)
}

fn failure(id: &str, offset: u64) -> RichMessage {
    RichMessage {
        provider_session_id: Some("own".into()),
        uuid: Some(id.into()),
        record_start: Some(offset),
        provider_observations: Some(SessionObservations {
            retry_error: Some(RuntimeErrorSignal {
                account_limit: None,
                retryable: false,
                retryable_kind: Some(RuntimeRetryableErrorKind::Transient),
                retry_at_ms: None,
            }),
            ..Default::default()
        }),
        ..Default::default()
    }
}

#[test]
fn a_terminal_transcript_limit_keeps_its_delayed_continue_without_a_durable_chat_hold() {
    let (fixture, tab, _path) = scene();
    let svc = &fixture.service;
    let mut row = failure("timed-quota", 10);
    let signal = row
        .provider_observations
        .as_mut()
        .unwrap()
        .retry_error
        .as_mut()
        .unwrap();
    signal.retryable_kind = Some(RuntimeRetryableErrorKind::RateLimitedUntil);
    signal.retry_at_ms = Some(900_000);
    observe_at(svc, &tab, "own", "nonce", &[row], 123);
    let messages = svc.ext::<DelayedSendQueue>().list(Some(&tab));
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].scheduled_at_ms, 900_000);
    assert!(svc
        .pending_delivery_payloads
        .user_sends
        .provider_limit(&tab)
        .unwrap()
        .is_none());
    retire(svc, &tab);
}

#[test]
fn transcript_retry_ignores_history_foreign_and_managed_then_schedules_one_continue() {
    let (fixture, tab, _) = scene();
    let svc = &fixture.service;
    let mut foreign = failure("foreign", 7);
    foreign.provider_session_id = Some("foreign".into());
    let mut managed = failure("managed", 7);
    managed
        .provider_observations
        .as_mut()
        .unwrap()
        .retry_error
        .as_mut()
        .unwrap()
        .retryable = true;
    observe_at(
        svc,
        &tab,
        "own",
        "nonce",
        &[failure("old", 0), foreign, managed],
        123,
    );
    assert!(svc.ext::<DelayedSendQueue>().list(Some(&tab)).is_empty());
    observe_at(
        svc,
        &tab,
        "own",
        "nonce",
        &[failure("new", 7), failure("new", 7)],
        123,
    );
    let messages = svc.ext::<DelayedSendQueue>().list(Some(&tab));
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].text, "continue");
    assert_eq!(messages[0].scheduled_at_ms, 10_123);
    retire(svc, &tab);
}

#[test]
fn transcript_retry_user_cancellation_deduplicates_evidence_and_fences_claimed_retry() {
    let (fixture, tab, _) = scene();
    let svc = &fixture.service;
    observe_at(svc, &tab, "own", "nonce", &[failure("first", 7)], 123);
    let queue = svc.ext::<DelayedSendQueue>();
    let message = queue.claim_due(10_123).unwrap().remove(0);
    super::super::cancel(svc, &tab).unwrap();
    assert_eq!(skip_retry(svc, &tab, &message.id), Some(true));
    observe_at(svc, &tab, "own", "nonce", &[failure("first", 7)], 123);
    assert!(states().lock()[&tab].retry.pending.is_none());
    let user = RichMessage {
        provider_session_id: Some("own".into()),
        uuid: Some("new-user".into()),
        record_start: Some(8),
        role: "user".into(),
        ..Default::default()
    };
    observe_at(svc, &tab, "own", "nonce", &[user], 123);
    assert!(states().lock()[&tab].busy);
    observe_at(svc, &tab, "own", "nonce", &[failure("second", 19)], 123);
    let pending = states().lock()[&tab].retry.pending.clone().unwrap();
    svc.mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .session_binding_nonce = Some("replacement".into());
    assert_eq!(skip_retry(svc, &tab, &pending), Some(true));
    retire(svc, &tab);
}

#[test]
fn transcript_retry_cap_is_visible_and_success_resets_count() {
    let (fixture, tab, _) = scene();
    let svc = &fixture.service;
    for n in 1..=10 {
        observe_at(
            svc,
            &tab,
            "own",
            "nonce",
            &[failure(&format!("error-{n}"), 7)],
            123,
        );
    }
    assert!(svc.ext::<DelayedSendQueue>().list(Some(&tab)).is_empty());
    assert!(fixture
        .ui
        .0
        .lock()
        .iter()
        .any(|(_, value)| value.to_string().contains(RECOVERY_STOPPED_SUBTYPE)));
    let success = RichMessage {
        provider_session_id: Some("own".into()),
        uuid: Some("success".into()),
        record_start: Some(7),
        provider_observations: Some(SessionObservations {
            retry_succeeded: true,
            ..Default::default()
        }),
        ..Default::default()
    };
    observe_at(
        svc,
        &tab,
        "own",
        "nonce",
        &[success, failure("after-success", 7)],
        123,
    );
    assert_eq!(states().lock()[&tab].retry.attempts, 1);
    retire(svc, &tab);
}

#[test]
fn a_refused_sign_in_is_one_dated_line_and_its_notice_ends_with_the_next_good_turn() {
    let (fixture, tab, path) = scene();
    let svc = &fixture.service;
    let mut refused = failure("refused", 7);
    {
        let observation = refused.provider_observations.as_mut().unwrap();
        observation.api_error = Some(codeterm_provider_signals::ApiErrorKind::Authentication);
        observation.retry_error.as_mut().unwrap().retryable_kind = None;
    }
    observe_at(svc, &tab, "own", "nonce", &[refused.clone()], 123);
    let lines = || {
        let events = fixture.ui.0.lock();
        events
            .iter()
            .map(|(_, value)| value.to_string())
            .filter(|value| value.contains(RECOVERY_STOPPED_SUBTYPE))
            .collect::<Vec<_>>()
    };
    let open = || {
        let store = svc.notif.lock();
        let open: Vec<_> = store
            .list(false)
            .into_iter()
            .filter(|notice| !notice.resolved && notice.tab_id.as_deref() == Some(&tab))
            .cloned()
            .collect();
        open
    };
    assert_eq!(lines().len(), 1);
    assert!(lines()[0].contains(StopCause::SignIn.reason()));
    assert!(lines()[0].contains("1970-01-01T00:00:00.123+00:00"));
    assert!(lines()[0].contains("capacity-retry:refused"));
    assert_eq!(open().len(), 1);
    let body = open()[0].body.clone().unwrap();
    assert!(body.contains(StopCause::SignIn.next_step()));
    assert!(!body.contains(&tab));

    // A restart forgets the retry state and registers the file at its current end.
    retire(svc, &tab);
    std::fs::write(&path, "opaque\nrefused\n").unwrap();
    register(svc, &tab, "own", "nonce", &path);
    observe_at(svc, &tab, "own", "nonce", &[refused], 456);
    assert_eq!(lines().len(), 1);
    assert_eq!(open().len(), 1);

    let success = RichMessage {
        provider_session_id: Some("own".into()),
        uuid: Some("success".into()),
        record_start: Some(15),
        provider_observations: Some(SessionObservations {
            retry_succeeded: true,
            ..Default::default()
        }),
        ..Default::default()
    };
    observe_at(svc, &tab, "own", "nonce", &[success], 789);
    assert!(open().is_empty());
    assert_eq!(lines().len(), 1);
    retire(svc, &tab);
}

#[test]
fn output_limit_notice_is_emitted_once_only_after_recovery_stops() {
    let (fixture, tab, _) = scene();
    let svc = &fixture.service;
    {
        let mut mux = svc.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.role = Some(codeterm_types::agent::AgentRole::Worker);
        target.parent_tab_id = Some("orchestrator".into());
        target.task_binding = Some(crate::multiplexer::types::TaskBinding {
            task_id: Some("task-opaque".into()),
            attempt_id: Some("attempt-opaque".into()),
            ..Default::default()
        });
    }
    let mut events = svc.events.subscribe();
    observe_at(svc, &tab, "own", "nonce", &[failure("transient", 7)], 122);
    let mut row = failure("first", 7);
    row.provider_observations
        .as_mut()
        .unwrap()
        .retry_error
        .as_mut()
        .unwrap()
        .retryable_kind = Some(RuntimeRetryableErrorKind::OutputLimit);
    observe_at(svc, &tab, "own", "nonce", &[row.clone()], 123);
    let queued = svc.ext::<DelayedSendQueue>().list(Some(&tab));
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].scheduled_at_ms, 123);
    let notices = |events: &mut tokio::sync::broadcast::Receiver<codeterm_events::SeqEvent>| {
        let mut notices = Vec::new();
        while let Ok(event) = events.try_recv() {
            if let codeterm_events::SystemEvent::Generic { event_type, data } = event.event {
                if event_type == "automatic-recovery-stopped" {
                    notices.push(data);
                }
            }
        }
        notices
    };
    assert!(notices(&mut events).is_empty());
    row.uuid = Some("second".into());
    observe_at(svc, &tab, "own", "nonce", &[row.clone(), row.clone()], 124);
    row.uuid = Some("third".into());
    observe_at(svc, &tab, "own", "nonce", &[row], 125);
    assert!(svc.ext::<DelayedSendQueue>().list(Some(&tab)).is_empty());
    let notices = notices(&mut events);
    assert_eq!(notices.len(), 1);
    assert_eq!(notices[0]["parent_tab_id"], "orchestrator");
    assert_eq!(notices[0]["task_id"], "task-opaque");
    assert_eq!(notices[0]["attempt_id"], "attempt-opaque");
    assert_eq!(
        notices[0]["recovery"],
        format!("domios send --tab {tab} \"continue\"")
    );
    assert!(notices[0]["reason"]
        .as_str()
        .unwrap()
        .contains("output limit"));
    retire(svc, &tab);
}

#[test]
fn exact_bound_file_offsets_identify_uuidless_error_records() {
    let (fixture, tab, _) = scene();
    let mut row = failure("opaque", 7);
    row.provider_session_id = None;
    row.uuid = None;
    observe_at(
        &fixture.service,
        &tab,
        "own",
        "nonce",
        &[row.clone(), row],
        123,
    );
    assert_eq!(
        fixture
            .service
            .ext::<DelayedSendQueue>()
            .list(Some(&tab))
            .len(),
        1
    );
    retire(&fixture.service, &tab);
}

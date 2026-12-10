use super::*;
use std::sync::{Arc, Mutex};

fn recording_engine(
    path: std::path::PathBuf,
    recording: Arc<Mutex<sinks::fake::Recording>>,
) -> Engine {
    let fresh = !path.exists();
    let mut engine = Engine::open(path, config()).unwrap();
    if fresh {
        engine.consent(Consent::Off).unwrap();
    }
    engine.sink = Box::new(sinks::fake::Fake { recording });
    engine
}

fn startup() -> Event {
    Event::AppStarted {
        version: Version::new(1, 15, 2),
        platform: Platform::Windows,
        mesh_machines: 1,
        workspaces: 1,
    }
}

#[test]
fn consent_gate_covers_lifecycle_identity_and_pending_delivery() {
    let dir = tempfile::tempdir().unwrap();
    let recording = Arc::new(Mutex::new(sinks::fake::Recording::default()));
    let mut engine = recording_engine(dir.path().join("settings.json"), recording.clone());
    assert!(!engine.enqueue(startup(), 0).unwrap());
    engine.identity(Some("firebase-uid".into())).unwrap();
    engine.deliver(0).unwrap();
    assert!(!engine.state.first_run_recorded);
    assert!(engine.state.device_id.is_none());
    engine.consent(Consent::On).unwrap();
    engine.enqueue(startup(), 0).unwrap();
    engine.consent(Consent::Off).unwrap();
    engine.deliver(0).unwrap();
    assert!(recording.lock().unwrap().batches.is_empty());
    assert!(engine.state.queue.is_empty());
}

#[test]
fn anonymous_events_link_to_exact_uid_with_stable_device_across_restart() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let recording = Arc::new(Mutex::new(sinks::fake::Recording::default()));
    let mut engine = recording_engine(path.clone(), recording.clone());
    engine.consent(Consent::On).unwrap();
    engine.enqueue(Event::PlanViewed {}, 0).unwrap();
    engine.deliver(0).unwrap();
    let device = engine.state.device_id.unwrap();
    drop(engine);
    let mut engine = recording_engine(path, recording.clone());
    engine.identity(Some("exact-Firebase_uid".into())).unwrap();
    engine
        .enqueue(
            Event::SignedIn {
                auth_provider: AuthProvider::Firebase,
            },
            1,
        )
        .unwrap();
    engine.deliver(1).unwrap();
    let recording = recording.lock().unwrap();
    let events: Vec<_> = recording.batches.iter().flatten().collect();
    assert_eq!(events.len(), 2);
    assert!(events[0].user_id.is_none());
    assert_eq!(events[1].user_id.as_deref(), Some("exact-Firebase_uid"));
    assert!(events.iter().all(|event| event.device_id == device));
}

#[test]
fn lifecycle_first_run_is_persisted_and_contains_only_version_and_platform() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let recording = Arc::new(Mutex::new(sinks::fake::Recording::default()));
    let mut engine = recording_engine(path.clone(), recording.clone());
    engine.consent(Consent::On).unwrap();
    engine.enqueue(startup(), 0).unwrap();
    engine.deliver(0).unwrap();
    drop(engine);
    let mut engine = recording_engine(path, recording.clone());
    engine.enqueue(startup(), 1).unwrap();
    engine.deliver(1).unwrap();
    let recording = recording.lock().unwrap();
    let events: Vec<_> = recording.batches.iter().flatten().collect();
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e.event, Event::AppFirstRun { .. }))
            .count(),
        1
    );
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e.event, Event::AppOpened {}))
            .count(),
        2
    );
    assert_eq!(
        serde_json::to_value(&events[0].event).unwrap(),
        serde_json::json!({
            "event_type": "app_first_run", "event_properties": {"version": "1.15.2", "platform": "windows", "install": "new"}
        })
    );
}

#[test]
fn queue_and_delivery_batches_remain_bounded() {
    let dir = tempfile::tempdir().unwrap();
    let recording = Arc::new(Mutex::new(sinks::fake::Recording::default()));
    let mut engine = recording_engine(dir.path().join("settings.json"), recording.clone());
    engine.consent(Consent::On).unwrap();
    engine.enqueue(Event::PlanViewed {}, 0).unwrap();
    let queued = engine.state.queue[0].clone();
    engine.state.queue.resize(QUEUE_CAP, queued);
    for _ in 0..3 {
        engine.enqueue(Event::PlanViewed {}, 0).unwrap();
    }
    assert_eq!(engine.state.queue.len(), QUEUE_CAP);
    assert_eq!(engine.state.counters.dropped_oldest, 3);
    engine.deliver(0).unwrap();
    let recording = recording.lock().unwrap();
    assert!(recording
        .batches
        .iter()
        .all(|batch| !batch.is_empty() && batch.len() <= BATCH_CAP));
    assert_eq!(recording.batches.len(), 1);
    assert_eq!(recording.batches[0].len(), BATCH_CAP);
    assert_eq!(engine.state.queue.len(), QUEUE_CAP - BATCH_CAP);
}

#[test]
fn catalog_rejects_forbidden_fields_on_product_events() {
    for event_type in [
        "app_first_run",
        "app_opened",
        "plan_viewed",
        "signed_in",
        "checkout_started",
    ] {
        let fields = match event_type {
            "app_first_run" => serde_json::json!({"version":"1.15.2","platform":"windows"}),
            "signed_in" => serde_json::json!({"auth_provider":"firebase"}),
            "checkout_started" => serde_json::json!({"plan":"pro"}),
            _ => serde_json::json!({}),
        };
        for field in [
            "path",
            "prompt",
            "tab_content",
            "email",
            "agent_duration",
            "tokens",
            "model",
        ] {
            let mut properties = fields.clone();
            properties[field] = serde_json::json!("private");
            assert!(serde_json::from_value::<Event>(serde_json::json!({
                "event_type":event_type, "event_properties":properties
            }))
            .is_err());
        }
    }
}

#[tokio::test]
async fn enabling_after_startup_records_lifecycle_under_signed_in_uid() {
    let dir = tempfile::tempdir().unwrap();
    let recording = Arc::new(Mutex::new(sinks::fake::Recording::default()));
    let worker = Worker::start_with_sink(
        dir.path().join("settings.json"),
        config(),
        Box::new(sinks::fake::Fake {
            recording: recording.clone(),
        }),
    )
    .unwrap();
    worker.set_consent(Consent::Off).await.unwrap();
    assert!(!worker.record(startup()).await.unwrap());
    worker
        .set_user_id(Some("firebase-uid".into()))
        .await
        .unwrap();
    worker.set_consent(Consent::On).await.unwrap();
    worker.flush().await.unwrap();
    let recording = recording.lock().unwrap();
    let events: Vec<_> = recording.batches.iter().flatten().collect();
    assert_eq!(events.len(), 4);
    assert!(events
        .iter()
        .all(|e| e.user_id.as_deref() == Some("firebase-uid")));
    assert!(events
        .iter()
        .any(|e| matches!(e.event, Event::AppFirstRun { .. })));
}

#[test]
fn first_run_stays_pending_across_restart_until_delivered() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let recording = Arc::new(Mutex::new(sinks::fake::Recording::default()));
    let mut engine = recording_engine(path.clone(), recording.clone());
    engine.consent(Consent::On).unwrap();
    engine.enqueue(startup(), 0).unwrap();
    assert!(!engine.state.first_run_recorded);
    let id = engine.state.queue[0].insert_id;
    drop(engine);
    let mut engine = recording_engine(path.clone(), recording.clone());
    engine.enqueue(startup(), 0).unwrap();
    assert_eq!(
        engine
            .state
            .queue
            .iter()
            .filter(|q| matches!(q.event, Event::AppFirstRun { .. }))
            .count(),
        1
    );
    assert_eq!(engine.state.queue[0].insert_id, id);
    engine.deliver(0).unwrap();
    assert!(engine.state.first_run_recorded);
    engine.consent(Consent::Off).unwrap();
    drop(engine);
    let mut engine = recording_engine(path, recording);
    assert!(engine.state.first_run_recorded);
    engine.consent(Consent::On).unwrap();
    engine.enqueue(startup(), 1).unwrap();
    assert!(!engine
        .state
        .queue
        .iter()
        .any(|q| matches!(q.event, Event::AppFirstRun { .. })));
}

#[test]
fn opt_in_after_first_run_preserves_original_first_run_timestamp() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let recording = Arc::new(Mutex::new(sinks::fake::Recording::default()));
    let mut engine = recording_engine(path.clone(), recording.clone());
    assert!(!engine.enqueue(startup(), 1_700_000_000_000).unwrap());
    assert_eq!(engine.state.first_run_time, Some(1_700_000_000_000));
    drop(engine);

    // Restart still opted out, then opt in later and emit startup.
    let mut engine = recording_engine(path.clone(), recording.clone());
    assert_eq!(engine.state.consent, Consent::Off);
    assert_eq!(engine.state.first_run_time, Some(1_700_000_000_000));
    engine.consent(Consent::On).unwrap();
    assert!(engine.enqueue(startup(), 1_700_086_400_000).unwrap());
    engine.deliver(1_700_086_400_000).unwrap();

    let recorded = recording.lock().unwrap();
    let events: Vec<_> = recorded.batches.iter().flatten().collect();
    let first_run = events
        .iter()
        .find(|e| matches!(e.event, Event::AppFirstRun { .. }))
        .expect("app_first_run must emit after opt-in");
    let app_started = events
        .iter()
        .find(|e| matches!(e.event, Event::AppStarted { .. }))
        .expect("app_started must emit after opt-in");
    assert_eq!(first_run.time, 1_700_000_000_000);
    assert_eq!(app_started.time, 1_700_086_400_000);
    assert!(engine.state.first_run_recorded);
    assert!(engine.state.first_run_time.is_none());
}

#[test]
fn dropped_first_run_is_reemitted_on_next_start() {
    for outcome in [
        DeliveryResult::InvalidPayload,
        DeliveryResult::Retry,
        DeliveryResult::Unavailable,
    ] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let recording = Arc::new(Mutex::new(sinks::fake::Recording::default()));
        let mut engine = recording_engine(path.clone(), recording.clone());
        engine.consent(Consent::On).unwrap();
        engine.enqueue(startup(), 0).unwrap();
        if outcome == DeliveryResult::Retry {
            for queued in &mut engine.state.queue {
                queued.failures = RETRY_DELAYS_MS.len();
            }
        }
        recording.lock().unwrap().results.push_back(outcome);
        let result = engine.deliver(0);
        assert_eq!(result.is_err(), outcome == DeliveryResult::Unavailable);
        assert!(!engine.state.first_run_recorded);
        if outcome == DeliveryResult::Unavailable {
            engine.consent(Consent::Off).unwrap();
            engine.consent(Consent::On).unwrap();
        }
        drop(engine);
        let mut engine = recording_engine(path, recording);
        engine.enqueue(startup(), 1).unwrap();
        assert_eq!(
            engine
                .state
                .queue
                .iter()
                .filter(|q| matches!(q.event, Event::AppFirstRun { .. }))
                .count(),
            1
        );
        engine.deliver(1).unwrap();
        assert!(engine.state.first_run_recorded);
    }
}

#[tokio::test]
async fn consent_toggles_do_not_replay_startup_more_than_once() {
    for initially_enabled in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let recording = Arc::new(Mutex::new(sinks::fake::Recording::default()));
        let worker = Worker::start_with_sink(
            dir.path().join("settings.json"),
            config(),
            Box::new(sinks::fake::Fake {
                recording: recording.clone(),
            }),
        )
        .unwrap();
        worker.set_consent(Consent::Off).await.unwrap();
        if initially_enabled {
            worker.set_consent(Consent::On).await.unwrap();
        }
        worker.record(startup()).await.unwrap();
        worker.set_consent(Consent::On).await.unwrap();
        worker.flush().await.unwrap();
        worker.set_consent(Consent::Off).await.unwrap();
        worker.set_consent(Consent::On).await.unwrap();
        worker.flush().await.unwrap();
        let recording = recording.lock().unwrap();
        let events: Vec<_> = recording.batches.iter().flatten().collect();
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e.event, Event::AppStarted { .. }))
                .count(),
            1
        );
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e.event, Event::AppOpened {}))
                .count(),
            1
        );
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e.event, Event::AppFirstRun { .. }))
                .count(),
            1
        );
    }
}

#[test]
fn evicted_first_run_is_reemitted_on_next_start() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let recording = Arc::new(Mutex::new(sinks::fake::Recording::default()));
    let mut engine = recording_engine(path.clone(), recording.clone());
    engine.consent(Consent::On).unwrap();
    engine.enqueue(startup(), 0).unwrap();
    let mut filler = engine.state.queue.back().unwrap().clone();
    filler.event = Event::PlanViewed {};
    engine.state.queue.resize(QUEUE_CAP, filler);
    engine.enqueue(Event::PlanViewed {}, 0).unwrap();
    assert!(!engine
        .state
        .queue
        .iter()
        .any(|q| matches!(q.event, Event::AppFirstRun { .. })));
    drop(engine);
    let mut engine = recording_engine(path, recording);
    engine.enqueue(startup(), 1).unwrap();
    assert_eq!(
        engine
            .state
            .queue
            .iter()
            .filter(|q| matches!(q.event, Event::AppFirstRun { .. }))
            .count(),
        1
    );
    assert!(!engine.state.first_run_recorded);
}
#[tokio::test]
async fn new_funnel_events_keep_the_local_device_and_uid_and_obey_withdrawal() {
    let dir = tempfile::tempdir().unwrap();
    let recording = Arc::new(Mutex::new(sinks::fake::Recording::default()));
    let mut engine = recording_engine(dir.path().join("settings.json"), recording.clone());
    engine.consent(Consent::On).unwrap();
    engine
        .identity(Some("fixture-Firebase_uid".into()))
        .unwrap();
    let device = engine.state.device_id.unwrap();
    let events = [
        Event::LimitReachedShown {
            resource: crate::Resource::Workspaces,
        },
        Event::UpgradeClicked {
            source: crate::UpgradeSource::LimitDialog,
        },
        Event::CheckoutOpened {
            outcome: crate::CheckoutOutcome::Opened,
        },
        Event::CheckoutReturned {
            outcome: crate::CheckoutOutcome::Returned,
        },
        Event::NeighborMessageSent { count: 1 },
        Event::FileShared { count: 2 },
    ];
    for event in &events {
        assert!(engine.enqueue(event.clone(), 1).unwrap());
    }
    engine.deliver(1).unwrap();
    let batches = recording.lock().unwrap();
    let delivered: Vec<_> = batches.batches.iter().flatten().collect();
    assert_eq!(delivered.len(), events.len());
    assert!(delivered.iter().all(|event| event.device_id == device
        && event.user_id.as_deref() == Some("fixture-Firebase_uid")));
    drop(batches);
    engine.consent(Consent::Off).unwrap();
    assert!(!engine.enqueue(events[0].clone(), 2).unwrap());
    assert!(engine.state.device_id.is_none());
}

#[test]
fn activation_actions_keep_exact_payloads_frequency_and_consent() {
    let dir = tempfile::tempdir().unwrap();
    let recording = Arc::new(Mutex::new(sinks::fake::Recording::default()));
    let mut engine = recording_engine(dir.path().join("settings.json"), recording.clone());
    engine.consent(Consent::On).unwrap();
    for (event, name) in [
        (Event::ChatMessageSubmitted {}, "chat_message_submitted"),
        (Event::MemorySearched {}, "memory_searched"),
        (Event::CanvasOpened {}, "canvas_opened"),
        (Event::OnboardingCompleted {}, "onboarding_completed"),
    ] {
        assert_eq!(
            serde_json::to_value(&event).unwrap(),
            serde_json::json!({"event_type":name,"event_properties":{}})
        );
        assert!(engine.enqueue(event.clone(), 0).unwrap());
        assert!(engine.enqueue(event, 0).unwrap());
    }
    engine.deliver(0).unwrap();
    assert_eq!(
        recording.lock().unwrap().batches.iter().flatten().count(),
        8
    );
    engine.consent(Consent::Off).unwrap();
    assert!(!engine.enqueue(Event::ChatMessageSubmitted {}, 1).unwrap());
    assert!(engine.state.queue.is_empty());
}

#[test]
fn deferred_actions_use_closed_payloads_fake_sink_and_existing_consent() {
    let dir = tempfile::tempdir().unwrap();
    let recording = Arc::new(Mutex::new(sinks::fake::Recording::default()));
    let mut engine = recording_engine(dir.path().join("settings.json"), recording.clone());
    engine.consent(Consent::On).unwrap();
    let events = [
        Event::AgentProviderChanged {
            provider_id: crate::ProviderId::Other,
            outcome: crate::ProviderChangeOutcome::Applied,
        },
        Event::AgentModelChanged {
            mode: crate::ModelChangeMode::Live,
            outcome: crate::ModelChangeOutcome::Observed,
        },
        Event::AgentTabSelected {},
        Event::MeshRequestCompleted {
            operation: crate::MeshOperation::Plan,
            outcome: crate::RequestOutcome::Success,
        },
        Event::CanvasElementSaved {
            operation: crate::CanvasOperation::Create,
            kind: crate::CanvasKind::Note,
        },
        Event::DsBlockInteracted {
            kind: crate::DsBlockKind::Choice,
            action: crate::DsBlockAction::Submit,
        },
        Event::BlueprintRunCompleted {
            outcome: crate::BlueprintOutcome::Success,
        },
        Event::PluginEnabledChanged { enabled: false },
        Event::UpdateChecked { offers: 0 },
        Event::AccountCreated {
            auth_provider: crate::AuthProvider::Firebase,
        },
        Event::NeighborInviteCreated {},
    ];
    for event in &events {
        let mut value = serde_json::to_value(event).unwrap();
        value["event_properties"]["private"] = serde_json::json!("private");
        assert!(serde_json::from_value::<Event>(value).is_err());
        assert!(engine.enqueue(event.clone(), 1).unwrap());
    }
    engine.deliver(1).unwrap();
    let sent = recording
        .lock()
        .unwrap()
        .batches
        .iter()
        .flatten()
        .map(|event| event.event.clone())
        .collect::<Vec<_>>();
    assert_eq!(sent, events);
    engine.consent(Consent::Off).unwrap();
    for event in events {
        assert!(!engine.enqueue(event, 2).unwrap());
    }
    assert!(engine.state.queue.is_empty());
}

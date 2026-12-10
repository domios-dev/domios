use super::*;
use std::sync::{Arc, Mutex};

type Recorded = Arc<Mutex<sinks::fake::Recording>>;

fn startup() -> Event {
    Event::AppStarted {
        version: Version::new(1, 24, 3),
        platform: Platform::Windows,
        mesh_machines: 1,
        workspaces: 1,
    }
}

fn general_agent() -> Event {
    Event::AgentSpawned {
        provider_id: ProviderId::Codex,
        role: Role::General,
    }
}

fn open(path: &std::path::Path, recording: &Recorded) -> Engine {
    let mut engine = Engine::open(path.to_path_buf(), config()).unwrap();
    engine.sink = Box::new(sinks::fake::Fake {
        recording: recording.clone(),
    });
    engine
}

fn delivered(recording: &Recorded) -> Vec<DeliveryEvent> {
    recording
        .lock()
        .unwrap()
        .batches
        .iter()
        .flatten()
        .cloned()
        .collect()
}

fn first_run_install(events: &[DeliveryEvent]) -> Option<InstallKind> {
    let mut first_runs = events.iter().filter_map(|event| match event.event {
        Event::AppFirstRun { install, .. } => Some(install),
        _ => None,
    });
    let install = first_runs.next().expect("app_first_run delivered");
    assert!(first_runs.next().is_none());
    install
}

fn event_types(events: &[DeliveryEvent]) -> Vec<String> {
    events
        .iter()
        .map(|event| {
            serde_json::to_value(&event.event).unwrap()["event_type"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect()
}

#[tokio::test]
async fn fresh_install_general_agent_follows_first_run_and_waits_for_consent() {
    for opted_out_at_start in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let recording = Recorded::default();
        let worker = Worker::start_with_sink(
            dir.path().join("settings.json"),
            config(),
            Box::new(sinks::fake::Fake {
                recording: recording.clone(),
            }),
        )
        .unwrap();
        if opted_out_at_start {
            worker.set_consent(Consent::Off).await.unwrap();
        }
        worker.record(startup()).await.unwrap();
        worker.record_first_agent_nowait(general_agent()).unwrap();
        worker.flush().await.unwrap();
        if opted_out_at_start {
            assert!(recording.lock().unwrap().batches.is_empty());
            worker.set_consent(Consent::On).await.unwrap();
            worker.flush().await.unwrap();
        }
        worker.set_consent(Consent::Off).await.unwrap();
        worker.set_consent(Consent::On).await.unwrap();
        worker.flush().await.unwrap();

        let events = delivered(&recording);
        let lifecycle: Vec<_> = events
            .iter()
            .filter(|event| !matches!(event.event, Event::AnalyticsOptedIn {}))
            .cloned()
            .collect();
        assert_eq!(
            event_types(&lifecycle),
            [
                "app_first_run",
                "app_opened",
                "app_started",
                "agent_spawned"
            ]
        );
        assert_eq!(lifecycle[3].event, general_agent());
        assert!(lifecycle[0].time <= lifecycle[3].time);
        assert_eq!(first_run_install(&events), Some(InstallKind::New));
    }
}

#[test]
fn upgrade_sends_no_first_run_and_its_agent_spawn_takes_the_normal_path() {
    let legacy_first_run = serde_json::json!({
        "insert_id": uuid::Uuid::new_v4(), "time": 0, "user_id": null, "failures": 0, "retry_at": 0,
        "event": {"event_type": "app_first_run", "event_properties": {"version": "1.23.0", "platform": "windows"}}
    });
    for (settings, consented_at_spawn) in [
        (
            serde_json::json!({"consent": "on", "device_id": uuid::Uuid::new_v4(), "queue": [legacy_first_run]}),
            true,
        ),
        (serde_json::json!({"consent": "off"}), false),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::write(&path, serde_json::to_vec(&settings).unwrap()).unwrap();
        let recording = Recorded::default();
        let mut engine = open(&path, &recording);
        assert!(engine.state.first_run_recorded);
        engine.enqueue(startup(), 1).unwrap();
        engine.first_agent(general_agent(), 1).unwrap();
        assert!(engine.state.first_agent.is_none());
        engine.consent(Consent::On).unwrap();
        engine.enqueue(startup(), 2).unwrap();
        engine.replay_first_agent(2).unwrap();
        engine.deliver(2).unwrap();
        drop(engine);
        let mut engine = open(&path, &recording);
        engine.enqueue(startup(), 3).unwrap();
        engine.deliver(3).unwrap();

        let events = delivered(&recording);
        assert!(!events
            .iter()
            .any(|event| matches!(event.event, Event::AppFirstRun { .. })));
        let spawns = events
            .iter()
            .filter(|event| event.event == general_agent())
            .count();
        assert_eq!(spawns, usize::from(consented_at_spawn));
    }
}

#[test]
fn new_install_opting_in_after_a_restart_is_a_late_opt_in() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let recording = Recorded::default();
    let mut engine = open(&path, &recording);
    engine.consent(Consent::Off).unwrap();
    assert!(!engine.enqueue(startup(), 1).unwrap());
    drop(engine);
    let mut engine = open(&path, &recording);
    engine.consent(Consent::On).unwrap();
    engine.enqueue(startup(), 2).unwrap();
    engine.deliver(2).unwrap();
    let events = delivered(&recording);
    assert_eq!(first_run_install(&events), Some(InstallKind::LateOptIn));
    assert_eq!(events[0].time, 1);
}

#[test]
fn opt_out_or_never_consent_delivers_nothing_and_keeps_only_a_local_marker() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let recording = Recorded::default();
    let mut engine = open(&path, &recording);
    engine.consent(Consent::Off).unwrap();
    assert!(!engine.enqueue(startup(), 1).unwrap());
    assert!(!engine.first_agent(general_agent(), 2).unwrap());
    assert!(!engine
        .first_agent(
            Event::AgentSpawned {
                provider_id: ProviderId::Claude,
                role: Role::General,
            },
            3,
        )
        .unwrap());
    engine.replay_first_agent(3).unwrap();
    engine.deliver(3).unwrap();
    drop(engine);
    let mut engine = open(&path, &recording);
    engine.deliver(4).unwrap();

    assert!(recording.lock().unwrap().batches.is_empty());
    assert!(engine.state.queue.is_empty());
    let status = engine.status();
    assert!(!status.has_device_id && !status.has_user_id);
    let marker = engine.state.first_agent.clone().expect("local marker kept");
    assert_eq!((marker.time, marker.event), (2, general_agent()));
}

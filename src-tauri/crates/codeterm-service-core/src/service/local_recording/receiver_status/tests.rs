use super::*;
use crate::service::local_recording::{arm_registry_fixture, platform};
use codeterm_local_recording::LocalRecordingTrigger;
use codeterm_plugin::local_recording::{LocalRecordingRegistryHandle, SelectedDevices};

fn sample_trigger() -> LocalRecordingTrigger {
    LocalRecordingTrigger {
        vendor_id: 0x3547,
        product_id: 8,
        usage_page: 12,
        usage: 1,
        button: None,
    }
}

fn sample_devices() -> SelectedDevices {
    SelectedDevices {
        input_id: r"\\?\HID#VID_3547&PID_0008&MI_00&Col01#8&2aa4ce89&0&0000#{guid}".into(),
        collection_id: "Col01".into(),
        microphone_id: "mic-1".into(),
    }
}

fn sample_query() -> ReceiverStatusQuery {
    let mut request = vec![0u8; 64];
    request[0] = 85;
    ReceiverStatusQuery {
        usage_page: 65424,
        usage: 1,
        report_id: 85,
        request,
    }
}

fn drain_bubble_invalidations(
    rx: &mut tokio::sync::broadcast::Receiver<codeterm_events::SeqEvent>,
) -> Vec<String> {
    let mut kinds = Vec::new();
    while let Ok(envelope) = rx.try_recv() {
        if let codeterm_events::SystemEvent::ContributionsChanged { kind } = envelope.event {
            if kind.starts_with("status_bubble:invalidate:") {
                kinds.push(kind);
            }
        }
    }
    kinds
}

#[test]
fn press_refresh_requires_declared_query_and_respects_cooldown() {
    let start = Instant::now();
    let cooldown = Duration::from_millis(1000);
    assert!(!should_emit_press_refresh(false, None, start, cooldown));
    assert!(should_emit_press_refresh(true, None, start, cooldown));
    assert!(!should_emit_press_refresh(
        true,
        Some(start),
        start + Duration::from_millis(250),
        cooldown
    ));
    assert!(should_emit_press_refresh(
        true,
        Some(start),
        start + cooldown,
        cooldown
    ));
}

#[test]
fn push_handler_emits_bubble_invalidation_only_for_active_matching_generation() {
    let (mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let service = &fixture.service;
    let registry = service.ext::<LocalRecordingRegistryHandle>();
    registry.register("receiver-a", sample_trigger(), true);
    registry
        .select_devices("receiver-a", sample_devices())
        .unwrap();
    registry.set_enabled("receiver-a", true).unwrap();
    let generation = arm_registry_fixture(registry, "receiver-a");

    let mut events = service.events.subscribe();
    service.handle_receiver_status_push("receiver-a", generation + 1);
    assert!(drain_bubble_invalidations(&mut events).is_empty());

    service.handle_receiver_status_push("receiver-a", generation);
    assert_eq!(
        drain_bubble_invalidations(&mut events),
        vec!["status_bubble:invalidate:receiver-a"]
    );

    // Becoming unavailable emits invalidation and rejects subsequent push events for the stale generation.
    service
        .local_recording_input_event(
            "receiver-a",
            platform::SelectedInputEvent::Unavailable {
                generation,
                reason: platform::InputUnavailable::Removed,
            },
        )
        .unwrap();
    assert_eq!(
        drain_bubble_invalidations(&mut events),
        vec!["status_bubble:invalidate:receiver-a"]
    );

    service.handle_receiver_status_push("receiver-a", generation);
    assert!(drain_bubble_invalidations(&mut events).is_empty());
}

#[test]
fn press_event_refreshes_bubble_only_when_receiver_status_query_is_known_and_debounces() {
    let (mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let service = &fixture.service;
    let registry = service.ext::<LocalRecordingRegistryHandle>();
    registry.register("receiver-a", sample_trigger(), true);
    registry
        .select_devices("receiver-a", sample_devices())
        .unwrap();
    registry.set_enabled("receiver-a", true).unwrap();
    let generation = arm_registry_fixture(registry, "receiver-a");

    let mut events = service.events.subscribe();
    // Without a declared/known ReceiverStatusQuery, press does not trigger a status bubble refresh.
    service.maybe_refresh_receiver_status_on_press("receiver-a");
    assert!(drain_bubble_invalidations(&mut events).is_empty());

    // Once the plugin's ReceiverStatusQuery is tracked, press invalidates once and debounces rapid repeats.
    service
        .ext::<Arc<LocalRecordingHotplug>>()
        .status_refresh
        .remember_query("receiver-a", sample_query(), Some(generation));
    service.maybe_refresh_receiver_status_on_press("receiver-a");
    service.maybe_refresh_receiver_status_on_press("receiver-a");
    assert_eq!(
        drain_bubble_invalidations(&mut events),
        vec!["status_bubble:invalidate:receiver-a"]
    );
}

#[cfg(any(windows, target_os = "macos"))]
#[test]
fn status_transitions_invalidate_receiver_status_bubble() {
    let (mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let service = &fixture.service;
    let registry = service.ext::<LocalRecordingRegistryHandle>();
    registry.register("receiver-b", sample_trigger(), true);

    let mut events = service.events.subscribe();
    let _ = service
        .local_recording_set_enabled("receiver-b", true)
        .unwrap();
    assert_eq!(
        drain_bubble_invalidations(&mut events),
        vec!["status_bubble:invalidate:receiver-b"]
    );

    let _ = service
        .local_recording_set_enabled("receiver-b", false)
        .unwrap();
    let invalidations = drain_bubble_invalidations(&mut events);
    assert!(
        invalidations
            .iter()
            .any(|kind| kind == "status_bubble:invalidate:receiver-b"),
        "disabling local recording must invalidate status bubble, got {invalidations:?}"
    );
}

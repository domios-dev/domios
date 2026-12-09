use std::sync::Arc;
use std::time::Duration;

use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::test_fixture::ServiceFixture;
use crate::service::workspace_apps::types::OpenWorkspaceAppRequest;

fn open_test_app() -> (ServiceFixture, String, String) {
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("Main".into(), None);
    let tab = mux.create_tab(&ws.id).unwrap();
    let fixture = ServiceFixture::new(mux);
    let opened = fixture
        .service
        .workspace_apps()
        .open(
            &fixture.service,
            Some(&tab),
            OpenWorkspaceAppRequest {
                title: Some("Dockable".into()),
                icon: Some("layout".into()),
                description: Some("Placement relay test".into()),
                html: Some("<h1>ok</h1>".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open app");
    (fixture, tab, opened.app_id)
}

#[test]
fn relay_hub_prefers_local_owner_over_viewer_and_verifies_target_host_and_kind() {
    let hub = Arc::new(PlacementRelayHub::default());
    let viewer_kind = PlacementHostKind::Viewer {
        peer_id: "peer_a".into(),
    };
    hub.upsert_host("viewer_1", viewer_kind.clone()).unwrap();
    assert_eq!(
        hub.select_host(),
        Some(("viewer_1".to_string(), viewer_kind.clone()))
    );

    // Local UI takes precedence even when registered after a viewer.
    hub.upsert_host("local_1", PlacementHostKind::Local)
        .unwrap();
    assert_eq!(
        hub.select_host(),
        Some(("local_1".to_string(), PlacementHostKind::Local))
    );

    // A viewer cannot remove a local host.
    hub.remove_host("local_1", &viewer_kind);
    assert_eq!(
        hub.select_host(),
        Some(("local_1".to_string(), PlacementHostKind::Local))
    );

    let (mut guard, _rx) = hub.begin_request("app_1", "local_1", PlacementHostKind::Local);
    let req_id = guard.request_id().to_string();

    // Wrong app_id, wrong host_id, or wrong caller kind are all rejected.
    for (app_id, host_id, kind) in [
        ("app_wrong", "local_1", PlacementHostKind::Local),
        ("app_1", "viewer_1", PlacementHostKind::Local),
        ("app_1", "local_1", viewer_kind.clone()),
    ] {
        let rejected = hub.complete_request(
            app_id,
            &kind,
            SubmitPlacementResultRequest {
                request_id: req_id.clone(),
                host_id: host_id.into(),
                ok: true,
                zone: Some(AppDockZone::Top),
                target: None,
                mode: Some("docked".into()),
                reopened_collapsed: false,
                error: None,
                message: None,
            },
        );
        assert!(!rejected);
    }

    // Matching app_id, host_id, and caller kind delivers the reply.
    let delivered = hub.complete_request(
        "app_1",
        &PlacementHostKind::Local,
        SubmitPlacementResultRequest {
            request_id: req_id,
            host_id: "local_1".into(),
            ok: true,
            zone: Some(AppDockZone::Top),
            target: None,
            mode: Some("docked".into()),
            reopened_collapsed: false,
            error: None,
            message: None,
        },
    );
    assert!(delivered);
    guard.disarm();
    assert_eq!(hub.pending_count(), 0);

    // Removing the local host falls back to the surviving viewer.
    hub.remove_host("local_1", &PlacementHostKind::Local);
    assert_eq!(
        hub.select_host(),
        Some(("viewer_1".to_string(), viewer_kind))
    );
}

#[test]
fn stream_guard_drop_purges_owner_hosts_and_cancels_pending_requests() {
    let hub = Arc::new(PlacementRelayHub::default());
    let viewer_kind = PlacementHostKind::Viewer {
        peer_id: "peer_a".into(),
    };
    let local_stream = hub.open_stream(PlacementStreamOwner::Local);
    let viewer_stream = hub.open_stream(PlacementStreamOwner::Viewer("peer_a".into()));

    hub.upsert_host("local_1", PlacementHostKind::Local)
        .unwrap();
    hub.upsert_host("viewer_1", viewer_kind.clone()).unwrap();
    let (_pending_guard, mut rx) = hub.begin_request("app_1", "local_1", PlacementHostKind::Local);
    assert_eq!(hub.pending_count(), 1);

    // Dropping the last local stream removes local hosts immediately and wakes the pending caller.
    drop(local_stream);
    assert_eq!(hub.pending_count(), 0);
    assert!(rx.try_recv().is_err());
    assert_eq!(
        hub.select_host(),
        Some(("viewer_1".to_string(), viewer_kind))
    );

    // Dropping the last viewer stream leaves no hosts registered.
    drop(viewer_stream);
    assert!(!hub.has_host());
}

#[tokio::test]
async fn dropping_in_flight_dock_future_cleans_up_pending_entry() {
    let (fixture, tab, app_id) = open_test_app();
    let apps = fixture.service.workspace_apps();
    apps.update_placement_host(
        UpdatePlacementHostRequest {
            host_id: "host_slow".into(),
            action: PlacementHostAction::Upsert,
        },
        PlacementHostKind::Local,
    )
    .unwrap();

    {
        let fut = apps.dock_with_timeout(
            &fixture.service,
            Some(&tab),
            &app_id,
            DockWorkspaceAppRequest {
                zone: AppDockZone::Top,
            },
            Duration::from_secs(30),
        );
        tokio::pin!(fut);
        // Poll once so begin_request inserts the pending oneshot and emits the event, then drop.
        let mut cx = std::task::Context::from_waker(futures_util::task::noop_waker_ref());
        let poll = std::future::Future::poll(fut.as_mut(), &mut cx);
        assert!(poll.is_pending());
        assert_eq!(apps.placement_pending_count(), 1);
    }

    assert_eq!(apps.placement_pending_count(), 0);
}

#[tokio::test]
async fn dock_timeout_cleans_up_pending_and_evicts_unresponsive_host() {
    let (fixture, tab, app_id) = open_test_app();
    let apps = fixture.service.workspace_apps();
    apps.update_placement_host(
        UpdatePlacementHostRequest {
            host_id: "host_silent".into(),
            action: PlacementHostAction::Upsert,
        },
        PlacementHostKind::Local,
    )
    .unwrap();

    let err = apps
        .dock_with_timeout(
            &fixture.service,
            Some(&tab),
            &app_id,
            DockWorkspaceAppRequest {
                zone: AppDockZone::Right,
            },
            Duration::from_millis(20),
        )
        .await
        .unwrap_err();
    assert!(matches!(err, WorkspaceAppError::PlacementTimeout { .. }));
    assert_eq!(apps.placement_pending_count(), 0);
    assert!(!apps.placement.has_host());
}

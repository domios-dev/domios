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
    hub.upsert_host("viewer_1", viewer_kind.clone(), None)
        .unwrap();
    assert_eq!(
        hub.select_host(),
        Some(("viewer_1".to_string(), viewer_kind.clone()))
    );

    // Local UI takes precedence even when registered after a viewer.
    hub.upsert_host("local_1", PlacementHostKind::Local, None)
        .unwrap();
    assert_eq!(
        hub.select_host(),
        Some(("local_1".to_string(), PlacementHostKind::Local))
    );

    // Upsert refuses changing the kind of an existing host_id.
    let kind_change = hub.upsert_host("local_1", viewer_kind.clone(), None);
    assert!(matches!(kind_change, Err(WorkspaceAppError::Forbidden(_))));
    let reverse_change = hub.upsert_host("viewer_1", PlacementHostKind::Local, None);
    assert!(matches!(
        reverse_change,
        Err(WorkspaceAppError::Forbidden(_))
    ));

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
fn stream_bound_hosts_isolate_crashes_and_survive_reconnect_rebind() {
    let hub = Arc::new(PlacementRelayHub::default());

    // 1. Reconnect: open new stream, re-bind host to it, drop old stream -> host survives.
    let old_stream = hub.open_stream(PlacementStreamOwner::Local);
    hub.upsert_host(
        "local_1",
        PlacementHostKind::Local,
        Some(old_stream.stream_id()),
    )
    .unwrap();
    let new_stream = hub.open_stream(PlacementStreamOwner::Local);
    hub.upsert_host(
        "local_1",
        PlacementHostKind::Local,
        Some(new_stream.stream_id()),
    )
    .unwrap();
    drop(old_stream);
    assert_eq!(
        hub.select_host(),
        Some(("local_1".to_string(), PlacementHostKind::Local))
    );

    // 2. Two Local streams with distinct hosts: dropping one keeps the other's host.
    let second_stream = hub.open_stream(PlacementStreamOwner::Local);
    hub.upsert_host(
        "local_2",
        PlacementHostKind::Local,
        Some(second_stream.stream_id()),
    )
    .unwrap();
    assert_eq!(
        hub.select_host(),
        Some(("local_2".to_string(), PlacementHostKind::Local))
    );
    let (_pending_guard, mut rx) = hub.begin_request("app_1", "local_2", PlacementHostKind::Local);
    assert_eq!(hub.pending_count(), 1);

    // 3. Crashed window's host is purged while another Local stream is still open.
    drop(second_stream);
    assert_eq!(hub.pending_count(), 0);
    assert!(rx.try_recv().is_err());
    assert_eq!(
        hub.select_host(),
        Some(("local_1".to_string(), PlacementHostKind::Local))
    );

    // Dropping the last surviving stream purges its host too.
    drop(new_stream);
    assert!(!hub.has_host());
}

#[test]
fn crashed_window_host_is_purged_even_when_unhosted_local_stream_stays_open() {
    let hub = Arc::new(PlacementRelayHub::default());
    let cli_or_other_stream = hub.open_stream(PlacementStreamOwner::Local);
    let crashed_window_stream = hub.open_stream(PlacementStreamOwner::Local);
    hub.upsert_host(
        "window_1",
        PlacementHostKind::Local,
        Some(crashed_window_stream.stream_id()),
    )
    .unwrap();
    assert!(hub.has_host());

    drop(crashed_window_stream);
    assert!(!hub.has_host());
    drop(cli_or_other_stream);
}

#[tokio::test]
async fn dropping_in_flight_dock_future_cleans_up_pending_entry() {
    let (fixture, tab, app_id) = open_test_app();
    let apps = fixture.service.workspace_apps();
    apps.update_placement_host(
        UpdatePlacementHostRequest {
            host_id: "host_slow".into(),
            action: PlacementHostAction::Upsert,
            stream_id: None,
        },
        PlacementHostKind::Local,
    )
    .unwrap();

    {
        let prepared = apps
            .prepare_dock(
                &fixture.service,
                Some(&tab),
                &app_id,
                DockWorkspaceAppRequest {
                    zone: AppDockZone::Top,
                },
            )
            .expect("prepare dock");
        let fut = apps.execute_placement(&fixture.service, prepared, Duration::from_secs(30));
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
async fn dock_timeout_cleans_up_pending_and_preserves_host_for_next_request() {
    let (fixture, tab, app_id) = open_test_app();
    let apps = fixture.service.workspace_apps();
    let _stream = apps.open_placement_stream(PlacementStreamOwner::Local);
    apps.update_placement_host(
        UpdatePlacementHostRequest {
            host_id: "host_live".into(),
            action: PlacementHostAction::Upsert,
            stream_id: Some(_stream.stream_id().to_string()),
        },
        PlacementHostKind::Local,
    )
    .unwrap();

    let prepared = apps
        .prepare_dock(
            &fixture.service,
            Some(&tab),
            &app_id,
            DockWorkspaceAppRequest {
                zone: AppDockZone::Right,
            },
        )
        .expect("prepare first dock");
    let err = apps
        .execute_placement(&fixture.service, prepared, Duration::from_millis(20))
        .await
        .unwrap_err();
    assert!(matches!(err, WorkspaceAppError::PlacementTimeout { .. }));
    assert_eq!(apps.placement_pending_count(), 0);
    // Live stream host must survive a transient timeout.
    assert!(apps.placement.has_host());

    // A subsequent dock still routes to the surviving host and succeeds when acknowledged.
    let svc_for_ack = fixture.service.clone();
    let _sub = fixture
        .ui
        .listen("workspace-app-placement", move |payload| {
            let req_id = payload["request_id"].as_str().unwrap().to_string();
            let target_host = payload["target_host_id"].as_str().unwrap().to_string();
            let target_app = payload["app_id"].as_str().unwrap().to_string();
            assert_eq!(target_host, "host_live");
            let delivered = svc_for_ack
                .workspace_apps()
                .submit_placement_result(
                    &target_app,
                    PlacementHostKind::Local,
                    SubmitPlacementResultRequest {
                        request_id: req_id,
                        host_id: target_host,
                        ok: true,
                        zone: Some(AppDockZone::Top),
                        target: None,
                        mode: Some("docked".into()),
                        reopened_collapsed: false,
                        error: None,
                        message: None,
                    },
                )
                .expect("submit placement result");
            assert!(delivered);
        });

    let prepared_second = apps
        .prepare_dock(
            &fixture.service,
            Some(&tab),
            &app_id,
            DockWorkspaceAppRequest {
                zone: AppDockZone::Top,
            },
        )
        .expect("prepare second dock");
    let reply = apps
        .execute_placement(
            &fixture.service,
            prepared_second,
            Duration::from_millis(200),
        )
        .await
        .expect("second dock should reach surviving host");
    assert!(reply.ok);
    assert!(reply.applied);
    assert_eq!(reply.zone, Some(AppDockZone::Top));
}

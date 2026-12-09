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
                description: Some("Placement ack test".into()),
                html: Some("<h1>ok</h1>".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open app");
    (fixture, tab, opened.app_id)
}

#[tokio::test]
async fn dock_without_placement_host_fails_immediately_with_named_error() {
    let (fixture, tab, app_id) = open_test_app();
    let err = fixture
        .service
        .workspace_apps()
        .dock(
            &fixture.service,
            Some(&tab),
            &app_id,
            DockWorkspaceAppRequest {
                zone: AppDockZone::Top,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(
        err,
        WorkspaceAppError::PlacementFailed { ref code, ref action, .. }
            if code == "placement_owner_unavailable" && action == "dock"
    ));
}

#[tokio::test]
async fn dock_undock_and_focus_return_owner_acknowledged_placement_or_zone_refusal() {
    let (fixture, tab, app_id) = open_test_app();
    let apps = fixture.service.workspace_apps();
    apps.update_placement_host(UpdatePlacementHostRequest {
        host_id: "host_desktop_1".into(),
        action: PlacementHostAction::Upsert,
    })
    .unwrap();

    // Deterministic event-driven placement owner: accepts top/right/undock/focus, refuses bottom as zone_full.
    let svc_for_listener = fixture.service.clone();
    let _sub = fixture
        .ui
        .listen("workspace-app-placement", move |payload| {
            let req_id = payload["request_id"].as_str().unwrap().to_string();
            let target_app = payload["app_id"].as_str().unwrap().to_string();
            let action = payload["action"].as_str().unwrap();
            let zone = payload.get("zone").and_then(|v| v.as_str());
            let reply = if action == "dock" && zone == Some("bottom") {
                SubmitPlacementResultRequest {
                    request_id: req_id,
                    ok: false,
                    zone: None,
                    target: None,
                    mode: None,
                    reopened_collapsed: false,
                    error: Some("zone_full".into()),
                    message: Some("Dock zone 'bottom' already holds 3 apps".into()),
                }
            } else if action == "dock" {
                let parsed_zone = match zone {
                    Some("top") => Some(AppDockZone::Top),
                    Some("bottom-right") => Some(AppDockZone::BottomRight),
                    _ => Some(AppDockZone::Right),
                };
                SubmitPlacementResultRequest {
                    request_id: req_id,
                    ok: true,
                    zone: parsed_zone,
                    target: None,
                    mode: Some("docked".into()),
                    reopened_collapsed: true,
                    error: None,
                    message: None,
                }
            } else if action == "undock" {
                let parsed_target = match payload.get("target").and_then(|v| v.as_str()) {
                    Some("floating") => Some(AppUndockTarget::Floating),
                    _ => Some(AppUndockTarget::Tab),
                };
                SubmitPlacementResultRequest {
                    request_id: req_id,
                    ok: true,
                    zone: None,
                    target: parsed_target,
                    mode: Some(
                        if parsed_target == Some(AppUndockTarget::Floating) {
                            "floating"
                        } else {
                            "full"
                        }
                        .into(),
                    ),
                    reopened_collapsed: false,
                    error: None,
                    message: None,
                }
            } else {
                SubmitPlacementResultRequest {
                    request_id: req_id,
                    ok: true,
                    zone: Some(AppDockZone::Top),
                    target: None,
                    mode: Some("docked".into()),
                    reopened_collapsed: true,
                    error: None,
                    message: None,
                }
            };
            let delivered = svc_for_listener
                .workspace_apps()
                .submit_placement_result(&target_app, reply)
                .expect("submit placement result");
            assert!(delivered);
        });

    let docked = apps
        .dock(
            &fixture.service,
            Some(&tab),
            &app_id,
            DockWorkspaceAppRequest {
                zone: AppDockZone::Top,
            },
        )
        .await
        .expect("dock acked");
    assert!(docked.ok);
    assert!(docked.applied);
    assert_eq!(docked.zone, Some(AppDockZone::Top));
    assert_eq!(docked.mode.as_deref(), Some("docked"));

    let focused = apps
        .focus(&fixture.service, Some(&tab), &app_id)
        .await
        .expect("focus acked");
    assert!(focused.applied);
    assert_eq!(focused.zone, Some(AppDockZone::Top));
    assert_eq!(focused.mode.as_deref(), Some("docked"));

    let undocked = apps
        .undock(
            &fixture.service,
            Some(&tab),
            &app_id,
            UndockWorkspaceAppRequest {
                target: AppUndockTarget::Floating,
            },
        )
        .await
        .expect("undock acked");
    assert!(undocked.applied);
    assert_eq!(undocked.target, Some(AppUndockTarget::Floating));
    assert_eq!(undocked.mode.as_deref(), Some("floating"));

    let full_err = apps
        .dock(
            &fixture.service,
            Some(&tab),
            &app_id,
            DockWorkspaceAppRequest {
                zone: AppDockZone::Bottom,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(
        full_err,
        WorkspaceAppError::PlacementFailed { ref code, ref message, .. }
            if code == "zone_full" && message.contains("bottom")
    ));
}

#[tokio::test]
async fn dock_times_out_cleanly_when_registered_host_does_not_ack() {
    let (fixture, tab, app_id) = open_test_app();
    let apps = fixture.service.workspace_apps();
    apps.update_placement_host(UpdatePlacementHostRequest {
        host_id: "host_silent".into(),
        action: PlacementHostAction::Upsert,
    })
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
}

#[test]
fn relay_hub_rejects_mismatched_app_id() {
    let hub = PlacementRelayHub::default();
    let (req_id, _rx) = hub.begin_request("app_1");
    let rejected = hub.complete_request(
        "app_wrong",
        SubmitPlacementResultRequest {
            request_id: req_id,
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

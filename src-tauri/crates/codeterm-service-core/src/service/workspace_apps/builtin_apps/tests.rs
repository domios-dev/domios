use axum::http::Method;

use super::{resolve_builtin_asset, LIVE_TRANSCRIPT_BUILTIN_ID, LIVE_TRANSCRIPT_SLUG};
use crate::multiplexer::state::MultiplexerState;
use crate::service::test_fixture::ServiceFixture;
use crate::service::workspace_apps::app_server::serve_builtin_content;
use crate::service::workspace_apps::types::{
    AppScope, BindWorkspaceAppRequest, LaunchWorkspaceAppRequest, ListAppsFilter,
    UninstallWorkspaceAppRequest, WorkspaceAppError, WorkspaceAppSource,
};

fn fixture_with_two_tabs() -> (ServiceFixture, String, String, String) {
    let mut mux = MultiplexerState::empty();
    let general_ws = mux.create_workspace("General".into(), None);
    mux.set_workspace_protected(&general_ws.id, true);
    let work_ws = mux.create_workspace("Work".into(), None);
    let tab_a = mux.create_tab(&work_ws.id).expect("tab a");
    let tab_b = mux.create_tab(&work_ws.id).expect("tab b");
    if let Some(tab) = mux.get_tab_mut(&tab_a) {
        tab.title = "Shell".into();
    }
    if let Some(tab) = mux.get_tab_mut(&tab_b) {
        tab.title = "Agent".into();
    }
    let fixture = ServiceFixture::new(mux);
    (fixture, work_ws.id, tab_a, tab_b)
}

#[test]
fn live_transcript_builtin_singleton_moves_across_tabs_and_protects_system_slug() {
    let (fixture, ws_id, tab_a, tab_b) = fixture_with_two_tabs();
    let registry = fixture.service.workspace_apps();

    let snapshot = registry
        .list(&fixture.service, &ListAppsFilter::default())
        .expect("list apps");
    let saved = snapshot
        .saved
        .iter()
        .find(|app| app.slug == LIVE_TRANSCRIPT_SLUG)
        .expect("built-in live-transcript listed");
    assert_eq!(saved.icon, "audio-lines");
    assert_eq!(
        saved.source,
        WorkspaceAppSource::Builtin {
            id: LIVE_TRANSCRIPT_BUILTIN_ID.to_string(),
        }
    );

    let general_err = registry
        .launch(
            &fixture.service,
            None,
            LaunchWorkspaceAppRequest {
                workspace_id: None,
                scope: Some(AppScope::General),
                slug: LIVE_TRANSCRIPT_SLUG.to_string(),
                url: None,
            },
            0,
        )
        .unwrap_err();
    assert!(matches!(general_err, WorkspaceAppError::BadRequest(_)));

    let first_a = registry
        .launch(
            &fixture.service,
            Some(&tab_a),
            LaunchWorkspaceAppRequest {
                workspace_id: Some(ws_id.clone()),
                scope: Some(AppScope::Tab {
                    tab_id: tab_a.clone(),
                }),
                slug: LIVE_TRANSCRIPT_SLUG.to_string(),
                url: None,
            },
            0,
        )
        .expect("launch on tab a");
    assert_eq!(
        first_a.scope,
        AppScope::Tab {
            tab_id: tab_a.clone()
        }
    );
    assert_eq!(first_a.controller_tab_id.as_deref(), Some(tab_a.as_str()));

    let second_a = registry
        .launch(
            &fixture.service,
            None,
            LaunchWorkspaceAppRequest {
                workspace_id: Some(ws_id.clone()),
                scope: Some(AppScope::Tab {
                    tab_id: tab_a.clone(),
                }),
                slug: LIVE_TRANSCRIPT_SLUG.to_string(),
                url: None,
            },
            0,
        )
        .expect("relaunch on tab a returns same instance");
    assert_eq!(second_a.app_id, first_a.app_id);

    // Launching on another tab moves the single global instance to tab_b (same app_id).
    let moved_b = registry
        .launch(
            &fixture.service,
            None,
            LaunchWorkspaceAppRequest {
                workspace_id: Some(ws_id.clone()),
                scope: Some(AppScope::Tab {
                    tab_id: tab_b.clone(),
                }),
                slug: LIVE_TRANSCRIPT_SLUG.to_string(),
                url: None,
            },
            0,
        )
        .expect("launch on tab b moves singleton");
    assert_eq!(moved_b.app_id, first_a.app_id);
    assert_eq!(
        moved_b.scope,
        AppScope::Tab {
            tab_id: tab_b.clone()
        }
    );
    assert_eq!(moved_b.controller_tab_id.as_deref(), Some(tab_b.as_str()));
    assert_eq!(moved_b.controller_tab_title.as_deref(), Some("Agent"));

    let active_after_move = registry
        .list(&fixture.service, &ListAppsFilter::default())
        .expect("list apps after move")
        .active;
    assert_eq!(active_after_move.len(), 1);
    assert_eq!(active_after_move[0].app_id, first_a.app_id);
    assert_eq!(
        active_after_move[0].scope,
        AppScope::Tab {
            tab_id: tab_b.clone()
        }
    );

    let unbind_err = registry
        .bind(
            &fixture.service,
            None,
            &first_a.app_id,
            BindWorkspaceAppRequest {
                controller_tab_id: None,
                scope: Some(AppScope::General),
            },
        )
        .unwrap_err();
    assert!(matches!(unbind_err, WorkspaceAppError::BadRequest(_)));

    // Rebinding back to tab_a works on the single instance.
    let rebound_a = registry
        .bind(
            &fixture.service,
            None,
            &first_a.app_id,
            BindWorkspaceAppRequest {
                controller_tab_id: Some(tab_a.clone()),
                scope: None,
            },
        )
        .expect("rebind singleton back to tab a");
    assert_eq!(rebound_a.app_id, first_a.app_id);
    assert_eq!(
        rebound_a.scope,
        AppScope::Tab {
            tab_id: tab_a.clone()
        }
    );

    registry
        .launch(
            &fixture.service,
            None,
            LaunchWorkspaceAppRequest {
                workspace_id: Some(ws_id.clone()),
                scope: Some(AppScope::Tab {
                    tab_id: tab_b.clone(),
                }),
                slug: LIVE_TRANSCRIPT_SLUG.to_string(),
                url: None,
            },
            0,
        )
        .expect("move the rebound singleton to tab b");
    assert!(matches!(
        registry.close(&fixture.service, Some(&tab_a), &first_a.app_id),
        Err(WorkspaceAppError::ControlledByAnotherTab { .. })
    ));
    fixture
        .service
        .mux
        .write()
        .close_tab_with_reason(
            &tab_a,
            crate::multiplexer::types::TabCloseReason::AgentRunEnded,
        )
        .unwrap();
    fixture.service.dispose_closed_surface_runtimes();
    assert!(registry
        .list(&fixture.service, &ListAppsFilter::default())
        .unwrap()
        .active
        .iter()
        .any(|app| app.app_id == first_a.app_id));
    registry
        .close(&fixture.service, Some(&tab_b), &first_a.app_id)
        .expect("new controller stops the singleton");
    assert!(registry
        .list(&fixture.service, &ListAppsFilter::default())
        .expect("list after close")
        .active
        .is_empty());
    let fresh = registry
        .launch(
            &fixture.service,
            None,
            LaunchWorkspaceAppRequest {
                workspace_id: Some(ws_id),
                scope: Some(AppScope::Tab {
                    tab_id: tab_b.clone(),
                }),
                slug: LIVE_TRANSCRIPT_SLUG.to_string(),
                url: None,
            },
            0,
        )
        .expect("relaunch after close creates fresh instance");
    assert_ne!(fresh.app_id, first_a.app_id);

    let delete_err = registry
        .delete_saved(&fixture.service, None, None, LIVE_TRANSCRIPT_SLUG)
        .unwrap_err();
    assert!(matches!(delete_err, WorkspaceAppError::Forbidden(_)));

    let uninstall_err = registry
        .uninstall(
            &fixture.service,
            None,
            UninstallWorkspaceAppRequest {
                slug: LIVE_TRANSCRIPT_SLUG.to_string(),
                scope: AppScope::Tab { tab_id: tab_a },
            },
        )
        .unwrap_err();
    assert!(matches!(uninstall_err, WorkspaceAppError::Forbidden(_)));
}

#[test]
fn live_transcript_builtin_serves_html_with_bridge_css_and_js() {
    assert!(resolve_builtin_asset(LIVE_TRANSCRIPT_BUILTIN_ID, None).is_some());
    assert!(resolve_builtin_asset(LIVE_TRANSCRIPT_BUILTIN_ID, Some("app.css")).is_some());
    assert!(resolve_builtin_asset(LIVE_TRANSCRIPT_BUILTIN_ID, Some("app.js")).is_some());
    assert!(resolve_builtin_asset(LIVE_TRANSCRIPT_BUILTIN_ID, Some("../secret")).is_none());

    let html_resp = serve_builtin_content(LIVE_TRANSCRIPT_BUILTIN_ID, None, Method::GET);
    assert_eq!(html_resp.status(), axum::http::StatusCode::OK);
    assert_eq!(
        html_resp
            .headers()
            .get(axum::http::header::CONTENT_TYPE)
            .unwrap(),
        "text/html; charset=utf-8"
    );
}

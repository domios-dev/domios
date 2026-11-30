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
fn live_transcript_builtin_lists_launches_one_per_tab_and_protects_system_slug() {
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
            },
            0,
        )
        .unwrap_err();
    assert!(matches!(general_err, WorkspaceAppError::BadRequest(_)));

    let first_a = registry
        .launch(
            &fixture.service,
            None,
            LaunchWorkspaceAppRequest {
                workspace_id: Some(ws_id.clone()),
                scope: Some(AppScope::Tab {
                    tab_id: tab_a.clone(),
                }),
                slug: LIVE_TRANSCRIPT_SLUG.to_string(),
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
            },
            0,
        )
        .expect("relaunch on tab a returns same instance");
    assert_eq!(second_a.app_id, first_a.app_id);

    let inst_b = registry
        .launch(
            &fixture.service,
            None,
            LaunchWorkspaceAppRequest {
                workspace_id: Some(ws_id),
                scope: Some(AppScope::Tab {
                    tab_id: tab_b.clone(),
                }),
                slug: LIVE_TRANSCRIPT_SLUG.to_string(),
            },
            0,
        )
        .expect("launch on tab b");
    assert_ne!(inst_b.app_id, first_a.app_id);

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

    let dup_bind_err = registry
        .bind(
            &fixture.service,
            None,
            &first_a.app_id,
            BindWorkspaceAppRequest {
                controller_tab_id: Some(tab_b),
                scope: None,
            },
        )
        .unwrap_err();
    assert!(matches!(dup_bind_err, WorkspaceAppError::BadRequest(_)));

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

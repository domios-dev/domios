use axum::body::{to_bytes, Body};
use axum::http::{Request, StatusCode};
use codeterm_service_core::multiplexer::state::MultiplexerState;
use codeterm_service_core::multiplexer::types::AgentRole;
use codeterm_service_core::service::test_fixture::ServiceFixture;
use codeterm_types::pty::{AgentLiveState, BootStage, TimelineState};
use tower::ServiceExt;

async fn post_sleep(router: &axum::Router, tab_id: &str) -> (StatusCode, serde_json::Value) {
    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/tabs/{tab_id}/sleep"))
                .header("authorization", "Bearer preview-test-token")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
    let body = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
    (status, body)
}

#[tokio::test]
async fn sleep_route_freezes_idle_agent_tab_and_refuses_second_sleep() {
    let (mut mux, id) = MultiplexerState::new();
    {
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.protected = false;
        tab.agent_type = Some("fixture".into());
        tab.agent_session_id = Some("session-1".into());
        tab.session_binding_nonce = Some("nonce-1".into());
        tab.pty_id = Some("pty-1".into());
        tab.boot_stage = Some(BootStage::AgentReady);
        tab.role = Some(AgentRole::Worker);
    }
    let fixture = ServiceFixture::new(mux);
    let router = crate::routes::create_router(crate::transport_tabs::fixture::app_state(&fixture));

    let (status, body) = post_sleep(&router, &id).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["ok"], true);
    assert_eq!(body["tab_id"], id);
    assert_eq!(body["frozen"], true);
    assert_eq!(body["session_id"], "session-1");
    assert!(fixture.service.mux.read().get_tab(&id).unwrap().frozen);

    let (second_status, second_body) = post_sleep(&router, &id).await;
    assert_eq!(second_status, StatusCode::CONFLICT);
    assert_eq!(second_body["code"], "already_asleep");
}

#[tokio::test]
async fn sleep_route_refuses_busy_non_agent_protected_and_missing_tabs() {
    let (mut mux, main_id) = MultiplexerState::new();
    let ws = mux.get_active_workspace().unwrap().id.clone();
    let shell_id = mux.create_tab(&ws).unwrap();
    let busy_id = mux.create_tab(&ws).unwrap();
    {
        let main = mux.get_tab_mut(&main_id).unwrap();
        main.protected = true;
        main.agent_type = Some("fixture".into());

        let busy = mux.get_tab_mut(&busy_id).unwrap();
        busy.protected = false;
        busy.agent_type = Some("fixture".into());
        busy.boot_stage = Some(BootStage::AgentReady);
        busy.agent_state = Some(AgentLiveState {
            state: TimelineState::Working,
            subtype: None,
            status_line: None,
            phase: None,
            elapsed_ms: None,
            last_turn_summary: None,
            question: None,
        });
    }
    let fixture = ServiceFixture::new(mux);
    let router = crate::routes::create_router(crate::transport_tabs::fixture::app_state(&fixture));

    let (status, body) = post_sleep(&router, &main_id).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "protected_tab");

    let (status, body) = post_sleep(&router, &shell_id).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "not_agent_tab");

    let (status, body) = post_sleep(&router, &busy_id).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "tab_busy");
    assert_eq!(body["reason"], "tab_busy_working");

    let (status, body) = post_sleep(&router, "missing-tab").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["code"], "tab_not_found");
}

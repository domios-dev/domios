use super::*;
use serde_json::{json, Value};

#[tokio::test]
async fn cancel_before_registration_refuses_the_unknown_attempt_and_fences_its_late_start() {
    let (mut mux, tab) = MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().agent_type = Some("fixture".into());
    let foreign = mux.create_tab_record();
    let target = mux.get_tab_mut(&foreign).unwrap();
    target.agent_type = Some("fixture".into());
    target.restorable_launch.account_id = Some("another-account".into());
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());
    let app = router()
        .layer(middleware::from_fn_with_state(
            state.clone(),
            crate::auth::auth_middleware,
        ))
        .with_state(state);
    let request = |target: String, body: Value| {
        let app = app.clone();
        async move {
            let response = app
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri(format!("/api/tabs/{target}/agent/runtime/login"))
                        .header("authorization", "Bearer owner-token")
                        .header("content-type", "application/json")
                        .body(Body::from(body.to_string()))
                        .unwrap(),
                )
                .await
                .unwrap();
            let status = response.status();
            let bytes = axum::body::to_bytes(response.into_body(), 65536)
                .await
                .unwrap();
            (status, String::from_utf8(bytes.to_vec()).unwrap())
        }
    };
    let id = uuid::Uuid::new_v4().to_string();
    let (status, body) = request(tab.clone(), json!({"action":"cancel","startId":id})).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let receipt: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(receipt["outcome"], "refused");
    assert_eq!(receipt["error"]["code"], "login_start_unknown");
    assert_eq!(receipt["endedStartId"], id);
    let (status, body) = request(foreign, json!({"action":"cancel","startId":id})).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(body.contains("different account"));
    assert!(!body.contains("endedStartId"));
    let (status, body) = request(tab.clone(), json!({"method":"browser","startId":id})).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(body.contains("ended"));
    assert!(codeterm_service_core::service::agent_runtime::engine::for_tab(&tab).is_none());
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .agent_runtime_state
        .is_none());
}

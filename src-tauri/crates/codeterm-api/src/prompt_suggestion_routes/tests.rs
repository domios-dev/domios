use super::*;
use crate::transport_tabs::fixture;
use axum::{
    body::{to_bytes, Body},
    http::{Method, Request, StatusCode},
    middleware,
    routing::get,
    Router,
};
use codeterm_service_core::{
    api_support::access_policy::peer_access_allowed,
    mesh::types::AccessLevel,
    multiplexer::state::MultiplexerState,
    service::prompt_suggestions::{PromptSuggestionPayload, PROMPT_SUGGESTION_CHANGED_EVENT},
    service::test_fixture::ServiceFixture,
};
use tower::ServiceExt;

#[tokio::test]
async fn prompt_suggestion_routes_get_dismiss_and_auth() {
    let (mux, tab) = MultiplexerState::new();
    let svc_fixture = ServiceFixture::new(mux);
    let state = fixture::app_state(&svc_fixture);
    let app = Router::new()
        .route(
            "/api/tabs/{id}/prompt-suggestion",
            get(get_suggestion).delete(dismiss_suggestion),
        )
        .layer(middleware::from_fn_with_state(
            state.clone(),
            crate::auth::auth_middleware,
        ))
        .with_state(state);

    let unauthorized = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri(format!("/api/tabs/{tab}/prompt-suggestion"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);

    let req = |method: Method, uri: String| {
        Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", "Bearer preview-test-token")
            .body(Body::empty())
            .unwrap()
    };

    let missing = app
        .clone()
        .oneshot(req(
            Method::GET,
            "/api/tabs/missing-tab/prompt-suggestion".into(),
        ))
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);

    let initial = app
        .clone()
        .oneshot(req(
            Method::GET,
            format!("/api/tabs/{tab}/prompt-suggestion"),
        ))
        .await
        .unwrap();
    assert_eq!(initial.status(), StatusCode::OK);
    let initial_body = to_bytes(initial.into_body(), 4096).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<PromptSuggestionPayload>(&initial_body).unwrap(),
        PromptSuggestionPayload::empty(&tab)
    );

    let gen = svc_fixture
        .service
        .prompt_suggestion_store()
        .begin_generation(&tab);
    assert!(svc_fixture
        .service
        .prompt_suggestion_store()
        .commit_if_current(&tab, gen, "turn-7".into(), "commit the changes".into()));

    let active = app
        .clone()
        .oneshot(req(
            Method::GET,
            format!("/api/tabs/{tab}/prompt-suggestion"),
        ))
        .await
        .unwrap();
    assert_eq!(active.status(), StatusCode::OK);
    #[cfg(debug_assertions)]
    assert!(active
        .headers()
        .get("x-domios-prompt-suggestion-diag")
        .is_none());
    let active_body = to_bytes(active.into_body(), 4096).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<PromptSuggestionPayload>(&active_body).unwrap(),
        PromptSuggestionPayload::active(&tab, "turn-7".into(), "commit the changes".into())
    );

    #[cfg(debug_assertions)]
    {
        svc_fixture
            .service
            .prompt_suggestion_store()
            .record_diag_submit(&tab, true, true, true, true);
        let with_diag = app
            .clone()
            .oneshot(req(
                Method::GET,
                format!("/api/tabs/{tab}/prompt-suggestion"),
            ))
            .await
            .unwrap();
        assert_eq!(with_diag.status(), StatusCode::OK);
        let hdr = with_diag
            .headers()
            .get("x-domios-prompt-suggestion-diag")
            .and_then(|v| v.to_str().ok())
            .unwrap();
        assert_eq!(
            hdr,
            "req=1;owner=1;global=1;native=1;sdk_opt=none;resumed=none;reused=none;reuse_reject=none;init_ack=none;q_sends=0;mismatch=0;pre_sugg=0;idle_state=0;idle_other=0;idle_kind=none;sdk_stage=none;sdk=pending;host=pending"
        );
    }

    let mismatched = app
        .clone()
        .oneshot(req(
            Method::DELETE,
            format!("/api/tabs/{tab}/prompt-suggestion?turn_key=other-turn"),
        ))
        .await
        .unwrap();
    assert_eq!(mismatched.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        svc_fixture.service.get_prompt_suggestion(&tab),
        PromptSuggestionPayload::active(&tab, "turn-7".into(), "commit the changes".into())
    );

    let dismissed = app
        .clone()
        .oneshot(req(
            Method::DELETE,
            format!("/api/tabs/{tab}/prompt-suggestion?turn_key=turn-7"),
        ))
        .await
        .unwrap();
    assert_eq!(dismissed.status(), StatusCode::NO_CONTENT);

    let unscoped = app
        .clone()
        .oneshot(req(
            Method::DELETE,
            format!("/api/tabs/{tab}/prompt-suggestion"),
        ))
        .await
        .unwrap();
    assert_eq!(unscoped.status(), StatusCode::NO_CONTENT);

    let after = app
        .clone()
        .oneshot(req(
            Method::GET,
            format!("/api/tabs/{tab}/prompt-suggestion"),
        ))
        .await
        .unwrap();
    assert_eq!(after.status(), StatusCode::OK);
    let after_body = to_bytes(after.into_body(), 4096).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<PromptSuggestionPayload>(&after_body).unwrap(),
        PromptSuggestionPayload::empty(&tab)
    );

    let events = svc_fixture.ui.0.lock().clone();
    assert!(events.iter().any(|(name, payload)| {
        name == PROMPT_SUGGESTION_CHANGED_EVENT
            && payload["tab_id"] == tab
            && payload["turn_key"].is_null()
            && payload["text"].is_null()
    }));
}

#[test]
fn prompt_suggestion_mesh_access_policy_allows_full_and_scopes_reads() {
    let uri = "/api/tabs/tab-1/prompt-suggestion";
    assert!(peer_access_allowed(
        &AccessLevel::Full,
        "peer-1",
        &Method::GET,
        uri,
        |_| None
    ));
    assert!(peer_access_allowed(
        &AccessLevel::Full,
        "peer-1",
        &Method::DELETE,
        uri,
        |_| None
    ));
    assert!(peer_access_allowed(
        &AccessLevel::ReadOnly,
        "peer-1",
        &Method::GET,
        uri,
        |_| None
    ));
    assert!(!peer_access_allowed(
        &AccessLevel::ReadOnly,
        "peer-1",
        &Method::DELETE,
        uri,
        |_| None
    ));
}

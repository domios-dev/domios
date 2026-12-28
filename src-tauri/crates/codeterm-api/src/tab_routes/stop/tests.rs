use super::*;

#[tokio::test]
async fn stop_route_treats_a_json_request_without_a_body_like_an_empty_object() {
    use tower::ServiceExt;
    let fixture = codeterm_neighbors_service::test_support::fixture(
        codeterm_service_core::multiplexer::state::MultiplexerState::empty(),
    );
    let app = axum::Router::new()
        .route("/api/tabs/{id}/stop", axum::routing::post(stop_tab))
        .with_state(crate::test_support::app_state(&fixture));
    let send = |body: &'static str| {
        let app = app.clone();
        async move {
            let request = axum::http::Request::post("/api/tabs/missing/stop")
                .header("content-type", "application/json")
                .body(axum::body::Body::from(body))
                .unwrap();
            app.oneshot(request).await.unwrap().status()
        }
    };
    let without_body = send("").await;
    assert_ne!(without_body, StatusCode::BAD_REQUEST);
    assert_eq!(without_body, send("{}").await);
}

#[test]
fn stop_request_reads_its_origin_and_refuses_broken_json() {
    assert!(!stop_request(b"").unwrap().agent);
    assert!(!stop_request(b"{}").unwrap().agent);
    assert!(stop_request(br#"{"agent":true}"#).unwrap().agent);
    let (status, _) = stop_request(b"{").err().unwrap();
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[test]
fn refused_stop_returns_conflict_with_plain_error_never_http_500() {
    let (status, Json(body)) = stop_error_response(StopTabError::Refused {
        code: "stop_refused",
        message: "The agent couldn't stop this turn. Try again in a moment.".into(),
    });
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["ok"], false);
    assert_eq!(body["error"]["code"], "stop_refused");
    assert_eq!(
        body["error"]["message"],
        "The agent couldn't stop this turn. Try again in a moment."
    );
}

#[test]
fn verified_local_and_mesh_agents_cannot_claim_a_person_stop_and_cli_marks_its_origin() {
    use crate::auth::RequestActor;
    use codeterm_service_core::{
        mesh::crown::AuthenticatedAgent, service::tab_credentials::TabCaller,
    };
    for actor in [
        RequestActor::LocalAgent(TabCaller {
            tab_id: "agent".into(),
            binding_nonce: "launch".into(),
        }),
        RequestActor::RemoteAgent(AuthenticatedAgent {
            instance_id: "peer".into(),
            tab_id: "agent".into(),
            can_spawn: false,
        }),
        RequestActor::Service,
    ] {
        assert_eq!(
            stop_origin(actor, StopRequest::default()),
            StopOrigin::Agent
        );
    }
    for actor in [RequestActor::Owner, RequestActor::Peer] {
        assert_eq!(
            stop_origin(actor.clone(), StopRequest::default()),
            StopOrigin::Person
        );
        assert_eq!(
            stop_origin(actor, StopRequest { agent: true }),
            StopOrigin::Agent
        );
    }
}

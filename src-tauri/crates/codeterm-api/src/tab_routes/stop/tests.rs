use super::*;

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

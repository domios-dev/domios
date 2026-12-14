use super::{AccessLevel, CallerIdentity, RequestActor};
use crate::routes::AppState;
use axum::http::{HeaderMap, StatusCode};
use codeterm_service_core::service::prompt_authority::{AskedFor, PromptAnswerer};

/// Every route that answers an agent's prompt asks here first.
pub(crate) async fn authorize_prompt_answer(
    state: &AppState,
    headers: &HeaderMap,
    target: &str,
    asked: AskedFor,
) -> Result<(), (StatusCode, String)> {
    let target = target.to_owned();
    super::off_runtime(state, headers, move |state, headers| {
        let identity = super::caller_identity(state, headers)?;
        let limited_peer = match &identity {
            CallerIdentity::Peer {
                instance_id,
                access_level,
                ..
            } if *access_level != AccessLevel::Full => Some(instance_id.as_str()),
            _ => None,
        };
        let actor = RequestActor::authenticate(state, headers)?;
        let caller = match (&actor, limited_peer) {
            (RequestActor::Owner | RequestActor::Peer, Some(peer)) => {
                PromptAnswerer::LimitedPeer { peer }
            }
            (RequestActor::Owner | RequestActor::Peer, None) => PromptAnswerer::Owner,
            (RequestActor::LocalAgent(caller), _) => PromptAnswerer::Tab(caller),
            (RequestActor::RemoteAgent(agent), _) => PromptAnswerer::PeerAgent {
                peer: &agent.instance_id,
            },
            (RequestActor::Service, _) => {
                return Err((
                    StatusCode::FORBIDDEN,
                    "A service cannot answer for a person.".into(),
                ))
            }
        };
        state
            .svc
            .authorize_prompt_answer(caller, &target, asked)
            .map_err(|message| (StatusCode::FORBIDDEN, message))
    })
    .await
}

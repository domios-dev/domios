use super::{AccessLevel, CallerIdentity, RequestActor};
use crate::routes::AppState;
use axum::http::{HeaderMap, StatusCode};
use codeterm_service_core::service::prompt_authority::PromptAnswerer;

/// Every route that answers an agent's prompt asks here first.
pub(crate) async fn authorize_prompt_answer(
    state: &AppState,
    headers: &HeaderMap,
    target: &str,
    permission: bool,
) -> Result<(), (StatusCode, String)> {
    let target = target.to_owned();
    super::off_runtime(state, headers, move |state, headers| {
        let identity = super::caller_identity(state, headers)?;
        let limited_peer = matches!(
            &identity,
            CallerIdentity::Peer { access_level, .. } if *access_level != AccessLevel::Full
        );
        let actor = RequestActor::authenticate(state, headers)?;
        let caller = match &actor {
            RequestActor::Owner | RequestActor::Peer if limited_peer => {
                PromptAnswerer::Peer { full: false }
            }
            RequestActor::Owner => PromptAnswerer::Owner,
            RequestActor::Peer => PromptAnswerer::Peer { full: true },
            RequestActor::LocalAgent(caller) => PromptAnswerer::Tab(caller),
            RequestActor::RemoteAgent(agent) => PromptAnswerer::PeerAgent {
                peer: &agent.instance_id,
            },
            RequestActor::Service => {
                return Err((
                    StatusCode::FORBIDDEN,
                    "A service cannot answer for a person.".into(),
                ))
            }
        };
        state
            .svc
            .authorize_prompt_answer(caller, &target, permission)
            .map_err(|message| (StatusCode::FORBIDDEN, message))
    })
    .await
}

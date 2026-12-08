use axum::http::{HeaderMap, StatusCode};
use codeterm_service_core::{
    config::schema::AppearanceActor,
    mesh::{crown::AuthenticatedAgent, types::AccessLevel},
};

use super::Refusal;
use crate::{
    auth::{AuthenticatedOrigin, CallerIdentity},
    routes::AppState,
};

#[derive(Clone, Copy)]
pub(super) struct TabFacts {
    pub live_launch: bool,
    pub neighbor: bool,
    /// Controlled by a mesh peer that lacks Full access here.
    pub restricted_controller: bool,
}

/// Appearance is a delegated owner action: the owner, this machine's agents and Full-access
/// paired peers may use it. Returns the actor to record, or `None` to refuse.
pub(super) fn decide(
    machine: &str,
    identity: &CallerIdentity,
    origin: AuthenticatedOrigin,
    tab: Option<TabFacts>,
    peer_agent: Option<&AuthenticatedAgent>,
) -> Option<AppearanceActor> {
    use AuthenticatedOrigin::{Agent, Owner};
    match (identity, origin) {
        (CallerIdentity::Local, Owner) => Some(AppearanceActor::Owner),
        (CallerIdentity::Tab(caller), Agent) => tab
            .filter(|tab| tab.live_launch && !tab.neighbor && !tab.restricted_controller)
            .map(|_| AppearanceActor::Agent {
                machine: machine.into(),
                tab: caller.tab_id.clone(),
            }),
        (
            CallerIdentity::Peer {
                instance_id,
                access_level: AccessLevel::Full,
                ..
            },
            origin,
        ) => match origin {
            Owner => Some(AppearanceActor::Owner),
            Agent => peer_agent
                .filter(|agent| agent.instance_id == *instance_id)
                .map(|agent| AppearanceActor::Agent {
                    machine: instance_id.clone(),
                    tab: agent.tab_id.clone(),
                }),
            _ => None,
        },
        _ => None,
    }
}

pub(super) fn authorize(state: &AppState, headers: &HeaderMap) -> Result<AppearanceActor, Refusal> {
    let (identity, origin) = crate::auth::authenticated_request(state, headers)?;
    let tab = match &identity {
        CallerIdentity::Tab(caller) => tab_facts(state, &caller.tab_id, &caller.binding_nonce),
        _ => None,
    };
    let peer_agent = match &identity {
        CallerIdentity::Peer { .. } => {
            crate::auth::authenticated_agent_for_origin(state, headers, origin)?
        }
        _ => None,
    };
    let machine = state.mesh.lock().ident.identity.instance_id.clone();
    decide(&machine, &identity, origin, tab, peer_agent.as_ref()).ok_or((
        StatusCode::FORBIDDEN,
        "Appearance changes require the owner, an agent on this machine or a Full-access paired peer"
            .into(),
    ))
}

fn tab_facts(state: &AppState, tab_id: &str, nonce: &str) -> Option<TabFacts> {
    let (live_launch, neighbor, controller) = {
        let mux = state.svc.mux.read();
        let tab = mux.get_tab(tab_id)?;
        (
            !nonce.is_empty() && tab.session_binding_nonce.as_deref() == Some(nonce),
            tab.neighbor_authority.is_some(),
            tab.ownership.as_ref().map(|owner| owner.peer_id.clone()),
        )
    };
    let restricted_controller = controller.is_some_and(|peer| {
        state
            .mesh
            .lock()
            .paired_peers
            .get(&peer)
            .is_none_or(|peer| peer.access_level != AccessLevel::Full)
    });
    Some(TabFacts {
        live_launch,
        neighbor,
        restricted_controller,
    })
}

#[cfg(test)]
mod tests;

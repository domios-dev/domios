use super::*;
use codeterm_service_core::service::messenger::WorkOrigin;

/// Host-verified provenance for `/api/tabs/{id}/chat-send`, derived strictly from
/// middleware-populated request extensions rather than caller-controlled headers or body.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SenderOrigin(pub WorkOrigin);

impl axum::extract::FromRequestParts<AppState> for SenderOrigin {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        _state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        if parts
            .extensions
            .get::<crate::auth::CallerIdentity>()
            .is_some_and(crate::auth::is_limited_caller)
        {
            return Ok(Self(WorkOrigin::LimitedPeer));
        }
        let local_identity = matches!(
            parts.extensions.get::<crate::auth::CallerIdentity>(),
            Some(crate::auth::CallerIdentity::Local)
        );
        let owner_origin = matches!(
            parts.extensions.get::<crate::auth::AuthenticatedOrigin>(),
            Some(crate::auth::AuthenticatedOrigin::Owner)
        );
        let remote_fenced = parts
            .extensions
            .get::<crate::auth::remote::RemoteFence>()
            .is_some();
        let tailnet = parts
            .extensions
            .get::<codeterm_neighbors_service::service::account_mesh::tailnet::TailnetListener>()
            .is_some();
        let loopback = parts
            .extensions
            .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
            .is_some_and(|peer| peer.0.ip().is_loopback());
        let remote_peer_header = parts.headers.contains_key("x-codeterm-peer-id")
            || parts.headers.contains_key("x-codeterm-relayed-by");
        Ok(Self(WorkOrigin::owner(
            local_identity
                && owner_origin
                && !remote_fenced
                && !tailnet
                && loopback
                && !remote_peer_header,
        )))
    }
}

pub(super) fn bind_source(
    state: &AppState,
    headers: &HeaderMap,
    body: &mut SendTextBody,
    service_push: bool,
) -> Result<(), SendRejection> {
    let remote_agent = if !service_push {
        crate::auth::remote_agent(state, headers).map_err(|(status, message)| SendRejection {
            status,
            body: serde_json::json!({"ok":false,"error":{"code":"forbidden","message":message}}),
        })?
    } else {
        None
    };
    if let Some(agent) = remote_agent {
        if body.system_context.is_some()
            || body
                .source_tab
                .as_ref()
                .is_some_and(|tab| tab != &agent.tab_id)
        {
            return Err(SendRejection::from((
                StatusCode::FORBIDDEN,
                "Remote agents cannot claim another actor or system provenance",
            )));
        }
        body.source_tab = Some(agent.tab_id);
        body.source_peer = Some(
            state
                .mesh
                .lock()
                .paired_peers
                .get(&agent.instance_id)
                .map(|peer| peer.instance_name.clone())
                .unwrap_or(agent.instance_id),
        );
    } else if !service_push
        && crate::auth::caller_peer_id(state, headers).is_none()
        && crate::auth::authenticated_origin(state, headers)
            .is_ok_and(|origin| origin != crate::auth::AuthenticatedOrigin::Mesh)
    {
        body.source_tab = crate::auth::caller_claim(state, headers, body.source_tab.as_deref())
            .map_err(|(status, message)| SendRejection {
            status,
            body: serde_json::json!({"ok":false,"error":{"code":"forbidden","message":message}}),
        })?;
        if crate::auth::tab_caller(state, headers)
            .map_err(|_| SendRejection::from((StatusCode::FORBIDDEN, "Invalid caller credential")))?
            .is_some()
            && (body.source_peer.is_some() || body.system_context.is_some())
        {
            return Err(SendRejection::from((
                StatusCode::FORBIDDEN,
                "Tab credentials cannot supply peer or system provenance",
            )));
        }
    } else if service_push
        && (body.source_tab.is_some()
            || body.source_peer.is_some()
            || body.system_context.is_some())
    {
        return Err(SendRejection::from((
            StatusCode::FORBIDDEN,
            "Service push cannot claim a tab sender",
        )));
    }
    // Another machine that names no peer to reply to has no tab here to speak as.
    if body.source_peer.as_deref().is_none_or(str::is_empty)
        && matches!(
            crate::auth::caller_identity(state, headers),
            Ok(crate::auth::CallerIdentity::Peer { .. } | crate::auth::CallerIdentity::Relayed)
        )
    {
        body.source_tab = None;
    }
    Ok(())
}

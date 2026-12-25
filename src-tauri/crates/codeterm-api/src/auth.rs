use axum::{
    extract::{ConnectInfo, Request, State as AxumState},
    http::{Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};
use codeterm_neighbors_service::prelude::*;
use std::net::SocketAddr;

mod actor;
pub(crate) mod peer_grant;
use peer_grant::PeerGrant;
mod relay_agent;
pub(crate) use relay_agent::{authenticated_agent, authenticated_agent_for_origin, remote_agent};
mod credential_kind;
mod prompt_answer;
pub(crate) use prompt_answer::authorize_prompt_answer;
mod refusal_log;
pub(crate) mod remote;
pub use actor::{ActorHeaders, AgentHeaders, RequestActor};
mod tab;
pub(crate) use tab::{actor_ref, caller_claim, refuse_non_full_controller_tab, tab_caller};
#[cfg(test)]
mod neighbor_tests;
#[cfg(test)]
mod remote_tests;

use super::routes::AppState;
use codeterm_service_core::api_support::access_policy::peer_access_allowed;
use codeterm_service_core::mesh::types::AccessLevel;
use codeterm_service_core::service::tokens::token_fp;

pub use codeterm_service_core::mesh::crown::AuthenticatedOrigin;

#[derive(Clone, Debug)]
pub enum CallerIdentity {
    Local,
    Phone {
        phone_id: String,
    },
    Relayed,
    Tab(codeterm_service_core::service::tab_credentials::TabCaller),
    ServicePush {
        service_id: String,
    },
    Peer {
        instance_id: String,
        access_level: AccessLevel,
        relay_protocol_version: u16,
    },
}

pub fn is_service_push_allowed(method: &str, path: &str) -> bool {
    if method != "POST" {
        return false;
    }
    let Some(rest) = path.strip_prefix("/api/tabs/") else {
        return false;
    };
    let Some(tab_id) = rest.strip_suffix("/send") else {
        return false;
    };
    !tab_id.is_empty() && !tab_id.contains('/')
}

fn tab_hook_target<'a>(method: &Method, path: &'a str) -> Option<(&'a str, &'a str)> {
    if method != Method::POST {
        return None;
    }
    let rest = path.strip_prefix("/api/tabs/")?;
    let (tab_id, event) = rest.split_once("/hook/")?;
    if tab_id.is_empty() || tab_id.contains('/') {
        return None;
    }
    matches!(event, "session_start" | "provider_event" | "stop").then_some((tab_id, event))
}

/// The link handshake authenticates by signed membership, installation possession and
/// both online permits; nothing on these paths can create a pair without them.
pub(crate) const PUBLIC_PATHS: &[&str] = &[
    "/api/health",
    "/api/mesh/ping",
    "/api/mesh/link/hello",
    "/api/mesh/link/confirm",
    "/api/mesh/link/commit",
];

fn bearer_exempt(method: &Method, path: &str) -> bool {
    !path.starts_with("/api/") || PUBLIC_PATHS.contains(&path) || is_custom_auth(method, path)
}

fn listener_bearer_exempt(method: &Method, path: &str, tailnet_listener: bool) -> bool {
    if tailnet_listener {
        !path.starts_with("/api/")
            || tailnet_exempt(method, path)
            || is_inbound_webhook_path(method, path)
            || crate::mobile_pairing_routes::is_exchange_path(method, path)
    } else {
        bearer_exempt(method, path)
    }
}

fn tailnet_exempt(method: &Method, path: &str) -> bool {
    (method == Method::GET && matches!(path, "/api/health" | "/api/mesh/ping"))
        || (method == Method::POST
            && matches!(
                path,
                "/api/mesh/link/hello"
                    | "/api/mesh/link/confirm"
                    | "/api/mesh/link/commit"
                    | "/api/mesh/relay"
                    | "/api/mesh/announce"
                    | "/api/mesh/account-presence"
            ))
        || (method == Method::DELETE && is_custom_auth(method, path))
}

fn peer_protocol_allowed(version: u16, _path: &str) -> bool {
    codeterm_service_core::mesh::types::is_supported_relay_protocol(version)
}

fn peer_protocol_refusal(version: u16) -> Option<String> {
    (!peer_protocol_allowed(version, ""))
        .then(codeterm_service_core::mesh::version::peer_upgrade_message)
}

fn announce_judges_own_protocol(method: &Method, path: &str) -> bool {
    method == Method::POST && path == "/api/mesh/announce"
}

// A signed announce is the only writer of the stored protocol, so it is judged by its own body.
fn stored_protocol_refusal(method: &Method, path: &str, stored_version: u16) -> Option<String> {
    if announce_judges_own_protocol(method, path) {
        return None;
    }
    peer_protocol_refusal(stored_version)
}

#[derive(Debug, PartialEq, Eq)]
enum StoredProtocolAnswer {
    Proceed,
    EmptyGossip,
    UpgradeRequired(String),
}

// A v1.14 peer retries a failed sync on every 15s health tick and only backs off to its
// periodic interval after a successful one, so an empty gossip snapshot is its sole backoff.
fn stored_protocol_answer(
    method: &Method,
    path: &str,
    stored_version: u16,
) -> StoredProtocolAnswer {
    match stored_protocol_refusal(method, path, stored_version) {
        None => StoredProtocolAnswer::Proceed,
        Some(_) if method == Method::POST && path == "/api/mesh/sync" => {
            StoredProtocolAnswer::EmptyGossip
        }
        Some(message) => StoredProtocolAnswer::UpgradeRequired(message),
    }
}

fn empty_gossip_snapshot() -> codeterm_service_core::mesh::types::MeshSyncPayload {
    codeterm_service_core::mesh::types::MeshSyncPayload {
        endpoints: Vec::new(),
        peers: Vec::new(),
        generation: 0,
    }
}

fn record_peer_protocol(state: &AppState, instance_id: &str, stored_version: u16) {
    use codeterm_service_core::mesh::protocol_refusals::ProtocolRefusalTransition;
    let refused = peer_protocol_refusal(stored_version).is_some();
    let transition = state
        .mesh
        .lock()
        .protocol_refusals
        .observe(instance_id, refused);
    match transition {
        Some(ProtocolRefusalTransition::Refused) => log::warn!(
            "[auth] Refusing peer {} on relay protocol {} until it upgrades; later requests are answered silently",
            instance_id,
            stored_version
        ),
        Some(ProtocolRefusalTransition::Accepted) => log::info!(
            "[auth] Peer {} now uses relay protocol {}; refusal cleared",
            instance_id,
            stored_version
        ),
        None => {}
    }
}

fn requires_mesh_network(method: &Method, path: &str) -> bool {
    path.starts_with("/api/mesh/")
        && path != "/api/mesh/ping"
        && path != "/api/mesh/enabled"
        && !(method == Method::GET && path == "/api/mesh/inventory")
}

fn remote_network_allowed(mesh_enabled: bool, address: Option<SocketAddr>) -> bool {
    mesh_enabled || address.is_none_or(|address| address.ip().is_loopback())
}

/// Exact routes whose handlers authenticate their own peer proofs.
pub(crate) fn is_custom_auth(method: &Method, path: &str) -> bool {
    if matches!(path, "/api/mesh/relay") {
        return true;
    }
    // Announce accepts an authenticated renewal before re-evaluating an expired edge.
    if method == Method::POST && matches!(path, "/api/mesh/announce" | "/api/mesh/account-presence")
    {
        return true;
    }
    if is_inbound_webhook_path(method, path) {
        return true;
    }
    if crate::plugin_media_routes::is_playback_path(method, path) {
        return true;
    }
    if crate::tab_media_routes::is_tab_media_path(method, path) {
        return true;
    }
    if crate::mesh_routes::relay::is_relay_media_path(method, path) {
        return true;
    }
    if is_graph_event_path(method, path) {
        return true;
    }
    if path.starts_with("/api/mesh/relay-asset/") {
        return true;
    }
    if crate::stream_mux::is_ws_upgrade_path(method, path) {
        return true;
    }
    if crate::mobile_pairing_routes::is_exchange_path(method, path) {
        return true;
    }
    false
}

fn is_graph_event_path(method: &Method, path: &str) -> bool {
    method == Method::POST
        && path
            .strip_prefix("/api/graph/events/")
            .is_some_and(|id| !id.is_empty() && !id.contains('/') && id.len() <= 128)
}

pub(crate) fn is_inbound_webhook_path(method: &Method, path: &str) -> bool {
    if method == Method::POST && crate::blueprint_webhook_routes::is_ingress(path) {
        return true;
    }
    method == Method::POST
        && matches!(
            path,
            codeterm_service_core::service::web_access::PEBBLE_WEBHOOK_PATH
                | crate::inbound_webhook::ci::PATH
        )
}

fn identify_caller(state: &AppState, auth_header: &str) -> Result<CallerIdentity, ()> {
    authenticate_caller(state, auth_header).map(|(identity, _, _)| identity)
}

fn authenticate_caller(
    state: &AppState,
    auth_header: &str,
) -> Result<(CallerIdentity, AuthenticatedOrigin, Option<PeerGrant>), ()> {
    let token = auth_header.strip_prefix("Bearer ").unwrap_or("");
    if token.is_empty() {
        return Err(());
    }

    if let Some(caller) = state.svc.identify_tab_credential(token) {
        return Ok((
            CallerIdentity::Tab(caller),
            AuthenticatedOrigin::Agent,
            None,
        ));
    }

    if let Some(ref api_token) = state.config.lock().api.token {
        // differing byte and leaks the token prefix length via timing.
        if !api_token.is_empty()
            && codeterm_service_core::service::tokens::constant_time_eq(
                token.as_bytes(),
                api_token.as_bytes(),
            )
        {
            return Ok((CallerIdentity::Local, AuthenticatedOrigin::Owner, None));
        }
    }

    if let Some(phone_id) = state.svc.phone_pairing.authenticate_token(token) {
        return Ok((
            CallerIdentity::Phone { phone_id },
            AuthenticatedOrigin::Owner,
            None,
        ));
    }

    if let Ok(Some(svc_id)) = codeterm_service_core::service::push::validate_push(
        auth_header,
        &state.svc.tokens,
        &state.svc.services_store,
    ) {
        return Ok((
            CallerIdentity::ServicePush { service_id: svc_id },
            AuthenticatedOrigin::Service,
            None,
        ));
    }

    let (known_keys, own_id) = mesh_keys(state);

    match codeterm_service_core::mesh::crown::verify_request_claims(token, &known_keys) {
        Ok(claims) if claims.from_instance_id == own_id => {
            let identity = if claims.origin.owner_trusted() {
                CallerIdentity::Local
            } else {
                CallerIdentity::Relayed
            };
            Ok((identity, claims.origin, None))
        }
        Ok(claims) => {
            let sender_id = claims.from_instance_id;
            let mesh = state.mesh.lock();
            let peer = mesh.paired_peers.get(&sender_id).ok_or(())?;
            if known_keys.get(&sender_id) != Some(&peer.public_key) {
                return Err(());
            }
            if claims.origin == AuthenticatedOrigin::Agent
                && claims
                    .agent
                    .as_ref()
                    .is_none_or(|agent| agent.instance_id != sender_id)
            {
                return Err(());
            }
            let grant = PeerGrant::capture(&mesh, &sender_id).ok_or(())?;
            let access_level = grant.access().clone();
            let relay_protocol_version = peer.relay_protocol_version;
            Ok((
                CallerIdentity::Peer {
                    instance_id: sender_id,
                    access_level,
                    relay_protocol_version,
                },
                claims.origin,
                Some(grant),
            ))
        }
        Err(_) => Err(()),
    }
}

pub(crate) fn mesh_keys(state: &AppState) -> (std::collections::HashMap<String, String>, String) {
    let mesh = state.mesh.lock();
    let mut known_keys = mesh.known_public_keys();
    let own_id = mesh.ident.identity.instance_id.clone();
    // identities serialized before public_key was added to MeshIdentity, which otherwise 401 every CLI call from outside a PTY (issue #1 from 1.1.9 SMOKE).
    let self_pubkey = mesh.ident.identity.public_key.clone().or_else(|| {
        mesh.ident
            .identity
            .private_key
            .as_ref()
            .and_then(|sk| codeterm_service_core::mesh::crown::public_key_from_private(sk).ok())
    });
    if let Some(pk) = self_pubkey {
        known_keys.insert(own_id.clone(), pk);
    }
    drop(mesh);
    (known_keys, own_id)
}

pub(crate) fn authenticated_origin(
    state: &AppState,
    headers: &axum::http::HeaderMap,
) -> Result<AuthenticatedOrigin, (StatusCode, String)> {
    authenticated_request(state, headers).map(|(_, origin)| origin)
}

pub(crate) fn caller_identity(
    state: &AppState,
    headers: &axum::http::HeaderMap,
) -> Result<CallerIdentity, (StatusCode, String)> {
    authenticated_request(state, headers).map(|(identity, _)| identity)
}

/// Handler re-authentication verifies signatures and may scan service tokens, so it never runs on a runtime worker.
pub(crate) async fn off_runtime<T: Send + 'static>(
    state: &AppState,
    headers: &axum::http::HeaderMap,
    work: impl FnOnce(&AppState, &axum::http::HeaderMap) -> Result<T, (StatusCode, String)>
        + Send
        + 'static,
) -> Result<T, (StatusCode, String)> {
    let (state, headers) = (state.clone(), headers.clone());
    tokio::task::spawn_blocking(move || work(&state, &headers))
        .await
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
}

pub(crate) fn authenticated_request(
    state: &AppState,
    headers: &axum::http::HeaderMap,
) -> Result<(CallerIdentity, AuthenticatedOrigin), (StatusCode, String)> {
    let auth = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    authenticate_caller(state, auth)
        .map(|(identity, origin, _)| (identity, origin))
        .map_err(|()| (StatusCode::UNAUTHORIZED, "Invalid or missing token".into()))
}

#[cfg(test)]
fn plan_limit_locked_peer(state: &AppState, token: &str) -> Option<String> {
    match credential_kind::classify_mesh_refusal(state, token) {
        credential_kind::MeshRefusal::PlanLimitLocked(peer_id) => Some(peer_id),
        credential_kind::MeshRefusal::NotReady | credential_kind::MeshRefusal::Unauthorized(_) => {
            None
        }
    }
}

const MESH_NOT_READY_RETRY_AFTER_SECS: &str = "2";

pub(super) fn mesh_not_ready_response() -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        [(
            axum::http::header::RETRY_AFTER,
            MESH_NOT_READY_RETRY_AFTER_SECS,
        )],
        axum::Json(serde_json::json!({
            "ok": false,
            "error": {
                "code": "mesh_not_ready",
                "message": "Mesh admission is still loading; retry shortly",
            }
        })),
    )
        .into_response()
}

fn log_mesh_not_ready(
    method: &Method,
    path: &str,
    remote_address: Option<SocketAddr>,
    kind: &str,
    suppressed: u64,
) {
    let remote = remote_address
        .map(|address| address.to_string())
        .unwrap_or_else(|| "unknown".into());
    if suppressed > 0 {
        log::warn!(
            "[auth-503] {} {} remote={} credential_kind={} reason=mesh_not_ready suppressed={}",
            method,
            path,
            remote,
            kind,
            suppressed,
        );
    } else {
        log::warn!(
            "[auth-503] {} {} remote={} credential_kind={} reason=mesh_not_ready",
            method,
            path,
            remote,
            kind,
        );
    }
}

/// A paired machine with full access is the owner's own; any other one is not.
pub(crate) fn is_limited_caller(caller: &CallerIdentity) -> bool {
    matches!(caller, CallerIdentity::Peer { access_level, .. } if !matches!(access_level, AccessLevel::Full))
}

/// Whether another machine without full access is asking.
pub(crate) fn is_limited_peer(state: &AppState, headers: &axum::http::HeaderMap) -> bool {
    authenticated_request(state, headers).is_ok_and(|(caller, _)| is_limited_caller(&caller))
}

pub(crate) fn caller_peer_id(state: &AppState, headers: &axum::http::HeaderMap) -> Option<String> {
    let auth = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    match identify_caller(state, auth).ok()? {
        CallerIdentity::Peer { instance_id, .. } => Some(instance_id),
        _ => None,
    }
}

pub(crate) fn is_local_caller(state: &AppState, headers: &axum::http::HeaderMap) -> bool {
    let auth = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    identify_caller(state, auth).is_ok_and(ownership_release_is_local)
}

fn ownership_release_is_local(caller: CallerIdentity) -> bool {
    matches!(caller, CallerIdentity::Local | CallerIdentity::Tab(_))
}

pub(crate) fn isolated_peer_id(identity: &CallerIdentity) -> Option<String> {
    match identity {
        CallerIdentity::Peer {
            instance_id,
            access_level: AccessLevel::AgentIsolated,
            ..
        } => Some(instance_id.clone()),
        _ => None,
    }
}

pub(crate) fn peer_owns_tab(
    peer_id: &str,
    tab: &codeterm_service_core::multiplexer::types::Tab,
) -> bool {
    tab.ownership
        .as_ref()
        .is_some_and(|ownership| ownership.peer_id == peer_id)
}

pub(crate) fn tab_owner_peer_id(state: &AppState, tab_id: &str) -> Option<String> {
    let mux = state.svc.mux.read();
    // Resolve exactly as the tab handlers do, so an alias cannot name a different tab.
    let resolved = mux.resolve_tab_id(tab_id)?;
    mux.get_tab(&resolved)
        .and_then(|tab| tab.ownership.as_ref())
        .map(|ownership| ownership.peer_id.clone())
}

/// Authorizes an authenticated peer request against live tab ownership; shared by
/// the signed-request middleware and the inbound mesh relay.
pub(crate) fn authorize_peer_request(
    state: &AppState,
    access: &AccessLevel,
    peer_id: &str,
    method: &Method,
    path: &str,
) -> bool {
    peer_access_allowed(access, peer_id, method, path, |tab_id| {
        tab_owner_peer_id(state, tab_id)
    })
}

pub(crate) fn caller_access_level(
    state: &AppState,
    headers: &axum::http::HeaderMap,
) -> Result<AccessLevel, (StatusCode, String)> {
    let auth = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    match identify_caller(state, auth) {
        Ok(CallerIdentity::Local | CallerIdentity::Tab(_)) => Ok(AccessLevel::Full),
        Ok(CallerIdentity::Peer { access_level, .. }) => Ok(access_level),
        Ok(
            CallerIdentity::ServicePush { .. }
            | CallerIdentity::Relayed
            | CallerIdentity::Phone { .. },
        ) => Err((
            StatusCode::FORBIDDEN,
            "Caller lacks authority to inspect mesh inventory".into(),
        )),
        Err(()) => Err((StatusCode::UNAUTHORIZED, "Invalid or missing token".into())),
    }
}

enum AuthOutcome {
    Allowed(Request, bool),
    Rejected(Response),
}

impl From<Response> for AuthOutcome {
    fn from(response: Response) -> Self {
        Self::Rejected(response)
    }
}

pub async fn auth_middleware(
    AxumState(state): AxumState<AppState>,
    req: Request,
    next: Next,
) -> Response {
    let token = req
        .headers()
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(str::to_owned);
    let caller = if let Some(token) = token {
        let service = state.svc.clone();
        #[cfg(debug_assertions)]
        let (queued, route) = (
            std::time::Instant::now(),
            crate::remote_app_frame_routes::redact_path_for_log(req.uri().path()).into_owned(),
        );
        match tokio::task::spawn_blocking(move || {
            #[cfg(debug_assertions)]
            let started = std::time::Instant::now();
            let caller = service.identify_tab_credential(&token);
            #[cfg(debug_assertions)]
            if queued.elapsed().as_millis() >= 50 {
                log::debug!(
                    "[REST-CREDENTIAL] {} queue={}ms execution={}ms thread={:?}",
                    route,
                    started.duration_since(queued).as_millis(),
                    started.elapsed().as_millis(),
                    std::thread::current().id()
                );
            }
            caller
        })
        .await
        {
            Ok(caller) => caller,
            Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        }
    } else {
        None
    };
    if let Some(caller) = caller {
        if let Err(message) = state
            .svc
            .authorize_neighbor_http(&caller, req.method().as_str(), req.uri().path())
            .await
        {
            return neighbor_capability_failure(message);
        }
    }
    let local_liveness = matches!(req.uri().path(), "/api/health" | "/api/mesh/ping")
        && req
            .extensions()
            .get::<ConnectInfo<SocketAddr>>()
            .is_some_and(|peer| peer.0.ip().is_loopback());
    if local_liveness {
        return next.run(req).await;
    }
    #[cfg(debug_assertions)]
    let queued = std::time::Instant::now();
    let response_state = state.clone();
    let outcome = tokio::task::spawn_blocking(move || {
        #[cfg(debug_assertions)]
        let (started, route, queue_ms) = (
            std::time::Instant::now(),
            crate::remote_app_frame_routes::redact_path_for_log(req.uri().path()).into_owned(),
            queued.elapsed().as_millis(),
        );
        let result = authorize_request(state, req);
        #[cfg(debug_assertions)]
        if queue_ms > 100 || started.elapsed().as_millis() > 100 {
            log::debug!(
                "[REST-AUTH] {} queue={}ms execution={}ms",
                route,
                queue_ms,
                started.elapsed().as_millis()
            );
        }
        result
    })
    .await;
    match outcome {
        Ok(AuthOutcome::Allowed(req, false)) => next.run(req).await,
        Ok(AuthOutcome::Allowed(req, true)) => {
            let Some(grant) = req.extensions().get::<PeerGrant>().cloned() else {
                return PeerGrant::refusal();
            };
            if !grant.current(&response_state.mesh.lock()) {
                return PeerGrant::refusal();
            }
            let method = req.method().clone();
            let uri = req.uri().to_string();
            let full_access =
                codeterm_service_core::api_support::access_policy::allows_full_dispatch(
                    grant.access(),
                );
            let response =
                super::peer_redaction::redact_peer_response(next.run(req).await, full_access).await;
            grant.fence_response(response, response_state, method, uri)
        }
        Ok(AuthOutcome::Rejected(response)) => response,
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

fn neighbor_capability_failure(message: String) -> Response {
    let reason = message.split(':').next().unwrap_or("neighbor_forbidden");
    (
        StatusCode::FORBIDDEN,
        axum::Json(serde_json::json!({"code":reason,"reason":reason,"message":message})),
    )
        .into_response()
}

fn authorize_request(state: AppState, mut req: Request) -> AuthOutcome {
    #[cfg(test)]
    if let Some(entered) = req
        .extensions()
        .get::<std::sync::Arc<tokio::sync::Notify>>()
    {
        entered.notify_one();
    }
    let path = req.uri().path().to_string();
    let method = req.method().clone();
    let tailnet_listener = req
        .extensions()
        .get::<codeterm_neighbors_service::service::account_mesh::tailnet::TailnetListener>()
        .is_some();
    if tailnet_listener && path != "/api/health" && tailnet_exempt(&method, &path) {
        let (account_ready, signed_in) = {
            let mesh = state.mesh.lock();
            (
                mesh.is_account_ready(),
                mesh.account_state().signed_in_account().is_some(),
            )
        };
        let mesh_enabled = state.config.lock().mesh.enabled;
        if !mesh_enabled {
            return StatusCode::SERVICE_UNAVAILABLE.into_response().into();
        }
        if !account_ready {
            return mesh_not_ready_response().into();
        }
        if !signed_in {
            return StatusCode::SERVICE_UNAVAILABLE.into_response().into();
        }
    }

    let remote_address = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(address)| *address);
    if !tailnet_listener
        && !remote_network_allowed(state.config.lock().mesh.enabled, remote_address)
    {
        log::warn!(
            "[auth] Rejecting remote {} {} — mesh disabled",
            method,
            crate::remote_app_frame_routes::redact_path_for_log(&path)
        );
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            "Mesh networking is disabled",
        )
            .into_response()
            .into();
    }

    // /api/mesh/enabled (the local on/off switch — it MUST stay reachable to turn mesh back on; still token-gated, peers rejected below).
    if requires_mesh_network(&method, &path) {
        let mesh_enabled = state.config.lock().mesh.enabled;
        if !mesh_enabled {
            log::warn!(
                "[auth] Rejecting {} {} — mesh disabled in config",
                method,
                path
            );
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                "Mesh networking is disabled",
            )
                .into_response()
                .into();
        }
    }

    if listener_bearer_exempt(&method, &path, tailnet_listener) {
        return AuthOutcome::Allowed(req, false);
    }

    let auth = req
        .headers()
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    let authenticated = authenticate_caller(&state, &auth);
    if let Ok((_, origin, grant)) = &authenticated {
        req.extensions_mut().insert(*origin);
        if let Some(grant) = grant {
            req.extensions_mut().insert(grant.clone());
        }
    }
    let caller = authenticated.map(|(identity, _, _)| identity);
    if tailnet_listener
        && !matches!(
            caller,
            Ok(CallerIdentity::Local | CallerIdentity::Phone { .. })
        )
    {
        let (account_ready, signed_out) = {
            let mesh = state.mesh.lock();
            (
                mesh.is_account_ready(),
                mesh.account_state().signed_in_account().is_none(),
            )
        };
        if !account_ready {
            let presented = auth.strip_prefix("Bearer ").unwrap_or("");
            let kind = credential_kind::presented_kind(presented);
            if kind == "mesh-signature" {
                if let refusal_log::RefusalLogDecision::Emit { suppressed } =
                    refusal_log::observe(remote_address, &path, kind, "mesh_not_ready")
                {
                    log_mesh_not_ready(&method, &path, remote_address, kind, suppressed);
                }
                return mesh_not_ready_response().into();
            }
        }
        if signed_out {
            return StatusCode::UNAUTHORIZED.into_response().into();
        }
    }

    if let Ok(identity) = &caller {
        if let Err(message) = tab::bind_headers(&state, &mut req, identity) {
            return (StatusCode::FORBIDDEN, message).into_response().into();
        }
        req.extensions_mut().insert(identity.clone());
    }
    match caller {
        Ok(CallerIdentity::Local | CallerIdentity::Tab(_) | CallerIdentity::Relayed) => {
            AuthOutcome::Allowed(req, false)
        }
        Ok(CallerIdentity::Phone { ref phone_id }) => {
            if crate::phone_policy::is_phone_route_allowed(&method, &path) {
                AuthOutcome::Allowed(req, false)
            } else {
                log::warn!(
                    "[auth] Phone {} denied on {} {} — route is not on mobile allow-list",
                    phone_id,
                    method,
                    crate::remote_app_frame_routes::redact_path_for_log(&path)
                );
                (
                    StatusCode::FORBIDDEN,
                    "Phone tokens are not authorized for this route",
                )
                    .into_response()
                    .into()
            }
        }
        Ok(CallerIdentity::ServicePush { ref service_id }) => {
            if is_service_push_allowed(method.as_str(), &path) {
                AuthOutcome::Allowed(req, false)
            } else {
                log::warn!(
                    "[auth] Service push token {} denied on {} {} — push tokens are scoped to POST /api/tabs/<id>/send only",
                    service_id, method, path
                );
                (
                    StatusCode::FORBIDDEN,
                    "Service push tokens are scoped to POST /api/tabs/<id>/send",
                )
                    .into_response()
                    .into()
            }
        }
        Ok(CallerIdentity::Peer {
            ref instance_id,
            ref access_level,
            relay_protocol_version,
        }) => {
            if !state.config.lock().mesh.enabled {
                log::warn!(
                    "[auth] Rejecting peer {} on {} {} — mesh disabled in config",
                    instance_id,
                    method,
                    path
                );
                return (
                    StatusCode::SERVICE_UNAVAILABLE,
                    "Mesh networking is disabled",
                )
                    .into_response()
                    .into();
            }
            record_peer_protocol(&state, instance_id, relay_protocol_version);
            match stored_protocol_answer(&method, &path, relay_protocol_version) {
                StoredProtocolAnswer::Proceed => {}
                StoredProtocolAnswer::EmptyGossip => {
                    return axum::Json(empty_gossip_snapshot()).into_response().into();
                }
                StoredProtocolAnswer::UpgradeRequired(message) => {
                    return (StatusCode::UPGRADE_REQUIRED, message)
                        .into_response()
                        .into();
                }
            }
            use codeterm_service_core::api_support::access_policy::{
                allows_full_dispatch, is_local_only_path, request_scope,
            };
            let uri = req.uri().to_string();
            let full_routed_access = req
                .extensions()
                .get::<axum::extract::MatchedPath>()
                .is_some()
                && !is_local_only_path(&path)
                && request_scope(&method, &uri).is_none()
                && allows_full_dispatch(access_level);
            if full_routed_access
                || authorize_peer_request(&state, access_level, instance_id, &method, &uri)
            {
                AuthOutcome::Allowed(req, true)
            } else {
                log::warn!(
                    "[auth] Access denied for peer {} ({:?}) on {} {}",
                    instance_id,
                    access_level,
                    method,
                    path
                );
                (
                    StatusCode::FORBIDDEN,
                    "Access denied by access level policy",
                )
                    .into_response()
                    .into()
            }
        }
        Err(()) => {
            let presented = auth.strip_prefix("Bearer ").unwrap_or("");
            let kind = credential_kind::presented_kind(presented);
            let reason = if kind == "mesh-signature" {
                match credential_kind::classify_mesh_refusal(&state, presented) {
                    credential_kind::MeshRefusal::NotReady => {
                        if let refusal_log::RefusalLogDecision::Emit { suppressed } =
                            refusal_log::observe(remote_address, &path, kind, "mesh_not_ready")
                        {
                            log_mesh_not_ready(&method, &path, remote_address, kind, suppressed);
                        }
                        return mesh_not_ready_response().into();
                    }
                    credential_kind::MeshRefusal::PlanLimitLocked(peer_id) => {
                        log::warn!("[auth-403] {method} {path} peer={peer_id} plan_limit_locked");
                        return (
                            StatusCode::FORBIDDEN,
                            axum::Json(serde_json::json!({
                                "ok": false,
                                "error": {
                                    "code": codeterm_service_core::service::billing::PLAN_LIMIT_LOCKED,
                                    "peer": peer_id,
                                    "message": codeterm_service_core::mesh::account_mesh::blocked_message(
                                        codeterm_service_core::mesh::account_mesh::gate::BlockReason::PlanLimitLocked,
                                    ),
                                }
                            })),
                        )
                            .into_response()
                            .into();
                    }
                    credential_kind::MeshRefusal::Unauthorized(reason) => reason,
                }
            } else {
                "unknown_or_invalid_credential"
            };
            if let Some((tab_id, event)) = tab_hook_target(&method, &path) {
                let hook_reason = if presented.is_empty() {
                    "missing_token"
                } else {
                    "invalid_token"
                };
                log::warn!(
                    "[hook-auth] refused tab={} event={} reason={}",
                    tab_id,
                    event,
                    hook_reason
                );
            }
            if let refusal_log::RefusalLogDecision::Emit { suppressed } =
                refusal_log::observe(remote_address, &path, kind, reason)
            {
                let expected = state.config.lock().api.token.clone();
                let presented_fp = if presented.is_empty() {
                    "MISSING".to_string()
                } else {
                    token_fp(presented)
                };
                let expected_fp = match expected {
                    Some(ref t) if !t.is_empty() => token_fp(t),
                    _ => "NONE".to_string(),
                };
                let remote = remote_address
                    .map(|address| address.to_string())
                    .unwrap_or_else(|| "unknown".into());
                if suppressed > 0 {
                    log::warn!(
                        "[auth-401] {} {} remote={} credential_kind={} reason={} suppressed={} presented[{}] expected[{}]",
                        method,
                        path,
                        remote,
                        kind,
                        reason,
                        suppressed,
                        presented_fp,
                        expected_fp,
                    );
                } else {
                    log::warn!(
                        "[auth-401] {} {} remote={} credential_kind={} reason={} presented[{}] expected[{}]",
                        method,
                        path,
                        remote,
                        kind,
                        reason,
                        presented_fp,
                        expected_fp,
                    );
                }
            }
            (StatusCode::UNAUTHORIZED, "Invalid or missing token")
                .into_response()
                .into()
        }
    }
}

#[cfg(test)]
mod tests;

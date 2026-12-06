use axum::{
    extract::{ConnectInfo, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use codeterm_neighbors_service::prelude::*;
use serde::Deserialize;
use std::net::SocketAddr;

use super::routes::AppState;

#[derive(Deserialize)]
pub(crate) struct RpcRequest {
    method: String,
    params: Option<serde_json::Value>,
    protocol_version: Option<serde_json::Value>,
}

pub(super) fn local_caller(
    remote: SocketAddr,
    state: &AppState,
    authorization: Option<&str>,
) -> Result<Option<codeterm_service_core::service::tab_credentials::TabCaller>, String> {
    if !remote.ip().is_loopback() {
        return Err("Local credentials require a loopback connection".into());
    }
    let presented = authorization
        .and_then(|value| value.strip_prefix("Bearer "))
        .unwrap_or_default();
    state.svc.authenticate_local_credential(presented)
}

fn identity_matches(method: &str, params: Option<&serde_json::Value>, headers: &HeaderMap) -> bool {
    let params = params.and_then(serde_json::Value::as_object);
    let field_matches = |field: &str| {
        let expected = headers
            .get("x-codeterm-tab-id")
            .and_then(|value| value.to_str().ok());
        expected.is_none_or(|expected| {
            params
                .and_then(|params| params.get(field))
                .and_then(serde_json::Value::as_str)
                == Some(expected)
        })
    };
    match method {
        "agent.startup_ack" => {
            field_matches("caller_tab_id")
                && optional_header_matches_param(
                    headers,
                    "x-codeterm-binding-nonce",
                    params,
                    "binding_nonce",
                )
        }
        "agent.ack" => field_matches("tab_id"),
        "agent.report" => {
            field_matches("tab_id")
                && field_matches("caller_tab_id")
                && optional_header_matches_param(
                    headers,
                    "x-codeterm-session-id",
                    params,
                    "caller_session_id",
                )
                && optional_header_matches_param(
                    headers,
                    "x-codeterm-binding-nonce",
                    params,
                    "session_binding_nonce",
                )
        }
        "tab.send_text" => {
            let Some(tab_id) = headers
                .get("x-codeterm-tab-id")
                .and_then(|value| value.to_str().ok())
            else {
                return true;
            };
            let source = params
                .and_then(|params| params.get("source_tab"))
                .and_then(serde_json::Value::as_str);
            source.map_or_else(
                || {
                    params
                        .and_then(|params| params.get("tab_id"))
                        .and_then(serde_json::Value::as_str)
                        == Some(tab_id)
                },
                |source| source == tab_id,
            )
        }
        _ => true,
    }
}

fn optional_header_matches_param(
    headers: &HeaderMap,
    header: &str,
    params: Option<&serde_json::Map<String, serde_json::Value>>,
    field: &str,
) -> bool {
    let expected = headers.get(header).and_then(|value| value.to_str().ok());
    let actual = params
        .and_then(|params| params.get(field))
        .and_then(serde_json::Value::as_str);
    expected == actual
}

fn result_body(value: serde_json::Value) -> serde_json::Value {
    let mut object = serde_json::Map::new();
    object.insert("result".into(), value);
    serde_json::Value::Object(object)
}

pub(crate) async fn dispatch(
    State(state): State<AppState>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(mut request): Json<RpcRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let token = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .unwrap_or_default();
    if local_caller(
        remote,
        &state,
        headers
            .get("authorization")
            .and_then(|value| value.to_str().ok()),
    )
    .is_err()
    {
        return Err((
            StatusCode::FORBIDDEN,
            Json(
                serde_json::json!({"error":{"code":-32003,"message":"HTTP RPC fallback is restricted to authenticated loopback callers","data":null}}),
            ),
        ));
    }
    state
        .svc
        .bind_local_rpc(token, &request.method, &mut request.params)
        .map_err(|message| {
            let data = message
                .starts_with("neighbor_capability_denied:")
                .then(|| serde_json::json!({"reason":"neighbor_capability_denied"}));
            (
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({"error":{"code":-32003,"message":message,"data":data}})),
            )
        })?;
    state.svc.authorize_neighbor_rpc_credential(token, &request.method, request.params.as_ref()).await
        .map_err(|message| (StatusCode::FORBIDDEN, Json(serde_json::json!({"error":{"code":-32003,"message":message,"data":{"reason":message.split(':').next().unwrap_or("neighbor_capability_denied")}}}))))?;
    let bridge = codeterm_service_core::ports::socket::bridge();
    if let Some(error) = (bridge.version_skew_gate)(request.protocol_version.as_ref()) {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": { "code": error.code, "message": error.message, "data": error.data }
            })),
        ));
    }
    if request.method == "cli.local.authorize" {
        return codeterm_service_core::service::cli_local_admission::authorize(
            &state.svc,
            token,
            request.params.as_ref(),
        )
        .await
        .map(|value| Json(result_body(value)))
        .map_err(|message| {
            (
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({"error":{"code":-32003,"message":message}})),
            )
        });
    }
    if request.method == "mem.neighbor_save" {
        let body = serde_json::from_value(request.params.unwrap_or_default()).map_err(|error| (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error":{"code":-32602,"message":format!("Invalid neighbor save: {error}")}})),
        ))?;
        return crate::mem_routes::neighbor_save::save(State(state), headers, Json(body)).await
            .map(|Json(value)| Json(result_body(value)))
            .map_err(|(status, Json(error))| (status, Json(serde_json::json!({"error":{"code":-32003,"message":error["message"],"data":{"reason":error["code"]}}}))));
    }
    if let Some(value) = state
        .svc
        .neighbor_rpc_discovery(token, &request.method, request.params.as_ref())
        .await
        .map_err(|message| {
            (
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({"error":{"code":-32003,"message":message}})),
            )
        })?
    {
        return Ok(Json(result_body(value)));
    }
    if matches!(
        request.method.as_str(),
        "agent.startup_ack" | "agent.ack" | "agent.report" | "tab.send_text"
    ) && !identity_matches(&request.method, request.params.as_ref(), &headers)
    {
        return Err((
            StatusCode::FORBIDDEN,
            Json(
                serde_json::json!({"error":{"code":-32003,"message":"HTTP RPC identity headers do not match request parameters","data":null}}),
            ),
        ));
    }
    let caller = crate::auth::tab_caller(&state, &headers).map_err(|(status, message)| {
        (
            status,
            Json(serde_json::json!({"error":{"code":-32003,"message":message}})),
        )
    })?;
    let model_caller = caller
        .clone()
        .map(|caller| state.svc.model_provider_caller(caller));
    let author = codeterm_service_core::mem_ops::author::mem_author_for_rpc(
        &state.svc,
        caller.as_ref().map(|caller| caller.tab_id.as_str()),
        &request.method,
    )
    .await
    .map_err(|message| {
        (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({"error":{"code":-32003,"message":message}})),
        )
    })?;
    let actor = codeterm_service_core::mem_ops::author::author_audit_label(&author);
    let origin = codeterm_service_core::mem_host::WorkerWriteOrigin::capture(
        &state.svc,
        caller.as_ref().map(|caller| caller.tab_id.as_str()),
    );
    let svc = state.svc.clone();
    let method = request.method;
    let params = request.params;
    let result = tokio::task::spawn_blocking(move || {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            origin.run(&svc, || {
                codeterm_service_core::mem::store::with_authored_change(author, &actor, || {
                    if method.starts_with("model_provider.") {
                        (bridge.dispatch_model_provider_rpc)(
                            &method,
                            params,
                            &svc,
                            model_caller.as_ref(),
                        )
                    } else {
                        (bridge.dispatch_service_rpc)(&method, params, &svc)
                    }
                })
            })
        }))
    })
    .await;
    match result {
        Ok(Ok(Ok(value))) => Ok(Json(result_body(value))),
        Ok(Ok(Err(error))) => Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": {
                    "code": error.code,
                    "message": error.message,
                    "data": error.data,
                }
            })),
        )),
        Ok(Err(_)) => Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(
                serde_json::json!({"error":{"code":-32603,"message":"HTTP RPC dispatch panicked","data":null}}),
            ),
        )),
        Err(_) => Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(
                serde_json::json!({"error":{"code":-32603,"message":"HTTP RPC dispatch task failed","data":null}}),
            ),
        )),
    }
}

#[cfg(test)]
mod neighbor_tests;
#[cfg(test)]
mod tests {
    use super::{identity_matches, local_caller};
    use axum::http::HeaderMap;
    use std::net::SocketAddr;

    fn caller_fixture() -> (
        codeterm_service_core::service::test_fixture::ServiceFixture,
        super::AppState,
    ) {
        let (mux, _) = codeterm_service_core::multiplexer::state::MultiplexerState::new();
        let fixture = codeterm_neighbors_service::test_support::fixture(mux);
        let state = crate::test_support::app_state(&fixture);
        state.config.lock().api.token = Some("secret".into());
        (fixture, state)
    }

    #[test]
    fn mesh_peer_identity_cannot_use_loopback_rpc_fallback() {
        let (_fixture, state) = caller_fixture();
        let peer = "192.0.2.10:7000".parse::<SocketAddr>().unwrap();
        assert!(local_caller(peer, &state, Some("Bearer secret")).is_err());
        assert!(local_caller(
            "127.0.0.1:7000".parse().unwrap(),
            &state,
            Some("Bearer peer-token")
        )
        .is_err());
        assert!(matches!(
            local_caller(
                "127.0.0.1:7000".parse().unwrap(),
                &state,
                Some("Bearer secret")
            ),
            Ok(None)
        ));
    }

    #[test]
    fn rest_identity_headers_are_accepted_for_local_auth_and_refused_for_mesh_callers() {
        let (_fixture, state) = caller_fixture();
        let local = "127.0.0.1:7000".parse().unwrap();
        let peer = "192.0.2.10:7000".parse().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("x-codeterm-tab-id", "worker-1".parse().unwrap());
        let params = serde_json::json!({"tab_id": "worker-1"});
        let local_authenticated = local_caller(local, &state, Some("Bearer secret")).is_ok();
        assert!(local_authenticated);
        assert!(local_authenticated && identity_matches("agent.ack", Some(&params), &headers));
        assert!(local_caller(peer, &state, Some("Bearer secret")).is_err());
        assert!(local_caller(local, &state, Some("Bearer peer-token")).is_err());
    }

    #[test]
    fn agent_identity_headers_must_match_rpc_parameters() {
        let mut headers = HeaderMap::new();
        headers.insert("x-codeterm-tab-id", "worker-1".parse().unwrap());
        headers.insert("x-codeterm-binding-nonce", "nonce-1".parse().unwrap());
        let params = serde_json::json!({
            "caller_tab_id": "worker-1",
            "attempt_id": "attempt-1",
            "binding_nonce": "nonce-1"
        });
        assert!(identity_matches(
            "agent.startup_ack",
            Some(&params),
            &headers
        ));
        let forged = serde_json::json!({
            "caller_tab_id": "other-tab",
            "attempt_id": "attempt-1",
            "binding_nonce": "nonce-1"
        });
        assert!(!identity_matches(
            "agent.startup_ack",
            Some(&forged),
            &headers
        ));
    }
}

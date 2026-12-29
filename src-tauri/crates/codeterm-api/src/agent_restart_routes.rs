use axum::{
    extract::{Path, State as AxumState},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    Json,
};
use serde::Deserialize;

use crate::auth::RequestActor;
use crate::routes::AppState;
use codeterm_agent_lifecycle::prelude::*;
use codeterm_service_core::api_support::OptionalJson;
use codeterm_service_core::service::agent_runtime::liveness::{
    always_on, may_restart_always_on, RestartCaller,
};

#[derive(Deserialize)]
pub(crate) struct AgentRestartBody {
    #[serde(default)]
    force: bool,
    #[serde(default = "default_grace_secs")]
    grace_secs: u64,
    #[serde(default)]
    provider: Option<String>,
    #[serde(default)]
    handoff_history: bool,
    #[serde(default)]
    fresh: bool,
}

fn default_grace_secs() -> u64 {
    codeterm_service_core::service::agent_lifecycle::DEFAULT_GRACE_SECS
}

pub(crate) fn agent_restart_response(
    outcome: &codeterm_service_core::service::agent_lifecycle::RestartOutcome,
) -> serde_json::Value {
    serde_json::json!({
        "restart_accepted": outcome.restart_accepted,
        "old_pty_torn_down": outcome.old_pty_torn_down,
        "agent_ready": outcome.agent_ready,
        "recovered_in_place": outcome.recovered_in_place,
        "old_pty_id": outcome.old_pty_id,
        "new_pty_id": outcome.new_pty_id,
        "tab_id": outcome.tab_id,
        "provider": outcome.provider,
        "session_id": outcome.session_id,
        "session_was_stale": outcome.session_was_stale,
        "session_action": outcome.session_action(),
        "full_access": outcome.auto_approve,
        "force": outcome.force,
    })
}

pub(crate) fn agent_restart_failure_response(
    outcome: &codeterm_service_core::service::agent_lifecycle::RestartOutcome,
    reason: &str,
) -> serde_json::Value {
    let mut response = agent_restart_response(outcome);
    if let Some(nonce) = &outcome.account_refusal_nonce {
        response["account_refusal_nonce"] = serde_json::Value::String(nonce.clone());
    }
    response["source_account_restored"] = serde_json::Value::Bool(outcome.source_account_restored);
    response["account_target_refused"] = serde_json::Value::Bool(outcome.account_target_refused);
    response["error"] = serde_json::Value::String(reason.to_string());
    response
}

async fn authorize_always_on_restart(
    state: &AppState,
    headers: HeaderMap,
    target: &str,
) -> Result<(), (StatusCode, String)> {
    if !state.svc.mux.read().get_tab(target).is_some_and(always_on) {
        return Ok(());
    }
    let target = target.to_string();
    crate::auth::off_runtime(state, &headers, move |state, headers| {
        let isolated =
            crate::auth::isolated_peer_id(&crate::auth::caller_identity(state, headers)?).is_some();
        let caller = match RequestActor::authenticate(state, headers)? {
            RequestActor::Owner => RestartCaller::Owner,
            RequestActor::LocalAgent(agent) if agent.tab_id == target => {
                RestartCaller::TargetItself
            }
            RequestActor::LocalAgent(agent) => {
                let mux = state.svc.mux.read();
                if mux
                    .get_tab(&agent.tab_id)
                    .is_some_and(|tab| tab.ownership.is_none() && tab.anchors_team())
                {
                    RestartCaller::LocalOrchestrator
                } else {
                    RestartCaller::OtherAgent
                }
            }
            RequestActor::Peer if !isolated => RestartCaller::TrustedPeer,
            _ => RestartCaller::Untrusted,
        };
        if may_restart_always_on(caller) {
            Ok(())
        } else {
            Err((
                StatusCode::FORBIDDEN,
                "Only the owner, this General Agent or a local Team Orchestrator may restart it"
                    .to_string(),
            ))
        }
    })
    .await
}

pub(crate) async fn agent_restart_handler(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    Path(raw_tab_id): Path<String>,
    OptionalJson(body): OptionalJson<AgentRestartBody>,
) -> axum::response::Response {
    let tab_id = match crate::routes::resolve_tab_async(&state, &raw_tab_id).await {
        Ok(tab_id) => tab_id,
        Err((status, message)) => return (status, message.to_string()).into_response(),
    };
    if let Err((status, message)) = authorize_always_on_restart(&state, headers, &tab_id).await {
        return (status, Json(serde_json::json!({"error": message}))).into_response();
    }
    let body = body.unwrap_or(AgentRestartBody {
        force: false,
        grace_secs: default_grace_secs(),
        provider: None,
        handoff_history: false,
        fresh: false,
    });
    let svc = state.svc.clone();
    let attempt = tokio::task::spawn_blocking(move || {
        let attempt = svc.agent_restart_observed_with_options(
            &tab_id,
            codeterm_service_core::service::agent_lifecycle::RestartOptions {
                force: body.force,
                grace_secs: body.grace_secs,
                target_provider: body.provider,
                handoff_history: body.handoff_history,
                fresh: body.fresh,
                retry_refused_start: true,
                account_restart: None,
                return_on_admission: true,
            },
        );
        attempt.map(|outcome| {
            let readiness = if outcome.agent_ready {
                "ready"
            } else {
                codeterm_agent_lifecycle::service::agent_restart::admission::admitted_restart_readiness(
                    svc.mux.read().get_tab(&outcome.tab_id),
                    outcome.old_pty_id.as_deref(),
                )
            };
            (outcome, readiness)
        })
    })
    .await;
    let attempt = match attempt {
        Ok(attempt) => attempt,
        Err(error) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({
                    "error": format!("restart worker failed: {error}"),
                    "restart_accepted": false,
                    "old_pty_torn_down": false,
                    "agent_ready": false,
                })),
            )
                .into_response();
        }
    };
    match attempt {
        Ok((outcome, readiness)) => {
            let mut body = agent_restart_response(&outcome);
            body["readiness"] = serde_json::Value::from(readiness);
            (StatusCode::ACCEPTED, Json(body)).into_response()
        }
        Err(codeterm_service_core::service::agent_lifecycle::RestartAttemptError::Failed {
            outcome,
            reason,
            timed_out,
        }) => (
            if timed_out {
                StatusCode::GATEWAY_TIMEOUT
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            },
            Json(agent_restart_failure_response(&outcome, &reason)),
        )
            .into_response(),
        Err(codeterm_service_core::service::agent_lifecycle::RestartAttemptError::Request(
            codeterm_service_core::service::agent_lifecycle::AgentRestartError::NotFound(message),
        )) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": message})),
        )
            .into_response(),
        Err(codeterm_service_core::service::agent_lifecycle::RestartAttemptError::Request(
            codeterm_service_core::service::agent_lifecycle::AgentRestartError::BackgroundWork { items },
        )) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({"reason":"background_work_running","running_items":items,"error":"restart refused while background work is running"})),
        ).into_response(),
        Err(codeterm_service_core::service::agent_lifecycle::RestartAttemptError::Request(
            codeterm_service_core::service::agent_lifecycle::AgentRestartError::RuntimeProviderHandoffUnsupported,
        )) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "reason": "runtime_provider_handoff_unsupported",
                "error": "Provider handoff into or out of an agent runtime is not supported; restart with the same provider",
            })),
        ).into_response(),
        Err(codeterm_service_core::service::agent_lifecycle::RestartAttemptError::Request(
            error @ codeterm_service_core::service::agent_lifecycle::AgentRestartError::RuntimeThreadIdentityMissing,
        )) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "code": "restart_conversation_missing",
                "error": error.to_string(),
            })),
        ).into_response(),
        Err(codeterm_service_core::service::agent_lifecycle::RestartAttemptError::Request(
            codeterm_service_core::service::agent_lifecycle::AgentRestartError::BadRequest(message),
        )) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": message})),
        )
            .into_response(),
        Err(codeterm_service_core::service::agent_lifecycle::RestartAttemptError::Request(
            codeterm_service_core::service::agent_lifecycle::AgentRestartError::RateLimited { retry_after_secs },
        )) => {
            let mut headers = HeaderMap::new();
            headers.insert("Retry-After", retry_after_secs.to_string().parse().unwrap());
            (
                StatusCode::TOO_MANY_REQUESTS,
                headers,
                Json(serde_json::json!({
                    "error": "rate limited",
                    "retry_after_secs": retry_after_secs,
                })),
            )
                .into_response()
        }
        Err(codeterm_service_core::service::agent_lifecycle::RestartAttemptError::Request(
            codeterm_service_core::service::agent_lifecycle::AgentRestartError::Internal(message),
        )) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": message})),
        )
            .into_response(),
    }
}

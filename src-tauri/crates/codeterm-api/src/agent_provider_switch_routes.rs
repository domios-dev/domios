use super::routes::AppState;
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use codeterm_agent_lifecycle::prelude::*;

#[derive(serde::Deserialize)]
pub(crate) struct SwitchProviderBody {
    provider: String,
    model: Option<String>,
    #[serde(default)]
    launch_profile: Option<String>,
    #[serde(default)]
    resume_session_id: Option<String>,
    #[serde(default)]
    expect_latest: bool,
    #[serde(default)]
    expected_source: Option<ExpectedSource>,
    reasoning_effort: Option<String>,
    #[serde(default)]
    force: bool,
}

#[derive(serde::Deserialize)]
struct ExpectedSource {
    provider: String,
    session_id: Option<String>,
    nonce: Option<String>,
}

impl From<SwitchProviderBody>
    for codeterm_agent_lifecycle::service::agent_restart::ProviderSwitchRequest
{
    fn from(body: SwitchProviderBody) -> Self {
        Self {
            provider: body.provider,
            model: body.model,
            launch_profile: body.launch_profile,
            resume_session_id: body.resume_session_id,
            expect_latest: body.expect_latest,
            expected_source: body.expected_source.map(|source| codeterm_agent_lifecycle::service::agent_restart::provider_switch::operations::ExpectedSource {
                provider: source.provider,
                session_id: source.session_id,
                nonce: source.nonce,
            }),
            reasoning_effort: body.reasoning_effort,
            force: body.force,
        }
    }
}

#[derive(serde::Deserialize)]
pub(crate) struct HistoryQuery {
    file: String,
}

#[derive(serde::Deserialize)]
pub(crate) struct SessionsQuery {
    provider: String,
    profile: Option<String>,
}

pub(crate) async fn switch_sessions(
    State(state): State<AppState>,
    _headers: crate::auth::ActorHeaders,
    Path(tab): Path<String>,
    Query(query): Query<SessionsQuery>,
) -> Response {
    match tokio::task::spawn_blocking(move || {
        state
            .svc
            .provider_switch_sessions(&tab, &query.provider, query.profile.as_deref())
    })
    .await
    {
        Ok(Ok(sessions)) => Json(
            sessions
                .into_iter()
                .map(|session| {
                    serde_json::json!({
                        "session_id": session.session_id,
                        "model": session.model,
                        "session_name": session.session_name,
                        "last_used_ms": session.last_used_ms,
                    })
                })
                .collect::<Vec<_>>(),
        )
        .into_response(),
        Ok(Err(error)) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({"error": error})),
        )
            .into_response(),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": error.to_string()})),
        )
            .into_response(),
    }
}

pub(crate) async fn provider_history(
    State(state): State<AppState>,
    _headers: HeaderMap,
    Path(tab): Path<String>,
    Query(query): Query<HistoryQuery>,
) -> Response {
    match crate::blocking_json::prepare((), move || {
        state
            .svc
            .provider_switch_history(&tab, &query.file)
            .map(Json)
    })
    .await
    {
        Ok(Ok(response)) => response,
        Ok(Err(error)) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error":error})),
        )
            .into_response(),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error":error.to_string()})),
        )
            .into_response(),
    }
}

pub(crate) async fn switch_provider(
    State(state): State<AppState>,
    headers: crate::auth::ActorHeaders,
    Path(tab): Path<String>,
    Json(body): Json<SwitchProviderBody>,
) -> Response {
    let tab = match crate::routes::resolve_tab_async(&state, &tab).await {
        Ok(tab) => tab,
        Err((status, message)) => return (status, message).into_response(),
    };
    let caller = crate::tab_routes::caller_tab_header(&headers);
    let nonce = headers
        .get("x-codeterm-binding-nonce")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let result = tokio::task::spawn_blocking(move || {
        state
            .svc
            .accept_provider_switch(&tab, body.into(), caller.as_deref(), nonce.as_deref())
    })
    .await;
    match result {
        Ok(Ok(accepted)) => {
            let bytes = axum::body::Bytes::from(serde_json::to_vec(&accepted.status).unwrap());
            (
                StatusCode::ACCEPTED,
                [(axum::http::header::CONTENT_TYPE, "application/json")],
                axum::body::Body::from_stream(accepted_response(bytes, accepted.response_complete)),
            )
                .into_response()
        }
        Ok(Err(error)) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({"error":error})),
        )
            .into_response(),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error":error.to_string()})),
        )
            .into_response(),
    }
}

fn accepted_response(
    bytes: axum::body::Bytes,
    complete: tokio::sync::oneshot::Sender<()>,
) -> impl futures_core::Stream<Item = Result<axum::body::Bytes, std::convert::Infallible>> {
    async_stream::stream! { yield Ok(bytes); let _ = complete.send(()); }
}

#[derive(serde::Deserialize)]
pub(crate) struct StatusQuery {
    #[serde(default)]
    wait: bool,
}

pub(crate) async fn switch_status(
    State(state): State<AppState>,
    _headers: HeaderMap,
    Path((tab, operation)): Path<(String, String)>,
    Query(query): Query<StatusQuery>,
) -> Response {
    match tokio::task::spawn_blocking(move || {
        state
            .svc
            .provider_switch_status(&tab, &operation, query.wait)
    })
    .await
    {
        Ok(Ok(status)) => Json(status).into_response(),
        Ok(Err(error)) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error":error})),
        )
            .into_response(),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error":error.to_string()})),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn acceptance_is_emitted_before_daemon_retirement_is_released() {
        use futures_util::StreamExt;
        let (complete, mut completed) = tokio::sync::oneshot::channel();
        let response =
            accepted_response(axum::body::Bytes::from_static(b"opaque-accepted"), complete);
        tokio::pin!(response);
        assert_eq!(response.next().await.unwrap().unwrap(), "opaque-accepted");
        assert!(completed.try_recv().is_err());
        assert!(response.next().await.is_none());
        assert!(completed.await.is_ok());
    }
    #[test]
    fn provider_switch_request_preserves_target_selection_and_stop_choice() {
        let body: SwitchProviderBody = serde_json::from_value(serde_json::json!({
            "provider": "target-token",
            "model": "model-token",
            "launch_profile": "profile-token",
            "resume_session_id": "session-token",
            "expect_latest": true,
            "expected_source": {"provider":"source-token","session_id":"old-token","nonce":"nonce-token"},
            "reasoning_effort": "effort-token",
            "force": true
        }))
        .unwrap();
        let request: codeterm_agent_lifecycle::service::agent_restart::ProviderSwitchRequest =
            body.into();
        assert_eq!(request.provider, "target-token");
        assert_eq!(request.model.as_deref(), Some("model-token"));
        assert_eq!(request.launch_profile.as_deref(), Some("profile-token"));
        assert_eq!(request.resume_session_id.as_deref(), Some("session-token"));
        assert!(request.expect_latest);
        assert_eq!(
            request
                .expected_source
                .as_ref()
                .and_then(|source| source.session_id.as_deref()),
            Some("old-token")
        );
        assert_eq!(request.reasoning_effort.as_deref(), Some("effort-token"));
        assert!(request.force);

        let without_profile: SwitchProviderBody = serde_json::from_value(serde_json::json!({
            "provider": "target-token"
        }))
        .unwrap();
        let request: codeterm_agent_lifecycle::service::agent_restart::ProviderSwitchRequest =
            without_profile.into();
        assert_eq!(request.provider, "target-token");
        assert!(request.launch_profile.is_none());
        assert!(!request.force);

        assert!(serde_json::from_value::<SwitchProviderBody>(
            serde_json::json!({"model":"model-token"})
        )
        .is_err());
    }
}

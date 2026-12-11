use super::{authority, AppState, RouteError};
use axum::{
    extract::{Path, State},
    http::HeaderMap,
    Json,
};
use serde::de::DeserializeOwned;
use serde_json::Value;

fn attributed_body<T: DeserializeOwned>(
    state: &AppState,
    mut headers: HeaderMap,
    mut body: Value,
) -> Result<(crate::auth::ActorHeaders, T), RouteError> {
    let claim: authority::CallerClaim = serde_json::from_value(body.clone())
        .map_err(|e| (axum::http::StatusCode::BAD_REQUEST, e.to_string()))?;
    let caller = authority::validate_claim(state, &headers, &claim)?;
    if let Some(caller) = caller {
        headers.insert(
            "X-CodeTerm-Tab-Id",
            caller.parse().map_err(|_| {
                (
                    axum::http::StatusCode::BAD_REQUEST,
                    "Invalid caller header".into(),
                )
            })?,
        );
    }
    if let Some(object) = body.as_object_mut() {
        object.remove("caller_tab_id");
        object.remove("session_binding_nonce");
    }
    let body = serde_json::from_value(body)
        .map_err(|e| (axum::http::StatusCode::BAD_REQUEST, e.to_string()))?;
    Ok((
        crate::auth::ActorHeaders::authenticate(state, headers)?,
        body,
    ))
}

async fn attributed_body_async<T: DeserializeOwned + Send + 'static>(
    state: &AppState,
    headers: HeaderMap,
    body: Value,
) -> Result<(crate::auth::ActorHeaders, T), RouteError> {
    let state = state.clone();
    tokio::task::spawn_blocking(move || attributed_body(&state, headers, body))
        .await
        .map_err(|error| {
            (
                axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                error.to_string(),
            )
        })?
}

fn owner_or_tab_caller_and_body<T: DeserializeOwned>(
    state: &AppState,
    headers: HeaderMap,
    mut body: Value,
    action: &str,
) -> Result<(codeterm_service_core::service::TeamMutationCaller, T), RouteError> {
    let (identity, origin) = crate::auth::authenticated_request(state, &headers)?;
    if let crate::auth::CallerIdentity::Peer {
        instance_id,
        access_level,
        ..
    } = identity
    {
        if !matches!(
            access_level,
            codeterm_service_core::mesh::types::AccessLevel::Full
        ) || origin != crate::auth::AuthenticatedOrigin::Owner
        {
            return Err((
                axum::http::StatusCode::FORBIDDEN,
                "Authenticated Full peer acting for the owner is required".into(),
            ));
        }
        let claim: authority::CallerClaim = serde_json::from_value(body.clone())
            .map_err(|e| (axum::http::StatusCode::BAD_REQUEST, e.to_string()))?;
        if claim.caller_tab_id.is_some()
            || claim.session_binding_nonce.is_some()
            || headers.contains_key("X-CodeTerm-Tab-Id")
            || headers.contains_key("X-CodeTerm-Binding-Nonce")
        {
            return Err((
                axum::http::StatusCode::FORBIDDEN,
                format!("Peer Team {action} cannot claim a local tab"),
            ));
        }
        if let Some(object) = body.as_object_mut() {
            object.remove("caller_tab_id");
            object.remove("session_binding_nonce");
        }
        let body = serde_json::from_value(body)
            .map_err(|e| (axum::http::StatusCode::BAD_REQUEST, e.to_string()))?;
        return Ok((
            codeterm_service_core::service::TeamMutationCaller::AuthenticatedMeshPeer(instance_id),
            body,
        ));
    }
    let (headers, body) = attributed_body(state, headers, body)?;
    let caller = crate::team_routes::rename_team_caller(&headers)?;
    Ok((caller, body))
}

pub(super) async fn rename(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<codeterm_types::team::Team>, RouteError> {
    let team = tokio::task::spawn_blocking(move || {
        let (caller, body) = owner_or_tab_caller_and_body(&state, headers, body, "rename")?;
        crate::team_routes::rename_team_with_caller(&state, id, caller, body)
    })
    .await
    .map_err(|error| {
        (
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            error.to_string(),
        )
    })??;
    Ok(Json(team))
}

pub(super) async fn move_team(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<codeterm_orchestration::MoveTeamResult>, RouteError> {
    let result = tokio::task::spawn_blocking(move || {
        let (caller, body) = owner_or_tab_caller_and_body(&state, headers, body, "move")?;
        crate::team_routes::move_team_with_caller(&state, id, caller, body)
    })
    .await
    .map_err(|error| {
        (
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            error.to_string(),
        )
    })??;
    Ok(Json(result))
}

pub(super) async fn close(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<codeterm_orchestration::TeamCloseResult>, RouteError> {
    let (headers, body) = attributed_body_async(&state, headers, body).await?;
    super::super::team_routes::close_team(
        State(state),
        headers,
        Path(id),
        codeterm_service_core::api_support::OptionalJson(Some(body)),
    )
    .await
}

pub(super) async fn member(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<codeterm_orchestration::AddTeamMemberResult>, crate::agent_routes::SpawnRejection>
{
    let (headers, body) =
        attributed_body_async(&state, headers, body)
            .await
            .map_err(|(status, message)| {
                crate::agent_routes::SpawnRejection::new(status, "bad_request", message)
            })?;
    super::super::team_routes::add_team_member(State(state), headers, Path(id), Json(body)).await
}

pub(super) async fn pair(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, crate::agent_routes::SpawnRejection> {
    let (headers, body) =
        attributed_body_async(&state, headers, body)
            .await
            .map_err(|(status, message)| {
                crate::agent_routes::SpawnRejection::new(status, "bad_request", message)
            })?;
    super::super::agent_routes::create_orchestration_pair(State(state), headers, Json(body)).await
}

pub(super) async fn make_orchestrator(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, RouteError> {
    let (headers, _body): (_, Value) = attributed_body_async(&state, headers, body).await?;
    super::super::agent_routes::make_orchestrator(State(state), (*headers).clone(), Path(id)).await
}

pub(super) async fn make_planner(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, RouteError> {
    let (headers, body) = attributed_body_async(&state, headers, body).await?;
    super::super::agent_routes::make_planner(State(state), (*headers).clone(), Path(id), Json(body))
        .await
}

pub(super) async fn specializations(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<
    Json<codeterm_service_core::service::team_roles::TeamSpecializationsProjection>,
    RouteError,
> {
    super::super::team_routes::inspect_team_specializations(State(state), Path(id)).await
}

pub(super) async fn role_specialization(
    State(state): State<AppState>,
    Path((id, role)): Path<(String, String)>,
) -> Result<
    Json<Option<codeterm_service_core::service::team_roles::TeamRoleSpecializationDetail>>,
    RouteError,
> {
    super::super::team_routes::inspect_team_role_specialization(State(state), Path((id, role)))
        .await
}

pub(super) async fn revise_role_specialization(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, role)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<
    Json<codeterm_service_core::service::team_roles::SpecializationRevisionResult>,
    RouteError,
> {
    let (headers, body) = attributed_body_async(&state, headers, body).await?;
    super::super::team_routes::revise_team_role_specialization(
        State(state),
        headers,
        Path((id, role)),
        Json(body),
    )
    .await
}

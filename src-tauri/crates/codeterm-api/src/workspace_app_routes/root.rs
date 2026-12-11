use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Extension, Json,
};
use codeterm_service_core::{
    mesh::types::AccessLevel,
    service::{general_agent::is_general_agent, workspace_apps::AppsRootMoveError, ServiceContext},
};
use serde::Deserialize;
use serde_json::{json, Value};

use super::{caller_tab_id, Refusal, RouteResult};
use crate::{
    auth::{AuthenticatedOrigin, CallerIdentity},
    routes::AppState,
};

#[derive(Deserialize)]
pub(super) struct SetAppsRootBody {
    #[serde(default)]
    pub(super) path: Option<String>,
}

pub(crate) fn map_root_move_error(error: AppsRootMoveError) -> Refusal {
    let status = match &error {
        AppsRootMoveError::InvalidPath(_)
        | AppsRootMoveError::TargetInsideSource(_)
        | AppsRootMoveError::TargetNotWritable(_) => StatusCode::BAD_REQUEST,
        AppsRootMoveError::TargetNotEmpty(_) | AppsRootMoveError::MoveInProgress(_) => {
            StatusCode::CONFLICT
        }
        AppsRootMoveError::NotFound(_) => StatusCode::NOT_FOUND,
        AppsRootMoveError::Forbidden(_) => StatusCode::FORBIDDEN,
        AppsRootMoveError::VerificationFailed(_) | AppsRootMoveError::Io(_) => {
            StatusCode::INTERNAL_SERVER_ERROR
        }
    };
    (
        status,
        Json(json!({
            "error": error.code(),
            "message": error.message(),
        })),
    )
}

pub(crate) fn is_owner_or_local_general_tab(
    svc: &ServiceContext,
    origin: AuthenticatedOrigin,
    caller_tab_id: Option<&str>,
) -> bool {
    if origin == AuthenticatedOrigin::Owner && caller_tab_id.is_none() {
        return true;
    }
    let Some(tab_id) = caller_tab_id.filter(|id| !id.is_empty()) else {
        return false;
    };
    let mux = svc.mux.read();
    mux.get_tab(tab_id)
        .is_some_and(|tab| tab.protected && is_general_agent(tab))
}

fn check_apps_root_write_authority(
    svc: &ServiceContext,
    caller: &CallerIdentity,
    origin: AuthenticatedOrigin,
    headers: &HeaderMap,
) -> Result<(), Refusal> {
    let tab_id = caller_tab_id(caller, headers)?;
    let owner_ok = matches!(
        (caller, origin),
        (
            CallerIdentity::Local
                | CallerIdentity::Peer {
                    access_level: AccessLevel::Full,
                    ..
                },
            AuthenticatedOrigin::Owner
        )
    ) && tab_id.is_none();
    if owner_ok {
        return Ok(());
    }
    if matches!(caller, CallerIdentity::Tab(_) | CallerIdentity::Local)
        && is_owner_or_local_general_tab(svc, origin, tab_id.as_deref())
    {
        return Ok(());
    }
    Err(map_root_move_error(AppsRootMoveError::Forbidden(
        "Only the owner or local General agent may change the apps folder".into(),
    )))
}

async fn run_root_blocking<T: serde::Serialize + Send + 'static>(
    work: impl FnOnce() -> Result<T, AppsRootMoveError> + Send + 'static,
) -> RouteResult {
    let value = tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| map_root_move_error(AppsRootMoveError::Io(e.to_string())))?
        .map_err(map_root_move_error)?;
    serde_json::to_value(value)
        .map(Json)
        .map_err(|e| map_root_move_error(AppsRootMoveError::Io(e.to_string())))
}

pub(super) async fn get_apps_root(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
) -> RouteResult {
    let _tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_root_blocking(move || Ok(svc.workspace_apps().apps_root_status(&svc))).await
}

pub(super) async fn set_apps_root(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    Extension(origin): Extension<AuthenticatedOrigin>,
    headers: HeaderMap,
    Json(body): Json<SetAppsRootBody>,
) -> RouteResult {
    check_apps_root_write_authority(&state.svc, &caller, origin, &headers)?;
    let svc = state.svc.clone();
    run_root_blocking(move || {
        svc.workspace_apps()
            .move_apps_root(&svc, body.path.as_deref())
    })
    .await
}

pub(super) async fn delete_previous_apps_root(State(state): State<AppState>) -> RouteResult {
    let svc = state.svc.clone();
    run_root_blocking(move || svc.workspace_apps().delete_previous_apps_root(&svc)).await
}

pub(crate) async fn handle_config_apps_root_patch(
    state: &AppState,
    origin: AuthenticatedOrigin,
    headers: HeaderMap,
    value: Option<&Value>,
) -> Result<Json<Value>, Refusal> {
    let authenticated_headers =
        crate::auth::ActorHeaders::authenticate(state, headers).map_err(|(status, msg)| {
            (
                status,
                Json(json!({ "error": "forbidden", "message": msg })),
            )
        })?;
    let caller_tab = crate::tab_routes::caller_tab_header(&authenticated_headers);
    if !is_owner_or_local_general_tab(&state.svc, origin, caller_tab.as_deref()) {
        return Err(map_root_move_error(AppsRootMoveError::Forbidden(
            "Only the owner or local General agent may change the apps folder".into(),
        )));
    }
    let target_path = match value {
        Some(Value::Null) | None => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => {
            return Err(map_root_move_error(AppsRootMoveError::InvalidPath(
                "apps.root must be an absolute directory path string or null".into(),
            )));
        }
    };
    let svc = state.svc.clone();
    let moved = tokio::task::spawn_blocking(move || {
        svc.workspace_apps()
            .move_apps_root(&svc, target_path.as_deref())
    })
    .await
    .map_err(|e| map_root_move_error(AppsRootMoveError::Io(e.to_string())))?
    .map_err(map_root_move_error)?;
    Ok(Json(json!({
        "ok": true,
        "apps_root": moved,
    })))
}

#[cfg(test)]
mod tests {
    use codeterm_service_core::{
        multiplexer::state::MultiplexerState, service::test_fixture::ServiceFixture,
    };

    use super::is_owner_or_local_general_tab;
    use crate::auth::AuthenticatedOrigin;

    #[test]
    fn apps_root_write_authority_allows_owner_and_local_general_but_refuses_workers() {
        let mut mux = MultiplexerState::empty();
        let ws = mux.create_workspace("Main".into(), None);
        let worker_tab = mux.create_tab(&ws.id).expect("worker tab");
        let general_tab = mux.create_tab(&ws.id).expect("general tab");
        if let Some(tab) = mux.get_tab_mut(&general_tab) {
            tab.protected = true;
            codeterm_service_core::service::general_agent::identity::apply_general_agent_kind(tab);
        }
        let fixture = ServiceFixture::new(mux);

        assert!(is_owner_or_local_general_tab(
            &fixture.service,
            AuthenticatedOrigin::Owner,
            None,
        ));
        assert!(is_owner_or_local_general_tab(
            &fixture.service,
            AuthenticatedOrigin::Agent,
            Some(&general_tab),
        ));
        assert!(!is_owner_or_local_general_tab(
            &fixture.service,
            AuthenticatedOrigin::Agent,
            Some(&worker_tab),
        ));
        assert!(!is_owner_or_local_general_tab(
            &fixture.service,
            AuthenticatedOrigin::Agent,
            None,
        ));
    }
}

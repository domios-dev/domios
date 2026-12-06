use std::path::PathBuf;

use axum::{extract::State, Json};
use codeterm_service_core::service::{
    browser::runtime_settings::BrowserChoice, workspace_apps::WorkspaceAppError,
};
use serde::Deserialize;
use serde_json::json;

use super::{run_blocking, RouteResult};
use crate::routes::AppState;

pub(super) async fn get(State(state): State<AppState>) -> RouteResult {
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.browser_runtime_view()
            .map_err(WorkspaceAppError::Internal)
    })
    .await
}

#[derive(Deserialize)]
pub(super) struct BrowserChoiceBody {
    choice: BrowserChoice,
    path: Option<PathBuf>,
}

pub(super) async fn choice(
    State(state): State<AppState>,
    Json(body): Json<BrowserChoiceBody>,
) -> RouteResult {
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.browser_runtime_choice(body.choice, body.path)
            .map_err(WorkspaceAppError::BadRequest)
    })
    .await
}

pub(super) async fn install(State(state): State<AppState>) -> RouteResult {
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.browser_runtime_install()
            .map_err(WorkspaceAppError::BadRequest)
    })
    .await
}

pub(super) async fn cancel(State(state): State<AppState>) -> RouteResult {
    let svc = state.svc.clone();
    run_blocking(move || Ok(json!({ "cancelled": svc.browser_runtime_cancel() }))).await
}

pub(super) async fn recheck(State(state): State<AppState>) -> RouteResult {
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.browser_runtime_recheck()
            .map_err(WorkspaceAppError::Internal)
    })
    .await
}

//! A window in use says which tabs it shows, so their questions need no push.

use super::auth::{AuthenticatedOrigin, CallerIdentity};
use super::routes::AppState;
use axum::{extract::State, http::StatusCode, routing::post, Extension, Json, Router};
use codeterm_service_core::{mesh::types::AccessLevel, service::agent_runtime::window_presence};
use serde::Deserialize;
use std::collections::HashSet;

const MAX_TABS: usize = 256;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Report {
    window: uuid::Uuid,
    sequence: u64,
    /// Empty when the person left, so every tab of this window counts as unseen.
    tabs: HashSet<String>,
}

pub(super) fn router() -> Router<AppState> {
    Router::new().route("/api/presence", post(report))
}

/// An agent on a paired machine arrives as that peer too; only the origin tells them apart.
fn is_owner_window(caller: &CallerIdentity, origin: AuthenticatedOrigin) -> bool {
    origin == AuthenticatedOrigin::Owner
        && matches!(
            caller,
            CallerIdentity::Local
                | CallerIdentity::Peer {
                    access_level: AccessLevel::Full,
                    ..
                }
        )
}

async fn report(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    Extension(origin): Extension<AuthenticatedOrigin>,
    Json(report): Json<Report>,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    if !is_owner_window(&caller, origin) {
        return Err((
            StatusCode::FORBIDDEN,
            "Only a window the owner uses can say which tabs are in front",
        ));
    }
    if report.tabs.len() > MAX_TABS {
        return Err((StatusCode::BAD_REQUEST, "Too many tabs in one report"));
    }
    window_presence::report(
        &state.svc,
        &report.window.to_string(),
        report.sequence,
        report.tabs,
    );
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[cfg(test)]
mod tests;

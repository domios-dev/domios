use axum::{http::StatusCode, Json};
use codeterm_service_core::service::workspace_apps::WorkspaceAppError;
use serde_json::{json, Value};

pub(super) type Refusal = (StatusCode, Json<Value>);
pub(super) type RouteResult = Result<Json<Value>, Refusal>;

pub(super) fn map_error(error: WorkspaceAppError) -> Refusal {
    match error {
        WorkspaceAppError::AppAlreadyRunning {
            app_id,
            controller_tab_id,
            controller_tab_title,
        } => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "app_already_running",
                "app_id": app_id,
                "controller_tab_id": controller_tab_id,
                "controller_tab_title": controller_tab_title,
            })),
        ),
        WorkspaceAppError::ControlledByAnotherTab {
            controller_tab_id,
            controller_tab_title,
        } => (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "app_controlled_by_another_tab",
                "controller_tab_id": controller_tab_id,
                "controller_tab_title": controller_tab_title,
            })),
        ),
        WorkspaceAppError::AppBundledWithTeam {
            bundled_by_team,
            message,
        } => (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "app_bundled_with_team",
                "bundled_by_team": bundled_by_team,
                "message": message,
            })),
        ),
        WorkspaceAppError::AppBundledWithPlugin {
            bundled_by_plugin,
            message,
        } => (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "app_bundled_with_plugin",
                "bundled_by_plugin": bundled_by_plugin,
                "message": message,
            })),
        ),
        WorkspaceAppError::AppIsCore { slug, message } => (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "app_is_core",
                "slug": slug,
                "message": message,
            })),
        ),
        WorkspaceAppError::AppNotAvailable {
            slug,
            install_hint,
            message,
        } => (
            StatusCode::NOT_FOUND,
            Json(json!({
                "ok": false,
                "error": "app_not_available",
                "slug": slug,
                "install_hint": install_hint,
                "message": message,
            })),
        ),
        WorkspaceAppError::ConsentRequired { reasons, message } => (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "consent_required",
                "reasons": reasons,
                "message": message,
            })),
        ),
        WorkspaceAppError::AppNotRunning { slug, message } => (
            StatusCode::NOT_FOUND,
            Json(json!({
                "ok": false,
                "error": "app_not_running",
                "slug": slug,
                "message": message,
            })),
        ),
        WorkspaceAppError::BackendNotRunning {
            slug,
            app_id,
            message,
        } => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "ok": false,
                "error": "backend_not_running",
                "slug": slug,
                "app_id": app_id,
                "message": message,
            })),
        ),
        WorkspaceAppError::AmbiguousInstance {
            slug,
            candidates,
            message,
        } => (
            StatusCode::CONFLICT,
            Json(json!({
                "ok": false,
                "error": "ambiguous_instance",
                "slug": slug,
                "candidates": candidates,
                "message": message,
            })),
        ),
        WorkspaceAppError::CliEntryMissing { slug, message } => (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "ok": false,
                "error": "cli_entry_missing",
                "slug": slug,
                "message": message,
            })),
        ),
        WorkspaceAppError::PlacementFailed {
            code,
            app_id,
            action,
            message,
        } => {
            let status = if code == "placement_owner_unavailable" {
                StatusCode::SERVICE_UNAVAILABLE
            } else {
                StatusCode::CONFLICT
            };
            (
                status,
                Json(json!({
                    "ok": false,
                    "error": code,
                    "app_id": app_id,
                    "action": action,
                    "message": message,
                })),
            )
        }
        WorkspaceAppError::PlacementTimeout {
            app_id,
            action,
            message,
        } => (
            StatusCode::GATEWAY_TIMEOUT,
            Json(json!({
                "ok": false,
                "error": "placement_timeout",
                "app_id": app_id,
                "action": action,
                "message": message,
            })),
        ),
        WorkspaceAppError::InvalidManifest {
            path,
            field,
            message,
        } => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({
                "ok": false,
                "error": "invalid_manifest",
                "path": path,
                "field": field,
                "message": message,
            })),
        ),
        WorkspaceAppError::InvalidPackage(message) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "error": "invalid_package", "message": message })),
        ),
        WorkspaceAppError::PayloadTooLarge(message) => (
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(json!({ "error": "payload_too_large", "message": message })),
        ),
        WorkspaceAppError::OwnerOnly(message) => (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "owner_only", "message": message })),
        ),
        WorkspaceAppError::Forbidden(message) => (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "forbidden", "message": message })),
        ),
        WorkspaceAppError::NotFound(message) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "not_found", "message": message })),
        ),
        WorkspaceAppError::BadRequest(message) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_request", "message": message })),
        ),
        WorkspaceAppError::BackendStartFailed(message) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": "backend_start_failed", "message": message })),
        ),
        WorkspaceAppError::Internal(message) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "internal_error", "message": message })),
        ),
    }
}

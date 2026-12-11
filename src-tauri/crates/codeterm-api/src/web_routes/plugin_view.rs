use crate::routes::AppState;
use axum::{
    extract::State as AxumState,
    http::{HeaderMap, StatusCode},
    Json,
};
use codeterm_commands::commands;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ViewCallReq {
    pub plugin_id: String,
    pub view_frame: String,
    pub method: String,
    #[serde(default)]
    pub args: Option<serde_json::Value>,
}

/// Web-mirror twin of the `plugin_view_call` Tauri command (the iframe bridge).
pub async fn plugin_view_call(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Json(req): Json<ViewCallReq>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    commands::plugins::view_call(
        &state.svc,
        &req.plugin_id,
        &req.method,
        req.args.unwrap_or(serde_json::Value::Null),
        &req.view_frame,
    )
    .await
    .map(Json)
    .map_err(|error| {
        let status = match error.as_str() {
            "plugin_view_frame_invalid" | "plugin_view_scope_invalid" => StatusCode::FORBIDDEN,
            "plugin_view_request_invalid" => StatusCode::BAD_REQUEST,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        (status, error)
    })
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct RemoteTaskReq {
    tab_id: String,
    plugin_id: String,
    session_id: String,
    method: String,
    #[serde(default)]
    args: Option<serde_json::Value>,
}

pub async fn remote_task_call(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Json(req): Json<RemoteTaskReq>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    commands::plugins::plugin_remote_task_call(
        &state.svc,
        &req.tab_id,
        &req.plugin_id,
        &req.session_id,
        &req.method,
        req.args.unwrap_or(serde_json::Value::Null),
    )
    .await
    .map(Json)
    .map_err(|error| (StatusCode::FORBIDDEN, error))
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct RecordingReq {
    plugin_id: String,
    args: serde_json::Value,
}

pub async fn recording_suggestion(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Json(req): Json<RecordingReq>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    commands::plugins::plugin_recording_suggestion(&state.svc, &req.plugin_id, req.args)
        .await
        .map(Json)
        .map_err(|error| (StatusCode::FORBIDDEN, error))
}

#[derive(serde::Deserialize)]
#[serde(
    tag = "action",
    deny_unknown_fields,
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum RecordingSetupReq {
    Status {
        plugin_id: String,
    },
    Inputs {
        plugin_id: String,
    },
    Enable {
        plugin_id: String,
        enabled: bool,
    },
    Select {
        plugin_id: String,
        devices: codeterm_plugin::local_recording::SelectedDevices,
    },
}

pub async fn recording_setup(
    AxumState(state): AxumState<AppState>,
    Json(request): Json<RecordingSetupReq>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let svc = state.svc;
    match request {
        RecordingSetupReq::Status { plugin_id } => svc
            .local_recording_status(&plugin_id)
            .and_then(recording_json),
        RecordingSetupReq::Inputs { plugin_id } => svc
            .local_recording_input_devices(&plugin_id)
            .await
            .and_then(recording_json),
        RecordingSetupReq::Enable { plugin_id, enabled } => {
            recording_setup_write(move || svc.local_recording_set_enabled(&plugin_id, enabled))
                .await?
        }
        RecordingSetupReq::Select { plugin_id, devices } => {
            recording_setup_write(move || svc.local_recording_select_devices(&plugin_id, devices))
                .await?
        }
    }
    .map(Json)
    .map_err(|error| (StatusCode::BAD_REQUEST, error))
}

fn recording_json(value: impl serde::Serialize) -> Result<serde_json::Value, String> {
    serde_json::to_value(value).map_err(|error| error.to_string())
}

async fn recording_setup_write<T: serde::Serialize>(
    write: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<Result<serde_json::Value, String>, (StatusCode, String)> {
    tokio::task::spawn_blocking(move || write().and_then(recording_json))
        .await
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PluginActionAccess {
    Owner,
    LocalAgent { tab_id: String },
    Refused(&'static str),
}

pub(crate) fn classify_plugin_action_caller(
    caller: Option<&crate::auth::CallerIdentity>,
    origin: Option<&crate::auth::AuthenticatedOrigin>,
    headers: &HeaderMap,
) -> PluginActionAccess {
    let header_tab_id = headers
        .get("x-codeterm-tab-id")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty());
    match (caller, origin) {
        (
            Some(crate::auth::CallerIdentity::Local),
            Some(crate::auth::AuthenticatedOrigin::Owner),
        ) => match header_tab_id {
            Some(tab_id) => PluginActionAccess::LocalAgent {
                tab_id: tab_id.to_string(),
            },
            None => PluginActionAccess::Owner,
        },
        (
            Some(crate::auth::CallerIdentity::Peer {
                access_level: codeterm_service_core::mesh::types::AccessLevel::Full,
                ..
            }),
            Some(crate::auth::AuthenticatedOrigin::Owner),
        ) if header_tab_id.is_none() => PluginActionAccess::Owner,
        (
            Some(crate::auth::CallerIdentity::Tab(tab)),
            Some(crate::auth::AuthenticatedOrigin::Agent),
        ) => PluginActionAccess::LocalAgent {
            tab_id: tab.tab_id.clone(),
        },
        (Some(crate::auth::CallerIdentity::Peer { access_level, .. }), _)
            if *access_level != codeterm_service_core::mesh::types::AccessLevel::Full =>
        {
            PluginActionAccess::Refused(
                "Mesh peers below Full access cannot install or manage plugins",
            )
        }
        _ => PluginActionAccess::Refused(
            "Plugin actions require a local caller or a paired Full-access owner Mesh session",
        ),
    }
}

/// Web-mirror twin of the `plugin_manager_action` Tauri command.
pub async fn plugin_action(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    caller: Option<axum::Extension<crate::auth::CallerIdentity>>,
    origin: Option<axum::Extension<crate::auth::AuthenticatedOrigin>>,
    Json(action): Json<commands::plugins::PluginManagerAction>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let caller_ref = caller.as_ref().map(|axum::Extension(identity)| identity);
    let origin_ref = origin.as_ref().map(|axum::Extension(origin)| origin);
    if action.kind == "permission"
        && action.permission.as_deref() == Some("local_recording")
        && (headers.contains_key("x-codeterm-tab-id")
            || !matches!(
                (caller_ref, origin_ref),
                (
                    Some(crate::auth::CallerIdentity::Local),
                    Some(crate::auth::AuthenticatedOrigin::Owner)
                )
            ))
    {
        return Err((
            StatusCode::FORBIDDEN,
            "Recording permissions require the local owner".into(),
        ));
    }
    let agent_tab_id = match classify_plugin_action_caller(caller_ref, origin_ref, &headers) {
        PluginActionAccess::Owner => None,
        PluginActionAccess::LocalAgent { tab_id } => {
            codeterm_service_core::service::execution_sandbox_refuse_confined_install(
                &state.svc, &tab_id,
            )
            .map_err(|message| {
                (
                    StatusCode::FORBIDDEN,
                    serde_json::json!({ "error": "forbidden", "message": message }).to_string(),
                )
            })?;
            crate::auth::refuse_non_full_controller_tab(&state, &tab_id).map_err(|message| {
                (
                    StatusCode::FORBIDDEN,
                    serde_json::json!({ "error": "forbidden", "message": message }).to_string(),
                )
            })?;
            Some(tab_id)
        }
        PluginActionAccess::Refused(message) => {
            return Err((
                StatusCode::FORBIDDEN,
                serde_json::json!({ "error": "forbidden", "message": message }).to_string(),
            ));
        }
    };
    // keep it off the async runtime (mirrors the Tauri command's spawn_blocking wrap).
    let svc = state.svc.clone();
    let result = tokio::task::spawn_blocking(move || match agent_tab_id {
        Some(tab_id) => {
            codeterm_service_core::service::workspace_apps::channel_apps::with_agent_plugin_install_guard_for_tab(
                svc.data_dir(),
                &tab_id,
                || commands::plugins::run_action(action, svc.as_ref()),
            )
        }
        None => commands::plugins::run_action(action, svc.as_ref()),
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .map_err(|e| {
        if let Some(message) =
            codeterm_service_core::service::workspace_apps::channel_apps::strip_consent_required_error(&e)
        {
            (
                StatusCode::FORBIDDEN,
                serde_json::json!({
                    "error": "consent_required",
                    "message": message,
                })
                .to_string(),
            )
        } else if e.contains("reserved") {
            (
                StatusCode::FORBIDDEN,
                serde_json::json!({
                    "error": "forbidden",
                    "message": e,
                })
                .to_string(),
            )
        } else if e.contains("manifest is invalid")
            || e.contains("parse plugin.json")
            || e.contains("has no plugin.json")
        {
            (
                StatusCode::UNPROCESSABLE_ENTITY,
                serde_json::json!({
                    "error": "invalid_package",
                    "message": e,
                })
                .to_string(),
            )
        } else {
            (StatusCode::INTERNAL_SERVER_ERROR, e)
        }
    })?;
    commands::plugins::invalidate_plugin_snapshot();
    Ok(Json(result))
}

#[cfg(test)]
mod origin_tests;
#[cfg(test)]
mod tests;

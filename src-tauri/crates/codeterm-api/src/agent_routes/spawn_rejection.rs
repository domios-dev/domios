use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use codeterm_types::launch_failure::{LaunchLedger, LAUNCH_FAILURE_KEY};

/// JSON error surface for `/api/agents/spawn`, so the mesh relay can parse it
/// instead of collapsing a bare `(StatusCode, String)` body to "HTTP 500".
#[derive(Debug)]
pub struct SpawnRejection {
    pub(crate) status: StatusCode,
    pub(crate) body: serde_json::Value,
}

impl IntoResponse for SpawnRejection {
    fn into_response(self) -> Response {
        (self.status, Json(self.body)).into_response()
    }
}

impl SpawnRejection {
    pub(crate) fn new(status: StatusCode, code: &str, message: String) -> Self {
        Self {
            status,
            body: serde_json::json!({"ok": false, "error": {"code": code, "message": message}}),
        }
    }

    pub(crate) fn recorded(mut self, ledger: &LaunchLedger) -> Self {
        attach_launch_failure(&mut self.body, ledger);
        self
    }
}

/// Adds the contract the ledger recorded to a REST refusal body, keeping one already there.
pub(crate) fn attach_launch_failure(body: &mut serde_json::Value, ledger: &LaunchLedger) {
    if body.get(LAUNCH_FAILURE_KEY).is_some() {
        return;
    }
    let error = body.get("error");
    let found = error
        .and_then(|error| error.as_str().or_else(|| error.get("message")?.as_str()))
        .map(str::to_owned)
        .unwrap_or_else(|| body.to_string());
    let data = error
        .filter(|error| error.is_object())
        .or_else(|| body.get("plan_error"));
    let failure = ledger.failure(&found, data).to_json();
    if let Some(fields) = body.as_object_mut() {
        fields.insert(LAUNCH_FAILURE_KEY.into(), failure);
    }
}

/// The refusal reason was flattened to text upstream, so the daemon cannot promise a retry helps.
pub(crate) const SPAWN_REFUSAL_CLASS_UNCLASSIFIED: &str = "unknown";

impl From<String> for SpawnRejection {
    fn from(message: String) -> Self {
        if let Some((refusal, text)) =
            codeterm_service_core::service::provider_accounts::refusal::AccountRefusal::from_error_message(&message)
        {
            return Self {
                status: StatusCode::UNPROCESSABLE_ENTITY,
                body: serde_json::json!({"ok": false, "error": refusal.data(&text)}),
            };
        }
        if let Some(result) =
            codeterm_team_package::contracts::TemplateStartResult::from_error_message(&message)
        {
            // The typed template outcome sits at the top level beside the usual error object.
            let mut body = serde_json::to_value(result).unwrap_or_default();
            if let Some(fields) = body.as_object_mut() {
                fields.insert("ok".into(), false.into());
                fields.insert(
                    "error".into(),
                    serde_json::json!({
                        "code": codeterm_team_package::contracts::TEMPLATE_START_ERROR,
                        "message": message,
                    }),
                );
            }
            return Self {
                status: StatusCode::UNPROCESSABLE_ENTITY,
                body,
            };
        }
        if message.contains("--acknowledge-leaf") {
            return Self {
                status: StatusCode::FORBIDDEN,
                body: serde_json::json!({
                    "ok": false,
                    "error": {
                        "code": "refused",
                        "reason": "leaf_acknowledgement_required",
                        "message": message,
                        "hint": "pass --acknowledge-leaf to create the Team attributed to this tab",
                    },
                }),
            };
        }
        if let Some((code, _)) = message.split_once(':') {
            if matches!(
                code,
                "launch_profile_required"
                    | "unknown_launch_profile"
                    | "launch_profile_not_installed"
                    | codeterm_service_core::service::general_agent::GENERAL_WORKSPACE_AGENT_REFUSED
            ) {
                return Self::new(StatusCode::UNPROCESSABLE_ENTITY, code, message.clone());
            }
            if matches!(
                code,
                "neighbor_capability_denied"
                    | "neighbor_forbidden"
                    | "neighbor_paused"
                    | "tab_requests_not_allowed"
                    | "neighbor_machine_access_unsupported"
            ) {
                return Self::new(StatusCode::FORBIDDEN, code, message.clone());
            }
        }
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            body: serde_json::json!({
                "ok": false,
                "error": {
                    "code": "spawn_failed",
                    "message": message,
                    "class": SPAWN_REFUSAL_CLASS_UNCLASSIFIED,
                    "retry_hint": "the spawn was refused and the daemon could not tell whether a retry can help — fix the spawn request (--role/--plan-task/--cwd) first, then check the target with `domios mesh peers`",
                },
            }),
        }
    }
}

impl From<codeterm_service_core::service::spawn_launch_verdict::SpawnLaunchFailure>
    for SpawnRejection
{
    fn from(
        failure: codeterm_service_core::service::spawn_launch_verdict::SpawnLaunchFailure,
    ) -> Self {
        let mut error = failure.data();
        error["code"] = serde_json::json!(
            codeterm_service_core::service::spawn_launch_verdict::SpawnLaunchFailure::CODE
        );
        error["message"] = serde_json::json!(failure.message());
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            body: serde_json::json!({ "ok": false, "error": error }),
        }
    }
}

impl From<codeterm_service_core::service::spawn_params::SpawnTargetRefusal> for SpawnRejection {
    fn from(error: codeterm_service_core::service::spawn_params::SpawnTargetRefusal) -> Self {
        match error.data() {
            Some(data) => Self {
                status: StatusCode::UNPROCESSABLE_ENTITY,
                body: serde_json::json!({"ok":false,"error":data}),
            },
            None => Self::from(error.to_string()),
        }
    }
}

impl From<codeterm_service_core::service::spawn_params::LaunchProfileRefusal> for SpawnRejection {
    fn from(error: codeterm_service_core::service::spawn_params::LaunchProfileRefusal) -> Self {
        Self {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            body: serde_json::json!({"ok": false, "error": error.data()}),
        }
    }
}

pub(crate) async fn validate_spawn_options(
    svc: &codeterm_service_core::service::ServiceState,
    provider: &str,
    params: &codeterm_service_core::service::SpawnAgentParams,
) -> Result<(), SpawnRejection> {
    let svc = svc.clone();
    let provider = provider.to_owned();
    let params = params.clone();
    tokio::task::spawn_blocking(move || svc.validate_spawn_options(&provider, &params))
        .await
        .map_err(|error| SpawnRejection::from(error.to_string()))?
        .map_err(SpawnRejection::from)
}

/// Answer for the launch this spawn started, off the async runtime.
pub(crate) async fn await_spawn_launch(
    svc: &codeterm_service_core::service::ServiceState,
    tab_id: &str,
) -> Result<codeterm_service_core::service::spawn_launch_verdict::SpawnLaunchVerdict, SpawnRejection>
{
    let svc = svc.clone();
    let tab_id = tab_id.to_string();
    tokio::task::spawn_blocking(move || {
        svc.await_spawn_launch_verdict(
            &tab_id,
            codeterm_service_core::service::spawn_launch_verdict::SPAWN_LAUNCH_VERDICT_DEADLINE,
        )
    })
    .await
    .map_err(|error| SpawnRejection::from(format!("spawn launch verdict task failed: {error}")))?
    .map_err(SpawnRejection::from)
}

impl From<codeterm_service_core::service::CwdRefusal> for SpawnRejection {
    fn from(error: codeterm_service_core::service::CwdRefusal) -> Self {
        Self {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            body: serde_json::json!({"ok": false, "error": error.data()}),
        }
    }
}

pub(crate) async fn validate_spawn_cwd(
    svc: &codeterm_service_core::service::ServiceState,
    workspace_id: Option<&str>,
    caller_tab_id: Option<&str>,
    cwd: Option<&str>,
) -> Result<(), SpawnRejection> {
    let svc = svc.clone();
    let workspace_id = workspace_id.map(str::to_string);
    let caller_tab_id = caller_tab_id.map(str::to_string);
    let cwd = cwd.map(str::to_string);
    tokio::task::spawn_blocking(move || {
        svc.validate_request_cwd(
            workspace_id.as_deref(),
            caller_tab_id.as_deref(),
            cwd.as_deref(),
        )
    })
    .await
    .map_err(|error| SpawnRejection::from(error.to_string()))?
    .map_err(SpawnRejection::from)
}

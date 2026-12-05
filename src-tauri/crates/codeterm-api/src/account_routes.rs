use super::{auth::CallerIdentity, routes::AppState};
use axum::{
    extract::{rejection::JsonRejection, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Extension, Json,
};
use codeterm_account::Status;
use codeterm_neighbors_service::prelude::*;
mod login_paste;
pub(crate) mod neighbor_remote;
pub(crate) mod neighbor_sidebar;
type Error = (StatusCode, String);
pub(crate) fn admit(caller: Option<&Extension<CallerIdentity>>) -> Result<(), Error> {
    if matches!(caller.map(|c| &c.0), Some(CallerIdentity::Local)) {
        Ok(())
    } else {
        Err((StatusCode::FORBIDDEN, "Account access is local-only".into()))
    }
}
pub(crate) fn unavailable(message: String) -> Error {
    (StatusCode::SERVICE_UNAVAILABLE, message)
}
#[derive(serde::Serialize)]
pub struct AccountStatusView {
    #[serde(flatten)]
    status: Status,
    cloud_machines_enabled: bool,
    login_attempt_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    signed_in: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    installation_id: Option<String>,
}

pub async fn status(
    State(state): State<AppState>,
    caller: Option<Extension<CallerIdentity>>,
) -> Result<Json<AccountStatusView>, Error> {
    admit(caller.as_ref())?;
    if let Some(cloud) = state
        .svc
        .try_ext::<codeterm_neighbors_service::service::cloud_installation::CloudInstallation>(
    ) {
        let identity = cloud.identity();
        return Ok(Json(AccountStatusView {
            cloud_machines_enabled: false,
            signed_in: Some(identity.is_some()),
            installation_id: Some(cloud.installation_id().to_owned()),
            login_attempt_id: None,
            status: Status {
                provider: "delegated_cloud".into(),
                identity,
                pending: false,
                session_only: false,
                session_revoked: false,
                server_stop_unconfirmed: false,
                last_sign_in_failure: None,
                target_mismatch: None,
                purchases_enabled: false,
            },
        }));
    }
    let (status, attempt) = state
        .svc
        .account()
        .await
        .map_err(unavailable)?
        .status_with_login()
        .await;
    let cached = state
        .svc
        .try_ext::<codeterm_neighbors_service::service::account::startup::StartupAccount>();
    Ok(Json(AccountStatusView {
        cloud_machines_enabled: codeterm_account::remote_config::cloud_machines_enabled(),
        status: project_status(status, cached),
        login_attempt_id: attempt,
        signed_in: None,
        installation_id: None,
    }))
}

fn project_status(
    mut status: Status,
    cached: Option<&codeterm_neighbors_service::service::account::startup::StartupAccount>,
) -> Status {
    let Some(cached) = cached else {
        return status;
    };
    if let Some(mismatch) = status.target_mismatch.take() {
        status.target_mismatch = Some(mismatch.with_saved(cached.saved_target()));
        return status;
    }
    if status.identity.is_none() && !status.session_revoked {
        if let Some(projected) = cached.projected_status() {
            status.identity = projected.identity;
        }
    }
    status
}

pub async fn backend(
    caller: Option<Extension<CallerIdentity>>,
) -> Result<(axum::http::HeaderMap, Json<serde_json::Value>), Error> {
    admit(caller.as_ref())?;
    let mut headers = axum::http::HeaderMap::new();
    headers.insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    Ok((
        headers,
        Json(backend_view(codeterm_account::firebase_endpoints::current())),
    ))
}

fn backend_view(endpoints: codeterm_account::firebase_endpoints::Endpoints) -> serde_json::Value {
    let target = if endpoints.qa {
        "qa"
    } else if endpoints.emulator {
        "emulator"
    } else {
        "production"
    };
    let (project, kind) = match endpoints.functions {
        "https://us-central1-domios-signin-qa.cloudfunctions.net/" => {
            (Some("domios-signin-qa"), "qa")
        }
        "https://us-central1-domios-d9357.cloudfunctions.net/" => {
            (Some("domios-d9357"), "production")
        }
        "http://127.0.0.1:15001/demo-domios/us-central1/" => (Some("demo-domios"), "emulator"),
        _ => (None, "unknown"),
    };
    serde_json::json!({"schema_version":1,"target":target,"project_id":project,"functions_endpoint_kind":kind})
}

pub(crate) fn debug_login_router() -> axum::Router<AppState> {
    let router = axum::Router::new().merge(login_paste::router());
    #[cfg(debug_assertions)]
    let router = router.route(
        "/api/account/login/pending",
        axum::routing::get(pending_login),
    );
    router
}

#[cfg(debug_assertions)]
pub async fn pending_login(
    State(state): State<AppState>,
    caller: Option<Extension<CallerIdentity>>,
) -> Result<(axum::http::HeaderMap, Json<serde_json::Value>), Error> {
    admit(caller.as_ref())?;
    let url = state
        .svc
        .account()
        .await
        .map_err(unavailable)?
        .pending_login_url()
        .await
        .ok_or((StatusCode::NOT_FOUND, "No pending account login".into()))?;
    let mut headers = axum::http::HeaderMap::new();
    headers.insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    Ok((headers, Json(serde_json::json!({"url": url.as_str()}))))
}

pub async fn login(
    State(state): State<AppState>,
    Query(hint): Query<codeterm_account::LoginHint>,
    caller: Option<Extension<CallerIdentity>>,
) -> Result<(StatusCode, Json<serde_json::Value>), Error> {
    admit(caller.as_ref())?;
    let id = state.svc.account_login(hint).await.map_err(unavailable)?;
    Ok((
        StatusCode::ACCEPTED,
        Json(serde_json::json!({"attempt_id": id})),
    ))
}

pub async fn cancel_login(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    caller: Option<Extension<CallerIdentity>>,
) -> Result<StatusCode, Error> {
    admit(caller.as_ref())?;
    if state
        .svc
        .account()
        .await
        .map_err(unavailable)?
        .cancel_login(&id)
        .await
    {
        Ok(StatusCode::ACCEPTED)
    } else {
        Err((
            StatusCode::CONFLICT,
            "Sign-in can no longer be cancelled".into(),
        ))
    }
}

pub async fn login_details(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    caller: Option<Extension<CallerIdentity>>,
) -> Result<(axum::http::HeaderMap, Json<serde_json::Value>), Error> {
    admit(caller.as_ref())?;
    let (url, browser_failed) = state
        .svc
        .account()
        .await
        .map_err(unavailable)?
        .login_details(&id)
        .await
        .ok_or((StatusCode::NOT_FOUND, "Sign-in is no longer pending".into()))?;
    let mut headers = axum::http::HeaderMap::new();
    headers.insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    Ok((
        headers,
        Json(
            serde_json::json!({"attempt_id": id, "url": url.map(|url| url.to_string()), "browser_failed": browser_failed}),
        ),
    ))
}

pub(crate) const MAX_CALLBACK_REQUEST_BYTES: usize = 8 * 1024;
const MAX_CALLBACK_URL_BYTES: usize = 4 * 1024;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AccountCallback {
    url: String,
    #[serde(default)]
    attempt_id: Option<String>,
}

pub async fn callback(
    State(state): State<AppState>,
    caller: Option<Extension<CallerIdentity>>,
    input: Result<Json<AccountCallback>, JsonRejection>,
) -> Result<StatusCode, Error> {
    let attempt_id = input
        .as_ref()
        .ok()
        .and_then(|Json(value)| value.attempt_id.clone());
    dispatch_callback(caller.as_ref(), input, |callback| async move {
        let account = state
            .svc
            .account()
            .await
            .map_err(|_| unavailable("Account callback service unavailable".into()))?;
        match attempt_id {
            Some(id) => account.complete_login(&id, callback).await,
            None => account.complete(callback).await,
        }
        .map_err(callback_failure)
    })
    .await
}

async fn dispatch_callback<F, Fut>(
    caller: Option<&Extension<CallerIdentity>>,
    input: Result<Json<AccountCallback>, JsonRejection>,
    complete: F,
) -> Result<StatusCode, Error>
where
    F: FnOnce(codeterm_account::Callback) -> Fut,
    Fut: std::future::Future<Output = Result<(), Error>>,
{
    admit(caller)?;
    let Json(input) =
        input.map_err(|error| (error.status(), "Invalid account callback request".into()))?;
    if input.url.len() > MAX_CALLBACK_URL_BYTES {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            "Account callback exceeds limit".into(),
        ));
    }
    let callback = codeterm_account::Callback::parse(&input.url).map_err(callback_failure)?;
    complete(callback).await?;
    Ok(StatusCode::NO_CONTENT)
}

fn callback_failure(error: codeterm_account::Error) -> Error {
    let status = match error {
        codeterm_account::Error::InvalidCallback => StatusCode::BAD_REQUEST,
        codeterm_account::Error::WrongState
        | codeterm_account::Error::Consumed
        | codeterm_account::Error::Cancelled
        | codeterm_account::Error::Timeout => StatusCode::CONFLICT,
        _ => StatusCode::SERVICE_UNAVAILABLE,
    };
    (status, "Account callback could not be accepted".into())
}

pub async fn logout(
    State(state): State<AppState>,
    caller: Option<Extension<CallerIdentity>>,
) -> Result<Json<Status>, Error> {
    admit(caller.as_ref())?;
    let result = state.svc.account_logout().await;
    if let Ok(billing) = state.svc.billing().await {
        tokio::task::spawn_blocking(move || billing.snapshot(None))
            .await
            .map_err(|error| unavailable(error.to_string()))?;
    }
    Ok(Json(result.map_err(unavailable)?))
}
/// The plan snapshot plus the limits a client pre-checks creation against.
#[derive(serde::Serialize)]
pub struct PlanView {
    #[serde(flatten)]
    snapshot: codeterm_billing::Snapshot,
    limits: codeterm_service_core::service::billing::LimitSummary,
}
fn plan_view(state: &AppState, snapshot: codeterm_billing::Snapshot) -> Json<PlanView> {
    Json(PlanView {
        snapshot,
        limits: state.svc.limit_gate().summary(),
    })
}
pub async fn plan(
    State(state): State<AppState>,
    caller: Option<Extension<CallerIdentity>>,
) -> Result<Json<PlanView>, Error> {
    admit(caller.as_ref())?;
    let snapshot = state.svc.account_plan().await.map_err(unavailable)?;
    Ok(plan_view(&state, snapshot))
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Upgrade {
    pub plan: String,
    #[serde(default)]
    pub theme: Option<String>,
}
impl Upgrade {
    pub fn checkout_theme(&self) -> Option<codeterm_billing::CheckoutTheme> {
        self.theme
            .as_deref()
            .and_then(codeterm_billing::CheckoutTheme::parse)
    }
}
pub async fn upgrade(
    State(state): State<AppState>,
    caller: Option<Extension<CallerIdentity>>,
    Json(input): Json<Upgrade>,
) -> Result<Json<serde_json::Value>, Error> {
    admit(caller.as_ref())?;
    state
        .svc
        .billing_open(Some(&input.plan), input.checkout_theme())
        .await
        .map_err(|message| match message.as_str() {
            codeterm_billing::ALREADY_SUBSCRIBED => (StatusCode::CONFLICT, message),
            _ => unavailable(message),
        })?;
    Ok(Json(serde_json::json!({"opened": true})))
}
fn portal_failure(message: String) -> axum::response::Response {
    use axum::response::IntoResponse;
    if message == codeterm_billing::NO_BILLING_CUSTOMER {
        return (
            StatusCode::CONFLICT,
            Json(serde_json::json!({"code": "no_billing_customer", "message": message})),
        )
            .into_response();
    }
    unavailable(message).into_response()
}

pub async fn portal(
    State(state): State<AppState>,
    caller: Option<Extension<CallerIdentity>>,
) -> Result<Json<serde_json::Value>, axum::response::Response> {
    use axum::response::IntoResponse;
    admit(caller.as_ref()).map_err(IntoResponse::into_response)?;
    state
        .svc
        .billing_open(None, None)
        .await
        .map_err(portal_failure)?;
    Ok(Json(serde_json::json!({"opened": true})))
}

pub async fn neighbors(
    State(state): State<AppState>,
    caller: Option<Extension<CallerIdentity>>,
    Json(command): Json<codeterm_neighbors_service::service::neighbors::NeighborCommand>,
) -> Result<Json<serde_json::Value>, Error> {
    match caller.as_ref().map(|caller| &caller.0) {
        Some(CallerIdentity::Local) => {}
        Some(CallerIdentity::Tab(actor))
            if matches!(
                &command,
                codeterm_neighbors_service::service::neighbors::NeighborCommand::List {}
                    | codeterm_neighbors_service::service::neighbors::NeighborCommand::SetLimit { .. }
            ) =>
        {
            state
                .svc
                .require_neighbor_general(Some(&actor.tab_id), Some(&actor.binding_nonce))
                .map_err(|message| (StatusCode::FORBIDDEN, message))?;
        }
        _ => return Err((StatusCode::FORBIDDEN, "Account access is local-only".into())),
    }
    explained(&state, state.svc.neighbor_registry(command).await)
        .await
        .map(Json)
        .map_err(unavailable)
}

async fn explained<T>(state: &AppState, result: Result<T, String>) -> Result<T, String> {
    match result {
        Ok(value) => Ok(value),
        Err(message) => Err(state.svc.explain_neighbor_refusal(message).await),
    }
}

pub async fn neighbor_runtime(
    State(state): State<AppState>,
    caller: Option<Extension<CallerIdentity>>,
    _headers: axum::http::HeaderMap,
    Json(command): Json<codeterm_neighbors_service::service::neighbors::NeighborRuntimeCommand>,
) -> Result<Json<serde_json::Value>, Response> {
    let (tab, nonce) = match caller.as_ref().map(|caller| &caller.0) {
        Some(CallerIdentity::Tab(caller)) => (
            Some(caller.tab_id.clone()),
            Some(caller.binding_nonce.as_str()),
        ),
        Some(CallerIdentity::Local) => (None, None),
        _ => return Err((StatusCode::FORBIDDEN, "Account access is local-only").into_response()),
    };
    explained(
        &state,
        state
            .svc
            .neighbor_runtime(command, tab.as_deref(), nonce)
            .await,
    )
    .await
    .map(Json)
    .map_err(neighbor_failure)
}

fn file_failure(message: &str) -> Option<Response> {
    let (reason, detail) = message.split_once(':')?;
    let status = match reason {
        "file_too_large" => StatusCode::PAYLOAD_TOO_LARGE,
        "file_daily_limit" | "sender_quota" | "file_rate_limited" => StatusCode::TOO_MANY_REQUESTS,
        "file_not_found" => StatusCode::NOT_FOUND,
        "files_disabled" | "entitlements_unavailable" => StatusCode::SERVICE_UNAVAILABLE,
        "file_not_ready" | "upload_mismatch" => StatusCode::CONFLICT,
        _ => return None,
    };
    let mut details = serde_json::from_str::<serde_json::Value>(detail).ok()?;
    details["code"] = reason.into();
    details["message"] = reason.replace('_', " ").into();
    Some((status, Json(details)).into_response())
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NeighborRead {
    friendship_id: String,
    through_message_id: String,
}

pub async fn neighbor_read(
    State(state): State<AppState>,
    caller: Option<Extension<CallerIdentity>>,
    Json(command): Json<NeighborRead>,
) -> Result<Json<serde_json::Value>, Response> {
    if !matches!(
        caller.as_ref().map(|caller| &caller.0),
        Some(CallerIdentity::Local)
    ) {
        return Err((
            StatusCode::FORBIDDEN,
            "Owner conversation visibility is local-only",
        )
            .into_response());
    }
    explained(
        &state,
        state
            .svc
            .neighbor_mark_read(command.friendship_id, command.through_message_id)
            .await,
    )
    .await
    .map(Json)
    .map_err(neighbor_failure)
}

pub async fn neighbor_files(
    State(state): State<AppState>,
    caller: Option<Extension<CallerIdentity>>,
    Json(command): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, Response> {
    let (tab, nonce) = match caller.as_ref().map(|caller| &caller.0) {
        Some(CallerIdentity::Local) => (None, None),
        Some(CallerIdentity::Tab(caller)) => (
            Some(caller.tab_id.as_str()),
            Some(caller.binding_nonce.as_str()),
        ),
        _ => return Err((StatusCode::FORBIDDEN, "Account access is local-only").into_response()),
    };
    explained(&state, state.svc.neighbor_files(command, tab, nonce).await)
        .await
        .map(Json)
        .map_err(neighbor_failure)
}

fn neighbor_failure(message: String) -> Response {
    if let Some(response) = file_failure(&message) {
        return response;
    }
    if let Some(detail) = message.strip_prefix("message_too_large:") {
        if let Ok(data) = serde_json::from_str::<serde_json::Value>(detail) {
            if let Some(limit) = data["limit"].as_u64() {
                return (StatusCode::PAYLOAD_TOO_LARGE, Json(serde_json::json!({"code":"message_too_large","reason":"message_too_large","limit":limit,"message":format!("Neighbor messages allow at most {limit} UTF-8 bytes")}))).into_response();
            }
        }
    }
    if let Some(detail) = message.strip_prefix("refusal_too_long:") {
        if let Ok(data) = serde_json::from_str::<serde_json::Value>(detail) {
            if let (Some(limit), Some(actual)) = (data["limit"].as_u64(), data["actual"].as_u64()) {
                return (StatusCode::PAYLOAD_TOO_LARGE, Json(serde_json::json!({"code":"refusal_too_long","reason":"refusal_too_long","limit":limit,"actual":actual,"message":format!("Nothing was sent. The refusal is {actual} UTF-8 bytes; the limit is {limit}. Shorten it and resend once.")}))).into_response();
            }
        }
    }
    for reason in ["rate_limited", "aggregate_limited"] {
        if let Some(detail) = message.strip_prefix(&format!("{reason}:")) {
            if let Ok(data) = serde_json::from_str::<serde_json::Value>(detail) {
                if data["retry_after_seconds"].as_u64().is_some() {
                    return (StatusCode::TOO_MANY_REQUESTS, Json(serde_json::json!({"code":reason,"reason":reason,"retry_after_seconds":data["retry_after_seconds"],"message":"Neighbor send limit reached"}))).into_response();
                }
            }
        }
    }
    for reason in ["neighbor_daily_limit", "aggregate_daily_limited"] {
        if let Some(detail) = message.strip_prefix(&format!("{reason}:")) {
            if let Ok(data) = serde_json::from_str::<serde_json::Value>(detail) {
                if data["limit"].as_u64().is_some() && data["resets_at"].as_u64().is_some() {
                    return (StatusCode::TOO_MANY_REQUESTS, Json(serde_json::json!({"code":reason,"reason":reason,"limit":data["limit"],"resets_at":data["resets_at"],"message":"Daily sending limit reached"}))).into_response();
                }
            }
        }
    }
    if let Some(detail) = message.strip_prefix("key_limit:") {
        if let Ok(data) = serde_json::from_str::<serde_json::Value>(detail) {
            if data["limit"].as_u64().is_some() && data["active"].as_u64().is_some() {
                return (StatusCode::CONFLICT, Json(serde_json::json!({"code":"key_limit","reason":"key_limit","limit":data["limit"],"active":data["active"],"message":"All machine slots are in use"}))).into_response();
            }
        }
    }
    let reason = message.split_once(':').map(|(reason, _)| reason);
    let status = match reason {
        Some("neighbor_forbidden") => StatusCode::FORBIDDEN,
        Some(
            "tab_requests_not_allowed"
            | "neighbor_permission_denied"
            | "neighbor_memory_not_allowed"
            | "neighbor_memory_read_only"
            | "neighbor_memory_write_not_allowed"
            | "neighbor_memory_area_not_granted"
            | "neighbor_memory_kind_not_allowed"
            | "neighbor_memory_contains_credentials"
            | "neighbor_memory_too_large"
            | "neighbor_memory_title_conflict"
            | "neighbor_memory_author_unavailable"
            | "neighbor_secrets_not_allowed"
            | "neighbor_capability_denied"
            | "neighbor_paused"
            | "neighbor_memory_area_denied"
            | "neighbor_files_not_allowed",
        ) => StatusCode::FORBIDDEN,
        Some("session_revoked") => StatusCode::UNAUTHORIZED,
        Some("neighbors_disabled" | "entitlements_unavailable") => StatusCode::SERVICE_UNAVAILABLE,
        Some("limit_out_of_range" | "reply_target_unknown" | "empty_body") => {
            StatusCode::BAD_REQUEST
        }
        Some(
            "invalid_request"
            | "invalid_key"
            | "neighbor_machine_access_unsupported"
            | "neighbor_memory_area_unknown",
        ) => StatusCode::BAD_REQUEST,
        Some("invalid_flag") => StatusCode::BAD_REQUEST,
        Some("neighbor_flag_limit") => StatusCode::CONFLICT,
        Some("friendship_not_found" | "key_not_found") => StatusCode::NOT_FOUND,
        Some("friends_locked" | "recipient_locked") => StatusCode::FORBIDDEN,
        Some(
            "receiver_elsewhere"
            | "receiving_elsewhere"
            | "receiver_not_chosen"
            | "receiver_status_unknown"
            | "key_inventory_pending"
            | "key_revoked"
            | "friendship_ended"
            | "reply_target_stopped"
            | "receiver_revision_stale"
            | "receiver_grant_confirmation_required"
            | "receiver_grant_stale"
            | "receiver_grant_invalid"
            | "receiver_move_unconfirmed"
            | "not_receiver"
            | "recipient_not_receiving"
            | "recipient_paused"
            | "installation_unverified"
            | "operation_id_conflict",
        ) => StatusCode::CONFLICT,
        _ => return unavailable(message).into_response(),
    };
    (
        status,
        Json(serde_json::json!({"code":reason,"reason":reason,"message":message,"error":message})),
    )
        .into_response()
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NeighborEnabled {
    enabled: bool,
}

pub async fn neighbors_set_enabled(
    State(state): State<AppState>,
    caller: Option<Extension<CallerIdentity>>,
    Json(body): Json<NeighborEnabled>,
) -> Result<Json<serde_json::Value>, Error> {
    admit(caller.as_ref())?;
    let enabled = state
        .svc
        .set_neighbors_enabled(body.enabled)
        .await
        .map_err(unavailable)?;
    Ok(Json(serde_json::json!({"ok":true,"enabled":enabled})))
}

pub async fn billing_operation(
    State(state): State<AppState>,
    caller: Option<Extension<CallerIdentity>>,
    Json(operation): Json<codeterm_billing::PlanOperation>,
) -> Result<Json<serde_json::Value>, Error> {
    admit(caller.as_ref())?;
    state
        .svc
        .billing_plan_operation(operation)
        .await
        .map(Json)
        .map_err(unavailable)
}

pub async fn redeem_gift_key(
    State(state): State<AppState>,
    caller: Option<Extension<CallerIdentity>>,
    request: Result<
        Json<codeterm_neighbors_service::service::gift_redemption::GiftRedemption>,
        JsonRejection,
    >,
) -> Result<Json<serde_json::Value>, Error> {
    admit(caller.as_ref())?;
    let Json(request) = request.map_err(|_| (StatusCode::BAD_REQUEST, "invalid_request".into()))?;
    state
        .svc
        .redeem_gift_key(request)
        .await
        .map(Json)
        .map_err(unavailable)
}

#[derive(Default, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlanRefresh {
    #[serde(default)]
    focus: bool,
}

impl PlanRefresh {
    fn event(&self) -> codeterm_billing::RefreshEvent {
        if self.focus {
            codeterm_billing::RefreshEvent::Focus
        } else {
            codeterm_billing::RefreshEvent::Explicit
        }
    }
}

pub async fn refresh_plan(
    State(state): State<AppState>,
    Query(input): Query<PlanRefresh>,
    caller: Option<Extension<CallerIdentity>>,
) -> Result<Json<PlanView>, Error> {
    admit(caller.as_ref())?;
    let snapshot = state
        .svc
        .refresh_billing(input.event())
        .await
        .map_err(unavailable)?;
    Ok(plan_view(&state, snapshot))
}
#[cfg(test)]
mod tests;

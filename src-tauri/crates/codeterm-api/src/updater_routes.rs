use axum::{
    extract::{Query, State as AxumState},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::Deserialize;

use crate::routes::AppState;
use codeterm_types::native_update::apply::InstallFailureCode;
use codeterm_update::apply::{ApplyOptions, ApplyResult};
use codeterm_update::contracts::{InstallResponse, InstallStatus};
use codeterm_update::single_flight;
use codeterm_update::UpdatePhase;

#[derive(Clone)]
pub struct InstalledExecutable(pub std::path::PathBuf);

pub async fn inspect_job(
    AxumState(state): AxumState<AppState>,
    headers: crate::auth::ActorHeaders,
    Json(query): Json<codeterm_update::holders::HolderJobQuery>,
) -> Result<Json<Vec<codeterm_update::holders::JobMembership>>, (StatusCode, String)> {
    if !matches!(headers.actor, crate::auth::RequestActor::Owner) {
        return Err((
            StatusCode::FORBIDDEN,
            "native owner credential required".into(),
        ));
    }
    if query.processes.len() > codeterm_update::holders::JOB_QUERY_LIMIT {
        return Err((
            StatusCode::BAD_REQUEST,
            "bounded process question required".into(),
        ));
    }
    tokio::task::spawn_blocking(move || state.svc.inspect_update_job(query))
        .await
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
        .map(Json)
        .map_err(|error| (StatusCode::CONFLICT, error))
}

pub async fn reserve_shutdown(
    AxumState(state): AxumState<AppState>,
    headers: crate::auth::ActorHeaders,
    Json(request): Json<codeterm_update::holders::ReserveHolders>,
) -> Result<Json<String>, (StatusCode, String)> {
    if !matches!(headers.actor, crate::auth::RequestActor::Owner)
        || request.tabs.len() > 256
        || request.jobs.len() > 1024
        || request
            .jobs
            .iter()
            .any(|job| job.processes.len() > codeterm_update::holders::JOB_QUERY_LIMIT)
    {
        return Err((
            StatusCode::FORBIDDEN,
            "native owner credential and bounded holder snapshot required".into(),
        ));
    }
    tokio::task::spawn_blocking(move || state.svc.reserve_update_shutdown(request))
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map(Json)
        .map_err(|e| (StatusCode::CONFLICT, e))
}

pub async fn release_shutdown(
    AxumState(state): AxumState<AppState>,
    headers: crate::auth::ActorHeaders,
    Json(id): Json<String>,
) -> Result<Json<()>, (StatusCode, String)> {
    if !matches!(headers.actor, crate::auth::RequestActor::Owner) || id.len() > 64 {
        return Err((
            StatusCode::FORBIDDEN,
            "native owner credential required".into(),
        ));
    }
    state
        .svc
        .release_update_shutdown(&id)
        .map(Json)
        .map_err(|e| (StatusCode::CONFLICT, e))
}

pub async fn describe_holders(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    Json(processes): Json<Vec<codeterm_update::holders::HolderProcess>>,
) -> Result<Json<Vec<codeterm_update::holders::HolderTab>>, (StatusCode, String)> {
    if !super::auth::is_local_caller(&state, &headers) || processes.len() > 256 {
        return Err((
            StatusCode::FORBIDDEN,
            "local bounded holder inspection required".into(),
        ));
    }
    tokio::task::spawn_blocking(move || state.svc.describe_update_holders(processes))
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map(Json)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))
}

fn container_refusal(
    installed: Option<axum::Extension<InstalledExecutable>>,
) -> Option<codeterm_update::headless::Error> {
    match installed {
        Some(axum::Extension(installed)) => codeterm_update::container::marker_refusal(
            codeterm_paths::container_install::marked_at(&installed.0),
        ),
        None => codeterm_update::container::refusal(),
    }
}

#[derive(Deserialize)]
pub struct CheckUpdateQuery {
    pub force: Option<bool>,
}

pub async fn check_update(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    Query(q): Query<CheckUpdateQuery>,
    bundles: Option<axum::Extension<std::sync::Arc<codeterm_frontend_bundle::FrontendBundles>>>,
    installed: Option<axum::Extension<InstalledExecutable>>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if let Some(error) = container_refusal(installed) {
        return Err((StatusCode::CONFLICT, Json(serde_json::json!(error))));
    }

    if super::auth::is_local_caller(&state, &headers) {
        if let Some(axum::Extension(bundles)) = bundles {
            codeterm_service_core::startup::frontend_bundles_check(bundles);
        }
    }
    let force = q.force.unwrap_or(false);

    if !force {
        let us = state.update_state.lock();
        if let (Some(ref info), Some(check_time)) = (&us.last_check, us.last_check_time) {
            if check_time.elapsed() < std::time::Duration::from_secs(3600) {
                return Ok(Json(serde_json::to_value(info).unwrap_or_default()));
            }
        }
    }

    let method = state.update_state.lock().install_method.clone();
    {
        let mut us = state.update_state.lock();
        us.set_phase(UpdatePhase::Checking);
        us.clear_error();
    }

    let trigger = codeterm_update::check_throttle::CheckTrigger::from_force(force);
    let info = match codeterm_update::checker::check_for_update(&method, trigger).await {
        Ok(i) => i,
        Err(e) => {
            // A failed check is no update, not an updater failure: the caller gets the diagnostic.
            log::warn!("[updater] check failed: {e}");
            state.update_state.lock().set_phase(UpdatePhase::Idle);
            return Err(availability_error(StatusCode::BAD_GATEWAY, e));
        }
    };

    // A scoped guard: `drop` alone would leave the future non-Send across the later await.
    {
        let mut us = state.update_state.lock();
        us.last_check = Some(info.clone());
        us.last_check_time = Some(std::time::Instant::now());
        us.set_phase(UpdatePhase::Idle);
    }

    state
        .svc
        .record_product_event(codeterm_analytics::Event::UpdateChecked {
            offers: u32::from(info.update_available),
        });

    // A forced check is how a remote caller looks again after a restart.
    let mut answer = serde_json::to_value(info).unwrap_or_default();
    let last_install = tokio::task::spawn_blocking(|| {
        codeterm_update::install_result::read_result(&codeterm_service_core::paths::data_dir())
    })
    .await;
    if let Ok(Ok(Some(result))) = last_install {
        if let Some(report) = result.report_for(codeterm_build_info::sha()) {
            answer["last_install"] = serde_json::json!(report);
        }
    }
    Ok(Json(answer))
}

pub async fn update_status(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    if let Some(port) = codeterm_update::headless::backend().cloned() {
        if let Ok(Some(status)) = tokio::task::spawn_blocking(move || port.status()).await {
            return Ok(Json(status));
        }
    }
    let mut status = state.update_state.lock().runtime_status();
    status["current_build"] = serde_json::json!(codeterm_build_info::sha());
    let read = tokio::task::spawn_blocking(|| {
        let data = codeterm_service_core::paths::data_dir();
        let result = codeterm_update::install_result::read_result(&data);
        (
            codeterm_update::native_handoff::read_optional(&data),
            result,
        )
    })
    .await;
    if let Ok((_, Ok(Some(result)))) = &read {
        if let Some(report) = result.clone().report_for(codeterm_build_info::sha()) {
            status["last_install"] = serde_json::json!(report);
        }
    }
    match read.map(|(handoff, _)| handoff) {
        Ok(Some(handoff)) => {
            use codeterm_types::native_update::apply::NativeUpdateApplyPhase;
            match &handoff.result.phase {
                NativeUpdateApplyPhase::Verified { version, server }
                    if version == codeterm_build_info::version()
                        && server.build == codeterm_build_info::sha() =>
                {
                    if matches!(state.update_state.lock().phase, UpdatePhase::Idle) {
                        status["phase"] = serde_json::json!("success");
                        status["last_error"] = serde_json::Value::Null;
                    }
                }
                NativeUpdateApplyPhase::Failed { message }
                    if !handoff.server_build_changed_since(codeterm_build_info::sha()) =>
                {
                    if matches!(
                        state.update_state.lock().phase,
                        UpdatePhase::Idle | UpdatePhase::Error
                    ) {
                        status["phase"] = serde_json::json!("error");
                        status["last_error"] = serde_json::json!(message);
                    }
                }
                _ => {}
            }
            status["native_update"] = serde_json::json!(handoff.result);
        }
        Ok(None) => {}
        Err(error) => log::warn!("[updater] native status unavailable: {error}"),
    }
    Ok(Json(status))
}

#[derive(Deserialize)]
pub struct WaitUpdateQuery {
    pub after_phase: Option<String>,
}

pub async fn wait_update_status(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    Query(query): Query<WaitUpdateQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    let mut changed = codeterm_update::update_state::STATUS_CHANGED.subscribe();
    let wait = async {
        loop {
            let phase = state.update_state.lock().phase.to_string();
            if query.after_phase.as_deref() != Some(phase.as_str()) {
                break;
            }
            changed.changed().await.map_err(|_| {
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    "update status channel closed",
                )
            })?;
        }
        update_status(AxumState(state), headers).await
    };
    tokio::time::timeout(std::time::Duration::from_secs(300), wait).await
        .map_err(|_| (StatusCode::REQUEST_TIMEOUT, "update completion unverified; run domios identify to read the running version and inspect native-update-installer.json"))?
}

#[derive(Deserialize)]
pub struct InstallUpdateQuery {
    pub method: Option<String>,
    /// Override manifest URL — gated behind `dev-updater-allowlocal` feature
    /// at the manifest fetch layer (rejected in release builds for non-https
    /// schemes). Used by local end-to-end tests.
    pub manifest_url: Option<String>,
    /// Message to continue through the General Agent's restart-resume claim.
    /// Persisted before restart so the next boot folds it into that one claim.
    pub after_update: Option<String>,
    /// Authenticated caller requesting its own continuation.
    pub continue_tab: Option<String>,
}

fn validate_after_update_enabled(
    requested: bool,
    continue_after_restart: bool,
) -> Result<(), &'static str> {
    if requested && !continue_after_restart {
        Err(codeterm_service_core::service::turn_resume::DISABLED)
    } else {
        Ok(())
    }
}

fn validate_initiating_tab(
    caller_tab_id: Option<&str>,
    requested_tab_id: Option<&str>,
) -> Result<(), &'static str> {
    if requested_tab_id.is_some_and(|requested| caller_tab_id != Some(requested)) {
        Err(codeterm_service_core::service::turn_resume::NOT_CALLER_TAB)
    } else {
        Ok(())
    }
}

/// A bare `update install` installs too; only installs the app cannot replace itself get a command.
fn applies_natively(
    requested_method: Option<&str>,
    install_method: &codeterm_update::InstallMethod,
) -> bool {
    requested_method == Some("auto")
        || codeterm_update::native_handoff::supports_native_apply(install_method)
}

enum InstallRouteError {
    Static(StatusCode, &'static str),
    Typed {
        status: StatusCode,
        failure: codeterm_types::native_update::apply::InstallHandoffFailure,
    },
}

fn map_auto_install_outcome(
    outcome: Result<ApplyResult, String>,
) -> Result<
    serde_json::Value,
    (
        StatusCode,
        codeterm_types::native_update::apply::InstallHandoffFailure,
    ),
> {
    match outcome {
        Ok(ApplyResult::Restarting) => Ok(serde_json::json!({
            "status": InstallStatus::Updating,
            "handoff": "relaunching",
            "installed_build_before": codeterm_build_info::sha(),
            "message": "Installer handoff started; replacement version is not yet verified.",
        })),
        Ok(ApplyResult::NoUpdate) => Ok(serde_json::json!(InstallResponse {
            status: InstallStatus::UpToDate,
            message: Some("Already up to date.".into()),
            ..Default::default()
        })),
        Err(error) => {
            let failure =
                codeterm_types::native_update::apply::InstallHandoffFailure::classify(&error);
            let status =
                StatusCode::from_u16(failure.code.http_status()).unwrap_or(StatusCode::CONFLICT);
            Err((status, failure))
        }
    }
}

pub async fn install_update(
    state: AxumState<AppState>,
    headers: crate::auth::AgentHeaders,
    query: Query<InstallUpdateQuery>,
    installed: Option<axum::Extension<InstalledExecutable>>,
) -> axum::response::Response {
    use axum::response::IntoResponse;

    if let Some(error) = container_refusal(installed) {
        return (StatusCode::CONFLICT, Json(serde_json::json!(error))).into_response();
    }
    if let Some(port) = codeterm_update::headless::backend() {
        if query.manifest_url.is_some() || query.after_update.is_some() {
            return (StatusCode::BAD_REQUEST, Json(serde_json::json!({
                "code": "headless_update_options_refused",
                "message": "The systemd helper selects its signed feed independently; manifest overrides and desktop continuation are unavailable."
            }))).into_response();
        }
        return match port.install().await {
            Ok(value) => Json(value).into_response(),
            Err(error) => (StatusCode::CONFLICT, Json(serde_json::json!(error))).into_response(),
        };
    }

    match install_update_inner(state, headers, query).await {
        Ok(value) => {
            if matches!(
                value.0["status"].as_str(),
                Some("blocked" | "elevation_required")
            ) {
                log::warn!(
                    "[updater] POST /api/update/install status=200 outcome={}",
                    value.0
                );
            }
            value.into_response()
        }
        Err(InstallRouteError::Typed { status, failure }) => {
            log::error!(
                "[updater] POST /api/update/install status={} code={} message={}",
                status.as_u16(),
                failure.code.as_str(),
                failure.message
            );
            let mut body = failure.to_api_json();
            // The server answering this is the running build; only an uncertain outcome may still change it.
            body["installed_build_before"] = serde_json::json!(codeterm_build_info::sha());
            if failure.code != InstallFailureCode::UpdateOutcomeUncertain {
                body["installed_build_after"] = serde_json::json!(codeterm_build_info::sha());
            }
            (status, Json(body)).into_response()
        }
        Err(InstallRouteError::Static(status, reason)) => {
            log::error!(
                "[updater] POST /api/update/install status={} reason={}",
                status.as_u16(),
                reason
            );
            if reason == "native_capability_unavailable" {
                (
            status,
            Json(serde_json::json!({
                "ok": false,
                "code": "native_capability_unavailable",
                "message": "Automatic installation requires a native application host attached to this server. The server has no application-host updater registered; a running desktop client alone does not provide this capability. Use Settings > Updates in the desktop client, or download the official installer from https://github.com/domios-dev/domios/releases/latest and run domios update install --from-file <installer-path> locally on macOS or Windows. On Linux, install the official package with the package manager.",
                "recovery": "Relaunch the Domios desktop app and retry, or run domios update install --from-file <installer-path>.",
                "hint": "Relaunch the Domios desktop app and retry, or run domios update install --from-file <installer-path>."
            })),
        ).into_response()
            } else {
                (status, reason).into_response()
            }
        }
    }
}

async fn install_update_inner(
    AxumState(state): AxumState<AppState>,
    headers: crate::auth::AgentHeaders,
    Query(q): Query<InstallUpdateQuery>,
) -> Result<Json<serde_json::Value>, InstallRouteError> {
    if q.after_update.is_some() {
        validate_after_update_enabled(true, state.svc.configuration().agent.continue_after_restart)
            .map_err(|reason| InstallRouteError::Static(StatusCode::BAD_REQUEST, reason))?;
    }
    let caller_tab_id = headers.local_tab_id();
    let automatic = applies_natively(
        q.method.as_deref(),
        &state.update_state.lock().install_method,
    );
    if automatic {
        validate_initiating_tab(caller_tab_id.as_deref(), q.continue_tab.as_deref())
            .map_err(|reason| InstallRouteError::Static(StatusCode::BAD_REQUEST, reason))?;
    }
    let application_host = if automatic {
        Some(
            codeterm_commands::application_host::require(&state.svc).map_err(|_| {
                InstallRouteError::Static(StatusCode::CONFLICT, "native_capability_unavailable")
            })?,
        )
    } else {
        None
    };

    let lease = if application_host.is_some() {
        match single_flight::global().try_acquire() {
            Some(lease) => Some(lease),
            None => {
                return Ok(Json(serde_json::json!(InstallResponse {
                    status: InstallStatus::AlreadyInFlight,
                    message: Some("An update is already being applied.".into()),
                    ..Default::default()
                })))
            }
        }
    } else {
        None
    };

    // Persist before restart — the next boot folds it into the General Agent's resume claim.
    if let Some(text) = q.after_update.as_deref() {
        let tab_id = caller_tab_id.clone().ok_or(InstallRouteError::Static(
            StatusCode::BAD_REQUEST,
            codeterm_service_core::service::turn_resume::CALLER_TAB_REQUIRED,
        ))?;
        let owner = state.clone();
        let text = text.to_owned();
        tokio::task::spawn_blocking(move || {
            let state = owner;
            let sender = {
                let mux = state.svc.mux.read();
                let tab = mux.get_tab(&tab_id).ok_or(InstallRouteError::Static(
                    StatusCode::BAD_REQUEST,
                    "caller_tab_not_found",
                ))?;
                codeterm_service_core::multiplexer::types::TurnResumeSender {
                    tab_id,
                    label: tab.title.clone(),
                    from_agent: Some(tab.agent_type.is_some()),
                    from_model: tab.agent_session_model_label(),
                }
            };
            codeterm_service_core::service::post_update::stash(&text, Some(sender)).map_err(|_| {
                InstallRouteError::Static(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "update_handoff_write_failed",
                )
            })
        })
        .await
        .map_err(|_| {
            InstallRouteError::Static(StatusCode::INTERNAL_SERVER_ERROR, "blocking task failed")
        })??;
    }

    // Auto update checks bypass the daemon's short-check cache to avoid stale "up_to_date" right after release.
    // Keep cache useful for polling badge and manual browser fallback paths.
    if let Some(app) = application_host {
        let lease = lease.ok_or(InstallRouteError::Static(
            StatusCode::INTERNAL_SERVER_ERROR,
            "update lease unavailable",
        ))?;
        let (channel, install_method) = {
            let us = state.update_state.lock();
            (us.channel, us.install_method.clone())
        };
        let opts = ApplyOptions {
            channel,
            manifest_url: q.manifest_url.clone(),
            install_method,
            initiating_tab_id: caller_tab_id,
            continue_tab_id: q.continue_tab.clone(),
        };
        let update_state = state.update_state.clone();
        codeterm_update::apply::begin_apply(&update_state);
        let (outcome_tx, outcome_rx) = tokio::sync::oneshot::channel();
        // Keep lease ownership on a detached task so a client disconnect never releases single-flight early.
        tokio::spawn(async move {
            let outcome = single_flight::apply_with_lease(lease, app.as_ref(), opts).await;
            match &outcome {
                Ok(ApplyResult::Restarting) => {
                    update_state.lock().set_phase(UpdatePhase::Applying);
                    log::info!("[updater] installer handoff pending; replacement version is not yet verified");
                }
                Ok(ApplyResult::NoUpdate) => {
                    update_state.lock().set_phase(UpdatePhase::Idle);
                    log::info!("[updater] check_and_apply: no update available");
                }
                Err(error) => {
                    update_state.lock().set_error(error.clone());
                }
            }
            let _ = outcome_tx.send(outcome);
        });
        let outcome = outcome_rx
            .await
            .unwrap_or_else(|_| Err("native updater task terminated before completion".into()));
        return map_auto_install_outcome(outcome)
            .map(Json)
            .map_err(|(status, failure)| InstallRouteError::Typed { status, failure });
    }

    // Non-auto paths still need the resolved info (download URL, install command). Fall back on the cached check; if it's missing, ask the caller to poll /check first.
    let us = state.update_state.lock();
    let info = us
        .last_check
        .as_ref()
        .ok_or(InstallRouteError::Static(
            StatusCode::BAD_REQUEST,
            "Run check first",
        ))?
        .clone();
    drop(us);

    if !info.update_available {
        return Ok(Json(serde_json::json!(InstallResponse {
            status: InstallStatus::UpToDate,
            ..Default::default()
        })));
    }

    match info.update_command {
        Some(cmd) => Ok(Json(serde_json::json!(InstallResponse {
            status: InstallStatus::Command,
            command: Some(cmd.clone()),
            message: Some(format!("Run: {}", cmd)),
            ..Default::default()
        }))),
        None => {
            let url = info.download_url.as_deref().unwrap_or(&info.release_url);
            let _ = codeterm_util::open_url::open_url(url.to_string());
            Ok(Json(serde_json::json!(InstallResponse {
                status: InstallStatus::BrowserOpened,
                url: Some(url.to_owned()),
                message: Some("Opened download page in browser".into()),
                ..Default::default()
            })))
        }
    }
}

pub async fn get_channel(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    let channel = state.update_state.lock().channel;
    Ok(Json(serde_json::json!({ "channel": channel.to_string() })))
}

#[derive(Deserialize)]
pub struct SetChannelBody {
    #[allow(dead_code)]
    pub channel: String,
}

pub async fn set_channel(
    AxumState(_state): AxumState<AppState>,
    _headers: HeaderMap,
    Json(_body): Json<SetChannelBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    Err((StatusCode::CONFLICT, "update channel switching is disabled"))
}

#[cfg(test)]
mod tests;

pub async fn availability(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    query: Result<Query<CheckUpdateQuery>, axum::extract::rejection::QueryRejection>,
    bundles: Option<axum::Extension<std::sync::Arc<codeterm_frontend_bundle::FrontendBundles>>>,
    installed: Option<axum::Extension<InstalledExecutable>>,
) -> Result<
    Json<codeterm_update::update_state::AvailabilitySnapshot>,
    (StatusCode, Json<serde_json::Value>),
> {
    let cached = tokio::task::spawn_blocking(move || {
        if let Some(error) = container_refusal(installed) {
            return Err((StatusCode::CONFLICT, Json(serde_json::json!(error))));
        }
        Ok(codeterm_commands::update::discovery::cached_snapshot())
    })
    .await
    .map_err(|error| availability_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))??;
    let Query(q) =
        query.map_err(|error| availability_error(StatusCode::BAD_REQUEST, error.to_string()))?;
    let bundles = bundles.map(|b| b.0);
    // An explicit check answers with its own result, never with what was known before it ran.
    if q.force.unwrap_or(false) {
        let result = codeterm_commands::update::discovery::check(
            &state.svc.ui,
            &state.update_state,
            bundles,
            true,
        )
        .await;
        if let Some(event) = checked_event(&result) {
            state.svc.record_product_event(event);
        }
        return availability_response(result);
    }
    codeterm_commands::update::discovery::refresh_in_background(
        state.svc.ui.clone(),
        state.update_state.clone(),
        bundles,
        false,
    );
    availability_response(Ok(cached))
}

fn checked_event(
    result: &Result<codeterm_update::update_state::AvailabilitySnapshot, String>,
) -> Option<codeterm_analytics::Event> {
    let snapshot = result.as_ref().ok()?;
    if !snapshot.errors.is_empty() {
        return None;
    }
    let offers = snapshot
        .items
        .iter()
        .filter(|item| {
            item.compatible
                && matches!(
                    item.state,
                    codeterm_plugins::AvailabilityState::UpdateAvailable
                        | codeterm_plugins::AvailabilityState::ReadyToApply
                )
        })
        .count();
    Some(codeterm_analytics::Event::UpdateChecked {
        offers: u32::try_from(offers).unwrap_or(u32::MAX),
    })
}

fn availability_response(
    result: Result<codeterm_update::update_state::AvailabilitySnapshot, String>,
) -> Result<
    Json<codeterm_update::update_state::AvailabilitySnapshot>,
    (StatusCode, Json<serde_json::Value>),
> {
    result
        .map(Json)
        .map_err(|error| availability_error(StatusCode::BAD_GATEWAY, error))
}

fn availability_error(status: StatusCode, detail: String) -> (StatusCode, Json<serde_json::Value>) {
    (status, Json(serde_json::json!({ "error": detail })))
}

#[cfg(test)]
mod availability_tests;

use axum::{
    extract::{Query, Request, State as AxumState},
    handler::Handler,
    http::{HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post, MethodRouter},
    Json, Router,
};
use codeterm_service_core::agent::kpi_ledger::CleanHistoryError;
use serde::Deserialize;

use crate::auth::CallerIdentity;
use crate::routes::AppState;

fn is_local_owner_without_tab(caller: Option<&CallerIdentity>, headers: &HeaderMap) -> bool {
    let has_tab_id = headers.get("x-codeterm-tab-id").is_some_and(|value| {
        value
            .to_str()
            .map_or(!value.is_empty(), |text| !text.trim().is_empty())
    });
    matches!(caller, Some(CallerIdentity::Local)) && !has_tab_id
}

async fn require_local_owner_without_tab(request: Request, next: Next) -> Response {
    if is_local_owner_without_tab(
        request.extensions().get::<CallerIdentity>(),
        request.headers(),
    ) {
        next.run(request).await
    } else {
        (
            StatusCode::FORBIDDEN,
            "Usage history clean is local-owner only and cannot be run from an agent tab",
        )
            .into_response()
    }
}

fn clean_history_post<H, T, S>(handler: H) -> MethodRouter<S>
where
    H: Handler<T, S>,
    T: 'static,
    S: Clone + Send + Sync + 'static,
{
    post(handler).route_layer(middleware::from_fn(require_local_owner_without_tab))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/usage/latest", get(usage_latest))
        .route("/api/usage/history", get(usage_history))
        .route("/api/usage/rollup/daily", get(usage_daily_rollup))
        .route("/api/usage/projection", get(usage_projection))
        .route("/api/usage/compare", post(usage_compare))
        .route("/api/usage/overview", post(usage_overview))
        .route("/api/usage/refresh", post(usage_refresh))
        .route("/api/usage/ledger/rebuild", post(usage_ledger_rebuild))
        .route("/api/usage/audit", get(usage_audit))
        .route(
            "/api/usage/ledger/clean-history",
            clean_history_post(usage_clean_history),
        )
        .route("/api/usage/quality/record", post(usage_quality_record))
        .route("/api/usage/unit/new", post(usage_unit_new))
}

#[derive(Debug, Deserialize)]
pub struct UsageQuery {
    pub provider: String,
    #[serde(default)]
    pub account_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct UsageHistoryQuery {
    pub provider: String,
    pub since: i64,
    #[serde(default = "default_limit")]
    pub limit: i64,
    #[serde(default)]
    pub account_id: Option<String>,
}

fn default_limit() -> i64 {
    200
}

#[derive(Debug, Deserialize)]
pub struct UsageRollupQuery {
    pub provider: String,
    pub since: i64,
    #[serde(default)]
    pub account_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct UsageRefreshBody {
    pub provider: String,
    #[serde(default)]
    pub account_id: Option<String>,
}

pub async fn usage_latest(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Query(q): Query<UsageQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    let result = tokio::task::spawn_blocking(move || {
        codeterm_service_core::service::agent_runtime::projections_latest(
            &state.svc,
            &q.provider,
            q.account_id.as_deref(),
        )
    })
    .await
    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "usage latest stopped"))?
    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "usage latest failed"))?;
    Ok(Json(result))
}

pub async fn usage_history(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Query(q): Query<UsageHistoryQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    tokio::task::spawn_blocking(move || {
        let limit = q.limit.clamp(1, 5000);
        let rows = state
            .svc
            .usage_store
            .get_history(&q.provider, q.since, limit, q.account_id.as_deref())
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "usage history failed"))?;
        Ok(Json(
            serde_json::to_value(rows).unwrap_or(serde_json::json!([])),
        ))
    })
    .await
    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "usage history stopped"))?
}

pub async fn usage_daily_rollup(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Query(q): Query<UsageRollupQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    tokio::task::spawn_blocking(move || {
        let rows = state
            .svc
            .usage_store
            .get_daily_rollup(&q.provider, q.since, q.account_id.as_deref())
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "usage rollup failed"))?;
        Ok(Json(
            serde_json::to_value(rows).unwrap_or(serde_json::json!([])),
        ))
    })
    .await
    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "usage rollup stopped"))?
}

pub async fn usage_projection(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Query(q): Query<UsageQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    tokio::task::spawn_blocking(move || {
        let now_ms = chrono::Utc::now().timestamp_millis();
        let proj = codeterm_service_core::usage::projection::compute(
            &state.svc.usage_store,
            &q.provider,
            q.account_id.as_deref(),
            now_ms,
        )
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "usage projection failed"))?;
        Ok(Json(
            serde_json::to_value(proj).unwrap_or(serde_json::json!(null)),
        ))
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "usage projection stopped",
        )
    })?
}

pub async fn usage_ledger_rebuild(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    if !state.svc.kpi.is_enabled() {
        return Err((StatusCode::SERVICE_UNAVAILABLE, "kpi ledger not recording"));
    }
    let svc = state.svc.clone();
    let outcome = tokio::task::spawn_blocking(move || svc.rebuild_kpi_usage())
        .await
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "usage ledger rebuild stopped",
            )
        })?
        .map_err(|e| {
            log::warn!("[kpi] usage ledger rebuild failed: {e}");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "usage ledger rebuild failed",
            )
        })?;
    Ok(Json(
        serde_json::to_value(outcome).unwrap_or(serde_json::json!(null)),
    ))
}

pub async fn usage_audit(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    if !state.svc.kpi.is_enabled() {
        return Err((StatusCode::SERVICE_UNAVAILABLE, "kpi ledger not recording"));
    }
    let svc = state.svc.clone();
    let report = tokio::task::spawn_blocking(move || svc.audit_kpi_usage())
        .await
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "usage audit stopped"))?
        .map_err(|e| {
            log::warn!("[kpi] usage audit failed: {e}");
            (StatusCode::INTERNAL_SERVER_ERROR, "usage audit failed")
        })?;
    Ok(Json(
        serde_json::to_value(report).unwrap_or(serde_json::json!(null)),
    ))
}

#[derive(Debug, Default, Deserialize)]
pub struct CleanHistoryBody {
    /// Epoch seconds the cutoff moves forward to; absent means "now".
    #[serde(default)]
    pub since: Option<u64>,
}

pub async fn usage_clean_history(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    body: Option<Json<CleanHistoryBody>>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let since = body.and_then(|Json(b)| b.since);
    let Some(ledger) = state.svc.kpi.ledger() else {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "kpi ledger not recording".into(),
        ));
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let outcome = tokio::task::spawn_blocking(move || ledger.clean_history(now, since))
        .await
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "usage clean stopped".into(),
            )
        })?
        .map_err(|e| match e {
            CleanHistoryError::Refused(reason) => (StatusCode::BAD_REQUEST, reason),
            CleanHistoryError::Failed(e) => {
                log::warn!("[kpi] usage history clean failed: {e}");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "usage history clean failed".into(),
                )
            }
        })?;
    Ok(Json(
        serde_json::to_value(outcome).unwrap_or(serde_json::json!(null)),
    ))
}

pub async fn usage_compare(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    let request_json = body.to_string();
    tokio::task::spawn_blocking(move || {
        let raw = state.svc.analytics_compare_json(&request_json);
        let value: serde_json::Value = serde_json::from_str(&raw).unwrap_or_else(
            |_| serde_json::json!({ "error": "internal", "message": "compare encode failed" }),
        );
        Ok(Json(value))
    })
    .await
    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "usage compare stopped"))?
}

pub async fn usage_overview(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    let request_json = body.to_string();
    tokio::task::spawn_blocking(move || {
        let raw = state.svc.analytics_snapshot_json(&request_json);
        let value: serde_json::Value = serde_json::from_str(&raw).unwrap_or_else(
            |_| serde_json::json!({ "error": "internal", "message": "overview encode failed" }),
        );
        Ok(Json(value))
    })
    .await
    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "usage overview stopped"))?
}

#[derive(Debug, Deserialize)]
pub struct QualityRecordBody {
    pub verb: String,
    pub reason: String,
}

pub async fn usage_quality_record(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    Json(body): Json<QualityRecordBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    if body.verb != "minus" {
        return Err((
            StatusCode::BAD_REQUEST,
            "quality record verb must be minus".into(),
        ));
    }
    let reason = body.reason.trim();
    if reason != "correction" && reason != "scolding" {
        return Err((
            StatusCode::BAD_REQUEST,
            "quality minus reason must be correction or scolding".into(),
        ));
    }
    let tab_id = headers
        .get("x-codeterm-tab-id")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or((
            StatusCode::BAD_REQUEST,
            "x-codeterm-tab-id required for quality record".into(),
        ))?
        .to_string();
    let reason = reason.to_string();
    tokio::task::spawn_blocking(move || {
        state
            .svc
            .record_kpi_quality_minus(&tab_id, &reason)
            .map(Json)
            .map_err(|message| (StatusCode::BAD_REQUEST, message))
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "usage quality record stopped".into(),
        )
    })?
}

pub async fn usage_unit_new(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let tab_id = headers
        .get("x-codeterm-tab-id")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or((
            StatusCode::BAD_REQUEST,
            "x-codeterm-tab-id required for usage unit new".into(),
        ))?
        .to_string();
    tokio::task::spawn_blocking(move || {
        state
            .svc
            .open_kpi_work_unit(&tab_id)
            .map(Json)
            .map_err(|message| (StatusCode::BAD_REQUEST, message))
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "usage unit new stopped".into(),
        )
    })?
}

pub async fn usage_refresh(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Json(body): Json<UsageRefreshBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    let poller_opt = state
        .svc
        .ext::<codeterm_service_core::usage::poller::UsagePollerSlot>()
        .0
        .lock()
        .clone();
    let Some(poller) = poller_opt else {
        return Err((StatusCode::SERVICE_UNAVAILABLE, "poller not running"));
    };
    poller.refresh_now(&body.provider, body.account_id);
    let probe_id = format!("probe_{}", ulid::Ulid::new());
    Ok(Json(
        serde_json::json!({ "queued": true, "probe_id": probe_id }),
    ))
}

#[cfg(test)]
mod tests;

use super::{auth::is_local_caller, routes::AppState};
use axum::{
    body::{Body, Bytes},
    extract::{ConnectInfo, DefaultBodyLimit, Request, State},
    http::{HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post, MethodRouter},
    Json, Router,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::{Duration, Instant},
};

type ApiError = (StatusCode, String);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum ClientHealthEvent {
    ConnectionLost,
    ConnectionRestored,
    ChatConnectSlow,
    PreviewSlow,
    PreviewFailed,
    ChatViewportDetached,
    ChatNewerRevealed,
    RenderCrash,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum ChatViewportCause {
    Scroll,
    Reveal,
    Restore,
    Hold,
    Pin,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClientHealth {
    event: ClientHealthEvent,
    cause: Option<ChatViewportCause>,
    tab_id: Option<String>,
    elapsed_ms: u32,
    listener_ms: Option<u32>,
    response_ms: Option<u32>,
    adoption_ms: Option<u32>,
    paint_ms: Option<u32>,
    crash: Option<RenderCrash>,
}

mod render_crash_state;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RenderCrash {
    build: String,
    scope: String,
    tab_identity: String,
    code: String,
    frames: Vec<RenderFrame>,
    truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    chat_state: Option<render_crash_state::ChatCrashState>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RenderFrame {
    symbol: String,
    asset: Option<String>,
    line: Option<u32>,
    column: Option<u32>,
}

fn crash_tab_id(value: &str) -> bool {
    if value.len() > 128 {
        return false;
    }
    if let Some(remote) = value.strip_prefix("mesh:") {
        return remote
            .split_once('/')
            .is_some_and(|(peer, tab)| diagnostic_label(peer, 128) && diagnostic_label(tab, 128));
    }
    diagnostic_label(value, 128)
}

impl RenderCrash {
    fn valid(&self, tab: Option<&str>) -> bool {
        let identity = match (self.scope.as_str(), self.tab_identity.as_str()) {
            ("chat", "owning") | ("root", "last-known") => tab.is_some(),
            ("chat" | "root", "unknown") => tab.is_none(),
            _ => false,
        };
        identity
            && self.chat_state.as_ref().is_none_or(|state| state.valid())
            && diagnostic_label(&self.build, 64)
            && (self.code == "render-error"
                || self.code.strip_prefix("react-").is_some_and(|code| {
                    !code.is_empty()
                        && code.len() <= 4
                        && code.bytes().all(|byte| byte.is_ascii_digit())
                }))
            && self.frames.len() <= 128
            && self.frames.iter().all(|frame| {
                let symbol = &frame.symbol;
                !symbol.is_empty()
                    && symbol.len() <= 100
                    && symbol.bytes().enumerate().all(|(index, byte)| {
                        byte.is_ascii_alphabetic()
                            || b"_$".contains(&byte)
                            || index > 0 && (byte.is_ascii_digit() || b".-".contains(&byte))
                    })
                    && frame.asset.as_deref().is_none_or(|asset| {
                        diagnostic_label(asset, 104)
                            && [".js", ".mjs", ".cjs", ".ts", ".tsx"]
                                .iter()
                                .any(|suffix| asset.ends_with(suffix))
                    })
                    && ((frame.asset.is_none() && frame.line.is_none() && frame.column.is_none())
                        || (frame.asset.is_some()
                            && frame.line.is_some()
                            && frame.column.is_some()))
                    && frame.line.is_none_or(|line| line <= 999_999_999)
                    && frame.column.is_none_or(|column| column <= 999_999_999)
            })
    }
}

async fn client_health(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ClientHealth>,
) -> Result<Json<Value>, ApiError> {
    owner(&state, &headers)?;
    if body.tab_id.as_deref().is_some_and(|id| !crash_tab_id(id)) {
        return Err((
            StatusCode::BAD_REQUEST,
            "Invalid diagnostic tab identity".into(),
        ));
    }
    if matches!(&body.event, ClientHealthEvent::RenderCrash) != body.crash.is_some()
        || body
            .crash
            .as_ref()
            .is_some_and(|crash| !crash.valid(body.tab_id.as_deref()))
    {
        return Err((
            StatusCode::BAD_REQUEST,
            "Invalid render crash metadata".into(),
        ));
    }
    codeterm_service_core::logs::record(
        if body.crash.is_some() {
            codeterm_service_core::logs::LogLevel::Error
        } else {
            codeterm_service_core::logs::LogLevel::Warn
        },
        "frontend.client",
        format!("{:?} ({} ms)", body.event, body.elapsed_ms),
        Some(
            json!({ "client_id": diagnostic_client(&headers), "tab_id": body.tab_id, "cause": body.cause, "elapsed_ms": body.elapsed_ms,
            "listener_ms": body.listener_ms, "response_ms": body.response_ms, "adoption_ms": body.adoption_ms, "paint_ms": body.paint_ms, "crash": body.crash }),
        ),
    );
    Ok(Json(json!({ "ok": true })))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/frontend/bootstrap", get(bootstrap))
        .route("/api/frontend/ready", post(ready))
        .route(
            "/api/frontend/client-health",
            bounded_diagnostic(
                post(client_health),
                Arc::new(DiagnosticAdmission::new(Arc::new(Instant::now))),
            ),
        )
        .route(
            "/api/frontend/diagnostic",
            bounded_diagnostic(
                post(diagnostic),
                Arc::new(DiagnosticAdmission::new(Arc::new(Instant::now))),
            ),
        )
        .route("/api/desktop/recovery", get(recovery))
        .route("/api/listener/status", get(listener_status))
        .route("/api/listener/restart", post(listener_restart))
}

const MAX_DIAGNOSTIC_CLIENTS: usize = 1024;
const DIAGNOSTIC_WINDOW: Duration = Duration::from_secs(60);

#[derive(Default)]
struct DiagnosticWindows {
    entries: HashMap<(String, Option<IpAddr>), (Instant, u32)>,
}

impl DiagnosticWindows {
    fn admit(
        &mut self,
        client: &str,
        remote: Option<IpAddr>,
        now: Instant,
    ) -> Result<(), StatusCode> {
        self.entries
            .retain(|_, (start, _)| now.saturating_duration_since(*start) < DIAGNOSTIC_WINDOW);
        let key = (client.to_owned(), remote);
        if !self.entries.contains_key(&key) && self.entries.len() >= MAX_DIAGNOSTIC_CLIENTS {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        let (_, count) = self.entries.entry(key).or_insert((now, 0));
        if *count >= 60 {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        *count += 1;
        Ok(())
    }
}

struct DiagnosticAdmission {
    windows: Mutex<DiagnosticWindows>,
    clock: Arc<dyn Fn() -> Instant + Send + Sync>,
}

impl DiagnosticAdmission {
    fn new(clock: Arc<dyn Fn() -> Instant + Send + Sync>) -> Self {
        Self {
            windows: Mutex::new(DiagnosticWindows::default()),
            clock,
        }
    }
}

fn diagnostic_client(headers: &HeaderMap) -> &str {
    headers
        .get("X-CodeTerm-Client-Id")
        .and_then(|value| value.to_str().ok())
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 128
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
        })
        .unwrap_or("unknown")
}

fn bounded_diagnostic<S: Clone + Send + Sync + 'static>(
    route: MethodRouter<S>,
    admission: Arc<DiagnosticAdmission>,
) -> MethodRouter<S> {
    route
        .layer(DefaultBodyLimit::max(16 * 1024))
        .layer(middleware::from_fn_with_state(
            admission,
            diagnostic_admission,
        ))
}

async fn diagnostic_admission(
    State(admission): State<Arc<DiagnosticAdmission>>,
    request: Request,
    next: Next,
) -> Response {
    let remote = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|peer| peer.0.ip());
    let result = admission.windows.lock().admit(
        diagnostic_client(request.headers()),
        remote,
        (admission.clock)(),
    );
    if let Err(status) = result {
        return status.into_response();
    }
    next.run(request).await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum DiagnosticStage {
    BootstrapInjected,
    BootstrapConsumed,
    BootstrapMissing,
    BootstrapRestored,
    BootstrapInvalid,
    RuntimeBound,
    ModuleEntry,
    PageFinished,
    FrontendInitialize,
    FrontendInitialized,
    FrontendInitializeFailed,
    ClientRootAccepted,
    ClientRootRejected,
    ClientRootFailed,
    ClientRootGenerationMissing,
    ReadyRequest,
    ReadyAccepted,
    ReadyRejected,
    ReadyFailed,
    ScriptError,
    PromiseError,
    RequestFailed,
    ChatScroll,
}

#[derive(Debug, Deserialize)]
enum DiagnosticError {
    Error,
    ReferenceError,
    TypeError,
    SyntaxError,
    SecurityError,
    FrontendUpdateError,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum BootFailureReason {
    InvalidClient,
    CheckpointUnavailable,
    StatusUnavailable,
    ApiIncompatible,
    StorageUnavailable,
    BootContextInvalid,
    Unexpected,
    NativeCapabilityDenied,
    RejectedString,
    RejectedValue,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BootDiagnostic {
    stage: DiagnosticStage,
    build_sha: Option<String>,
    device: Option<DeviceDiagnostic>,
    request: Option<RequestFailure>,
    chat: Option<Value>,
    error_name: Option<DiagnosticError>,
    #[serde(default, deserialize_with = "diagnostic_reason")]
    reason: Option<String>,
    http_status: Option<u16>,
    source: Option<String>,
    line: Option<u32>,
    column: Option<u32>,
    native: bool,
    injected: bool,
    mounted: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeviceDiagnostic {
    entry_asset: Option<String>,
    app_version: Option<String>,
    user_agent_family: String,
    width: u32,
    height: u32,
    visual_width: u32,
    visual_height: u32,
    pixel_ratio: f64,
    touch: bool,
    display_mode: String,
    scroll_end: bool,
    overflow_anchor: bool,
}

fn diagnostic_label(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
}

impl BootDiagnostic {
    fn validate_identity(&self) -> Result<(), ApiError> {
        let valid_sha = self
            .build_sha
            .as_deref()
            .is_none_or(|sha| diagnostic_label(sha, 64));
        let valid_device = self.device.as_ref().is_none_or(|device| {
            device
                .app_version
                .as_deref()
                .is_none_or(|version| diagnostic_label(version, 64))
                && device
                    .entry_asset
                    .as_deref()
                    .is_none_or(|asset| diagnostic_label(asset, 100))
                && ["edge", "firefox", "chrome", "safari", "other"]
                    .contains(&device.user_agent_family.as_str())
                && ["standalone", "browser"].contains(&device.display_mode.as_str())
                && [
                    device.width,
                    device.height,
                    device.visual_width,
                    device.visual_height,
                ]
                .iter()
                .all(|size| *size <= 32768)
                && device.pixel_ratio.is_finite()
                && (0.0..=16.0).contains(&device.pixel_ratio)
        });
        if valid_sha && valid_device {
            Ok(())
        } else {
            Err((
                StatusCode::BAD_REQUEST,
                "Invalid diagnostic identity metadata".into(),
            ))
        }
    }
}

fn diagnostic_reason<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    let value = Option::<String>::deserialize(deserializer)?;
    if let Some(reason) = &value {
        let (base, dropped) = reason
            .split_once("; dropped=")
            .map_or((reason.as_str(), None), |(base, count)| (base, Some(count)));
        serde_json::from_value::<BootFailureReason>(Value::String(base.into()))
            .map_err(serde::de::Error::custom)?;
        if let Some(count) = dropped {
            if count.is_empty()
                || count.len() > 10
                || !count.bytes().all(|byte| byte.is_ascii_digit())
                || count.parse::<u32>().is_err()
            {
                return Err(serde::de::Error::custom("Invalid diagnostic drop count"));
            }
        }
    }
    Ok(value)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RequestFailure {
    method: String,
    path: String,
    page_origin: String,
    target_origin: String,
    kind: RequestFailureKind,
    status: Option<u16>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum RequestFailureKind {
    Network,
    NetworkOrCors,
    Opaque,
    Http,
    Aborted,
}

fn redacted_chat_diagnostic(value: &Value) -> Value {
    match value {
        Value::Object(fields) => Value::Object(
            fields
                .iter()
                .map(|(key, value)| {
                    let normalized = key.to_ascii_lowercase().replace(['_', '-'], "");
                    if normalized.contains("nonce")
                        || normalized.contains("credential")
                        || normalized.contains("token")
                    {
                        (
                            format!("{key}Present"),
                            Value::Bool(!value.is_null() && value.as_str() != Some("")),
                        )
                    } else {
                        (key.clone(), redacted_chat_diagnostic(value))
                    }
                })
                .collect(),
        ),
        Value::Array(values) => Value::Array(values.iter().map(redacted_chat_diagnostic).collect()),
        _ => value.clone(),
    }
}

async fn diagnostic(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<BootDiagnostic>,
) -> Result<Json<Value>, ApiError> {
    owner(&state, &headers)?;
    if !cfg!(debug_assertions) {
        return Err((
            StatusCode::CONFLICT,
            "Frontend diagnostics require a debug build".into(),
        ));
    }
    body.validate_identity()?;
    if let Some(device) = &body.device {
        log::debug!("[frontend-device] client={} build_sha={:?} entry={:?} version={:?} ua={} viewport={}x{} visual={}x{} dpr={} touch={} display={} scroll_end={} overflow_anchor={}", diagnostic_client(&headers), body.build_sha, device.entry_asset, device.app_version, device.user_agent_family, device.width, device.height, device.visual_width, device.visual_height, device.pixel_ratio, device.touch, device.display_mode, device.scroll_end, device.overflow_anchor);
    }
    if let Some(chat) = &body.chat {
        let encoded = redacted_chat_diagnostic(chat).to_string();
        if encoded.len() > 4096 {
            return Err((
                StatusCode::BAD_REQUEST,
                "Chat diagnostic exceeds metadata limit".into(),
            ));
        }
        log::debug!(
            "[chat-scroll] client={} build_sha={:?} {encoded}",
            diagnostic_client(&headers),
            body.build_sha
        );
    }
    if let Some(request) = &body.request {
        log::debug!(
            "[frontend-request] client={} method={:?} path={:?} page_origin={:?} target_origin={:?} kind={:?} status={:?}",
            diagnostic_client(&headers), request.method, request.path.split(['?', '#']).next().unwrap_or(""),
            request.page_origin, request.target_origin, request.kind, request.status,
        );
    }
    let source = body.source.as_deref().filter(|source| {
        source.len() <= 100
            && source
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
    });
    log::debug!("[frontend-shell/page] client={} build_sha={:?} stage={:?}, native={}, injected={}, mounted={}, error={:?}, reason={:?}, http_status={:?}, source={source:?}, line={:?}, column={:?}", diagnostic_client(&headers), body.build_sha, body.stage, body.native, body.injected, body.mounted, body.error_name, body.reason, body.http_status, body.line, body.column);
    Ok(Json(json!({ "ok": true })))
}

fn owner(state: &AppState, headers: &HeaderMap) -> Result<(), ApiError> {
    if is_local_caller(state, headers) {
        Ok(())
    } else {
        Err((
            StatusCode::FORBIDDEN,
            "Desktop lifecycle requires owner authority".into(),
        ))
    }
}

async fn bootstrap(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    owner(&state, &headers)?;
    Ok(Json(json!({
        "generation": codeterm_service_core::startup::frontend_readiness_generation(),
        "apiVersion": codeterm_service_core::frontend_bundle_api_version::API_VERSION,
        "bundled": {
            "index": "/bundled/index.html",
            "minApiVersion": codeterm_service_core::frontend_bundle_api_version::BUNDLED_MIN_API_VERSION,
            "maxApiVersion": codeterm_service_core::frontend_bundle_api_version::BUNDLED_MAX_API_VERSION,
        },
        "listener": state.rest_api.status(),
    })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Ready {
    generation: u64,
}

async fn ready(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Ready>,
) -> Result<Json<bool>, ApiError> {
    owner(&state, &headers)?;
    Ok(Json(codeterm_service_core::startup::mark_frontend_ready(
        body.generation,
    )))
}

async fn recovery(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<codeterm_service_core::crash::lifecycle::RecoveryState>, ApiError> {
    owner(&state, &headers)?;
    tokio::task::spawn_blocking(codeterm_service_core::crash::lifecycle::recovery_state)
        .await
        .map(Json)
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))
}

async fn listener_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    owner(&state, &headers)?;
    let status = state.rest_api.status();
    let mut value = serde_json::to_value(&status)
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    value["bindError"] = if status.diagnostic
        == Some(codeterm_service_core::startup::RestApiDiagnostic::BindOwnershipFailed)
    {
        json!(status.message)
    } else {
        Value::Null
    };
    Ok(Json(value))
}

async fn listener_restart(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    owner(&state, &headers)?;
    let accepted = state
        .rest_api
        .prepare_http_restart()
        .await
        .map_err(|error| (StatusCode::CONFLICT, error))?;
    let status = json!({ "generation": accepted.generation, "phase": "starting", "diagnostic": null, "message": null });
    let bytes = serde_json::to_vec(&status)
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    Ok((
        StatusCode::ACCEPTED,
        [(axum::http::header::CONTENT_TYPE, "application/json")],
        Body::from_stream(restart_response(
            Bytes::from(bytes),
            accepted.response_complete,
        )),
    )
        .into_response())
}

fn restart_response(
    bytes: Bytes,
    completed: tokio::sync::oneshot::Sender<()>,
) -> impl futures_core::Stream<Item = Result<Bytes, std::convert::Infallible>> {
    async_stream::stream! {
        yield Ok(bytes);
        let _ = completed.send(());
    }
}

#[cfg(test)]
mod tests;

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::{
    extract::{DefaultBodyLimit, Path, Request, State},
    http::{header, HeaderValue, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    routing::MethodRouter,
    Extension, Json,
};
use parking_lot::{Mutex, MutexGuard};
use serde::Deserialize;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use super::routes::AppState;
use crate::{
    auth::{AuthenticatedOrigin, CallerIdentity},
    preview_refusal::{busy, own_files, refusal},
};

const WINDOW: Duration = Duration::from_secs(60);
const REQUESTS_PER_WINDOW: usize = 120;
const MAX_BATCH: usize = 128;
// A burst of previews in one reply queues for a permit; the deadline only bounds a stuck read.
const PERMIT_DEADLINE: Duration = Duration::from_secs(10);
// Bounded wait for transcript reference indexing on `prepare` so remote/web/cloud viewers without
// a tab event stream receive `"ready"` directly, staying well under the 30s mesh relay deadline.
const PREPARE_WAIT_DEADLINE: Duration = Duration::from_secs(15);

pub(super) struct Admission {
    window: Mutex<(Instant, usize)>,
    active: Arc<Semaphore>,
    clock: Arc<dyn Fn() -> Instant + Send + Sync>,
    per_window: usize,
}

impl Default for Admission {
    fn default() -> Self {
        Self::with_clock(Arc::new(Instant::now))
    }
}

impl Admission {
    pub(super) fn with_clock(clock: Arc<dyn Fn() -> Instant + Send + Sync>) -> Self {
        Self {
            window: Mutex::new((clock(), 0)),
            active: Arc::new(Semaphore::new(4)),
            clock,
            per_window: REQUESTS_PER_WINDOW,
        }
    }

    pub(super) fn with_limit(mut self, per_window: usize) -> Self {
        self.per_window = per_window;
        self
    }

    fn room(&self, now: Instant) -> Result<MutexGuard<'_, (Instant, usize)>, StatusCode> {
        let mut window = self.window.lock();
        if now.saturating_duration_since(window.0) >= WINDOW {
            *window = (now, 0);
        }
        if window.1 >= self.per_window {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        Ok(window)
    }

    fn count(&self, now: Instant) -> Result<(), StatusCode> {
        self.room(now)?.1 += 1;
        Ok(())
    }

    /// When a full window renews; otherwise only a permit was missing and a short wait suffices.
    fn retry_after(&self) -> Duration {
        let window = self.window.lock();
        if window.1 >= self.per_window {
            WINDOW.saturating_sub((self.clock)().saturating_duration_since(window.0))
        } else {
            Duration::from_secs(1)
        }
    }

    async fn admit_within(
        &self,
        now: Instant,
        deadline: Duration,
    ) -> Result<OwnedSemaphorePermit, StatusCode> {
        drop(self.room(now)?);
        let permit = tokio::time::timeout(deadline, self.active.clone().acquire_owned())
            .await
            .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?
            .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?;
        // A request turned away while queueing must not use up the window.
        self.count(now)?;
        Ok(permit)
    }

    async fn admit(&self, now: Instant) -> Result<OwnedSemaphorePermit, StatusCode> {
        self.admit_within(now, PERMIT_DEADLINE).await
    }

    /// Admits one request now, or says how long the client should wait before the next try.
    pub(super) async fn enter(&self) -> Result<OwnedSemaphorePermit, Duration> {
        self.admit((self.clock)())
            .await
            .map_err(|_| self.retry_after())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ReadBody {
    path: String,
    kind: String,
    /// The `<ds-canvas src>` file that names this item.
    #[serde(default)]
    canvas: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CheckBody {
    paths: Vec<String>,
}

pub(super) fn admission() -> Arc<Admission> {
    Arc::new(Admission::default())
}

pub(super) fn bounded(
    route: MethodRouter<AppState>,
    admission: &Arc<Admission>,
) -> MethodRouter<AppState> {
    route
        .layer::<_, std::convert::Infallible>(DefaultBodyLimit::max(64 * 1024))
        .layer::<_, std::convert::Infallible>(Extension(admission.clone()))
}

fn remote_viewer_refusal(
    caller: Option<&CallerIdentity>,
    origin: Option<&AuthenticatedOrigin>,
) -> Option<Response> {
    (matches!(caller, Some(CallerIdentity::Peer { .. }))
        && !origin.is_some_and(|origin| origin.owner_trusted()))
    .then(|| {
        (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({"error": "Preview reads require an owner client"})),
        )
            .into_response()
    })
}

pub(super) async fn prepare(
    State(state): State<AppState>,
    Path(tab): Path<String>,
    Extension(admission): Extension<Arc<Admission>>,
    caller: Option<Extension<CallerIdentity>>,
    origin: Option<Extension<AuthenticatedOrigin>>,
) -> Response {
    if let Some(refusal) = remote_viewer_refusal(caller.as_deref(), origin.as_deref()) {
        return refusal;
    }
    if admission.count((admission.clock)()).is_err() {
        return busy(admission.retry_after());
    }
    let own_files = own_files(&tab, caller.as_deref(), origin.as_deref());
    if own_files == codeterm_service_core::service::local_preview::OwnFiles::Open {
        if state.svc.mux.read().get_tab(&tab).is_none() {
            return refusal("Tab not found", own_files);
        }
        return Json(serde_json::json!({"state": "ready", "index_id": ""})).into_response();
    }
    let prepared = tokio::task::spawn_blocking(move || {
        codeterm_service_core::service::local_preview::reference_inventory::prepare_waitable(
            &state.svc, &tab,
        )
    })
    .await;
    match prepared {
        Ok(Ok(prepared)) => match prepared.wait_bounded(PREPARE_WAIT_DEADLINE).await {
            Ok(state) => Json(state).into_response(),
            Err(error) => refusal(&error, own_files),
        },
        Ok(Err(error)) => refusal(&error, own_files),
        Err(_) => refusal("worker_failed", own_files),
    }
}

pub(super) async fn read(
    State(state): State<AppState>,
    Path(tab): Path<String>,
    Extension(admission): Extension<Arc<Admission>>,
    caller: Option<Extension<CallerIdentity>>,
    origin: Option<Extension<AuthenticatedOrigin>>,
    Json(body): Json<ReadBody>,
) -> Response {
    if let Some(refusal) = remote_viewer_refusal(caller.as_deref(), origin.as_deref()) {
        return refusal;
    }
    let permit = match admission.enter().await {
        Ok(permit) => permit,
        Err(retry_after) => return busy(retry_after),
    };
    let own_files = own_files(&tab, caller.as_deref(), origin.as_deref());
    let result = crate::blocking_json::prepare(permit, move || {
        let configured = state.config.lock().api.preview_secret_paths.clone();
        use codeterm_service_core::service::local_preview::{
            read as read_file, read_canvas_item, read_owner_share,
        };
        if own_files != codeterm_service_core::service::local_preview::OwnFiles::Open
            && matches!(
                (caller.as_deref(), origin.as_deref()),
                (
                    Some(CallerIdentity::Local | CallerIdentity::Peer { .. }),
                    Some(AuthenticatedOrigin::Owner)
                )
            )
        {
            if let Some(file) = read_owner_share(
                &state.svc,
                &tab,
                &configured,
                &body.path,
                &body.kind,
                body.canvas.as_deref(),
            )? {
                return Ok(Json(file));
            }
        }
        match &body.canvas {
            Some(canvas) => read_canvas_item(
                &state.svc,
                &tab,
                own_files,
                &configured,
                canvas,
                &body.path,
                &body.kind,
            ),
            None => read_file(
                &state.svc,
                &tab,
                own_files,
                &configured,
                &body.path,
                &body.kind,
            ),
        }
        .map(Json)
    })
    .await;
    match result {
        Ok(Ok(response)) => response,
        Ok(Err(error)) => {
            log::debug!(
                "[local-preview] read refused: {}",
                codeterm_service_core::service::local_preview::html_preview::refusal_reason(&error)
            );
            refusal(&error, own_files)
        }
        Err(_) => {
            log::debug!("[local-preview] read refused: worker_failed");
            refusal("worker_failed", own_files)
        }
    }
}

pub(super) async fn check(
    State(state): State<AppState>,
    Path(tab): Path<String>,
    Extension(admission): Extension<Arc<Admission>>,
    caller: Option<Extension<CallerIdentity>>,
    origin: Option<Extension<AuthenticatedOrigin>>,
    Json(body): Json<CheckBody>,
) -> Response {
    if let Some(refusal) = remote_viewer_refusal(caller.as_deref(), origin.as_deref()) {
        return refusal;
    }
    if body.paths.len() > MAX_BATCH {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    let started = Instant::now();
    let permit = match admission.enter().await {
        Ok(permit) => permit,
        Err(retry_after) => {
            log::debug!(
                "[preview.check] phase=admission refused=true elapsed_us={}",
                started.elapsed().as_micros()
            );
            return busy(retry_after);
        }
    };
    let own_files = own_files(&tab, caller.as_deref(), origin.as_deref());
    let admission_us = started.elapsed().as_micros();
    let config_started = Instant::now();
    let configured = state.config.lock().api.preview_secret_paths.clone();
    let config_us = config_started.elapsed().as_micros();
    let queued = Instant::now();
    let result = tokio::task::spawn_blocking(move || {
        let queue_us = queued.elapsed().as_micros();
        let _permit = permit;
        let result = codeterm_service_core::service::local_preview::check(
            &state.svc,
            &tab,
            own_files,
            &configured,
            body.paths,
        );
        log::debug!(
            "[preview.check] tab={} admission_us={} config_us={} queue_us={} total_us={} ok={}",
            tab,
            admission_us,
            config_us,
            queue_us,
            started.elapsed().as_micros(),
            result.is_ok()
        );
        result
    })
    .await;
    match result {
        Ok(Ok(files)) => Json(files).into_response(),
        Ok(Err(error)) => {
            log::debug!(
                "[local-preview] batch refused: {}",
                codeterm_service_core::service::local_preview::html_preview::refusal_reason(&error)
            );
            refusal(&error, own_files)
        }
        Err(_) => {
            log::debug!("[local-preview] batch refused: worker_failed");
            refusal("worker_failed", own_files)
        }
    }
}

pub(super) async fn secure_headers(req: Request, next: Next) -> Response {
    let scoped = codeterm_service_core::api_support::access_policy::is_preview_read(
        req.method(),
        req.uri().path(),
    );
    let mut response = next.run(req).await;
    if scoped {
        let headers = response.headers_mut();
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        headers.insert(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        );
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("default-src 'none'; sandbox; frame-ancestors 'none'"),
        );
    }
    response
}

#[cfg(test)]
mod tests;

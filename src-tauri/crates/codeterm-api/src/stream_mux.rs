use axum::{
    body::Body,
    extract::{Path, Query},
    http::{HeaderMap, HeaderValue, StatusCode},
    response::Response,
    Json,
};
use parking_lot::Mutex;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock,
    },
};
use tokio::task::AbortHandle;

pub(crate) mod dispatch;
mod frames;
mod locks;
mod paths;
mod rpc;
mod scheduler;
mod spool;
#[cfg(test)]
mod tests;
mod ws;

pub(crate) use ws::is_ws_upgrade_path;
#[cfg(test)]
pub(crate) use ws::{WS_PATH, WS_TICKET_PATH};

use scheduler::{Scheduler, Traffic};
type Failure = (StatusCode, String);

pub(crate) fn router<S: Clone + Send + Sync + 'static>() -> axum::Router<S> {
    axum::Router::new()
        .route("/api/stream-mux", axum::routing::get(stream_mux_open))
        .route(ws::WS_PATH, axum::routing::get(ws::stream_mux_ws_open))
        .route(
            ws::WS_TICKET_PATH,
            axum::routing::post(ws::stream_mux_ws_ticket),
        )
        .route(
            "/api/stream-mux/{session}/channels",
            axum::routing::post(stream_mux_open_channel),
        )
        .route(
            "/api/stream-mux/{session}/channels/{channel}",
            axum::routing::delete(stream_mux_close_channel),
        )
        .route(
            "/api/stream-mux/{session}/credit",
            axum::routing::post(stream_mux_credit),
        )
        .route(
            "/api/stream-mux/{session}/requests/{id}",
            axum::routing::post(stream_mux_request)
                .delete(stream_mux_cancel_request)
                .layer(axum::extract::DefaultBodyLimit::disable()),
        )
}

struct Entry {
    stream: bool,
    traffic: Traffic,
    cancellable: AtomicBool,
    detached: AtomicBool,
    terminal_queued: AtomicBool,
    task: Mutex<Option<AbortHandle>>,
}

struct Session {
    owner: HeaderValue,
    phone_id: Option<String>,
    scheduler: Scheduler,
    entries: HashMap<String, Arc<Entry>>,
    #[cfg(test)]
    removed: Arc<tokio::sync::Notify>,
}

static SESSIONS: LazyLock<Mutex<HashMap<String, Session>>> = LazyLock::new(Default::default);

struct SessionGuard(String);
impl Drop for SessionGuard {
    fn drop(&mut self) {
        let session_id = self.0.clone();
        if let Some(mut sessions) = SESSIONS.try_lock() {
            let removed = sessions.remove(&session_id);
            drop(sessions);
            close_session(removed);
        } else {
            locks::cleanup(move || {
                let removed = { locks::lock(&SESSIONS, "sessions").remove(&session_id) };
                close_session(removed);
            });
        }
    }
}

fn close_session(session: Option<Session>) {
    if let Some(session) = session {
        session.scheduler.close();
        for entry in session.entries.into_values() {
            entry.detached.store(true, Ordering::Release);
            if entry.cancellable.load(Ordering::Acquire) {
                abort_entry(entry);
            }
        }
        #[cfg(test)]
        session.removed.notify_one();
    }
}

fn abort_entry(entry: Arc<Entry>) {
    {
        if let Some(task) = entry.task.try_lock() {
            if let Some(task) = task.as_ref() {
                task.abort();
            }
            return;
        }
    }
    locks::cleanup(move || {
        if let Some(task) = locks::lock(&entry.task, "entry.task").as_ref() {
            task.abort();
        }
    });
}

struct Reservation {
    session: String,
    id: String,
    entry: Arc<Entry>,
    scheduler: Scheduler,
    keep_queue: bool,
}

impl Drop for Reservation {
    fn drop(&mut self) {
        let session_id = self.session.clone();
        let id = self.id.clone();
        let reserved_entry = self.entry.clone();
        let remove = move |sessions: &mut HashMap<String, Session>| {
            if let Some(session) = sessions.get_mut(&session_id) {
                if session
                    .entries
                    .get(&id)
                    .is_some_and(|entry| Arc::ptr_eq(entry, &reserved_entry))
                {
                    session.entries.remove(&id);
                }
            }
        };
        if let Some(mut sessions) = SESSIONS.try_lock() {
            remove(&mut sessions);
        } else {
            locks::cleanup(move || remove(&mut locks::lock(&SESSIONS, "sessions")));
        }
        if !self.keep_queue {
            self.scheduler.remove(&self.id);
        }
    }
}

fn owner(headers: &HeaderMap) -> Result<HeaderValue, Failure> {
    headers
        .get("x-codeterm-client-id")
        .filter(|value| !value.is_empty() && value.len() <= 128)
        .cloned()
        .ok_or_else(|| (StatusCode::BAD_REQUEST, "Mux client id required".into()))
}

fn caller_phone_id(caller: Option<&crate::auth::CallerIdentity>) -> Option<String> {
    match caller {
        Some(crate::auth::CallerIdentity::Phone { phone_id }) => Some(phone_id.clone()),
        _ => None,
    }
}

fn reserve_blocking(
    session_id: &str,
    id: &str,
    headers: &HeaderMap,
    phone_id: Option<&str>,
    traffic: Traffic,
    stream: bool,
) -> Result<Reservation, Failure> {
    if !frames::valid_mux_id(id) {
        return Err((StatusCode::BAD_REQUEST, "Invalid mux request id".into()));
    }
    let client = owner(headers)?;
    let mut sessions = locks::lock(&SESSIONS, "sessions");
    let session = sessions
        .get_mut(session_id)
        .ok_or_else(|| (StatusCode::GONE, "Mux session is closed".into()))?;
    let streams = session
        .entries
        .values()
        .filter(|entry| entry.stream)
        .count();
    let requests = session.entries.len() - streams;
    let bulk = session
        .entries
        .values()
        .filter(|entry| !entry.stream && entry.traffic == Traffic::Bulk)
        .count();
    rpc::model::admission(
        session.owner == client && session.phone_id.as_deref() == phone_id,
        session.entries.contains_key(id),
        stream,
        streams,
        requests,
        bulk,
        traffic == Traffic::Bulk,
    )
    .map_err(|status| {
        (
            StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_REQUEST),
            "Mux admission refused".into(),
        )
    })?;
    if !session.scheduler.register(id.to_owned(), traffic, stream) {
        return Err((
            StatusCode::TOO_MANY_REQUESTS,
            "Mux response capacity reached".into(),
        ));
    }
    let entry = Arc::new(Entry {
        stream,
        traffic,
        cancellable: AtomicBool::new(stream),
        detached: AtomicBool::new(false),
        terminal_queued: AtomicBool::new(false),
        task: Mutex::new(None),
    });
    session.entries.insert(id.to_owned(), entry.clone());
    Ok(Reservation {
        session: session_id.to_owned(),
        id: id.to_owned(),
        entry,
        scheduler: session.scheduler.clone(),
        keep_queue: false,
    })
}

async fn reserve(
    session: &str,
    id: &str,
    headers: &HeaderMap,
    phone_id: Option<String>,
    traffic: Traffic,
    stream: bool,
) -> Result<Reservation, Failure> {
    let (session, id, headers) = (session.to_owned(), id.to_owned(), headers.clone());
    tokio::task::spawn_blocking(move || {
        reserve_blocking(
            &session,
            &id,
            &headers,
            phone_id.as_deref(),
            traffic,
            stream,
        )
    })
    .await
    .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
}

#[derive(serde::Deserialize)]
pub(crate) struct MuxSessionQuery {
    pub session: String,
}

/// DEV: when an app event frame leaves for the socket, to split daemon from transport delay.
fn trace_app_frame(bytes: &[u8]) {
    const MARK: &[u8] = b"workspace-app-";
    if !log::log_enabled!(log::Level::Debug) || bytes.len() > 16 * 1024 {
        return;
    }
    if bytes.windows(MARK.len()).any(|window| window == MARK) {
        log::debug!(
            "[mux-timing] mux-write bytes={} at_us={}",
            bytes.len(),
            unix_micros()
        );
    }
}

pub(crate) fn unix_micros() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros()
}

async fn open_session(
    session_id: String,
    owner: HeaderValue,
    phone_id: Option<String>,
) -> Result<(SessionGuard, scheduler::Receiver), Failure> {
    let (scheduler, receiver) = Scheduler::new();
    let registered = scheduler.clone();
    let guard = tokio::task::spawn_blocking(move || -> Result<SessionGuard, Failure> {
        {
            let mut sessions = locks::lock(&SESSIONS, "sessions");
            if sessions.contains_key(&session_id) {
                return Err((StatusCode::CONFLICT, "Mux session already open".into()));
            }
            sessions.insert(
                session_id.clone(),
                Session {
                    owner,
                    phone_id,
                    scheduler: registered,
                    entries: HashMap::new(),
                    #[cfg(test)]
                    removed: Arc::new(tokio::sync::Notify::new()),
                },
            );
        }
        Ok(SessionGuard(session_id))
    })
    .await
    .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))??;
    Ok((guard, receiver))
}

pub(crate) async fn stream_mux_open(
    dispatcher: Option<axum::Extension<dispatch::Dispatcher>>,
    caller: Option<axum::Extension<crate::auth::CallerIdentity>>,
    headers: HeaderMap,
    Query(query): Query<MuxSessionQuery>,
) -> Result<Response, Failure> {
    if !frames::valid_mux_id(&query.session) {
        return Err((StatusCode::BAD_REQUEST, "Invalid mux session id".into()));
    }
    let owner = owner(&headers)?;
    let phone_id = caller_phone_id(caller.as_deref());
    let mut phone_session = if phone_id.is_some() {
        let Some(axum::Extension(dispatcher)) = dispatcher else {
            return Err((StatusCode::UNAUTHORIZED, "Phone access revoked".into()));
        };
        crate::mobile_pairing_routes::PhoneEventSession::open_from_service(
            dispatcher.service(),
            caller.as_deref(),
        )?
    } else {
        None
    };
    let (guard, mut receiver) = open_session(query.session, owner, phone_id).await?;
    let stream = async_stream::stream! {
        let _guard = guard;
        yield Ok::<_, std::convert::Infallible>(axum::body::Bytes::from_static(b": mux\n\n"));
        loop {
            tokio::select! {
                biased;
                _ = crate::mobile_pairing_routes::PhoneEventSession::wait_revoked(&mut phone_session) => {
                    break;
                }
                next = receiver.recv() => {
                    let Some(bytes) = next else { break; };
                    trace_app_frame(&bytes);
                    yield Ok(bytes);
                }
            }
        }
    };
    let mut response = Response::new(Body::from_stream(stream));
    let headers = response.headers_mut();
    headers.insert(
        "content-type",
        HeaderValue::from_static("text/event-stream"),
    );
    headers.insert("cache-control", HeaderValue::from_static("no-cache"));
    headers.insert("x-accel-buffering", HeaderValue::from_static("no"));
    Ok(response)
}

#[derive(serde::Deserialize)]
pub(crate) struct MuxChannelOpen {
    pub channel: String,
    pub path: String,
}

pub(crate) use rpc::{stream_mux_open_channel, stream_mux_request};

async fn cancel(
    session_id: String,
    id: String,
    headers: HeaderMap,
    phone_id: Option<String>,
) -> Result<Json<serde_json::Value>, Failure> {
    let owner = owner(&headers)?;
    tokio::task::spawn_blocking(move || -> Result<Json<serde_json::Value>, Failure> {
        let target = {
            let sessions = locks::lock(&SESSIONS, "sessions");
            match sessions.get(&session_id) {
                Some(session)
                    if session.owner != owner
                        || session.phone_id.as_deref() != phone_id.as_deref() =>
                {
                    return Err((
                        StatusCode::FORBIDDEN,
                        "Mux client differs from session owner".into(),
                    ))
                }
                Some(session) => session
                    .entries
                    .get(&id)
                    .map(|entry| (entry.clone(), session.scheduler.clone())),
                None => None,
            }
        };
        let closed = target.is_some();
        if let Some((entry, scheduler)) = target {
            entry.detached.store(true, Ordering::Release);
            scheduler.remove(&id);
            if entry.cancellable.load(Ordering::Acquire) {
                if let Some(task) = locks::lock(&entry.task, "entry.task").as_ref() {
                    task.abort();
                }
            }
        }
        Ok(Json(serde_json::json!({"accepted":true,"closed":closed})))
    })
    .await
    .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
}

#[derive(serde::Deserialize)]
pub(crate) struct Credit {
    received: u64,
}

/// The client acknowledges cumulative credited bulk frames so the writer can release more bulk.
pub(crate) async fn stream_mux_credit(
    caller: Option<axum::Extension<crate::auth::CallerIdentity>>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    Json(credit): Json<Credit>,
) -> Result<StatusCode, Failure> {
    let owner = owner(&headers)?;
    let phone_id = caller_phone_id(caller.as_deref());
    let scheduler = {
        let sessions = SESSIONS.lock();
        match sessions.get(&session_id) {
            Some(session)
                if session.owner != owner || session.phone_id.as_deref() != phone_id.as_deref() =>
            {
                return Err((
                    StatusCode::FORBIDDEN,
                    "Mux client differs from session owner".into(),
                ))
            }
            Some(session) => session.scheduler.clone(),
            None => return Err((StatusCode::GONE, "Unknown mux session".into())),
        }
    };
    scheduler.credit(credit.received);
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn stream_mux_close_channel(
    caller: Option<axum::Extension<crate::auth::CallerIdentity>>,
    headers: HeaderMap,
    Path((session, channel)): Path<(String, String)>,
) -> Result<Json<serde_json::Value>, Failure> {
    cancel(
        session,
        channel,
        headers,
        caller_phone_id(caller.as_deref()),
    )
    .await
}
pub(crate) async fn stream_mux_cancel_request(
    caller: Option<axum::Extension<crate::auth::CallerIdentity>>,
    headers: HeaderMap,
    Path((session, id)): Path<(String, String)>,
) -> Result<Json<serde_json::Value>, Failure> {
    cancel(session, id, headers, caller_phone_id(caller.as_deref())).await
}

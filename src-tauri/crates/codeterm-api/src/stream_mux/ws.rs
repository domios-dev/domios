use std::{
    collections::HashMap,
    sync::LazyLock,
    time::{Duration, Instant},
};

use axum::{
    body::Body,
    extract::{Query, Request},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::Response,
    Extension, Json,
};
use codeterm_service_core::startup::rest_api::GenerationClosed;
use futures_util::{SinkExt, StreamExt};
use hyper_util::rt::TokioIo;
use parking_lot::Mutex;
use tokio_tungstenite::{
    tungstenite::{
        handshake::derive_accept_key,
        protocol::{Role, WebSocketConfig},
        Message, Utf8Bytes,
    },
    WebSocketStream,
};

use super::{
    frames, locks, open_session, owner, scheduler::Receiver, trace_app_frame, Failure, SESSIONS,
};
use crate::auth::{remote::RemoteFence, CallerIdentity};

pub(crate) const WS_PATH: &str = "/api/stream-mux/ws";
pub(crate) const WS_TICKET_PATH: &str = "/api/stream-mux/ws-ticket";

const TICKET_TTL: Duration = Duration::from_secs(30);
const MAX_TICKETS: usize = 128;
const WS_MAX_INCOMING_BYTES: usize = 64 * 1024;

pub(crate) fn is_ws_upgrade_path(method: &Method, path: &str) -> bool {
    method == Method::GET && path == WS_PATH
}

struct TicketEntry {
    session: String,
    owner: HeaderValue,
    phone_revoked: Option<(String, tokio::sync::watch::Receiver<bool>)>,
    expires_at: Instant,
}

struct ConsumedTicket {
    owner: HeaderValue,
    phone_revoked: Option<(String, tokio::sync::watch::Receiver<bool>)>,
}

#[derive(Default)]
struct TicketStore {
    tickets: HashMap<String, TicketEntry>,
}

impl TicketStore {
    fn cleanup(&mut self, now: Instant) {
        self.tickets.retain(|_, entry| {
            entry.expires_at > now
                && !entry
                    .phone_revoked
                    .as_ref()
                    .is_some_and(|(_, rx)| *rx.borrow())
        });
    }

    #[cfg(test)]
    fn issue(&mut self, session: String, owner: HeaderValue, now: Instant) -> Option<String> {
        self.issue_bound(session, owner, None, now)
    }

    fn issue_bound(
        &mut self,
        session: String,
        owner: HeaderValue,
        phone_revoked: Option<(String, tokio::sync::watch::Receiver<bool>)>,
        now: Instant,
    ) -> Option<String> {
        self.cleanup(now);
        if phone_revoked.as_ref().is_some_and(|(_, rx)| *rx.borrow()) {
            return None;
        }
        if self.tickets.len() >= MAX_TICKETS {
            return None;
        }
        let ticket = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        self.tickets.insert(
            ticket.clone(),
            TicketEntry {
                session,
                owner,
                phone_revoked,
                expires_at: now + TICKET_TTL,
            },
        );
        Some(ticket)
    }

    #[cfg(test)]
    fn consume(&mut self, ticket: &str, session: &str, now: Instant) -> Option<HeaderValue> {
        self.consume_bound(ticket, session, now)
            .map(|consumed| consumed.owner)
    }

    fn consume_bound(
        &mut self,
        ticket: &str,
        session: &str,
        now: Instant,
    ) -> Option<ConsumedTicket> {
        self.cleanup(now);
        let matches = self.tickets.get(ticket).is_some_and(|entry| {
            entry.session == session
                && entry.expires_at > now
                && !entry
                    .phone_revoked
                    .as_ref()
                    .is_some_and(|(_, rx)| *rx.borrow())
        });
        if !matches {
            return None;
        }
        self.tickets.remove(ticket).map(|entry| ConsumedTicket {
            owner: entry.owner,
            phone_revoked: entry.phone_revoked,
        })
    }
}

static WS_TICKETS: LazyLock<Mutex<TicketStore>> = LazyLock::new(Default::default);

#[derive(serde::Deserialize)]
pub(crate) struct WsTicketRequest {
    pub session: String,
}

#[derive(serde::Deserialize)]
pub(crate) struct WsOpenQuery {
    pub session: String,
    #[serde(default)]
    pub ticket: String,
}

pub(crate) async fn stream_mux_ws_ticket(
    dispatcher: Option<Extension<super::dispatch::Dispatcher>>,
    caller: Option<Extension<CallerIdentity>>,
    headers: HeaderMap,
    Json(body): Json<WsTicketRequest>,
) -> Result<Json<serde_json::Value>, Failure> {
    if matches!(caller, Some(Extension(CallerIdentity::Peer { .. }))) {
        return Err((
            StatusCode::FORBIDDEN,
            "Mux WebSocket tickets are not issued to mesh peers".into(),
        ));
    }
    if !frames::valid_mux_id(&body.session) {
        return Err((StatusCode::BAD_REQUEST, "Invalid mux session id".into()));
    }
    let phone_revoked = if let Some(Extension(CallerIdentity::Phone { ref phone_id })) = caller {
        let Some(Extension(dispatcher)) = dispatcher else {
            return Err((StatusCode::UNAUTHORIZED, "Phone access revoked".into()));
        };
        let Some(rx) = dispatcher
            .service()
            .phone_pairing
            .subscribe_revocation(phone_id)
        else {
            return Err((StatusCode::UNAUTHORIZED, "Phone access revoked".into()));
        };
        if *rx.borrow() {
            return Err((StatusCode::UNAUTHORIZED, "Phone access revoked".into()));
        }
        Some((phone_id.clone(), rx))
    } else {
        None
    };
    let client = owner(&headers)?;
    let session_id = body.session;
    let ticket = tokio::task::spawn_blocking(move || -> Result<String, Failure> {
        {
            let sessions = locks::lock(&SESSIONS, "sessions");
            if sessions.contains_key(&session_id) {
                return Err((StatusCode::CONFLICT, "Mux session already open".into()));
            }
        }
        let mut store = locks::lock(&WS_TICKETS, "ws_tickets");
        store
            .issue_bound(session_id, client, phone_revoked, Instant::now())
            .ok_or_else(|| {
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    "Mux WebSocket ticket capacity reached".into(),
                )
            })
    })
    .await
    .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))??;
    Ok(Json(serde_json::json!({ "ticket": ticket })))
}

fn header_contains_token(headers: &HeaderMap, name: header::HeaderName, expected: &str) -> bool {
    headers
        .get_all(name)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|token| token.trim().eq_ignore_ascii_case(expected))
}

fn validate_upgrade_headers(headers: &HeaderMap) -> Result<HeaderValue, Failure> {
    if !header_contains_token(headers, header::CONNECTION, "upgrade") {
        return Err((
            StatusCode::BAD_REQUEST,
            "Connection upgrade required".into(),
        ));
    }
    if !header_contains_token(headers, header::UPGRADE, "websocket") {
        return Err((StatusCode::BAD_REQUEST, "WebSocket upgrade required".into()));
    }
    if headers
        .get(header::SEC_WEBSOCKET_VERSION)
        .and_then(|value| value.to_str().ok())
        .is_none_or(|version| version.trim() != "13")
    {
        return Err((
            StatusCode::BAD_REQUEST,
            "Unsupported WebSocket version".into(),
        ));
    }
    let key = headers
        .get(header::SEC_WEBSOCKET_KEY)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| (StatusCode::BAD_REQUEST, "WebSocket key required".into()))?;
    HeaderValue::from_str(&derive_accept_key(key.as_bytes()))
        .map_err(|_| (StatusCode::BAD_REQUEST, "Invalid WebSocket key".into()))
}

fn ws_config() -> WebSocketConfig {
    // Write every mux frame immediately instead of coalescing up to tungstenite's 128 KiB default.
    let mut config = WebSocketConfig::default();
    config.write_buffer_size = 0;
    config.max_message_size = Some(WS_MAX_INCOMING_BYTES);
    config.max_frame_size = Some(WS_MAX_INCOMING_BYTES);
    config
}

pub(crate) async fn stream_mux_ws_open(
    Query(query): Query<WsOpenQuery>,
    mut request: Request,
) -> Result<Response, Failure> {
    if !frames::valid_mux_id(&query.session) {
        return Err((StatusCode::BAD_REQUEST, "Invalid mux session id".into()));
    }
    if query.ticket.is_empty() {
        return Err((
            StatusCode::UNAUTHORIZED,
            "Invalid or missing mux WebSocket ticket".into(),
        ));
    }
    let session_for_ticket = query.session.clone();
    let ticket = query.ticket;
    let consumed = tokio::task::spawn_blocking(move || {
        locks::lock(&WS_TICKETS, "ws_tickets").consume_bound(
            &ticket,
            &session_for_ticket,
            Instant::now(),
        )
    })
    .await
    .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
    .ok_or_else(|| {
        (
            StatusCode::UNAUTHORIZED,
            "Invalid or missing mux WebSocket ticket".into(),
        )
    })?;
    let accept = validate_upgrade_headers(request.headers())?;
    let fence = request.extensions().get::<RemoteFence>().cloned();
    let generation_closed = request.extensions().get::<GenerationClosed>().cloned();
    if generation_closed
        .as_ref()
        .is_some_and(GenerationClosed::is_closed)
    {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "REST listener generation closed".into(),
        ));
    }
    let (phone_id, phone_revoked) = match consumed.phone_revoked {
        Some((id, rx)) => (Some(id), Some(rx)),
        None => (None, None),
    };
    let on_upgrade = hyper::upgrade::on(&mut request);
    let (guard, receiver) = open_session(query.session, consumed.owner, phone_id).await?;
    tokio::spawn(async move {
        let _guard = guard;
        let Ok(upgraded) = on_upgrade.await else {
            return;
        };
        let socket = WebSocketStream::from_raw_socket(
            TokioIo::new(upgraded),
            Role::Server,
            Some(ws_config()),
        )
        .await;
        pump_ws(socket, receiver, fence, generation_closed, phone_revoked).await;
    });
    Response::builder()
        .status(StatusCode::SWITCHING_PROTOCOLS)
        .header(header::CONNECTION, HeaderValue::from_static("upgrade"))
        .header(header::UPGRADE, HeaderValue::from_static("websocket"))
        .header(header::SEC_WEBSOCKET_ACCEPT, accept)
        .body(Body::empty())
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))
}

async fn pump_ws<S>(
    socket: WebSocketStream<S>,
    mut receiver: Receiver,
    fence: Option<RemoteFence>,
    generation_closed: Option<GenerationClosed>,
    mut phone_revoked: Option<tokio::sync::watch::Receiver<bool>>,
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let (mut sink, mut stream) = socket.split();
    let fenced = async {
        match fence.as_ref() {
            Some(fence) => fence.closed().await,
            None => std::future::pending::<()>().await,
        }
    };
    let generation = async {
        match generation_closed {
            Some(closed) => closed.closed().await,
            None => std::future::pending::<()>().await,
        }
    };
    let revoked = async {
        match phone_revoked.as_mut() {
            Some(rx) => {
                if *rx.borrow() {
                    return;
                }
                loop {
                    if rx.changed().await.is_err() || *rx.borrow() {
                        return;
                    }
                }
            }
            None => std::future::pending::<()>().await,
        }
    };
    tokio::pin!(fenced, generation, revoked);
    loop {
        tokio::select! {
            biased;
            _ = &mut generation => {
                let _ = sink.send(Message::Close(None)).await;
                break;
            }
            _ = &mut fenced => {
                let _ = sink.send(Message::Close(None)).await;
                break;
            }
            _ = &mut revoked => {
                let _ = sink.send(Message::Close(None)).await;
                break;
            }
            incoming = stream.next() => {
                match incoming {
                    Some(Ok(Message::Ping(payload))) => {
                        if sink.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    Some(Ok(_)) => {}
                }
            }
            frame = receiver.recv() => {
                let Some(bytes) = frame else {
                    let _ = sink.send(Message::Close(None)).await;
                    break;
                };
                trace_app_frame(&bytes);
                let payload = frames::unwrap_sse_json(bytes.clone()).unwrap_or(bytes);
                let Ok(text) = Utf8Bytes::try_from(payload) else {
                    let _ = sink.send(Message::Close(None)).await;
                    break;
                };
                if sink.send(Message::Text(text)).await.is_err() {
                    break;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests;

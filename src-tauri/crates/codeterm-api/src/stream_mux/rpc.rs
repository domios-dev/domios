use super::{
    dispatch::{self, Context, Dispatcher},
    frames::{self, ChannelEnd},
    scheduler::{Kind, Push, Traffic},
    spool, Failure, MuxChannelOpen, Reservation,
};
use axum::{
    body::Body,
    extract::{Path, Request},
    http::{HeaderMap, Method, StatusCode},
    response::Response,
    Extension, Json,
};
use futures_util::StreamExt;
use std::sync::atomic::Ordering;

pub(crate) mod model;

type Ack = (StatusCode, Json<serde_json::Value>);
fn ack() -> Ack {
    (
        StatusCode::ACCEPTED,
        Json(serde_json::json!({"accepted":true})),
    )
}

pub(crate) async fn stream_mux_open_channel(
    Extension(dispatcher): Extension<Dispatcher>,
    Path(session): Path<String>,
    request: Request,
) -> Result<Ack, Failure> {
    let phone_id =
        super::caller_phone_id(request.extensions().get::<crate::auth::CallerIdentity>());
    let context = Context::from_request(&request);
    let (parts, body) = request.into_parts();
    let bytes = axum::body::to_bytes(body, 16 * 1024)
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))?;
    let channel: MuxChannelOpen =
        serde_json::from_slice(&bytes).map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))?;
    let uri =
        frames::classify_channel_path(&channel.path).map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    model::validate_path(&channel.path).map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    let reservation = super::reserve(
        &session,
        &channel.channel,
        &parts.headers,
        phone_id,
        if super::paths::replayable_output(&uri) {
            Traffic::Output
        } else {
            Traffic::Bulk
        },
        true,
    )
    .await?;
    spawn(
        dispatcher,
        reservation,
        dispatch::request(Method::GET, uri, parts.headers, context, Body::empty()),
    )
    .await?;
    Ok(ack())
}

fn metadata(headers: &HeaderMap, name: &str) -> Result<String, Failure> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned)
        .ok_or_else(|| (StatusCode::BAD_REQUEST, format!("Missing {name}")))
}

pub(crate) async fn stream_mux_request(
    Extension(dispatcher): Extension<Dispatcher>,
    Path((session, id)): Path<(String, String)>,
    request: Request,
) -> Result<Ack, Failure> {
    let phone_id =
        super::caller_phone_id(request.extensions().get::<crate::auth::CallerIdentity>());
    let context = Context::from_request(&request);
    let (parts, body) = request.into_parts();
    let path = metadata(&parts.headers, "x-domios-mux-path")?;
    let uri = model::validate_path(&path).map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    let method: Method = metadata(&parts.headers, "x-domios-mux-method")?
        .parse()
        .map_err(|_| (StatusCode::BAD_REQUEST, "Invalid mux method".into()))?;
    if !matches!(
        method.as_str(),
        "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS"
    ) {
        return Err((StatusCode::BAD_REQUEST, "Unsupported mux method".into()));
    }
    let traffic = match metadata(&parts.headers, "x-domios-mux-class")?.as_str() {
        "interactive" => Traffic::Interactive,
        "bulk" => Traffic::Bulk,
        _ => return Err((StatusCode::BAD_REQUEST, "Invalid mux class".into())),
    };
    let reservation =
        super::reserve(&session, &id, &parts.headers, phone_id, traffic, false).await?;
    let limit = if method == Method::POST && uri.path() == "/api/attachments/upload" {
        spool::UPLOAD_LIMIT
    } else {
        spool::ENVELOPE_LIMIT
    };
    if parts
        .headers
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<usize>().ok())
        .is_some_and(|bytes| bytes > limit)
    {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            "Envelope exceeds its body limit".into(),
        ));
    }
    let stored = spool::receive(body, limit).await?;
    let relay = if uri.path() == "/api/mesh/relay-to" {
        stored.relay_policy().await
    } else {
        None
    };
    let requested_cancel = parts
        .headers
        .get("x-domios-mux-cancellable")
        .is_some_and(|v| v == "1");
    let cancellable = requested_cancel && model::cancellable(&method, uri.path(), relay.as_ref());
    reservation
        .entry
        .cancellable
        .store(cancellable, Ordering::Release);
    if reservation.entry.detached.load(Ordering::Acquire) && cancellable {
        return Ok(ack());
    }
    spawn(
        dispatcher,
        reservation,
        dispatch::request(method, uri, parts.headers, context, stored.into_body()),
    )
    .await?;
    Ok(ack())
}

async fn spawn(
    dispatcher: Dispatcher,
    mut reservation: Reservation,
    request: Request,
) -> Result<(), Failure> {
    let entry = reservation.entry.clone();
    let backpressure = entry.stream && entry.traffic == Traffic::Output;
    let task = tokio::spawn(async move {
        let response = dispatcher.call(request).await;
        reservation.keep_queue = pump(&reservation, response, backpressure).await
            || reservation.entry.terminal_queued.load(Ordering::Acquire);
        drop(reservation);
    });
    let handle = task.abort_handle();
    tokio::task::spawn_blocking(move || {
        *super::locks::lock(&entry.task, "entry.task") = Some(handle.clone());
        if entry.detached.load(Ordering::Acquire) && entry.cancellable.load(Ordering::Acquire) {
            handle.abort();
        }
    })
    .await
    .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    Ok(())
}

async fn send(
    reservation: &Reservation,
    bytes: axum::body::Bytes,
    kind: Kind,
    credit: u64,
    backpressure: bool,
) -> bool {
    if reservation.entry.detached.load(Ordering::Acquire) {
        return false;
    }
    let result = if backpressure {
        reservation
            .scheduler
            .send_output(&reservation.id, bytes, kind, credit)
            .await
    } else {
        reservation
            .scheduler
            .send(&reservation.id, bytes, kind, credit)
            .await
    };
    match result {
        Ok(()) => {
            if reservation.entry.stream {
                tokio::task::yield_now().await;
            }
            true
        }
        Err(Push::Overflow | Push::Oversized) => {
            reservation
                .entry
                .terminal_queued
                .store(true, Ordering::Release);
            reservation
                .scheduler
                .overflow(
                    &reservation.id,
                    frames::encode_end(
                        &reservation.id,
                        &ChannelEnd::Capacity {
                            bytes: super::scheduler::model::BYTE_BUDGET,
                        },
                    ),
                )
                .await;
            false
        }
        Err(_) => false,
    }
}

struct Chunks {
    text: bool,
    cap: usize,
    credited: bool,
    backpressure: bool,
}

impl Chunks {
    /// Frames `input` in `cap`-sized parts; text frames end on a character boundary and
    /// keep an incomplete trailing character in `tail` for the next part.
    async fn send(&self, reservation: &Reservation, tail: &mut Vec<u8>, input: &[u8]) -> bool {
        let cost = |len: usize| if self.credited { len as u64 } else { 0 };
        for part in input.chunks(self.cap) {
            tail.extend_from_slice(part);
            let size = if self.text {
                match std::str::from_utf8(tail.as_slice()) {
                    Err(error) if error.error_len().is_none() => error.valid_up_to(),
                    _ => tail.len(),
                }
            } else {
                tail.len()
            };
            if size == 0 {
                continue;
            }
            let frame = frames::encode_chunk(&reservation.id, &tail[..size], self.text, cost(size));
            if !send(
                reservation,
                frame,
                Kind::Data,
                cost(size),
                self.backpressure,
            )
            .await
            {
                return false;
            }
            tail.drain(..size);
        }
        true
    }
}

async fn pump(reservation: &Reservation, response: Response, backpressure: bool) -> bool {
    if !send(
        reservation,
        frames::encode_response_head(&reservation.id, &response),
        Kind::Head,
        0,
        backpressure,
    )
    .await
    {
        return false;
    }
    let text = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| {
            v.starts_with("text/")
                || v.contains("json")
                || v.contains("javascript")
                || v.contains("xml")
        });
    let cap = if text { 8 * 1024 } else { spool::IO_CHUNK };
    let mut whole_json = frames::fits_one_json_frame(&response, cap);
    let mut upstream = response.into_body().into_data_stream();
    let mut tail = Vec::new();
    let credited = reservation.entry.traffic == Traffic::Bulk && !reservation.entry.stream;
    let cost = |len: usize| if credited { len as u64 } else { 0 };
    let chunks = Chunks {
        text,
        cap,
        credited,
        backpressure,
    };
    while let Some(chunk) = upstream.next().await {
        let chunk = match chunk {
            Ok(chunk) => chunk,
            Err(error) => {
                let message: String = error.to_string().chars().take(1024).collect();
                return send(
                    reservation,
                    frames::encode_end(&reservation.id, &ChannelEnd::Error { message }),
                    Kind::End,
                    0,
                    backpressure,
                )
                .await;
            }
        };
        if whole_json {
            tail.extend_from_slice(&chunk);
            if tail.len() <= cap {
                continue;
            }
            // The body outgrew its declared length: frame what arrived as ordinary chunks.
            whole_json = false;
            let body = std::mem::take(&mut tail);
            if !chunks.send(reservation, &mut tail, &body).await {
                return false;
            }
        } else if !chunks.send(reservation, &mut tail, &chunk).await {
            return false;
        }
    }
    if whole_json {
        let body = std::mem::take(&mut tail);
        let sent = match frames::encode_json(&reservation.id, &body, cost(body.len())) {
            Some(frame) => {
                send(
                    reservation,
                    frame,
                    Kind::Data,
                    cost(body.len()),
                    backpressure,
                )
                .await
            }
            None => chunks.send(reservation, &mut tail, &body).await,
        };
        if !sent {
            return false;
        }
    }
    if !tail.is_empty()
        && !send(
            reservation,
            frames::encode_chunk(&reservation.id, &tail, false, cost(tail.len())),
            Kind::Data,
            cost(tail.len()),
            backpressure,
        )
        .await
    {
        return false;
    }
    send(
        reservation,
        frames::encode_end(&reservation.id, &ChannelEnd::Eof),
        Kind::End,
        0,
        backpressure,
    )
    .await
}

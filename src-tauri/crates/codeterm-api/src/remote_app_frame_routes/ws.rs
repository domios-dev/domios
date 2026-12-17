//! WebSocket reverse proxy for managed Workspace App backends over `/app-frames/<ticket>/...`.

use std::time::{Duration, Instant};

use axum::{
    body::Body,
    extract::Request,
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::Response,
};
use codeterm_service_core::{
    service::workspace_apps::{
        app_server::{self, BackendProxyTarget},
        remote_frames::{ActiveRemoteFrame, RemoteFrameTarget},
        types::WorkspaceAppSource,
    },
    startup::rest_api::GenerationClosed,
};
use futures_util::{SinkExt, StreamExt};
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;
use tokio_tungstenite::{
    tungstenite::{
        client::IntoClientRequest,
        handshake::derive_accept_key,
        protocol::{Role, WebSocketConfig},
        Message,
    },
    WebSocketStream,
};

use super::{finalize_error, is_null_origin, origin_header};
use crate::{auth::remote::RemoteFence, routes::AppState};

const WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const WS_MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;

fn header_contains_token(headers: &HeaderMap, name: header::HeaderName, expected: &str) -> bool {
    headers
        .get_all(name)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|token| token.trim().eq_ignore_ascii_case(expected))
}

pub(super) fn is_ws_upgrade_request(method: &Method, headers: &HeaderMap) -> bool {
    *method == Method::GET
        && header_contains_token(headers, header::CONNECTION, "upgrade")
        && header_contains_token(headers, header::UPGRADE, "websocket")
}

fn validate_upgrade_key(headers: &HeaderMap) -> Result<HeaderValue, &'static str> {
    if headers
        .get(header::SEC_WEBSOCKET_VERSION)
        .and_then(|value| value.to_str().ok())
        .is_none_or(|version| version.trim() != "13")
    {
        return Err("Unsupported WebSocket version");
    }
    let key = headers
        .get(header::SEC_WEBSOCKET_KEY)
        .filter(|value| !value.is_empty())
        .ok_or("WebSocket key required")?;
    HeaderValue::from_str(&derive_accept_key(key.as_bytes())).map_err(|_| "Invalid WebSocket key")
}

fn ws_config() -> WebSocketConfig {
    let mut config = WebSocketConfig::default();
    config.write_buffer_size = 0;
    config.max_message_size = Some(WS_MAX_FRAME_BYTES);
    config.max_frame_size = Some(WS_MAX_FRAME_BYTES);
    config
}

fn resolve_ws_backend_port(
    state: &AppState,
    app_id: &str,
    rel_path: Option<&str>,
) -> Result<u16, (StatusCode, &'static str)> {
    let Some((source, backend_target, _)) =
        state.svc.workspace_apps().resolve_content_target(app_id)
    else {
        return Err((StatusCode::NOT_FOUND, "Workspace app not found"));
    };
    match source {
        WorkspaceAppSource::Backend => match backend_target {
            Some(BackendProxyTarget::Running { port, .. }) => Ok(port),
            _ => Err((
                StatusCode::BAD_GATEWAY,
                "Managed app backend is not running",
            )),
        },
        WorkspaceAppSource::Dir { .. } | WorkspaceAppSource::Core { .. } => {
            let rel = rel_path.unwrap_or("").trim_start_matches('/');
            match backend_target {
                Some(BackendProxyTarget::Running { port, mount })
                    if !rel.is_empty() && app_server::matches_backend_mount(rel, &mount) =>
                {
                    Ok(port)
                }
                Some(BackendProxyTarget::Unavailable { mount, .. })
                    if !rel.is_empty() && app_server::matches_backend_mount(rel, &mount) =>
                {
                    Err((
                        StatusCode::BAD_GATEWAY,
                        "Managed app backend is not running",
                    ))
                }
                _ => Err((
                    StatusCode::BAD_REQUEST,
                    "WebSocket endpoint is outside managed backend mount",
                )),
            }
        }
        _ => Err((
            StatusCode::BAD_REQUEST,
            "Workspace app does not expose a managed backend WebSocket",
        )),
    }
}

pub(super) async fn handle_ws_upgrade(
    state: AppState,
    ticket: String,
    active: ActiveRemoteFrame,
    rel_path: Option<String>,
    mut request: Request,
) -> Response {
    let allow_null = is_null_origin(request.headers());
    if origin_header(request.headers()).is_some_and(|origin| origin != "null") {
        return finalize_error(StatusCode::FORBIDDEN, "Origin not allowed", false);
    }

    let accept = match validate_upgrade_key(request.headers()) {
        Ok(value) => value,
        Err(message) => return finalize_error(StatusCode::BAD_REQUEST, message, allow_null),
    };

    let app_id = match &active.target {
        RemoteFrameTarget::Local { app_id } => app_id.clone(),
        RemoteFrameTarget::Peer { .. } => {
            return finalize_error(
                StatusCode::NOT_IMPLEMENTED,
                "WebSocket proxying over Mesh relay is not supported",
                allow_null,
            );
        }
    };

    let port = match resolve_ws_backend_port(&state, &app_id, rel_path.as_deref()) {
        Ok(port) => port,
        Err((status, message)) => return finalize_error(status, message, allow_null),
    };

    let fence = request.extensions().get::<RemoteFence>().cloned();
    let generation_closed = request.extensions().get::<GenerationClosed>().cloned();
    if generation_closed
        .as_ref()
        .is_some_and(GenerationClosed::is_closed)
    {
        return finalize_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "REST listener generation closed",
            allow_null,
        );
    }

    let mut upstream_url = format!("ws://127.0.0.1:{port}/");
    if let Some(rel) = rel_path.as_deref().filter(|path| !path.is_empty()) {
        upstream_url.push_str(&app_server::encode_rel_path(rel));
    }
    if let Some(query) = request.uri().query().filter(|q| !q.is_empty()) {
        upstream_url.push('?');
        upstream_url.push_str(query);
    }

    let Ok(mut ws_req) = upstream_url.into_client_request() else {
        return finalize_error(
            StatusCode::BAD_GATEWAY,
            "Invalid managed backend WebSocket URL",
            allow_null,
        );
    };
    if let Some(protocol) = request
        .headers()
        .get(header::SEC_WEBSOCKET_PROTOCOL)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty() && !value.contains(['\r', '\n']))
    {
        if let Ok(val) = tokio_tungstenite::tungstenite::http::HeaderValue::from_str(protocol) {
            ws_req.headers_mut().insert(
                tokio_tungstenite::tungstenite::http::header::SEC_WEBSOCKET_PROTOCOL,
                val,
            );
        }
    }

    let tcp =
        match tokio::time::timeout(WS_CONNECT_TIMEOUT, TcpStream::connect(("127.0.0.1", port)))
            .await
        {
            Ok(Ok(stream)) => stream,
            _ => {
                return finalize_error(
                    StatusCode::BAD_GATEWAY,
                    "Failed to reach managed app backend WebSocket",
                    allow_null,
                );
            }
        };

    let (upstream_ws, upstream_resp) = match tokio::time::timeout(
        WS_CONNECT_TIMEOUT,
        tokio_tungstenite::client_async_with_config(ws_req, tcp, Some(ws_config())),
    )
    .await
    {
        Ok(Ok(pair)) => pair,
        _ => {
            return finalize_error(
                StatusCode::BAD_GATEWAY,
                "Managed app backend refused WebSocket upgrade",
                allow_null,
            );
        }
    };

    let negotiated_protocol = upstream_resp
        .headers()
        .get(tokio_tungstenite::tungstenite::http::header::SEC_WEBSOCKET_PROTOCOL)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| HeaderValue::from_str(value).ok());

    let on_upgrade = hyper::upgrade::on(&mut request);
    let initial_epoch = state.mesh.lock().remote_access_epoch();
    let initial_expiry = active.expires_at;
    let revoked = active.revoked;

    tokio::spawn(async move {
        let Ok(upgraded) = on_upgrade.await else {
            return;
        };
        let client_ws = WebSocketStream::from_raw_socket(
            TokioIo::new(upgraded),
            Role::Server,
            Some(ws_config()),
        )
        .await;
        pump_bridge(
            state,
            ticket,
            initial_expiry,
            revoked,
            initial_epoch,
            fence,
            generation_closed,
            client_ws,
            upstream_ws,
        )
        .await;
    });

    let mut builder = Response::builder()
        .status(StatusCode::SWITCHING_PROTOCOLS)
        .header(header::CONNECTION, HeaderValue::from_static("upgrade"))
        .header(header::UPGRADE, HeaderValue::from_static("websocket"))
        .header(header::SEC_WEBSOCKET_ACCEPT, accept);
    if let Some(protocol) = negotiated_protocol {
        builder = builder.header(header::SEC_WEBSOCKET_PROTOCOL, protocol);
    }
    builder.body(Body::empty()).unwrap_or_else(|_| {
        finalize_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Upgrade failed",
            allow_null,
        )
    })
}

async fn wait_for_epoch_change(
    mesh: codeterm_service_core::MeshStateHandle,
    initial_epoch: Option<u64>,
) {
    loop {
        let mut changed = {
            let guard = mesh.lock();
            if guard.remote_access_epoch() != initial_epoch {
                return;
            }
            guard.gate_watch()
        };
        if changed.changed().await.is_err() {
            return;
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn pump_bridge<C, U>(
    state: AppState,
    ticket: String,
    mut expires_at: Instant,
    mut revoked: tokio::sync::watch::Receiver<bool>,
    initial_epoch: Option<u64>,
    fence: Option<RemoteFence>,
    generation_closed: Option<GenerationClosed>,
    client_ws: WebSocketStream<C>,
    upstream_ws: WebSocketStream<U>,
) where
    C: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    U: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let (mut client_sink, mut client_stream) = client_ws.split();
    let (mut upstream_sink, mut upstream_stream) = upstream_ws.split();

    let fenced = async {
        match fence.as_ref() {
            Some(fence) => fence.closed().await,
            None => std::future::pending::<()>().await,
        }
    };
    let epoch_changed = wait_for_epoch_change(state.mesh.clone(), initial_epoch);
    let generation = async {
        match generation_closed {
            Some(closed) => closed.closed().await,
            None => std::future::pending::<()>().await,
        }
    };
    let expiry_sleep = tokio::time::sleep_until(tokio::time::Instant::from_std(expires_at));
    tokio::pin!(fenced, epoch_changed, generation, expiry_sleep);

    loop {
        if *revoked.borrow() {
            break;
        }
        tokio::select! {
            biased;
            _ = &mut generation => break,
            _ = &mut fenced => break,
            _ = &mut epoch_changed => break,
            changed = revoked.changed() => {
                if changed.is_err() || *revoked.borrow() {
                    break;
                }
            }
            _ = &mut expiry_sleep => {
                let current_epoch = state.mesh.lock().remote_access_epoch();
                let Some(renewed) = state
                    .svc
                    .workspace_apps()
                    .remote_frames()
                    .validate_active(&ticket, current_epoch)
                else {
                    break;
                };
                if renewed.expires_at <= expires_at {
                    break;
                }
                expires_at = renewed.expires_at;
                expiry_sleep
                    .as_mut()
                    .reset(tokio::time::Instant::from_std(expires_at));
            }
            from_client = client_stream.next() => {
                match from_client {
                    Some(Ok(Message::Close(frame))) => {
                        let _ = upstream_sink.send(Message::Close(frame)).await;
                        break;
                    }
                    Some(Ok(Message::Frame(_))) => {}
                    Some(Ok(msg)) => {
                        if upstream_sink.send(msg).await.is_err() {
                            break;
                        }
                    }
                    Some(Err(_)) | None => break,
                }
            }
            from_upstream = upstream_stream.next() => {
                match from_upstream {
                    Some(Ok(Message::Close(frame))) => {
                        let _ = client_sink.send(Message::Close(frame)).await;
                        break;
                    }
                    Some(Ok(Message::Frame(_))) => {}
                    Some(Ok(msg)) => {
                        if client_sink.send(msg).await.is_err() {
                            break;
                        }
                    }
                    Some(Err(_)) | None => break,
                }
            }
        }
    }
    let _ = client_sink.send(Message::Close(None)).await;
    let _ = upstream_sink.send(Message::Close(None)).await;
}

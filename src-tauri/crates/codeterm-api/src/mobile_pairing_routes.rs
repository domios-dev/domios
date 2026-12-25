use axum::{
    extract::{ConnectInfo, DefaultBodyLimit, Path, State as AxumState},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Extension, Json, Router,
};
use codeterm_service_core::service::phone_pairing::{
    ExchangeError, PAIRED_PHONES_CHANGED_EVENT, PHONE_PAIRED_EVENT,
};
use serde::Deserialize;
use std::net::{IpAddr, SocketAddr};

use crate::auth::{AuthenticatedOrigin, CallerIdentity};
use crate::routes::AppState;

pub(crate) const EXCHANGE_PATH: &str = "/api/mobile/pair/exchange";
const EXCHANGE_MAX_BODY_BYTES: usize = 4 * 1024;

pub(crate) struct PhoneEventSession {
    _guard: codeterm_service_core::service::phone_pairing::PhoneConnectionGuard,
    revoked_rx: tokio::sync::watch::Receiver<bool>,
}

impl PhoneEventSession {
    pub(crate) fn open(
        state: &AppState,
        caller: Option<&CallerIdentity>,
    ) -> Result<Option<Self>, (StatusCode, String)> {
        let Some(CallerIdentity::Phone { phone_id }) = caller else {
            return Ok(None);
        };
        let Some((_guard, revoked_rx)) = state
            .svc
            .phone_pairing
            .connect_phone(phone_id, Some(state.svc.ui.clone()))
        else {
            return Err((StatusCode::UNAUTHORIZED, "Phone access revoked".into()));
        };
        Ok(Some(Self { _guard, revoked_rx }))
    }

    pub(crate) fn open_from_service(
        svc: &codeterm_service_core::service::ServiceState,
        caller: Option<&CallerIdentity>,
    ) -> Result<Option<Self>, (StatusCode, String)> {
        let Some(CallerIdentity::Phone { phone_id }) = caller else {
            return Ok(None);
        };
        let Some((_guard, revoked_rx)) = svc
            .phone_pairing
            .connect_phone(phone_id, Some(svc.ui.clone()))
        else {
            return Err((StatusCode::UNAUTHORIZED, "Phone access revoked".into()));
        };
        Ok(Some(Self { _guard, revoked_rx }))
    }

    pub(crate) async fn wait_revoked(session: &mut Option<Self>) {
        let Some(active) = session.as_mut() else {
            std::future::pending::<()>().await;
            return;
        };
        if *active.revoked_rx.borrow() {
            return;
        }
        loop {
            if active.revoked_rx.changed().await.is_err() || *active.revoked_rx.borrow() {
                return;
            }
        }
    }

    pub(crate) async fn next_event<T: Clone>(
        session: &mut Option<Self>,
        rx: &mut tokio::sync::broadcast::Receiver<T>,
    ) -> Option<Result<T, tokio::sync::broadcast::error::RecvError>> {
        let Some(active) = session.as_mut() else {
            return Some(rx.recv().await);
        };
        if *active.revoked_rx.borrow() {
            return None;
        }
        loop {
            tokio::select! {
                biased;
                changed = active.revoked_rx.changed() => {
                    if changed.is_err() || *active.revoked_rx.borrow() {
                        return None;
                    }
                }
                item = rx.recv() => return Some(item),
            }
        }
    }
}

pub(crate) fn is_exchange_path(method: &Method, path: &str) -> bool {
    method == Method::POST && path == EXCHANGE_PATH
}

pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/api/mobile/pair/codes", post(create_code))
        .route("/api/mobile/pair/codes/{id}", delete(cancel_code))
        .route(
            EXCHANGE_PATH,
            post(exchange_code).layer(DefaultBodyLimit::max(EXCHANGE_MAX_BODY_BYTES)),
        )
        .route("/api/mobile/phones", get(list_phones))
        .route("/api/mobile/phones/{id}", delete(revoke_phone))
}

fn no_store_json(status: StatusCode, body: serde_json::Value) -> Response {
    (
        status,
        [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
        Json(body),
    )
        .into_response()
}

fn require_local_owner(
    caller: Option<&Extension<CallerIdentity>>,
    origin: Option<&Extension<AuthenticatedOrigin>>,
) -> Result<(), Response> {
    if matches!(caller, Some(Extension(CallerIdentity::Local)))
        && matches!(origin, Some(Extension(AuthenticatedOrigin::Owner)))
    {
        return Ok(());
    }
    Err(no_store_json(
        StatusCode::FORBIDDEN,
        serde_json::json!({
            "code": "owner_required",
            "error": "This operation requires the local owner",
        }),
    ))
}

fn format_http_url(ip: IpAddr, port: u16) -> String {
    match ip {
        IpAddr::V4(v4) => format!("http://{v4}:{port}"),
        IpAddr::V6(v6) => format!("http://[{v6}]:{port}"),
    }
}

fn collect_pairing_host_info(state: &AppState) -> (String, String, Option<String>, Vec<String>) {
    let (
        instance_id,
        machine_name,
        tailscale_ip,
        local_web_ui,
        ready_listeners,
        local_http_healthy,
    ) = {
        let mesh = state.mesh.lock();
        (
            mesh.ident.identity.instance_id.clone(),
            mesh.ident.instance_name.clone(),
            mesh.tailscale_ip.clone(),
            mesh.local_web_ui.clone(),
            mesh.ready_listeners.clone(),
            mesh.local_http_healthy,
        )
    };
    let port = state.api_port;
    let https_url =
        codeterm_service_core::mesh::web_ui_endpoints::preferred_https_url(local_web_ui.as_ref())
            .or_else(|| {
                (port > 0 && tailscale_ip.is_some())
                    .then(|| codeterm_service_core::mesh::tailscale_serve_https_url(port))
                    .flatten()
            })
            .map(|url| url.trim_end_matches('/').to_string());

    let http_url = local_web_ui
        .as_ref()
        .and_then(|announcement| {
            announcement
                .endpoints
                .iter()
                .find_map(|endpoint| match endpoint {
                    codeterm_service_core::mesh::types::WebUiEndpoint::TailscaleHttp {
                        ip,
                        port,
                    } => Some(format_http_url(*ip, *port)),
                    _ => None,
                })
        })
        .or_else(|| {
            local_http_healthy.then(|| {
                ready_listeners.iter().find_map(|addr| {
                    let ip = addr.ip().to_canonical();
                    codeterm_mesh::types::is_tailscale_ip(&ip.to_string())
                        .then(|| format_http_url(ip, addr.port()))
                })
            })?
        })
        .or_else(|| {
            if port == 0 {
                return None;
            }
            let ip_str = tailscale_ip.as_deref()?;
            if !codeterm_mesh::types::is_tailscale_ip(ip_str) {
                return None;
            }
            let ip: IpAddr = ip_str.parse().ok()?;
            Some(format_http_url(ip, port))
        });

    let mut addresses = Vec::new();
    if let Some(ref https) = https_url {
        addresses.push(https.clone());
    } else if let Some(http) = http_url {
        addresses.push(http);
    }

    (instance_id, machine_name, https_url, addresses)
}

async fn create_code(
    AxumState(state): AxumState<AppState>,
    caller: Option<Extension<CallerIdentity>>,
    origin: Option<Extension<AuthenticatedOrigin>>,
) -> Response {
    if let Err(response) = require_local_owner(caller.as_ref(), origin.as_ref()) {
        return response;
    }
    if !state.config.lock().mesh.enabled {
        return no_store_json(
            StatusCode::SERVICE_UNAVAILABLE,
            serde_json::json!({
                "code": "mesh_disabled",
                "error": "Mesh networking is disabled",
            }),
        );
    }
    let state_for_blocking = state.clone();
    let result = tokio::task::spawn_blocking(move || {
        let (_, machine_name, _, addresses) = collect_pairing_host_info(&state_for_blocking);
        let created = state_for_blocking.svc.phone_pairing.create_code();
        (created, machine_name, addresses)
    })
    .await;

    match result {
        Ok((created, machine_name, addresses)) => no_store_json(
            StatusCode::OK,
            serde_json::json!({
                "code_id": created.code_id,
                "code": created.code,
                "expires_in_secs": created.expires_in_secs,
                "machine_name": machine_name,
                "addresses": addresses,
            }),
        ),
        Err(_) => no_store_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            serde_json::json!({
                "code": "pair_create_failed",
                "error": "Failed to create pairing code",
            }),
        ),
    }
}

async fn cancel_code(
    AxumState(state): AxumState<AppState>,
    caller: Option<Extension<CallerIdentity>>,
    origin: Option<Extension<AuthenticatedOrigin>>,
    Path(code_id): Path<String>,
) -> Response {
    if let Err(response) = require_local_owner(caller.as_ref(), origin.as_ref()) {
        return response;
    }
    let cancelled = state.svc.phone_pairing.cancel_code(&code_id);
    no_store_json(
        StatusCode::OK,
        serde_json::json!({ "ok": true, "cancelled": cancelled }),
    )
}

async fn list_phones(
    AxumState(state): AxumState<AppState>,
    caller: Option<Extension<CallerIdentity>>,
    origin: Option<Extension<AuthenticatedOrigin>>,
) -> Response {
    if let Err(response) = require_local_owner(caller.as_ref(), origin.as_ref()) {
        return response;
    }
    let phones = state.svc.phone_pairing.list_phones();
    no_store_json(StatusCode::OK, serde_json::json!({ "phones": phones }))
}

async fn revoke_phone(
    AxumState(state): AxumState<AppState>,
    caller: Option<Extension<CallerIdentity>>,
    origin: Option<Extension<AuthenticatedOrigin>>,
    Path(phone_id): Path<String>,
) -> Response {
    if let Err(response) = require_local_owner(caller.as_ref(), origin.as_ref()) {
        return response;
    }
    let state_for_blocking = state.clone();
    let result = tokio::task::spawn_blocking(move || {
        state_for_blocking.svc.phone_pairing.revoke_phone(&phone_id)
    })
    .await;
    match result {
        Ok(Ok(true)) => {
            state
                .svc
                .ui
                .emit(PAIRED_PHONES_CHANGED_EVENT, serde_json::Value::Null);
            no_store_json(StatusCode::OK, serde_json::json!({ "ok": true }))
        }
        Ok(Ok(false)) => no_store_json(
            StatusCode::NOT_FOUND,
            serde_json::json!({ "code": "phone_not_found", "error": "Phone not found" }),
        ),
        Ok(Err(_)) => {
            state
                .svc
                .ui
                .emit(PAIRED_PHONES_CHANGED_EVENT, serde_json::Value::Null);
            no_store_json(
                StatusCode::INTERNAL_SERVER_ERROR,
                serde_json::json!({
                    "code": "phone_revoke_failed",
                    "error": "Failed to remove phone",
                }),
            )
        }
        Err(_) => no_store_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            serde_json::json!({
                "code": "phone_revoke_failed",
                "error": "Failed to remove phone",
            }),
        ),
    }
}

#[derive(Deserialize)]
struct ExchangeBody {
    code: String,
    #[serde(default)]
    device_name: Option<String>,
}

fn origin_allowed(headers: &HeaderMap) -> bool {
    let Some(raw) = headers.get(header::ORIGIN) else {
        return true;
    };
    let Ok(origin) = raw.to_str() else {
        return false;
    };
    let Ok(parsed) = url::Url::parse(origin) else {
        return false;
    };
    if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    host == "domios.dev" || host.ends_with(".ts.net")
}

fn is_https_forwarded(headers: &HeaderMap) -> bool {
    if headers
        .get("x-forwarded-proto")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|proto| {
            proto
                .split(',')
                .next()
                .is_some_and(|first| first.trim().eq_ignore_ascii_case("https"))
        })
    {
        return true;
    }
    headers
        .get("forwarded")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            value
                .to_ascii_lowercase()
                .split([';', ','])
                .any(|part| part.trim() == "proto=https")
        })
}

fn forwarded_client_ip(headers: &HeaderMap) -> Option<IpAddr> {
    headers
        .get("x-forwarded-for")
        .and_then(|value| value.to_str().ok())
        .and_then(|raw| raw.split(',').next())
        .and_then(|first| first.trim().parse::<IpAddr>().ok())
        .map(|ip| ip.to_canonical())
}

fn verify_exchange_transport(
    headers: &HeaderMap,
    peer_addr: Option<SocketAddr>,
    on_tailnet_listener: bool,
) -> Result<IpAddr, ()> {
    if !origin_allowed(headers) {
        return Err(());
    }
    let peer_ip = peer_addr.map(|addr| addr.ip().to_canonical());
    if on_tailnet_listener {
        let ip = peer_ip.ok_or(())?;
        return codeterm_mesh::types::is_tailscale_ip(&ip.to_string())
            .then_some(ip)
            .ok_or(());
    }
    let ip = peer_ip.ok_or(())?;
    if codeterm_mesh::types::is_tailscale_ip(&ip.to_string()) {
        return Ok(ip);
    }
    if ip.is_loopback() && is_https_forwarded(headers) {
        return Ok(forwarded_client_ip(headers).unwrap_or(ip));
    }
    Err(())
}

async fn exchange_code(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    connect_info: Option<Extension<ConnectInfo<SocketAddr>>>,
    tailnet: Option<
        Extension<codeterm_neighbors_service::service::account_mesh::tailnet::TailnetListener>,
    >,
    Json(body): Json<ExchangeBody>,
) -> Response {
    if !state.config.lock().mesh.enabled {
        return no_store_json(
            StatusCode::SERVICE_UNAVAILABLE,
            serde_json::json!({
                "code": "mesh_disabled",
                "error": "Mesh networking is disabled",
            }),
        );
    }
    let Ok(client_ip) = verify_exchange_transport(
        &headers,
        connect_info.map(|Extension(ConnectInfo(addr))| addr),
        tailnet.is_some(),
    ) else {
        return no_store_json(
            StatusCode::FORBIDDEN,
            serde_json::json!({
                "code": "pair_origin_refused",
                "error": "Pairing requires HTTPS or a Tailscale address",
            }),
        );
    };

    let state_for_blocking = state.clone();
    let result = tokio::task::spawn_blocking(move || {
        let exchanged = state_for_blocking.svc.phone_pairing.exchange_code(
            client_ip,
            &body.code,
            body.device_name.as_deref(),
        )?;
        let (instance_id, server_name, base_url, _) =
            collect_pairing_host_info(&state_for_blocking);
        Ok::<_, ExchangeError>((exchanged, instance_id, server_name, base_url))
    })
    .await;

    match result {
        Ok(Ok((exchanged, instance_id, server_name, base_url))) => {
            state.svc.ui.emit(
                PHONE_PAIRED_EVENT,
                serde_json::json!({
                    "code_id": exchanged.code_id,
                    "phone_id": exchanged.phone_id,
                    "device_name": exchanged.device_name,
                }),
            );
            state
                .svc
                .ui
                .emit(PAIRED_PHONES_CHANGED_EVENT, serde_json::Value::Null);
            let mut payload = serde_json::json!({
                "token": exchanged.token,
                "phone_id": exchanged.phone_id,
                "server_name": server_name,
                "instance_id": instance_id,
            });
            if let Some(url) = base_url {
                payload["base_url"] = serde_json::Value::String(url);
            }
            no_store_json(StatusCode::OK, payload)
        }
        Ok(Err(ExchangeError::RateLimited { retry_after_secs })) => {
            let mut response = no_store_json(
                StatusCode::TOO_MANY_REQUESTS,
                serde_json::json!({
                    "code": "pair_rate_limited",
                    "error": "Too many pairing attempts",
                }),
            );
            if let Ok(value) = HeaderValue::from_str(&retry_after_secs.to_string()) {
                response.headers_mut().insert(header::RETRY_AFTER, value);
            }
            response
        }
        Ok(Err(ExchangeError::Invalid)) => no_store_json(
            StatusCode::UNAUTHORIZED,
            serde_json::json!({
                "code": "pair_code_invalid",
                "error": "Invalid pairing code",
            }),
        ),
        Ok(Err(ExchangeError::Expired)) => no_store_json(
            StatusCode::GONE,
            serde_json::json!({
                "code": "pair_code_expired",
                "error": "Pairing code expired",
            }),
        ),
        Ok(Err(ExchangeError::Used)) => no_store_json(
            StatusCode::GONE,
            serde_json::json!({
                "code": "pair_code_used",
                "error": "Pairing code already used",
            }),
        ),
        Ok(Err(ExchangeError::CapacityReached)) => no_store_json(
            StatusCode::CONFLICT,
            serde_json::json!({
                "code": "pair_capacity_reached",
                "error": "Paired phone limit reached",
            }),
        ),
        Ok(Err(ExchangeError::PersistFailed(_))) | Err(_) => no_store_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            serde_json::json!({
                "code": "pair_persist_failed",
                "error": "Failed to save paired phone",
            }),
        ),
    }
}

#[cfg(test)]
mod tests;

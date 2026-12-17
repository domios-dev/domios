use axum::{
    body::{to_bytes, Body},
    extract::{Path as AxumPath, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri},
    response::Response,
};
use futures_util::StreamExt;
use url::Url;

use super::super::validation::{validate_local_url, validate_path_segment};
use super::backend_proxy::{
    encode_path_segment, encode_rel_path, map_proxy_method, validate_proxy_rel_path,
};
use super::origin::SiteKey;
use super::sites::refuse_foreign_site;
use super::{text_status, AppServerState, LOOPBACK_PROXY_CLIENT, MAX_PROXY_BODY_BYTES};
use crate::MeshStateHandle;

fn extract_forward_range(
    headers: &HeaderMap,
) -> Result<Option<String>, (StatusCode, &'static str)> {
    let ranges: Vec<_> = headers.get_all(header::RANGE).iter().collect();
    if ranges.len() > 1 {
        return Err((
            StatusCode::RANGE_NOT_SATISFIABLE,
            "Multiple Range headers are unsupported",
        ));
    }
    let Some(value) = ranges.first() else {
        return Ok(None);
    };
    let text = value
        .to_str()
        .map_err(|_| (StatusCode::BAD_REQUEST, "Invalid Range header"))?;
    if text.len() > 128 {
        return Err((
            StatusCode::RANGE_NOT_SATISFIABLE,
            "Range header exceeds limit",
        ));
    }
    Ok(Some(text.to_owned()))
}

fn copy_upstream_header(
    from: &reqwest::Response,
    name: reqwest::header::HeaderName,
) -> Option<HeaderValue> {
    from.headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .and_then(|text| HeaderValue::from_str(text).ok())
}

fn build_proxied_response(
    upstream: reqwest::Response,
    method: &Method,
    fence: Option<(MeshStateHandle, String)>,
) -> Response {
    let status =
        StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let content_type = copy_upstream_header(&upstream, reqwest::header::CONTENT_TYPE);
    let content_length = copy_upstream_header(&upstream, reqwest::header::CONTENT_LENGTH);
    let content_range = copy_upstream_header(&upstream, reqwest::header::CONTENT_RANGE);
    let accept_ranges =
        copy_upstream_header(&upstream, reqwest::header::ACCEPT_RANGES).or_else(|| {
            (status == StatusCode::PARTIAL_CONTENT).then(|| HeaderValue::from_static("bytes"))
        });
    let location = status
        .is_redirection()
        .then(|| copy_upstream_header(&upstream, reqwest::header::LOCATION))
        .flatten();

    let body = if *method == Method::HEAD {
        Body::empty()
    } else if let Some((mesh, peer_id)) = fence {
        let blocked = Box::pin(crate::mesh::account_mesh::wait_until_blocked(mesh, peer_id));
        Body::from_stream(upstream.bytes_stream().take_until(blocked))
    } else {
        Body::from_stream(upstream.bytes_stream())
    };

    let mut out = Response::new(body);
    *out.status_mut() = status;
    let out_headers = out.headers_mut();
    if let Some(value) = content_type {
        out_headers.insert(header::CONTENT_TYPE, value);
    }
    if let Some(value) = content_length {
        out_headers.insert(header::CONTENT_LENGTH, value);
    }
    if let Some(value) = content_range {
        out_headers.insert(header::CONTENT_RANGE, value);
    }
    if let Some(value) = accept_ranges {
        out_headers.insert(header::ACCEPT_RANGES, value);
    }
    if let Some(value) = location {
        out_headers.insert(header::LOCATION, value);
    }
    out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    out_headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    out
}

pub async fn proxy_local_url_content(
    base_url: &str,
    rel_path: Option<&str>,
    query: Option<&str>,
    forbidden_ports: &[u16],
    method: Method,
    headers: HeaderMap,
) -> Response {
    let upstream_method = match method {
        Method::GET => reqwest::Method::GET,
        Method::HEAD => reqwest::Method::HEAD,
        _ => return text_status(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed"),
    };
    let Ok(validated) = validate_local_url(base_url, forbidden_ports) else {
        return text_status(StatusCode::BAD_REQUEST, "Invalid local app URL");
    };
    let Ok(mut target_url) = Url::parse(&validated) else {
        return text_status(StatusCode::BAD_REQUEST, "Invalid local app URL");
    };
    if let Some(rel) = rel_path.filter(|path| !path.is_empty()) {
        if let Err(msg) = validate_proxy_rel_path(rel) {
            return text_status(StatusCode::FORBIDDEN, msg);
        }
        let encoded = encode_rel_path(rel);
        target_url.set_path(&format!("/{encoded}"));
        target_url.set_query(query.filter(|q| !q.is_empty()));
    } else if let Some(q) = query.filter(|q| !q.is_empty()) {
        target_url.set_query(Some(q));
    }
    target_url.set_fragment(None);

    let range_header = match extract_forward_range(&headers) {
        Ok(range) => range,
        Err((status, msg)) => return text_status(status, msg),
    };

    let mut req = LOOPBACK_PROXY_CLIENT.request(upstream_method, target_url);
    if let Some(range) = range_header {
        req = req.header(reqwest::header::RANGE, range);
    }
    if let Some(accept) = headers
        .get(header::ACCEPT)
        .and_then(|value| value.to_str().ok())
    {
        req = req.header(reqwest::header::ACCEPT, accept);
    }

    match req.send().await {
        Ok(upstream) => build_proxied_response(upstream, &method, None),
        Err(_) => text_status(
            StatusCode::BAD_GATEWAY,
            "Failed to reach local workspace app server",
        ),
    }
}

pub(super) async fn serve_mesh_entry(
    State(state): State<AppServerState>,
    AxumPath((peer_id, app_id)): AxumPath<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    serve_mesh_content(state, peer_id, app_id, None, method, uri, headers, body).await
}

pub(super) async fn serve_mesh_asset(
    State(state): State<AppServerState>,
    AxumPath((peer_id, app_id, rel_path)): AxumPath<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    serve_mesh_content(
        state,
        peer_id,
        app_id,
        Some(rel_path),
        method,
        uri,
        headers,
        body,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn serve_mesh_content(
    state: AppServerState,
    peer_id: String,
    app_id: String,
    rel_path: Option<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let site = SiteKey::MeshApp {
        peer: peer_id.clone(),
        app: app_id.clone(),
    };
    if let Some(refused) = refuse_foreign_site(&state.gate, &method, &uri, &headers, &site) {
        return refused;
    }
    let Some(mesh_handle) = state.mesh.lock().clone() else {
        return text_status(
            StatusCode::SERVICE_UNAVAILABLE,
            "Mesh transport unavailable",
        );
    };
    proxy_mesh_app_content(
        mesh_handle,
        peer_id,
        app_id,
        rel_path,
        uri.query(),
        method,
        headers,
        body,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn proxy_mesh_app_content(
    mesh_handle: MeshStateHandle,
    peer_id: String,
    app_id: String,
    rel_path: Option<String>,
    query: Option<&str>,
    method: Method,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let Some(upstream_method) = map_proxy_method(&method) else {
        return text_status(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
    };
    if validate_path_segment(&peer_id, "peer_id").is_err()
        || validate_path_segment(&app_id, "app_id").is_err()
    {
        return text_status(StatusCode::BAD_REQUEST, "Invalid mesh app target");
    }
    if let Some(rel) = rel_path.as_deref().filter(|path| !path.is_empty()) {
        if let Err(msg) = validate_proxy_rel_path(rel) {
            return text_status(StatusCode::FORBIDDEN, msg);
        }
    }
    let range_header = match extract_forward_range(&headers) {
        Ok(range) => range,
        Err((status, msg)) => return text_status(status, msg),
    };
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let accept = headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let body_bytes = if method == Method::GET || method == Method::HEAD {
        None
    } else {
        match to_bytes(body, MAX_PROXY_BODY_BYTES).await {
            Ok(bytes) if !bytes.is_empty() => Some(bytes.to_vec()),
            Ok(_) => None,
            Err(_) => return text_status(StatusCode::PAYLOAD_TOO_LARGE, "Request body too large"),
        }
    };

    let peer_lookup = peer_id.clone();
    let mesh_for_client = mesh_handle.clone();
    let client_result = tokio::task::spawn_blocking(move || {
        let ((primary, alternatives), (instance_id, private_key)) = {
            let mesh = mesh_for_client.lock();
            let Some(paired) = mesh.paired_peers.get(&peer_lookup) else {
                return Err((StatusCode::NOT_FOUND, "Peer is not paired"));
            };
            if !mesh.peer_requests_allowed(&peer_lookup) {
                return Err((
                    StatusCode::SERVICE_UNAVAILABLE,
                    "Peer authentication backoff active",
                ));
            }
            if !crate::mesh::types::is_supported_relay_protocol(paired.relay_protocol_version) {
                return Err((
                    StatusCode::UPGRADE_REQUIRED,
                    "Peer relay protocol requires update",
                ));
            }
            let Some(endpoints) = mesh.peer_route_endpoints(&peer_lookup) else {
                return Err((StatusCode::BAD_GATEWAY, "Peer has no routable address"));
            };
            let Some(credentials) = mesh.signing_credentials() else {
                return Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Mesh signing credentials unavailable",
                ));
            };
            (endpoints, credentials)
        };
        let token = crate::mesh::crown::sign_request_with_origin(
            &private_key,
            &instance_id,
            crate::mesh::crown::AuthenticatedOrigin::Owner,
        )
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to sign mesh request",
            )
        })?;
        Ok(crate::mesh::transport::PeerClient::new_signed_route(
            primary,
            alternatives,
            &token,
        ))
    })
    .await;

    let client = match client_result {
        Ok(Ok(client)) => client,
        Ok(Err((status, msg))) => return text_status(status, msg),
        Err(_) => {
            return text_status(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Mesh client lookup failed",
            )
        }
    };

    let encoded_app = encode_path_segment(&app_id);
    let mut target_path = match rel_path.as_deref().filter(|path| !path.is_empty()) {
        Some(rel) => format!("/api/apps/{encoded_app}/content/{}", encode_rel_path(rel)),
        None => format!("/api/apps/{encoded_app}/content"),
    };
    if let Some(query) = query.filter(|q| !q.is_empty()) {
        target_path.push('?');
        target_path.push_str(query);
    }

    match client
        .open_relay_app_content_with_body(
            upstream_method,
            &target_path,
            range_header.as_deref(),
            content_type.as_deref(),
            accept.as_deref(),
            body_bytes,
        )
        .await
    {
        Ok(upstream) => build_proxied_response(upstream, &method, Some((mesh_handle, peer_id))),
        Err(_) => text_status(StatusCode::GATEWAY_TIMEOUT, "Mesh peer unreachable"),
    }
}

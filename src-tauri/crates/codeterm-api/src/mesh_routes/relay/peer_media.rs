use axum::{
    body::Body,
    extract::{Path as AxumPath, State as AxumState},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::Response,
};
use codeterm_service_core::service::local_preview::html_preview::is_passive_media_mime;

use crate::{
    routes::AppState,
    tab_media_routes::{valid_lease_token, valid_path_segment},
};

use super::{origin, peer_not_paired_error, peer_unroutable_error, validate_relay_path};

pub(crate) fn is_relay_media_path(method: &Method, path: &str) -> bool {
    if *method != Method::GET && *method != Method::HEAD {
        return false;
    }
    let parts: Vec<_> = path.split('/').collect();
    parts.len() == 7
        && parts[0].is_empty()
        && parts[1] == "api"
        && parts[2] == "mesh"
        && parts[3] == "relay-media"
        && valid_path_segment(parts[4])
        && valid_path_segment(parts[5])
        && valid_lease_token(parts[6])
}

fn copy_header(from: &reqwest::Response, name: reqwest::header::HeaderName) -> Option<HeaderValue> {
    from.headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .and_then(|text| HeaderValue::from_str(text).ok())
}

pub async fn mesh_relay_media(
    AxumState(state): AxumState<AppState>,
    AxumPath((peer, tab, lease)): AxumPath<(String, String, String)>,
    method: Method,
    headers: HeaderMap,
) -> Result<Response, (StatusCode, String)> {
    let upstream_method = match method {
        Method::GET => reqwest::Method::GET,
        Method::HEAD => reqwest::Method::HEAD,
        _ => return Err((StatusCode::METHOD_NOT_ALLOWED, "Method not allowed".into())),
    };
    if !valid_path_segment(&peer) || !valid_path_segment(&tab) || !valid_lease_token(&lease) {
        return Err((StatusCode::BAD_REQUEST, "Invalid relay media target".into()));
    }
    let ranges: Vec<_> = headers.get_all(header::RANGE).iter().collect();
    let range_header = if ranges.len() > 1 {
        return Err((
            StatusCode::RANGE_NOT_SATISFIABLE,
            "Multiple Range headers are unsupported".into(),
        ));
    } else if let Some(value) = ranges.first() {
        let text = value
            .to_str()
            .map_err(|_| (StatusCode::BAD_REQUEST, "Invalid Range header".into()))?;
        if text.len() > 128 {
            return Err((
                StatusCode::RANGE_NOT_SATISFIABLE,
                "Range header exceeds limit".into(),
            ));
        }
        Some(text.to_owned())
    } else {
        None
    };

    let target_path = format!("/api/tabs/{tab}/media/{lease}");
    validate_relay_path(&target_path).map_err(|e| (StatusCode::BAD_REQUEST, e))?;

    let peer_for_lookup = peer.clone();
    let client_state = state.clone();
    let client = tokio::task::spawn_blocking(move || {
        let ((primary, alternatives), (instance_id, private_key)) = {
            let mesh = client_state.mesh.lock();
            let paired = mesh
                .paired_peers
                .get(&peer_for_lookup)
                .ok_or_else(|| peer_not_paired_error(&peer_for_lookup))?;
            if !mesh.peer_requests_allowed(&peer_for_lookup) {
                return Err((
                    StatusCode::SERVICE_UNAVAILABLE,
                    "peer-reconnecting: authentication backoff active".into(),
                ));
            }
            if !codeterm_service_core::mesh::types::is_supported_relay_protocol(
                paired.relay_protocol_version,
            ) {
                return Err((
                    StatusCode::UPGRADE_REQUIRED,
                    origin::protocol_refusal(&paired.instance_name, paired.relay_protocol_version)
                        .1,
                ));
            }
            let endpoints = mesh
                .peer_route_endpoints(&peer_for_lookup)
                .ok_or_else(|| peer_unroutable_error(&paired.instance_name))?;
            let credentials = mesh.signing_credentials().ok_or_else(|| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Sign failed: No private key in identity".into(),
                )
            })?;
            (endpoints, credentials)
        };
        let header_token =
            codeterm_service_core::mesh::crown::sign_request(&private_key, &instance_id).map_err(
                |e| {
                    (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!("Sign failed: {e}"),
                    )
                },
            )?;
        Ok(
            codeterm_service_core::mesh::transport::PeerClient::new_signed_route(
                primary,
                alternatives,
                &header_token,
            ),
        )
    })
    .await
    .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))??;

    let resp = client
        .open_relay_media(upstream_method, &target_path, range_header.as_deref())
        .await
        .map_err(|e| {
            (
                StatusCode::GATEWAY_TIMEOUT,
                format!("peer-unreachable: {e}"),
            )
        })?;
    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let is_media_ok = matches!(status, StatusCode::OK | StatusCode::PARTIAL_CONTENT);
    if is_media_ok {
        let upstream_ct = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default();
        if !is_passive_media_mime(upstream_ct) {
            return Err((
                StatusCode::BAD_GATEWAY,
                "Upstream returned non-passive media type".into(),
            ));
        }
    }

    let content_type = is_media_ok
        .then(|| copy_header(&resp, reqwest::header::CONTENT_TYPE))
        .flatten();
    let content_length = is_media_ok
        .then(|| copy_header(&resp, reqwest::header::CONTENT_LENGTH))
        .flatten();
    let content_range = (is_media_ok || status == StatusCode::RANGE_NOT_SATISFIABLE)
        .then(|| copy_header(&resp, reqwest::header::CONTENT_RANGE))
        .flatten();
    let accept_ranges = is_media_ok.then(|| {
        copy_header(&resp, reqwest::header::ACCEPT_RANGES)
            .unwrap_or_else(|| HeaderValue::from_static("bytes"))
    });

    let body = if method == Method::HEAD || !is_media_ok {
        Body::empty()
    } else {
        super::super::account_link::fence_body(
            Body::from_stream(resp.bytes_stream()),
            state.mesh.clone(),
            peer,
        )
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
    out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    out_headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    out_headers.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("cross-origin"),
    );
    Ok(out)
}

#[cfg(test)]
mod tests;

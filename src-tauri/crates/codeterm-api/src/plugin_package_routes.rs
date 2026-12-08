use axum::{
    body::Body,
    extract::{DefaultBodyLimit, FromRequest, Multipart, Path, Query, Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response as AxumResponse},
    routing::{get, post},
    Extension, Json, Router,
};
use base64::Engine as _;
use codeterm_service_core::{
    mesh::types::AccessLevel,
    service::plugin_packages::{
        ops::{
            export_dompl, export_dompl_bytes, import_dompl, preview_dompl_import,
            read_archive_from_path,
        },
        PluginPackageError, PluginPackageExportRequest, PluginPackageImportRequest,
        DOMPL_MAX_ARCHIVE_BYTES, DOMPL_MAX_UPLOAD_BODY_BYTES,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    auth::{AuthenticatedOrigin, CallerIdentity},
    routes::AppState,
};

type Refusal = (StatusCode, Json<Value>);
type RouteResult = Result<Json<Value>, Refusal>;

pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/api/plugins/export", post(export_plugin))
        .route("/api/plugins/{id}/export", get(download_export))
        .route(
            "/api/plugins/import/preview",
            post(preview_import).layer(DefaultBodyLimit::max(DOMPL_MAX_UPLOAD_BODY_BYTES)),
        )
        .route(
            "/api/plugins/import",
            post(confirm_import).layer(DefaultBodyLimit::max(DOMPL_MAX_UPLOAD_BODY_BYTES)),
        )
        .route_layer(middleware::from_fn(local_or_owner_mesh_only))
}

fn is_mesh_owner(request: &Request) -> bool {
    matches!(
        (
            request.extensions().get::<CallerIdentity>(),
            request.extensions().get::<AuthenticatedOrigin>()
        ),
        (
            Some(CallerIdentity::Peer {
                access_level: AccessLevel::Full,
                ..
            }),
            Some(AuthenticatedOrigin::Owner)
        )
    ) && !request.headers().contains_key("x-codeterm-tab-id")
}

async fn local_or_owner_mesh_only(request: Request, next: Next) -> AxumResponse {
    let direct_local = matches!(
        (
            request.extensions().get::<CallerIdentity>(),
            request.extensions().get::<AuthenticatedOrigin>()
        ),
        (
            Some(CallerIdentity::Local),
            Some(AuthenticatedOrigin::Owner)
        ) | (
            Some(CallerIdentity::Tab(_)),
            Some(AuthenticatedOrigin::Agent)
        )
    );
    if !direct_local && !is_mesh_owner(&request) {
        let message = match request.extensions().get::<CallerIdentity>() {
            Some(CallerIdentity::Peer { access_level, .. })
                if *access_level != AccessLevel::Full =>
            {
                "Mesh peers below Full access cannot access plugin packages"
            }
            _ => "Plugin packages require a local caller or paired Full-access owner Mesh session",
        };
        return (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "local_only",
                "message": message
            })),
        )
            .into_response();
    }
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn caller_tab_id(caller: &CallerIdentity, headers: &HeaderMap) -> Result<Option<String>, Refusal> {
    match caller {
        CallerIdentity::Tab(tab) => Ok(Some(tab.tab_id.clone())),
        CallerIdentity::Local => Ok(headers
            .get("x-codeterm-tab-id")
            .and_then(|value| value.to_str().ok())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)),
        CallerIdentity::Peer {
            access_level: AccessLevel::Full,
            ..
        } if !headers.contains_key("x-codeterm-tab-id") => Ok(None),
        _ => Err((
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "local_only",
                "message": "Plugin packages require a local caller or paired Full-access owner Mesh session"
            })),
        )),
    }
}

fn map_error(error: PluginPackageError) -> Refusal {
    match error {
        PluginPackageError::ConsentRequired { reasons, message } => (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "consent_required",
                "reasons": reasons,
                "message": message,
            })),
        ),
        PluginPackageError::InvalidPackage(message) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "error": "invalid_package", "message": message })),
        ),
        PluginPackageError::PayloadTooLarge(message) => (
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(json!({ "error": "payload_too_large", "message": message })),
        ),
        PluginPackageError::Forbidden(message) => (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "forbidden", "message": message })),
        ),
        PluginPackageError::NotFound(message) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "not_found", "message": message })),
        ),
        PluginPackageError::BadRequest(message) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_request", "message": message })),
        ),
        PluginPackageError::Internal(message) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "internal_error", "message": message })),
        ),
    }
}

async fn run_blocking<T: Serialize + Send + 'static>(
    work: impl FnOnce() -> Result<T, PluginPackageError> + Send + 'static,
) -> RouteResult {
    let value = tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| map_error(PluginPackageError::Internal(e.to_string())))?
        .map_err(map_error)?;
    serde_json::to_value(value)
        .map(Json)
        .map_err(|e| map_error(PluginPackageError::Internal(e.to_string())))
}

#[derive(Deserialize, Default)]
struct ImportQuery {
    decision_id: Option<String>,
}

async fn download_export(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> AxumResponse {
    if let Err(refusal) = caller_tab_id(&caller, &headers) {
        return refusal.into_response();
    }
    let svc = state.svc.clone();
    let result = tokio::task::spawn_blocking(move || export_dompl_bytes(&svc, &id)).await;
    let exported = match result {
        Ok(Ok(value)) => value,
        Ok(Err(error)) => return map_error(error).into_response(),
        Err(error) => {
            return map_error(PluginPackageError::Internal(error.to_string())).into_response()
        }
    };

    let mut response = (StatusCode::OK, Body::from(exported.bytes)).into_response();
    let resp_headers = response.headers_mut();
    resp_headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    resp_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Ok(disposition) =
        HeaderValue::from_str(&format!("attachment; filename=\"{}\"", exported.filename))
    {
        resp_headers.insert(header::CONTENT_DISPOSITION, disposition);
    }
    if let Ok(value) = HeaderValue::from_str(&exported.content_hash) {
        resp_headers.insert("x-domios-content-hash", value);
    }
    if let Ok(value) = HeaderValue::from_str(&exported.file_hash) {
        resp_headers.insert("x-domios-file-hash", value);
    }
    response
}

async fn export_plugin(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Json(req): Json<PluginPackageExportRequest>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || export_dompl(&svc, tab_id.as_deref(), req)).await
}

async fn extract_import_payload(
    state: &AppState,
    tab_id: Option<&str>,
    query: ImportQuery,
    request: Request,
) -> Result<(Vec<u8>, PluginPackageImportRequest), Refusal> {
    let content_type = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    if content_type.starts_with("multipart/form-data") {
        let mut multipart = Multipart::from_request(request, &())
            .await
            .map_err(|error| {
                map_error(PluginPackageError::BadRequest(format!(
                    "Invalid multipart upload: {error}"
                )))
            })?;
        let mut archive_bytes: Option<Vec<u8>> = None;
        let mut req = PluginPackageImportRequest {
            decision_id: query.decision_id,
            ..Default::default()
        };

        while let Some(mut field) = multipart.next_field().await.map_err(|error| {
            map_error(PluginPackageError::BadRequest(format!(
                "Invalid multipart field: {error}"
            )))
        })? {
            let name = field.name().unwrap_or("").to_string();
            let is_file =
                matches!(name.as_str(), "file" | "archive") || field.file_name().is_some();
            if is_file && archive_bytes.is_none() {
                let mut buf = Vec::new();
                while let Some(chunk) = field.chunk().await.map_err(|error| {
                    map_error(PluginPackageError::BadRequest(format!(
                        "Failed reading uploaded .dompl: {error}"
                    )))
                })? {
                    if buf.len().saturating_add(chunk.len()) > DOMPL_MAX_ARCHIVE_BYTES {
                        return Err(map_error(PluginPackageError::PayloadTooLarge(format!(
                            "The .dompl package exceeds the {} MiB limit",
                            DOMPL_MAX_ARCHIVE_BYTES / (1024 * 1024)
                        ))));
                    }
                    buf.extend_from_slice(&chunk);
                }
                archive_bytes = Some(buf);
                continue;
            }
            let text = field.text().await.map_err(|error| {
                map_error(PluginPackageError::BadRequest(format!(
                    "Invalid form field '{name}': {error}"
                )))
            })?;
            let trimmed = text.trim();
            if name == "decision_id" && !trimmed.is_empty() {
                req.decision_id = Some(trimmed.to_string());
            }
        }
        let bytes = archive_bytes.ok_or_else(|| {
            map_error(PluginPackageError::BadRequest(
                "Multipart upload must include a .dompl file field".into(),
            ))
        })?;
        return Ok((bytes, req));
    }

    if content_type.starts_with("application/octet-stream")
        || content_type.starts_with("application/zip")
        || content_type.starts_with("application/vnd.domios.dompl+zip")
    {
        let body = axum::body::to_bytes(request.into_body(), DOMPL_MAX_ARCHIVE_BYTES + 1)
            .await
            .map_err(|error| {
                map_error(PluginPackageError::PayloadTooLarge(format!(
                    "Failed reading .dompl body: {error}"
                )))
            })?;
        if body.len() > DOMPL_MAX_ARCHIVE_BYTES {
            return Err(map_error(PluginPackageError::PayloadTooLarge(format!(
                "The .dompl package exceeds the {} MiB limit",
                DOMPL_MAX_ARCHIVE_BYTES / (1024 * 1024)
            ))));
        }
        let req = PluginPackageImportRequest {
            decision_id: query.decision_id,
            ..Default::default()
        };
        return Ok((body.to_vec(), req));
    }

    let Json(req) = Json::<PluginPackageImportRequest>::from_request(request, &())
        .await
        .map_err(|error| {
            map_error(PluginPackageError::BadRequest(format!(
                "Invalid import request body: {error}"
            )))
        })?;

    if let Some(encoded) = req
        .archive_base64
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let max_encoded = DOMPL_MAX_ARCHIVE_BYTES.div_ceil(3) * 4 + 16;
        if encoded.len() > max_encoded {
            return Err(map_error(PluginPackageError::PayloadTooLarge(format!(
                "The .dompl package exceeds the {} MiB limit",
                DOMPL_MAX_ARCHIVE_BYTES / (1024 * 1024)
            ))));
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded.as_bytes())
            .map_err(|error| {
                map_error(PluginPackageError::BadRequest(format!(
                    "Invalid archive_base64 payload: {error}"
                )))
            })?;
        return Ok((bytes, req));
    }

    if let Some(raw_path) = req.path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let svc = state.svc.clone();
        let owned_path = raw_path.to_string();
        let owned_tab = tab_id.map(str::to_owned);
        let bytes = tokio::task::spawn_blocking(move || {
            read_archive_from_path(&svc, owned_tab.as_deref(), &owned_path)
        })
        .await
        .map_err(|error| map_error(PluginPackageError::Internal(error.to_string())))?
        .map_err(map_error)?;
        return Ok((bytes, req));
    }

    Err(map_error(PluginPackageError::BadRequest(
        "Provide 'archive_base64', 'path', or upload a .dompl file".into(),
    )))
}

async fn preview_import(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Query(query): Query<ImportQuery>,
    request: Request,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let (bytes, _req) = extract_import_payload(&state, tab_id.as_deref(), query, request).await?;
    let svc = state.svc.clone();
    run_blocking(move || preview_dompl_import(&svc, tab_id.as_deref(), &bytes)).await
}

async fn confirm_import(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Query(query): Query<ImportQuery>,
    request: Request,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    if let Some(tab) = tab_id.as_deref() {
        codeterm_service_core::service::execution_sandbox_refuse_confined_install(&state.svc, tab)
            .map_err(|msg| map_error(PluginPackageError::Forbidden(msg)))?;
        crate::auth::refuse_non_full_controller_tab(&state, tab)
            .map_err(|msg| map_error(PluginPackageError::Forbidden(msg.into())))?;
    }
    let (bytes, req) = extract_import_payload(&state, tab_id.as_deref(), query, request).await?;
    let svc = state.svc.clone();
    run_blocking(move || {
        let res = import_dompl(&svc, tab_id.as_deref(), &bytes, req)?;
        codeterm_commands::commands::plugins::invalidate_plugin_snapshot();
        Ok(res)
    })
    .await
}

#[cfg(test)]
mod tests;

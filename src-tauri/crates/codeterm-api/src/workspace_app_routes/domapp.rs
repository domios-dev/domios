use axum::{
    body::Body,
    extract::{FromRequest, Multipart, Path, Query, Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response as AxumResponse},
    Extension, Json,
};
use base64::Engine as _;
use codeterm_service_core::service::workspace_apps::{
    domapp::ops::read_archive_from_path, AppScope, DomappExportRequest, DomappImportRequest,
    InstallWorkspaceAppRequest, SaveWorkspaceAppRequest, UninstallWorkspaceAppRequest,
    WorkspaceAppError, DOMAPP_MAX_ARCHIVE_BYTES,
};
use serde::Deserialize;

use super::{caller_tab_id, map_error, run_blocking, Refusal, RouteResult};
use crate::{auth::CallerIdentity, routes::AppState};

#[derive(Deserialize, Default)]
pub(super) struct ExportQuery {
    workspace_id: Option<String>,
}

#[derive(Deserialize, Default)]
pub(super) struct ImportQuery {
    slug: Option<String>,
    scope: Option<String>,
    team_id: Option<String>,
    tab_id: Option<String>,
    workspace_id: Option<String>,
    launch: Option<bool>,
    decision_id: Option<String>,
}

fn parse_scope_parts(
    scope: Option<&str>,
    team_id: Option<&str>,
    tab_id: Option<&str>,
) -> Result<Option<AppScope>, WorkspaceAppError> {
    let raw = scope.map(str::trim).filter(|s| !s.is_empty());
    let team = team_id.map(str::trim).filter(|s| !s.is_empty());
    let tab = tab_id.map(str::trim).filter(|s| !s.is_empty());

    if let Some(raw_scope) = raw {
        if raw_scope.starts_with('{') {
            return serde_json::from_str::<AppScope>(raw_scope)
                .map(Some)
                .map_err(|e| WorkspaceAppError::BadRequest(format!("Invalid scope JSON: {e}")));
        }
        return match raw_scope.to_ascii_lowercase().as_str() {
            "general" => Ok(Some(AppScope::General)),
            "team" => Ok(Some(AppScope::Team {
                team_id: team.unwrap_or_default().to_string(),
            })),
            "tab" => Ok(Some(AppScope::Tab {
                tab_id: tab.unwrap_or_default().to_string(),
            })),
            other => Err(WorkspaceAppError::BadRequest(format!(
                "Invalid scope '{other}': expected 'tab', 'team', or 'general'"
            ))),
        };
    }

    if let Some(id) = team {
        return Ok(Some(AppScope::Team {
            team_id: id.to_string(),
        }));
    }
    if let Some(id) = tab {
        return Ok(Some(AppScope::Tab {
            tab_id: id.to_string(),
        }));
    }
    Ok(None)
}

pub(super) async fn download_export(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(slug): Path<String>,
    Query(query): Query<ExportQuery>,
) -> AxumResponse {
    let tab_id = match caller_tab_id(&caller, &headers) {
        Ok(id) => id,
        Err(refusal) => return refusal.into_response(),
    };
    let svc = state.svc.clone();
    let result = tokio::task::spawn_blocking(move || {
        svc.workspace_apps().export_domapp_bytes(
            &svc,
            tab_id.as_deref(),
            &slug,
            query.workspace_id.as_deref(),
        )
    })
    .await;

    let exported = match result {
        Ok(Ok(value)) => value,
        Ok(Err(error)) => return map_error(error).into_response(),
        Err(error) => {
            return map_error(WorkspaceAppError::Internal(error.to_string())).into_response()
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
    if let Ok(value) = HeaderValue::from_str(&exported.manifest.content_hash) {
        resp_headers.insert("x-domios-content-hash", value);
    }
    if let Ok(value) = HeaderValue::from_str(&exported.file_hash) {
        resp_headers.insert("x-domios-file-hash", value);
    }
    response
}

pub(super) async fn export_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Json(req): Json<DomappExportRequest>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.workspace_apps()
            .export_domapp(&svc, tab_id.as_deref(), req)
    })
    .await
}

async fn extract_import_payload(
    state: &AppState,
    tab_id: Option<&str>,
    query: ImportQuery,
    request: Request,
) -> Result<(Vec<u8>, DomappImportRequest), Refusal> {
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
                map_error(WorkspaceAppError::BadRequest(format!(
                    "Invalid multipart upload: {error}"
                )))
            })?;
        let mut archive_bytes: Option<Vec<u8>> = None;
        let mut req = DomappImportRequest {
            slug: query.slug,
            workspace_id: query.workspace_id,
            launch: query.launch.unwrap_or(false),
            decision_id: query.decision_id,
            ..Default::default()
        };
        let mut raw_scope = query.scope;
        let mut raw_team = query.team_id;
        let mut raw_tab = query.tab_id;

        while let Some(mut field) = multipart.next_field().await.map_err(|error| {
            map_error(WorkspaceAppError::BadRequest(format!(
                "Invalid multipart field: {error}"
            )))
        })? {
            let name = field.name().unwrap_or("").to_string();
            let is_file =
                matches!(name.as_str(), "file" | "archive") || field.file_name().is_some();
            if is_file && archive_bytes.is_none() {
                let mut buf = Vec::new();
                while let Some(chunk) = field.chunk().await.map_err(|error| {
                    map_error(WorkspaceAppError::BadRequest(format!(
                        "Failed reading uploaded .domapp: {error}"
                    )))
                })? {
                    if buf.len().saturating_add(chunk.len()) > DOMAPP_MAX_ARCHIVE_BYTES {
                        return Err(map_error(WorkspaceAppError::PayloadTooLarge(format!(
                            "The .domapp package exceeds the {} MiB limit",
                            DOMAPP_MAX_ARCHIVE_BYTES / (1024 * 1024)
                        ))));
                    }
                    buf.extend_from_slice(&chunk);
                }
                archive_bytes = Some(buf);
                continue;
            }
            let text = field.text().await.map_err(|error| {
                map_error(WorkspaceAppError::BadRequest(format!(
                    "Invalid form field '{name}': {error}"
                )))
            })?;
            let trimmed = text.trim();
            if trimmed.is_empty() {
                continue;
            }
            match name.as_str() {
                "slug" => req.slug = Some(trimmed.to_string()),
                "scope" => raw_scope = Some(trimmed.to_string()),
                "team_id" => raw_team = Some(trimmed.to_string()),
                "tab_id" => raw_tab = Some(trimmed.to_string()),
                "workspace_id" => req.workspace_id = Some(trimmed.to_string()),
                "decision_id" => req.decision_id = Some(trimmed.to_string()),
                "launch" => {
                    req.launch =
                        matches!(trimmed.to_ascii_lowercase().as_str(), "true" | "1" | "yes")
                }
                _ => {}
            }
        }
        req.scope = parse_scope_parts(
            raw_scope.as_deref(),
            raw_team.as_deref(),
            raw_tab.as_deref(),
        )
        .map_err(map_error)?;
        let bytes = archive_bytes.ok_or_else(|| {
            map_error(WorkspaceAppError::BadRequest(
                "Multipart upload must include a .domapp file field".into(),
            ))
        })?;
        return Ok((bytes, req));
    }

    if content_type.starts_with("application/octet-stream")
        || content_type.starts_with("application/zip")
        || content_type.starts_with("application/vnd.domios.domapp+zip")
    {
        let body = axum::body::to_bytes(request.into_body(), DOMAPP_MAX_ARCHIVE_BYTES + 1)
            .await
            .map_err(|error| {
                map_error(WorkspaceAppError::PayloadTooLarge(format!(
                    "Failed reading .domapp body: {error}"
                )))
            })?;
        if body.len() > DOMAPP_MAX_ARCHIVE_BYTES {
            return Err(map_error(WorkspaceAppError::PayloadTooLarge(format!(
                "The .domapp package exceeds the {} MiB limit",
                DOMAPP_MAX_ARCHIVE_BYTES / (1024 * 1024)
            ))));
        }
        let scope = parse_scope_parts(
            query.scope.as_deref(),
            query.team_id.as_deref(),
            query.tab_id.as_deref(),
        )
        .map_err(map_error)?;
        let req = DomappImportRequest {
            slug: query.slug,
            scope,
            workspace_id: query.workspace_id,
            launch: query.launch.unwrap_or(false),
            decision_id: query.decision_id,
            ..Default::default()
        };
        return Ok((body.to_vec(), req));
    }

    let Json(req) = Json::<DomappImportRequest>::from_request(request, &())
        .await
        .map_err(|error| {
            map_error(WorkspaceAppError::BadRequest(format!(
                "Invalid import request body: {error}"
            )))
        })?;

    if let Some(encoded) = req
        .archive_base64
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let max_encoded = DOMAPP_MAX_ARCHIVE_BYTES.div_ceil(3) * 4 + 16;
        if encoded.len() > max_encoded {
            return Err(map_error(WorkspaceAppError::PayloadTooLarge(format!(
                "The .domapp package exceeds the {} MiB limit",
                DOMAPP_MAX_ARCHIVE_BYTES / (1024 * 1024)
            ))));
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded.as_bytes())
            .map_err(|error| {
                map_error(WorkspaceAppError::BadRequest(format!(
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
        .map_err(|error| map_error(WorkspaceAppError::Internal(error.to_string())))?
        .map_err(map_error)?;
        return Ok((bytes, req));
    }

    Err(map_error(WorkspaceAppError::BadRequest(
        "Provide 'archive_base64', 'path', or upload a .domapp file".into(),
    )))
}

pub(super) async fn preview_import(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Query(query): Query<ImportQuery>,
    request: Request,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let (bytes, req) = extract_import_payload(&state, tab_id.as_deref(), query, request).await?;
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.workspace_apps()
            .preview_domapp_import(&svc, tab_id.as_deref(), &bytes, &req)
    })
    .await
}

pub(super) async fn install_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Json(req): Json<InstallWorkspaceAppRequest>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    check_install_caller(&state, tab_id.as_deref())?;
    let svc = state.svc.clone();
    run_blocking(move || {
        let saved = svc.workspace_apps().install(&svc, tab_id.as_deref(), req)?;
        if saved.bundled_by_plugin.is_some() {
            codeterm_commands::commands::plugins::invalidate_plugin_snapshot();
        }
        Ok(saved)
    })
    .await
}

pub(super) async fn uninstall_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Json(req): Json<UninstallWorkspaceAppRequest>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || svc.workspace_apps().uninstall(&svc, tab_id.as_deref(), req)).await
}

pub(super) async fn save_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(app_id): Path<String>,
    Json(req): Json<SaveWorkspaceAppRequest>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    check_install_caller(&state, tab_id.as_deref())?;
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.workspace_apps()
            .save(&svc, tab_id.as_deref(), &app_id, req)
    })
    .await
}

pub(super) fn check_install_caller(state: &AppState, tab_id: Option<&str>) -> Result<(), Refusal> {
    if let Some(tab) = tab_id {
        codeterm_service_core::service::execution_sandbox_refuse_confined_install(&state.svc, tab)
            .map_err(|msg| map_error(WorkspaceAppError::Forbidden(msg)))?;
        crate::auth::refuse_non_full_controller_tab(state, tab)
            .map_err(|msg| map_error(WorkspaceAppError::Forbidden(msg.into())))?;
    }
    Ok(())
}

pub(super) async fn confirm_import(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Query(query): Query<ImportQuery>,
    request: Request,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    check_install_caller(&state, tab_id.as_deref())?;
    let (bytes, req) = extract_import_payload(&state, tab_id.as_deref(), query, request).await?;
    let svc = state.svc.clone();
    let api_port = state.api_port;
    run_blocking(move || {
        svc.workspace_apps()
            .import_domapp(&svc, tab_id.as_deref(), &bytes, req, api_port)
    })
    .await
}

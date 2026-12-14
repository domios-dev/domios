use axum::{
    extract::{Path, Query, State as AxumState},
    http::{HeaderMap, StatusCode},
    Extension, Json,
};
use serde::Deserialize;
use std::io::Read;

use crate::routes::AppState;
use codeterm_service_core::notification::vet::{
    created_result, parse_push_intent, vet_actions, vet_offer, vet_target_tab, vet_title,
    CreateNotifBody,
};

const NOTIFICATION_FILE_READ_LIMIT: u64 = 16 * 1024 * 1024;

#[cfg(test)]
mod owner_tests;

#[derive(Deserialize)]
pub struct ListNotifQuery {
    unread: Option<bool>,
}

pub async fn list_notifications(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Query(query): Query<ListNotifQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    tokio::task::spawn_blocking(move || {
        let store = state.svc.notif.lock();
        let notifs = store.list(query.unread.unwrap_or(false));
        Ok(Json(serde_json::to_value(notifs).unwrap()))
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Notification operation failed",
        )
    })?
}

/// Rejects remote mesh peers on direct `POST /api/notifications` before JSON
/// deserialization or body vetting; remote peers must use `/api/mesh/relay`.
pub struct LocalNotificationRouteGuard;

impl axum::extract::FromRequestParts<AppState> for LocalNotificationRouteGuard {
    type Rejection = (StatusCode, &'static str);

    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        _state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        if matches!(
            parts.extensions.get::<crate::auth::CallerIdentity>(),
            Some(crate::auth::CallerIdentity::Peer { .. })
        ) {
            return Err((
                StatusCode::FORBIDDEN,
                "Direct POST /api/notifications is local-only; remote peers must use /api/mesh/relay",
            ));
        }
        Ok(Self)
    }
}

pub async fn create_notification(
    AxumState(state): AxumState<AppState>,
    _local_only: LocalNotificationRouteGuard,
    headers: crate::auth::ActorHeaders,
    Json(body): Json<CreateNotifBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    tokio::task::spawn_blocking(move || {
        let title = vet_title(&body.title).map_err(|message| (StatusCode::BAD_REQUEST, message))?;
        vet_target_tab(body.target_tab_id.as_deref(), |tab| {
            state.svc.mux.read().resolve_tab_id(tab).is_some()
        })
        .map_err(|message| (StatusCode::BAD_REQUEST, message))?;
        // Direct calls are local-only; ignore any caller-supplied source_peer.
        let origin = codeterm_service_core::service::notification::NotificationOrigin {
            caller_tab_id: crate::tab_routes::caller_tab_header(&headers),
            claimed_tab_id: body.tab_id,
            peer_name: None,
            target: codeterm_service_core::notification::deep_link::NotificationTarget::from_hints(
                body.target_tab_id.as_deref(),
                body.chat_message_id.as_deref(),
            ),
        };
        let intent = parse_push_intent(body.level.as_deref(), body.event_key)
            .map_err(|message| (StatusCode::BAD_REQUEST, message))?;
        let actions =
            vet_actions(body.actions).map_err(|message| (StatusCode::BAD_REQUEST, message))?;
        let offer = vet_offer(
            &state.svc,
            body.offer,
            body.offer_accept,
            actions.as_deref(),
            intent.level,
        )
        .map_err(|message| (StatusCode::BAD_REQUEST, message))?;
        let (id, unseen) = state
            .svc
            .create_agent_notification_reported(
                title,
                body.body,
                body.severity.as_deref(),
                actions,
                body.sticky,
                origin,
                intent,
                offer,
            )
            .map_err(|message| (StatusCode::BAD_REQUEST, message))?;
        Ok(Json(created_result(&id, unseen)))
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "blocking task failed".to_string(),
        )
    })?
}

/// One row per registered push channel: its service id, its column caption,
/// and whether its own controls may be offered. Rendered once so the Tauri
/// command and the REST route cannot describe the roster differently.
pub fn render_channel_standings(
    svc: &codeterm_service_core::service::ServiceState,
) -> serde_json::Value {
    serde_json::Value::Array(
        svc.push_channel_standings()
            .into_iter()
            .map(|standing| {
                serde_json::json!({
                    "id": standing.id,
                    "label": standing.label,
                    "control_available": standing.control_available,
                })
            })
            .collect(),
    )
}

pub async fn push_channel_roster(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    tokio::task::spawn_blocking(move || {
        Ok(Json(serde_json::json!({
            "channels": render_channel_standings(&state.svc),
        })))
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Notification operation failed",
        )
    })?
}

pub async fn clear_notifications(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    tokio::task::spawn_blocking(move || state.svc.clear_notifications(None))
        .await
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Notification clear failed",
            )
        })?;
    Ok(Json(serde_json::json!({"ok": true})))
}

pub async fn mark_notification_read(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    tokio::task::spawn_blocking(move || {
        if !state.svc.notif.lock().mark_read(&id) {
            return Err((StatusCode::NOT_FOUND, "Notification not found"));
        }
        Ok(Json(serde_json::json!({"ok": true})))
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Notification operation failed",
        )
    })?
}

pub async fn delete_notification(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    tokio::task::spawn_blocking(move || state.svc.clear_notifications(Some(&id)))
        .await
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Notification clear failed",
            )
        })?;
    Ok(Json(serde_json::json!({"ok": true})))
}

#[derive(Deserialize)]
pub struct AnswerNotifBody {
    label: String,
}

pub async fn resolve_notification(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let caller = crate::auth::caller_claim(&state, &headers, None)?;
    tokio::task::spawn_blocking(move || {
        state
            .svc
            .resolve_notification(&id, caller.as_deref())
            .map(|()| Json(serde_json::json!({"ok": true})))
            .map_err(|message| (StatusCode::CONFLICT, message))
    })
    .await
    .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
}

/// Record the user's choice. The path names the record and the body names the
/// chosen label; neither can name a command, arguments, or a target tab.
pub async fn answer_notification(
    AxumState(state): AxumState<AppState>,
    caller: Option<Extension<crate::auth::CallerIdentity>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<AnswerNotifBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let owner = matches!(
        caller.as_ref().map(|caller| &caller.0),
        Some(crate::auth::CallerIdentity::Local)
    );
    if state
        .svc
        .notif
        .lock()
        .answer_slot(&id)
        .is_some_and(|slot| slot.daemon_request.is_some())
        && !owner
    {
        return Err((
            StatusCode::FORBIDDEN,
            "Daemon questions require the local owner".into(),
        ));
    }
    if !owner {
        let (tab, permission) = state.svc.notification_answer_target(&id, &body.label);
        crate::auth::authorize_prompt_answer(
            &state,
            &headers,
            tab.as_deref().unwrap_or_default(),
            permission,
        )
        .await?;
    }
    blocking_answer(move || {
        let started = std::time::Instant::now();
        log::debug!("[notify-answer] {id} delivery started off runtime");
        let result = if owner {
            state.svc.answer_notification_as_owner(&id, &body.label)
        } else {
            state.svc.answer_notification(&id, &body.label)
        };
        log::debug!(
            "[notify-answer] {id} delivery finished in {}ms success={}",
            started.elapsed().as_millis(),
            result.is_ok()
        );
        result
    })
    .await
}

async fn blocking_answer(
    answer: impl FnOnce() -> Result<serde_json::Value, String> + Send + 'static,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    tokio::task::spawn_blocking(answer)
        .await
        .map_err(|error| {
            log::error!("[notify-answer] blocking delivery task failed: {error}");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "The notification answer could not finish. Check its delivery status before retrying."
                    .to_string(),
            )
        })?
        .map(Json)
        .map_err(|message| (StatusCode::CONFLICT, message))
}

#[derive(Deserialize)]
pub struct ServeFileQuery {
    path: Option<String>,
    wallpaper: Option<String>,
    #[serde(default)]
    encoded: bool,
}

pub(super) async fn serve_file(
    AxumState(_state): AxumState<AppState>,
    Extension(origin): Extension<crate::auth::AuthenticatedOrigin>,
    Extension(wallpapers): Extension<std::sync::Arc<super::wallpaper_routes::WallpaperAssets>>,
    Query(query): Query<ServeFileQuery>,
) -> Result<axum::response::Response, (StatusCode, &'static str)> {
    let path = match (query.path, query.wallpaper) {
        (None, Some(id)) => return wallpapers.serve(origin, id, query.encoded).await,
        (Some(path), None) if !query.encoded => path,
        _ => return Err((StatusCode::BAD_REQUEST, "Specify one file source")),
    };
    tokio::task::spawn_blocking(move || serve_file_blocking(&path))
        .await
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "File read worker stopped",
            )
        })?
}

fn serve_file_blocking(path: &str) -> Result<axum::response::Response, (StatusCode, &'static str)> {
    // path, so comparing against the plain data_dir() always failed the prefix check (every request 403'd).
    let requested = std::path::Path::new(path)
        .canonicalize()
        .map_err(|_| (StatusCode::BAD_REQUEST, "Invalid path"))?;
    let data_dir = codeterm_service_core::paths::data_dir();
    let allowed_prefix = data_dir.canonicalize().unwrap_or(data_dir);
    if !requested.starts_with(&allowed_prefix)
        || codeterm_service_core::service::chat_wallpaper::is_wallpaper_asset_path(
            &allowed_prefix,
            &requested,
        )
    {
        return Err((StatusCode::FORBIDDEN, "Path not allowed"));
    }

    if !requested.exists() {
        return Err((StatusCode::NOT_FOUND, "File not found"));
    }

    let file = std::fs::File::open(&requested)
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "Failed to read file"))?;
    if file
        .metadata()
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "Failed to inspect file"))?
        .len()
        > NOTIFICATION_FILE_READ_LIMIT
    {
        return Err((StatusCode::PAYLOAD_TOO_LARGE, "File exceeds 16 MiB limit"));
    }
    let mut bytes = Vec::new();
    file.take(NOTIFICATION_FILE_READ_LIMIT)
        .read_to_end(&mut bytes)
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "Failed to read file"))?;

    let content_type = match requested.extension().and_then(|e| e.to_str()) {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("css") => "text/css",
        Some("js" | "mjs") => "application/javascript",
        Some("json") => "application/json",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        _ => "application/octet-stream",
    };

    Ok(axum::response::Response::builder()
        .header("Content-Type", content_type)
        .body(axum::body::Body::from(bytes))
        .unwrap())
}

#[cfg(test)]
mod tests {
    #[tokio::test(flavor = "current_thread")]
    async fn notification_answer_allows_blocking_runtime_delivery_once() {
        let caller = std::thread::current().id();
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let observed = calls.clone();
        let result = super::blocking_answer(move || {
            assert_ne!(std::thread::current().id(), caller);
            observed.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(tokio::runtime::Handle::current()
                .block_on(async { serde_json::json!({ "delivered": true }) }))
        })
        .await
        .unwrap();
        assert_eq!(result.0["delivered"], true);
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn notification_answer_preserves_delivery_refusal() {
        let result = super::blocking_answer(|| Err("opaque refusal".to_string())).await;
        assert_eq!(
            result.unwrap_err(),
            (
                axum::http::StatusCode::CONFLICT,
                "opaque refusal".to_string()
            )
        );
    }

    #[test]
    fn notify_send_refuses_blank_long_titles_and_missing_target_tabs() {
        let limit = codeterm_notification_core::contract::MAX_CALLER_TITLE_CHARS;
        assert!(super::vet_title("   ").is_err());
        assert!(super::vet_title(&"t".repeat(limit + 1)).is_err());
        assert_eq!(super::vet_title("  opaque  ").unwrap(), "opaque");
        assert!(super::vet_title(&"t".repeat(limit)).is_ok());

        let live = |tab: &str| tab == "live-tab";
        assert!(super::vet_target_tab(None, live).is_ok());
        assert!(super::vet_target_tab(Some("live-tab"), live).is_ok());
        assert!(super::vet_target_tab(Some("missing-tab"), live).is_err());
        assert!(super::vet_target_tab(Some("  "), live).is_err());
    }

    /// `notify_unseen` — the result seam every transport answers through: the
    /// id is unconditional, and the report travels only when there is one.
    mod notify_unseen {
        use codeterm_service_core::notification::reach::{ClosedSurface, Unseen, BELL};

        #[test]
        fn notify_unseen_absent_on_the_ordinary_result() {
            let result = super::super::created_result("notice-1", None);
            assert_eq!(result["id"], "notice-1");
            assert!(
                result.get("unseen").is_none(),
                "a notification something will show carries no report: {result}"
            );
        }

        #[test]
        fn notify_unseen_travels_on_the_result_with_its_reasons() {
            let report = Unseen {
                closed: vec![ClosedSurface {
                    surface: BELL,
                    reason: "the bell indicator is hidden".to_string(),
                }],
            };
            let result = super::super::created_result("notice-2", Some(report));
            assert_eq!(
                result["id"], "notice-2",
                "the record was still opened, so the id is still returned"
            );
            let closed = result["unseen"]["closed"]
                .as_array()
                .expect("the report travels as a list of shut surfaces");
            assert_eq!(closed.len(), 1);
            assert_eq!(closed[0]["surface"], BELL);
            assert!(
                closed[0]["reason"]
                    .as_str()
                    .is_some_and(|reason| !reason.is_empty()),
                "each shut surface carries its reason to the caller"
            );
        }
    }
}

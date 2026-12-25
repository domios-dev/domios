use std::{
    collections::HashMap,
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};

use axum::{
    extract::{Path, State},
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Extension, Json, Router,
};
use codeterm_service_core::service::local_preview::html_preview::{
    passive_media_mime, refusal_reason, PassiveMediaSource,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::{
    auth::{AuthenticatedOrigin, CallerIdentity},
    local_preview_routes::{self, Admission},
    media_range::{playback_response, MediaReader},
    preview_refusal,
    routes::AppState,
};

const LEASE_TTL: Duration = Duration::from_secs(1800);
const MAX_LEASES: usize = 4096;
// Above the 256 addresses one chat client remembers, so a remembered address stays valid.
const MAX_LEASES_PER_TAB: usize = 512;
// One message may compare a hundred pictures, and a lease only opens a file and remembers it.
const LEASES_PER_WINDOW: usize = 600;

struct LeaseEntry {
    tab_id: String,
    source: Arc<Mutex<PassiveMediaSource>>,
    mime: &'static str,
    size: u64,
    phone_revoked: Option<tokio::sync::watch::Receiver<bool>>,
    created_at: Instant,
    expires_at: Instant,
}

#[derive(Default)]
struct LeaseStore {
    leases: HashMap<String, LeaseEntry>,
}

static LEASE_STORE: LazyLock<Mutex<LeaseStore>> =
    LazyLock::new(|| Mutex::new(LeaseStore::default()));

impl LeaseStore {
    fn cleanup(&mut self, now: Instant) {
        self.leases.retain(|_, entry| {
            entry.expires_at > now && !entry.phone_revoked.as_ref().is_some_and(|rx| *rx.borrow())
        });
    }

    fn insert(
        &mut self,
        tab_id: String,
        source: PassiveMediaSource,
        phone_revoked: Option<tokio::sync::watch::Receiver<bool>>,
        now: Instant,
    ) -> (String, &'static str, u64) {
        self.cleanup(now);
        while self
            .leases
            .values()
            .filter(|entry| entry.tab_id == tab_id)
            .count()
            >= MAX_LEASES_PER_TAB
        {
            let Some(oldest) = self
                .leases
                .iter()
                .filter(|(_, entry)| entry.tab_id == tab_id)
                .min_by_key(|(_, entry)| entry.created_at)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            self.leases.remove(&oldest);
        }
        while self.leases.len() >= MAX_LEASES {
            let Some(oldest) = self
                .leases
                .iter()
                .min_by_key(|(_, entry)| entry.created_at)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            self.leases.remove(&oldest);
        }
        let lease = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        let mime = source.mime;
        let size = source.size;
        self.leases.insert(
            lease.clone(),
            LeaseEntry {
                tab_id,
                source: Arc::new(Mutex::new(source)),
                mime,
                size,
                phone_revoked,
                created_at: now,
                expires_at: now + LEASE_TTL,
            },
        );
        (lease, mime, size)
    }

    fn lookup(&mut self, tab_id: &str, lease: &str, now: Instant) -> Option<TabMediaReader> {
        self.cleanup(now);
        let entry = self.leases.get(lease)?;
        if entry.tab_id != tab_id
            || entry.expires_at <= now
            || entry.phone_revoked.as_ref().is_some_and(|rx| *rx.borrow())
        {
            return None;
        }
        Some(TabMediaReader {
            tab_id: tab_id.to_owned(),
            lease: lease.to_owned(),
            size: entry.size,
            mime: entry.mime,
            source: entry.source.clone(),
        })
    }

    fn valid(&self, tab_id: &str, lease: &str, now: Instant) -> bool {
        self.leases.get(lease).is_some_and(|entry| {
            entry.tab_id == tab_id
                && entry.expires_at > now
                && !entry.phone_revoked.as_ref().is_some_and(|rx| *rx.borrow())
        })
    }

    fn revoke_tab(&mut self, tab_id: &str) {
        self.leases.retain(|_, entry| entry.tab_id != tab_id);
    }
}

#[derive(Clone)]
struct TabMediaReader {
    tab_id: String,
    lease: String,
    size: u64,
    mime: &'static str,
    source: Arc<Mutex<PassiveMediaSource>>,
}

impl MediaReader for TabMediaReader {
    fn size(&self) -> u64 {
        self.size
    }

    fn content_type(&self) -> String {
        self.mime.to_owned()
    }

    fn read(&self, offset: u64, length: usize) -> std::io::Result<Vec<u8>> {
        if !LEASE_STORE
            .lock()
            .valid(&self.tab_id, &self.lease, Instant::now())
        {
            return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
        }
        self.source.lock().read_exact_at(offset, length)
    }
}

pub(crate) fn valid_lease_token(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(crate) fn valid_path_segment(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value != "."
        && value != ".."
        && !value.contains(['\\', '%'])
        && !value.chars().any(char::is_control)
}

/// Only exact GET/HEAD capability URLs bypass Bearer auth; the 64-hex lease authenticates them.
pub(crate) fn is_tab_media_path(method: &Method, path: &str) -> bool {
    if *method != Method::GET && *method != Method::HEAD {
        return false;
    }
    let parts: Vec<_> = path.split('/').collect();
    parts.len() == 6
        && parts[0].is_empty()
        && parts[1] == "api"
        && parts[2] == "tabs"
        && valid_path_segment(parts[3])
        && parts[4] == "media"
        && valid_lease_token(parts[5])
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LeaseBody {
    path: String,
    #[serde(default)]
    canvas: Option<String>,
}

#[derive(Serialize)]
struct LeaseResponse {
    lease: String,
    url: String,
    mime: &'static str,
    bytes: u64,
}

fn remote_viewer_refusal(
    caller: Option<&CallerIdentity>,
    origin: Option<&AuthenticatedOrigin>,
) -> Option<Response> {
    (matches!(caller, Some(CallerIdentity::Peer { .. }))
        && !origin.is_some_and(|origin| origin.owner_trusted()))
    .then(|| {
        (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({"error": "Preview reads require an owner client"})),
        )
            .into_response()
    })
}

async fn lease(
    State(state): State<AppState>,
    Path(tab): Path<String>,
    Extension(admission): Extension<Arc<Admission>>,
    caller: Option<Extension<CallerIdentity>>,
    origin: Option<Extension<AuthenticatedOrigin>>,
    Json(body): Json<LeaseBody>,
) -> Response {
    if let Some(refusal) = remote_viewer_refusal(caller.as_deref(), origin.as_deref()) {
        return refusal;
    }
    if passive_media_mime(std::path::Path::new(&body.path)).is_none() {
        return preview_refusal::unsupported();
    }
    let own_files = preview_refusal::own_files(&tab, caller.as_deref(), origin.as_deref());
    let owner_share_eligible = matches!(
        (caller.as_deref(), origin.as_deref()),
        (
            Some(CallerIdentity::Local | CallerIdentity::Peer { .. }),
            Some(AuthenticatedOrigin::Owner)
        )
    );
    let permit = match admission.enter().await {
        Ok(permit) => permit,
        Err(retry_after) => return preview_refusal::busy(retry_after),
    };
    let tab_for_open = tab.clone();
    let phone_pairing = state.svc.phone_pairing.clone();
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let configured = state.config.lock().api.preview_secret_paths.clone();
        use codeterm_service_core::service::local_preview::{
            open_canvas_passive_media, open_owner_share_passive_media, open_passive_media,
        };
        if owner_share_eligible {
            if let Some(source) = open_owner_share_passive_media(
                &state.svc,
                &tab_for_open,
                &configured,
                &body.path,
                body.canvas.as_deref(),
            )? {
                return Ok(source);
            }
        }
        match &body.canvas {
            Some(canvas) => open_canvas_passive_media(
                &state.svc,
                &tab_for_open,
                own_files,
                &configured,
                canvas,
                &body.path,
            ),
            None => open_passive_media(
                &state.svc,
                &tab_for_open,
                own_files,
                &configured,
                &body.path,
            ),
        }
    })
    .await;
    let source = match result {
        Ok(Ok(source)) => source,
        Ok(Err(error)) => {
            log::debug!("[tab-media] lease refused: {}", refusal_reason(&error));
            return preview_refusal::refusal(&error, own_files);
        }
        Err(_) => {
            log::debug!("[tab-media] lease refused: worker_failed");
            return preview_refusal::refusal("worker_failed", own_files);
        }
    };
    let phone_revoked = if let Some(Extension(CallerIdentity::Phone { ref phone_id })) = caller {
        let Some(rx) = phone_pairing.subscribe_revocation(phone_id) else {
            return (StatusCode::UNAUTHORIZED, "Phone access revoked").into_response();
        };
        if *rx.borrow() {
            return (StatusCode::UNAUTHORIZED, "Phone access revoked").into_response();
        }
        Some(rx)
    } else {
        None
    };
    let (lease, mime, bytes) =
        LEASE_STORE
            .lock()
            .insert(tab.clone(), source, phone_revoked, Instant::now());
    let url = format!("/api/tabs/{tab}/media/{lease}");
    Json(LeaseResponse {
        lease,
        url,
        mime,
        bytes,
    })
    .into_response()
}

async fn stream(
    State(state): State<AppState>,
    Path((tab, lease)): Path<(String, String)>,
    method: Method,
    headers: HeaderMap,
) -> Result<Response, (StatusCode, &'static str)> {
    let denied = || (StatusCode::NOT_FOUND, "media unavailable");
    if !valid_path_segment(&tab) || !valid_lease_token(&lease) {
        return Err(denied());
    }
    let tab_exists = state.svc.mux.read().get_tab(&tab).is_some();
    if !tab_exists {
        LEASE_STORE.lock().revoke_tab(&tab);
        return Err(denied());
    }
    let reader = LEASE_STORE
        .lock()
        .lookup(&tab, &lease, Instant::now())
        .ok_or_else(denied)?;
    playback_response(reader, method, headers)
}

pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/tabs/{id}/media/lease",
            local_preview_routes::bounded(
                post(lease),
                &Arc::new(Admission::default().with_limit(LEASES_PER_WINDOW)),
            ),
        )
        .route("/api/tabs/{id}/media/{lease}", get(stream))
}

#[cfg(test)]
mod tests;

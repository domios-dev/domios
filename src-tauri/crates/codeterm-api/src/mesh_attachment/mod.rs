//! Mesh attachment ownership: an attachment belongs to the host of the target tab.
//! Bytes cross the signed relay and land in the target tab's Agent Pad inbox
//! (falling back to the host upload dir only when no pad is available); only a
//! target-local reference is ever delivered.

use axum::{
    extract::{Path, State as AxumState},
    http::{HeaderMap, StatusCode},
    Json,
};
use base64::Engine as _;

use crate::routes::AppState;
use codeterm_service_core::service::mesh_attachment::*;

const ENCODED_MAX_BYTES: usize = (MESH_ATTACHMENT_MAX_BYTES as usize).div_ceil(3) * 4;
/// Relay and ingest JSON bodies carry the base64 payload plus a small envelope.
pub const MESH_ATTACHMENT_RELAY_BODY_LIMIT: usize = ENCODED_MAX_BYTES + 1024 * 1024;
pub const MESH_ATTACHMENT_SUFFIX: &str = "/attachments";
pub const SOURCE_PATH_REFUSAL: &str = "source_attachment_path: a remote send references an attachment stored on this host; transfer it to the target host before sending";
const GUARD_SCAN_WINDOW: usize = 1024;
const GUARD_MAX_CANDIDATES: usize = 32;

/// Validate a received payload before any byte touches disk; returns the sanitized name.
pub fn decode_ingest(req: &IngestRequest) -> Result<(String, Vec<u8>), IngestRefusal> {
    if req.size > MESH_ATTACHMENT_MAX_BYTES {
        return Err(IngestRefusal::TooLarge(req.size));
    }
    if req.data.len() > ENCODED_MAX_BYTES {
        return Err(IngestRefusal::TooLarge(req.data.len() as u64 / 4 * 3));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(req.data.as_bytes())
        .map_err(|_| IngestRefusal::Malformed("data is not base64"))?;
    if bytes.is_empty() {
        return Err(IngestRefusal::Malformed("empty file"));
    }
    if bytes.len() as u64 != req.size {
        return Err(IngestRefusal::Malformed("size does not match data"));
    }
    Ok((crate::web_routes::sanitize_filename(&req.name), bytes))
}

enum PadIngestOutcome {
    Stored(std::path::PathBuf),
    PadUnavailable(Vec<u8>),
}

fn store_in_inbox(
    inbox: &std::path::Path,
    name: &str,
    bytes: &[u8],
) -> Result<std::path::PathBuf, String> {
    use std::io::Write;
    std::fs::create_dir_all(inbox).map_err(|e| e.to_string())?;
    let id = uuid::Uuid::new_v4().simple().to_string();
    let target = inbox.join(format!("{}-{}", &id[..8], name));
    let mut temp = tempfile::NamedTempFile::new_in(inbox).map_err(|e| e.to_string())?;
    temp.write_all(bytes).map_err(|e| e.to_string())?;
    temp.flush().map_err(|e| e.to_string())?;
    temp.persist(&target).map_err(|e| e.to_string())?;
    Ok(codeterm_paths::simplified_path(&target))
}

async fn store_ingested_attachment(
    svc: std::sync::Arc<codeterm_service_core::service::ServiceContext>,
    tab_id: String,
    fallback_uploads_dir: &std::path::Path,
    name: String,
    bytes: Vec<u8>,
) -> Result<std::path::PathBuf, String> {
    let inbox_name = name.clone();
    let outcome = tokio::task::spawn_blocking(move || {
        match svc
            .ensure_agent_pad(&tab_id)
            .and_then(|pad| pad.inbox_directory())
        {
            Ok(inbox) => store_in_inbox(&inbox, &inbox_name, &bytes).map(PadIngestOutcome::Stored),
            Err(error) => {
                log::debug!(
                    "[mesh-attachment] pad inbox unavailable for tab {tab_id}: {error}; falling back to uploads dir"
                );
                Ok(PadIngestOutcome::PadUnavailable(bytes))
            }
        }
    })
    .await
    .map_err(|e| e.to_string())??;

    match outcome {
        PadIngestOutcome::Stored(path) => Ok(path),
        PadIngestOutcome::PadUnavailable(bytes) => {
            crate::web_routes::store_upload(fallback_uploads_dir, &name, &bytes).await
        }
    }
}

/// `POST /api/tabs/{id}/attachments` — target-host ingest. Voice is transcribed
/// here, where the bytes live.
pub async fn ingest(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<IngestRequest>,
) -> Result<Json<IngestedAttachment>, (StatusCode, String)> {
    let tab_id = crate::routes::resolve_tab_async(&state, &id)
        .await
        .map_err(|(s, e)| (s, e.to_string()))?;
    let (name, bytes) = decode_ingest(&req).map_err(|r| (r.status(), r.message()))?;
    let size = bytes.len() as u64;
    let stored = store_ingested_attachment(
        state.svc.clone(),
        tab_id,
        &codeterm_service_core::service::web_access::uploads_dir(),
        name,
        bytes,
    )
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
    let path = stored.to_string_lossy().to_string();
    let reference = match req.kind {
        AttachmentKind::Voice => {
            let active = state
                .svc
                .configuration()
                .integrations
                .voice_transcribe
                .active;
            Some(
                codeterm_service_core::bridge::voice_transcribe::format_attachment_line(
                    &path,
                    "voice",
                    None,
                    state
                        .svc
                        .ext::<std::sync::Arc<codeterm_service_core::transcribe::TranscribeRegistry>>(),
                    &active,
                )
                .await,
            )
        }
        AttachmentKind::File => None,
    };
    Ok(Json(IngestedAttachment {
        path,
        kind: req.kind,
        size,
        reference,
    }))
}

pub fn is_attachment_ingest(method: &str, path: &str) -> bool {
    let bare = path.split('?').next().unwrap_or(path);
    method.eq_ignore_ascii_case("POST")
        && bare.starts_with("/api/tabs/")
        && bare.ends_with(MESH_ATTACHMENT_SUFFIX)
}

/// Origin-side handoff shared by the Tauri command and the web mirror.
pub async fn transfer_to_peer(
    mesh: &codeterm_service_core::MeshStateHandle,
    ordinary_tab_id: &str,
    peer_id: &str,
    source: String,
    kind: AttachmentKind,
) -> Result<IngestedAttachment, String> {
    let (client, connected) = {
        let manager = mesh.lock();
        let connected = manager
            .paired_peers
            .get(peer_id)
            .is_some_and(|peer| peer.online);
        (manager.client_for(peer_id), connected)
    };
    let mut command = crate::mesh_routes::remote_tabs::route_remote_tab_action(
        ordinary_tab_id,
        peer_id,
        connected,
        "POST",
        MESH_ATTACHMENT_SUFFIX,
    )
    .map_err(str::to_string)?;
    let client = client.ok_or_else(|| "remote tab unavailable".to_string())?;
    let source_path = source.clone();
    let request = tokio::task::spawn_blocking(move || {
        build_ingest_request(std::path::Path::new(&source_path), kind)
    })
    .await
    .map_err(|e| e.to_string())??;
    command.body = serde_json::to_value(&request).map_err(|e| e.to_string())?;
    drop(request);
    let resp = client
        .send_relay(&command)
        .await
        .map_err(|e| format!("attachment transfer to the target host failed: {e}"))?;
    parse_ingest_response(&source, resp)
}

pub use codeterm_wire::api_contracts::TransferBody;

/// `POST /api/mesh/attachments/transfer` — web-mirror twin of `mesh_transfer_attachment`.
pub async fn transfer(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Json(body): Json<TransferBody>,
) -> Result<Json<IngestedAttachment>, (StatusCode, String)> {
    transfer_to_peer(
        &state.mesh,
        &body.ordinary_tab_id,
        &body.peer_id,
        body.path,
        body.kind,
    )
    .await
    .map(Json)
    .map_err(|e| (StatusCode::BAD_GATEWAY, e))
}

fn is_remote_send(method: &str, path: &str) -> bool {
    let bare = path.split('?').next().unwrap_or(path);
    method.eq_ignore_ascii_case("POST")
        && (bare.ends_with("/send")
            || bare.ends_with("/chat-send")
            || bare.ends_with("/delayed-messages"))
}

fn outbound_texts(body: &serde_json::Value) -> Vec<&str> {
    let mut texts: Vec<&str> = body
        .get("text")
        .and_then(|v| v.as_str())
        .into_iter()
        .collect();
    if let Some(batch) = body.get("batch").and_then(|v| v.as_array()) {
        texts.extend(batch.iter().filter_map(|item| item.get("text")?.as_str()));
    }
    texts
}

pub fn source_attachment_roots() -> Vec<String> {
    vec![
        codeterm_service_core::service::web_access::uploads_dir()
            .to_string_lossy()
            .to_string(),
        codeterm_service_core::attachments::bucket_dir("")
            .to_string_lossy()
            .to_string(),
    ]
}

fn normalize_for_match(value: &str) -> String {
    let slashed = value.replace('\\', "/");
    if cfg!(windows) {
        slashed.to_ascii_lowercase()
    } else {
        slashed
    }
}

fn decode_marker_escapes(text: &str) -> String {
    text.replace("%20", " ")
        .replace("%3D", "=")
        .replace("%0A", "\n")
        .replace("%09", "\t")
        .replace("%22", "\"")
        .replace("%25", "%")
}

/// Normalization keeps byte offsets aligned, so a root match indexes the original text.
fn existing_path_at(
    text: &str,
    start: usize,
    root_len: usize,
    is_file: &dyn Fn(&str) -> bool,
) -> Option<String> {
    let mut window_end = (start + root_len + GUARD_SCAN_WINDOW).min(text.len());
    while !text.is_char_boundary(window_end) {
        window_end -= 1;
    }
    let tail = &text[start..window_end];
    let mut ends: Vec<usize> = tail
        .char_indices()
        .filter(|&(i, c)| i > root_len && (c.is_whitespace() || matches!(c, '"' | '\'' | '`')))
        .map(|(i, _)| i)
        .chain(
            tail.match_indices("-=-")
                .map(|(i, _)| i)
                .filter(|&i| i > root_len),
        )
        .collect();
    ends.sort_unstable();
    ends.dedup();
    ends.truncate(GUARD_MAX_CANDIDATES);
    ends.push(tail.len());
    ends.into_iter()
        .map(|end| &tail[..end])
        .find(|candidate| is_file(candidate))
        .map(str::to_string)
}

fn find_source_attachment_tag(
    segments: &[codeterm_wire::envelope::MessageSegment],
    is_file: &dyn Fn(&str) -> bool,
) -> Option<String> {
    use codeterm_wire::envelope::MessageSegment;
    for segment in segments {
        match segment {
            MessageSegment::Attachment { kind, path, .. }
                if kind != "folder" && !path.is_empty() && is_file(path) =>
            {
                return Some(path.clone());
            }
            MessageSegment::Frame { segments, .. } => {
                if let Some(found) = find_source_attachment_tag(segments, is_file) {
                    return Some(found);
                }
            }
            _ => {}
        }
    }
    None
}

/// An existing file under a host attachment root or inside an attachment tag means the text still points at this host.
pub fn find_source_attachment_path(
    text: &str,
    roots: &[String],
    is_file: &dyn Fn(&str) -> bool,
) -> Option<String> {
    if let Some(found) =
        find_source_attachment_tag(&codeterm_wire::envelope::parse_envelope(text), is_file)
    {
        return Some(found);
    }
    let decoded = decode_marker_escapes(text);
    for candidate_text in [text, decoded.as_str()] {
        let haystack = normalize_for_match(candidate_text);
        for root in roots {
            let needle = normalize_for_match(root.trim_end_matches(['/', '\\']));
            if needle.is_empty() {
                continue;
            }
            let mut from = 0;
            while let Some(offset) = haystack[from..].find(&needle) {
                let start = from + offset;
                if let Some(found) = existing_path_at(candidate_text, start, needle.len(), is_file)
                {
                    return Some(found);
                }
                from = start + needle.len();
            }
        }
    }
    None
}

pub fn guard_remote_send(
    method: &str,
    path: &str,
    body: &serde_json::Value,
    roots: &[String],
    is_file: &dyn Fn(&str) -> bool,
) -> Result<(), String> {
    if !is_remote_send(method, path) {
        return Ok(());
    }
    let leaks = outbound_texts(body)
        .into_iter()
        .any(|text| find_source_attachment_path(text, roots, is_file).is_some());
    if leaks {
        return Err(SOURCE_PATH_REFUSAL.to_string());
    }
    Ok(())
}

/// Host-side backstop on every remote send leaving this machine.
pub async fn guard_remote_send_on_host(
    method: &str,
    path: &str,
    body: &serde_json::Value,
) -> Result<(), String> {
    if !is_remote_send(method, path) {
        return Ok(());
    }
    let (method, path, body) = (method.to_string(), path.to_string(), body.clone());
    tokio::task::spawn_blocking(move || {
        guard_remote_send(
            &method,
            &path,
            &body,
            &source_attachment_roots(),
            &|candidate| std::path::Path::new(candidate).is_file(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests;

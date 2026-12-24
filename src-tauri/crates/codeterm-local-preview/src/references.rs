use std::collections::HashSet;
use std::path::Path;

use crate::artifact_directive::{
    scan_artifacts, scan_artifacts_with_provenance, untrusted_artifact_segments, ArtifactScan,
    HostArtifactProvenance,
};
use crate::html_preview::{checked_path, extension};
use codeterm_types::agent::chat_types::ChatMsg;
use codeterm_wire::envelope::MessageSegment;

/// The formats a chat draws as a picture.
pub(crate) fn is_shown_image(path: &Path) -> bool {
    matches!(
        extension(path).as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg"
    )
}

/// Pictures a message body names, as path keys. Who may grant them is the caller's decision.
pub fn named_images(body: &str) -> HashSet<String> {
    let scan = scan_artifacts(body, true);
    let cards = scan.cards.into_iter().flat_map(|card| card.paths);
    let mut paths = HashSet::new();
    for path in cards.chain(scan.attachment_paths) {
        insert(&mut paths, &path, None);
    }
    paths.retain(|key| is_shown_image(Path::new(key)));
    paths
}

pub fn path_key(path: &Path) -> String {
    let value = path.to_string_lossy().replace('\\', "/");
    let key = value.strip_prefix("//?/").unwrap_or(&value).to_string();
    if cfg!(windows) {
        key.to_ascii_lowercase()
    } else {
        key
    }
}

fn insert(paths: &mut HashSet<String>, raw: &str, cwd: Option<&str>) {
    if raw.is_empty() || raw != raw.trim() {
        return;
    }
    let path = if raw.to_ascii_lowercase().starts_with("file:") {
        let Ok(url) = url::Url::parse(raw) else {
            return;
        };
        if url.host_str().is_some_and(|host| host != "localhost") {
            return;
        }
        let Ok(path) = url.to_file_path() else {
            return;
        };
        path
    } else {
        let path = Path::new(raw);
        if path.is_absolute() {
            path.to_path_buf()
        } else if let Some(cwd) = cwd {
            Path::new(cwd).join(path)
        } else {
            return;
        }
    };
    if let Ok(path) = checked_path(&path.to_string_lossy()) {
        paths.insert(path_key(&path));
    }
}

pub fn referenced_paths(messages: &[ChatMsg], cwd: Option<&str>) -> HashSet<String> {
    let mut paths = HashSet::new();
    for message in messages {
        let segments = message.segments.as_deref().unwrap_or_default();
        let scan = if untrusted_artifact_segments(segments) {
            ArtifactScan::default()
        } else if let Some(inbound_kind) = message.inbound_kind.as_deref() {
            match segments.split_first() {
                Some((frame @ MessageSegment::Frame { .. }, tail)) if tail.iter().all(|part| matches!(part, MessageSegment::Text { text } if text.trim().is_empty())) =>
                    scan_artifacts_with_provenance(&message.content, &HostArtifactProvenance { inbound_kind, frame }),
                _ => ArtifactScan::default(),
            }
        } else {
            let direct = !segments
                .iter()
                .any(|part| matches!(part, MessageSegment::Frame { .. }));
            scan_artifacts(&message.content, direct)
        };
        for card in scan.cards {
            for path in card.paths {
                insert(&mut paths, &path, None);
            }
        }
        for path in scan.attachment_paths {
            insert(&mut paths, &path, None);
        }
        for attachment in message.attachments.iter().flatten() {
            if let Some(path) = &attachment.path {
                insert(&mut paths, path, None);
            }
        }
        for records in [&message.tool_edits, &message.file_diffs]
            .into_iter()
            .flatten()
        {
            for record in records.as_array().into_iter().flatten() {
                for field in ["path", "movePath", "move_path"] {
                    if let Some(path) = record.get(field).and_then(|value| value.as_str()) {
                        insert(&mut paths, path, cwd);
                    }
                }
            }
        }
        if matches!(message.kind.as_str(), "tool_call" | "tool_result") {
            for location in message
                .tool_locations
                .as_ref()
                .and_then(serde_json::Value::as_array)
                .into_iter()
                .flatten()
            {
                if let Some(path) = location.get("path").and_then(serde_json::Value::as_str) {
                    insert(&mut paths, path, cwd);
                }
            }
        }
        if let Some(result) = &message.tool_rich_result {
            if result.get("kind").and_then(|value| value.as_str()) == Some("image") {
                if let Some(path) = result.get("path").and_then(|value| value.as_str()) {
                    insert(&mut paths, path, None);
                }
            }
        }
    }
    paths
}

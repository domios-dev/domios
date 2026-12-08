//! Structured attachment extraction for `chatBackend` turns (`sendMessage` and
//! `consumeInboundBoundary`). Populates staged `path` and bounded base64 `data`
//! for images when `imagePaths` is declared; when only `filePaths` is declared,
//! images stay as saved file paths in `text` without inline binary payloads.

use crate::attachments::read_complete_file;
use crate::service::messenger::{AgentInput, InputProvenance};
use base64::{prelude::BASE64_STANDARD, Engine};
use codeterm_plugin::chatbackend_provider::inbound::MAX_INBOUND_ATTACHMENTS;
use codeterm_plugin::provider::AttachmentCapabilities;
use codeterm_types::agent::chat_types::ChatAttachment;
use codeterm_wire::envelope::{parse_envelope, MessageSegment};
use std::path::Path;

const MAX_INLINE_IMAGE_RAW_BYTES: u64 = 4 * 1024 * 1024;

fn base64_encoded_len(raw_len: usize) -> usize {
    raw_len.div_ceil(3) * 4
}

pub(in crate::service) fn attachment_mime_type(kind: &str, path: &str) -> &'static str {
    let extension = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match kind {
        "image" => match extension.as_str() {
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "bmp" => "image/bmp",
            "avif" => "image/avif",
            "svg" => "image/svg+xml",
            _ => "image/png",
        },
        "voice" => match extension.as_str() {
            "mp3" => "audio/mpeg",
            "wav" => "audio/wav",
            "ogg" | "oga" => "audio/ogg",
            "m4a" | "mp4" => "audio/mp4",
            "flac" => "audio/flac",
            _ => "audio/webm",
        },
        "text" => "text/plain",
        _ => match extension.as_str() {
            "txt" | "md" | "log" | "csv" | "tsv" | "rs" | "ts" | "tsx" | "js" | "jsx" | "py"
            | "toml" | "yaml" | "yml" | "sh" | "ps1" => "text/plain",
            "json" => "application/json",
            "pdf" => "application/pdf",
            _ => "application/octet-stream",
        },
    }
}

fn collect_segments(segments: Vec<MessageSegment>, out: &mut Vec<(String, String)>) {
    for segment in segments {
        match segment {
            MessageSegment::Attachment { kind, path, .. }
                if kind != "folder" && !path.is_empty() =>
            {
                if out.len() >= MAX_INBOUND_ATTACHMENTS {
                    return;
                }
                if !out.iter().any(|(_, existing)| existing == &path) {
                    out.push((kind, path));
                }
            }
            MessageSegment::Frame { segments, .. } => collect_segments(segments, out),
            _ => {}
        }
    }
}

pub(super) fn extract_attachments(
    input: &AgentInput,
    capabilities: AttachmentCapabilities,
    remaining_data_bytes: &mut usize,
) -> Vec<ChatAttachment> {
    if !capabilities.image_paths && !capabilities.file_paths {
        return Vec::new();
    }
    match input {
        AgentInput::Launch(_) | AgentInput::Shell(_) => return Vec::new(),
        AgentInput::Framed(frame) if frame.provenance() == InputProvenance::Neighbor => {
            return Vec::new();
        }
        _ => {}
    }

    let rendered = input.text();
    let mut found = Vec::new();
    collect_segments(parse_envelope(rendered.as_ref()), &mut found);
    if found.is_empty() {
        return Vec::new();
    }

    let mut attachments = Vec::new();
    for (kind, path) in found {
        if kind == "image" {
            if !capabilities.image_paths {
                continue;
            }
            let mime_type = attachment_mime_type("image", &path);
            let data = read_inline_image_base64(Path::new(&path), remaining_data_bytes);
            attachments.push(ChatAttachment {
                id: format!("attachment:{path}"),
                mime_type: mime_type.into(),
                data,
                url: None,
                path: Some(path),
            });
        } else if capabilities.file_paths {
            let mime_type = attachment_mime_type(&kind, &path);
            attachments.push(ChatAttachment {
                id: format!("attachment:{path}"),
                mime_type: mime_type.into(),
                data: None,
                url: None,
                path: Some(path),
            });
        }
    }
    attachments
}

fn read_inline_image_base64(path: &Path, remaining_data_bytes: &mut usize) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_INLINE_IMAGE_RAW_BYTES {
        return None;
    }
    let raw_len = usize::try_from(meta.len()).ok()?;
    let encoded_len = base64_encoded_len(raw_len);
    if encoded_len > *remaining_data_bytes {
        return None;
    }
    let bytes = read_complete_file(path, MAX_INLINE_IMAGE_RAW_BYTES).ok()?;
    let actual_encoded_len = base64_encoded_len(bytes.len());
    if actual_encoded_len > *remaining_data_bytes {
        return None;
    }
    let encoded = BASE64_STANDARD.encode(bytes);
    *remaining_data_bytes = remaining_data_bytes.saturating_sub(encoded.len());
    Some(encoded)
}

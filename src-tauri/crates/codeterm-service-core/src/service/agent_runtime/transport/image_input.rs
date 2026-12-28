use super::RuntimeFailure;
use crate::attachments::{bucket_dir, save_with_uuid_in, CHAT_ATTACHMENT_EVICTION};
use base64::{prelude::BASE64_STANDARD, Engine};
use codeterm_plugin::{
    agent_runtime::{validate_runtime_size, TurnInput, MAX_RUNTIME_VALUE_BYTES},
    chatbackend_provider::inbound::MAX_INBOUND_ATTACHMENTS,
};
use codeterm_types::agent::chat_types::ChatAttachment;
use codeterm_wire::{
    domios::build_opening_tag,
    envelope::{parse_envelope, FrameKind, MessageSegment},
};
use std::collections::HashSet;
use std::path::Path;

pub(in crate::service) fn validate_path_readable(path: &Path, label: &str) -> Result<(), String> {
    let meta = std::fs::metadata(path)
        .map_err(|_| format!("{label} is missing or unreadable: {}", path.display()))?;
    if meta.is_file() {
        std::fs::File::open(path)
            .map(|_| ())
            .map_err(|_| format!("{label} is unreadable: {}", path.display()))
    } else if meta.is_dir() {
        std::fs::read_dir(path)
            .map(|_| ())
            .map_err(|_| format!("{label} folder is unreadable: {}", path.display()))
    } else {
        Err(format!(
            "{label} is not a regular file or folder: {}",
            path.display()
        ))
    }
}

/// Validates only top-level user attachment tags (never nested forwarded/quoted frames).
/// Loads no file bytes; must run off the async runtime.
pub(in crate::service) fn validate_top_level_attachments_readable(
    text: &str,
) -> Result<(), String> {
    if !text.contains("<domios") {
        return Ok(());
    }
    for segment in parse_envelope(text) {
        if let MessageSegment::Attachment { kind, path, .. } = segment {
            if path.is_empty() || matches!(kind.as_str(), "quote" | "voice") {
                continue;
            }
            let label = match kind.as_str() {
                "image" => "Image attachment",
                "folder" => "Folder attachment",
                _ => "Attachment",
            };
            validate_path_readable(Path::new(&path), label)?;
        }
    }
    Ok(())
}

fn collect_existing_paths(segments: Vec<MessageSegment>, out: &mut HashSet<String>) {
    for segment in segments {
        match segment {
            MessageSegment::Attachment { path, .. } if !path.is_empty() => {
                out.insert(path);
            }
            MessageSegment::Frame { segments, .. } => collect_existing_paths(segments, out),
            _ => {}
        }
    }
}

fn attachment_kind(mime_type: &str) -> &'static str {
    let lower = mime_type.trim().to_ascii_lowercase();
    if lower.starts_with("image/") {
        "image"
    } else if lower.starts_with("audio/") {
        "voice"
    } else {
        "file"
    }
}

fn ext_from_mime(mime_type: &str) -> &'static str {
    let base = mime_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match base.as_str() {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/bmp" => "bmp",
        "image/avif" => "avif",
        "image/svg+xml" => "svg",
        "application/pdf" => "pdf",
        "text/plain" => "txt",
        "application/json" => "json",
        "audio/mpeg" => "mp3",
        "audio/wav" => "wav",
        "audio/ogg" => "ogg",
        "audio/mp4" => "m4a",
        "audio/flac" => "flac",
        "audio/webm" => "webm",
        _ => "bin",
    }
}

fn strip_data_url_prefix(encoded: &str) -> &str {
    if let Some(rest) = encoded.strip_prefix("data:") {
        if let Some(comma) = rest.find(',') {
            if rest[..comma].to_ascii_lowercase().ends_with(";base64") {
                return &rest[comma + 1..];
            }
        }
    }
    encoded
}

fn attachment_tag(kind: &str, path: &str) -> String {
    let open = build_opening_tag(&[("type", "attachment"), ("kind", kind), ("path", path)]);
    format!("{} />", open.trim_end_matches('>'))
}

fn append_tag(text: &mut String, tag: &str) {
    if !text.is_empty() && !text.ends_with([' ', '\n', '\t']) {
        text.push(' ');
    }
    text.push_str(tag);
}

fn image_mime_type(path: &str) -> &'static str {
    match Path::new(path)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        Some("avif") => "image/avif",
        Some("svg") => "image/svg+xml",
        _ => "image/png",
    }
}

fn collect_local_image_attachments(
    segments: Vec<MessageSegment>,
    seen: &mut HashSet<String>,
    out: &mut Vec<ChatAttachment>,
) {
    for segment in segments {
        if out.len() >= MAX_INBOUND_ATTACHMENTS {
            return;
        }
        match segment {
            MessageSegment::Attachment { kind, path, .. }
                if kind == "image" && !path.is_empty() =>
            {
                if !seen.contains(&path)
                    && std::fs::metadata(&path).is_ok_and(|meta| meta.is_file())
                {
                    seen.insert(path.clone());
                    out.push(ChatAttachment {
                        id: format!("attachment:{path}"),
                        mime_type: image_mime_type(&path).into(),
                        data: None,
                        url: None,
                        path: Some(path),
                    });
                }
            }
            MessageSegment::Frame { kind, segments, .. } if kind != FrameKind::Neighbor => {
                collect_local_image_attachments(segments, seen, out);
            }
            _ => {}
        }
    }
}

/// Ensures every attachment travels as a `<domios type="attachment" ... path="..." />` tag
/// in `input.text` with zero bytes in `input.attachments`. Data-only attachments are staged to
/// the shared chat upload bucket first. When `local_image_paths` is set, fills `input.attachments`
/// with path-only descriptors for existing image files found by `parse_envelope` (metadata only,
/// no file reads; vanished files stay as tags in text without failing the turn).
pub(super) fn prepare_turn_input(
    input: TurnInput,
    local_image_paths: bool,
) -> Result<TurnInput, RuntimeFailure> {
    prepare_turn_input_in(input, local_image_paths, &bucket_dir("chat"))
}

pub(super) fn prepare_turn_input_in(
    mut input: TurnInput,
    local_image_paths: bool,
    staging_dir: &Path,
) -> Result<TurnInput, RuntimeFailure> {
    if !input.attachments.is_empty() {
        let mut existing = HashSet::new();
        collect_existing_paths(parse_envelope(&input.text), &mut existing);
        for attachment in std::mem::take(&mut input.attachments) {
            let kind = attachment_kind(&attachment.mime_type);
            if let Some(path) = attachment
                .path
                .as_deref()
                .map(str::trim)
                .filter(|path| !path.is_empty())
            {
                validate_path_readable(Path::new(path), "Attachment")
                    .map_err(RuntimeFailure::Refused)?;
                if existing.insert(path.to_owned()) {
                    append_tag(&mut input.text, &attachment_tag(kind, path));
                }
                continue;
            }
            if let Some(encoded) = attachment
                .data
                .as_deref()
                .map(str::trim)
                .filter(|data| !data.is_empty())
            {
                let raw = strip_data_url_prefix(encoded);
                let bytes = BASE64_STANDARD.decode(raw).map_err(|_| {
                    RuntimeFailure::Refused("Attachment data is not valid base64".into())
                })?;
                if bytes.is_empty() {
                    return Err(RuntimeFailure::Refused("Attachment data is empty".into()));
                }
                let staged = save_with_uuid_in(
                    staging_dir,
                    ext_from_mime(&attachment.mime_type),
                    &bytes,
                    CHAT_ATTACHMENT_EVICTION,
                )
                .map_err(|reason| {
                    RuntimeFailure::Refused(format!("Attachment was not sent: {reason}"))
                })?;
                let path = codeterm_paths::simplified_path(&staged)
                    .to_string_lossy()
                    .into_owned();
                if existing.insert(path.clone()) {
                    append_tag(&mut input.text, &attachment_tag(kind, &path));
                }
                continue;
            }
            return Err(RuntimeFailure::Refused(
                "Attachment has neither a local path nor data".into(),
            ));
        }
    }
    if local_image_paths && input.text.contains("<domios") {
        let mut seen = HashSet::new();
        collect_local_image_attachments(
            parse_envelope(&input.text),
            &mut seen,
            &mut input.attachments,
        );
    }
    validate_runtime_size(&input, MAX_RUNTIME_VALUE_BYTES).map_err(|_| {
        RuntimeFailure::Refused("Turn input exceeds runtime payload size limit.".into())
    })?;
    Ok(input)
}

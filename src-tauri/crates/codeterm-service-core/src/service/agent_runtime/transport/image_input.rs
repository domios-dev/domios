use super::RuntimeFailure;
use crate::attachments::{save_with_uuid, EvictionPolicy, CHAT_UPLOAD_CACHE_BYTES};
use base64::{prelude::BASE64_STANDARD, Engine};
use codeterm_plugin::agent_runtime::{validate_runtime_size, TurnInput, MAX_RUNTIME_VALUE_BYTES};
use codeterm_wire::{
    domios::build_opening_tag,
    envelope::{parse_envelope, MessageSegment},
};
use std::collections::HashSet;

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

/// Ensures every attachment travels only as a `<domios type="attachment" ... path="..." />` tag
/// in `input.text` with zero bytes in `input.attachments`. Data-only attachments are staged to
/// the shared chat upload bucket first.
pub(super) fn prepare_turn_input(mut input: TurnInput) -> Result<TurnInput, RuntimeFailure> {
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
                let staged = save_with_uuid(
                    "chat",
                    ext_from_mime(&attachment.mime_type),
                    &bytes,
                    EvictionPolicy::MaxBytes(CHAT_UPLOAD_CACHE_BYTES),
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
    validate_runtime_size(&input, MAX_RUNTIME_VALUE_BYTES).map_err(|_| {
        RuntimeFailure::Refused("Turn input exceeds runtime payload size limit.".into())
    })?;
    Ok(input)
}

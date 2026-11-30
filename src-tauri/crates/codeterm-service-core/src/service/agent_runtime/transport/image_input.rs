use super::{submit_operation, RuntimeFailure};
use crate::attachments::{read_complete_file, validate_complete_file, CHAT_UPLOAD_CACHE_BYTES};
use crate::service::image_attachments::MAX_SOURCE_BYTES;
use base64::{prelude::BASE64_STANDARD, Engine};
use codeterm_plugin::agent_runtime::{
    validate_runtime_size, ClaimedSend, RuntimeContext, TurnInput, MAX_RUNTIME_STATE_BYTES,
    MAX_RUNTIME_VALUE_BYTES,
};
use codeterm_wire::envelope::{parse_envelope_spans, MessageSegment};
use std::collections::HashMap;
use std::io::Write;
use std::ops::Range;
use std::path::Path;

pub(super) const MAX_INLINE_IMAGE_BYTES: usize = 512 * 1024;
// The response hook also takes plan state and an RPC reply.
const RESPONSE_HEADROOM: usize = MAX_RUNTIME_STATE_BYTES + 64 * 1024;
// Covers `,"data":""` JSON key/punctuation overhead per inlined attachment.
const INLINE_JSON_OVERHEAD: usize = 16;

enum InlineSource {
    Raw(Vec<u8>),
    Encoded(String),
}

struct InlineCandidate {
    index: usize,
    encoded_len: usize,
    source: InlineSource,
}

fn base64_encoded_len(raw_len: usize) -> usize {
    raw_len.div_ceil(3) * 4
}

fn base64_decoded_len(encoded: &str) -> usize {
    let trimmed = encoded.trim_end_matches('=');
    (trimmed.len() * 3) / 4
}

pub(super) fn prepare_image_input(
    mut input: TurnInput,
    local_paths: bool,
    context: RuntimeContext,
    thread: &str,
    send_id: &str,
    pad_inbox: Option<&Path>,
) -> Result<TurnInput, RuntimeFailure> {
    let mut remaining = if local_paths {
        CHAT_UPLOAD_CACHE_BYTES
    } else {
        MAX_RUNTIME_VALUE_BYTES as u64
    };
    let mut image_source_bytes = MAX_SOURCE_BYTES;
    let mut inline_candidates = Vec::new();
    let mut stage_indices = Vec::new();

    for (index, attachment) in input.attachments.iter_mut().enumerate() {
        let image = attachment.mime_type.starts_with("image/");
        let audio = attachment.mime_type.starts_with("audio/");
        if !(image || audio) {
            continue;
        }
        let label = if audio { "Audio" } else { "Image" };
        let fail = |reason| RuntimeFailure::Refused(format!("{label} was not sent: {reason}"));

        if audio {
            if attachment.data.is_some() {
                continue;
            }
            let path = attachment.path.as_deref().map(Path::new).ok_or_else(|| {
                RuntimeFailure::Refused("Audio attachment path is unavailable".into())
            })?;
            if local_paths {
                remaining -= validate_complete_file(path, remaining).map_err(fail)?;
            } else {
                let bytes = read_complete_file(path, remaining).map_err(fail)?;
                remaining -= bytes.len() as u64;
                attachment.data = Some(BASE64_STANDARD.encode(bytes));
            }
            continue;
        }

        if local_paths {
            if let Some(encoded) = attachment.data.as_deref() {
                if base64_decoded_len(encoded) > MAX_INLINE_IMAGE_BYTES && attachment.path.is_some()
                {
                    attachment.data = None;
                    let path = Path::new(attachment.path.as_deref().unwrap_or_default());
                    remaining -= validate_complete_file(path, remaining).map_err(fail)?;
                }
                continue;
            }
            let path = attachment.path.as_deref().map(Path::new).ok_or_else(|| {
                RuntimeFailure::Refused("Image attachment path is unavailable".into())
            })?;
            remaining -= validate_complete_file(path, remaining).map_err(fail)?;
            continue;
        }

        if let Some(encoded) = attachment.data.take() {
            if attachment.path.is_none() {
                attachment.data = Some(encoded);
                continue;
            }
            let raw_len = base64_decoded_len(&encoded);
            if raw_len > MAX_INLINE_IMAGE_BYTES {
                let path = Path::new(attachment.path.as_deref().unwrap_or_default());
                image_source_bytes -=
                    validate_complete_file(path, image_source_bytes).map_err(fail)?;
                stage_indices.push(index);
            } else {
                let encoded_len = encoded.len();
                inline_candidates.push(InlineCandidate {
                    index,
                    encoded_len,
                    source: InlineSource::Encoded(encoded),
                });
            }
            continue;
        }

        let path = attachment.path.as_deref().map(Path::new).ok_or_else(|| {
            RuntimeFailure::Refused("Image attachment path is unavailable".into())
        })?;
        let small_file = std::fs::metadata(path).ok().is_some_and(|meta| {
            meta.is_file() && meta.len() > 0 && meta.len() <= MAX_INLINE_IMAGE_BYTES as u64
        });
        if small_file {
            let limit = image_source_bytes.min(MAX_INLINE_IMAGE_BYTES as u64);
            let bytes = read_complete_file(path, limit).map_err(fail)?;
            image_source_bytes -= bytes.len() as u64;
            let encoded_len = base64_encoded_len(bytes.len());
            inline_candidates.push(InlineCandidate {
                index,
                encoded_len,
                source: InlineSource::Raw(bytes),
            });
        } else {
            let size = validate_complete_file(path, image_source_bytes).map_err(fail)?;
            image_source_bytes -= size;
            if size <= MAX_INLINE_IMAGE_BYTES as u64 {
                let bytes =
                    read_complete_file(path, MAX_INLINE_IMAGE_BYTES as u64).map_err(fail)?;
                let encoded_len = base64_encoded_len(bytes.len());
                inline_candidates.push(InlineCandidate {
                    index,
                    encoded_len,
                    source: InlineSource::Raw(bytes),
                });
            } else {
                stage_indices.push(index);
            }
        }
    }

    let mut staged_map = HashMap::new();
    if !stage_indices.is_empty() {
        stage_attachments(&mut input, &stage_indices, pad_inbox, &mut staged_map);
    }

    if !inline_candidates.is_empty() {
        let mut budget = dynamic_inline_budget(&input, &context, thread, send_id);
        // Inline smallest originals first so as many small images fit as possible.
        inline_candidates.sort_unstable_by_key(|candidate| candidate.encoded_len);
        let mut inlined_indices = Vec::new();
        let mut overflow_indices = Vec::new();
        for candidate in inline_candidates {
            let cost = candidate.encoded_len.saturating_add(INLINE_JSON_OVERHEAD);
            if cost <= budget {
                let encoded = match candidate.source {
                    InlineSource::Raw(bytes) => BASE64_STANDARD.encode(bytes),
                    InlineSource::Encoded(encoded) => encoded,
                };
                input.attachments[candidate.index].data = Some(encoded);
                budget -= cost;
                inlined_indices.push(candidate.index);
            } else {
                input.attachments[candidate.index].data = None;
                overflow_indices.push(candidate.index);
            }
        }
        if !overflow_indices.is_empty() {
            stage_attachments(&mut input, &overflow_indices, pad_inbox, &mut staged_map);
            while !inlined_indices.is_empty()
                && exceeds_combined_budget(&input, &context, thread, send_id)
            {
                if let Some(idx) = inlined_indices.pop() {
                    input.attachments[idx].data = None;
                    stage_attachments(&mut input, &[idx], pad_inbox, &mut staged_map);
                }
            }
        }
    }

    validate_runtime_size(&input, MAX_RUNTIME_VALUE_BYTES).map_err(|_| {
        RuntimeFailure::Refused("Turn input exceeds runtime payload size limit.".into())
    })?;
    Ok(input)
}

fn combined_size(
    input: &TurnInput,
    context: &RuntimeContext,
    thread: &str,
    send_id: &str,
) -> Option<usize> {
    let operation = submit_operation(context, thread, send_id, input.clone());
    let mut budget_context = context.clone();
    budget_context.claimed_sends.push(ClaimedSend {
        send_id: send_id.into(),
        thread_id: thread.into(),
        input: input.clone(),
    });
    serde_json::to_vec(&(budget_context, operation))
        .ok()
        .map(|bytes| bytes.len())
}

fn dynamic_inline_budget(
    input: &TurnInput,
    context: &RuntimeContext,
    thread: &str,
    send_id: &str,
) -> usize {
    let Some(baseline_size) = combined_size(input, context, thread, send_id) else {
        return 0;
    };
    // Each base64 string appears in both the claim and the submit operation.
    MAX_RUNTIME_VALUE_BYTES.saturating_sub(RESPONSE_HEADROOM.saturating_add(baseline_size)) / 2
}

fn exceeds_combined_budget(
    input: &TurnInput,
    context: &RuntimeContext,
    thread: &str,
    send_id: &str,
) -> bool {
    combined_size(input, context, thread, send_id).map_or(true, |size| {
        size.saturating_add(RESPONSE_HEADROOM) > MAX_RUNTIME_VALUE_BYTES
    })
}

fn stage_attachments(
    input: &mut TurnInput,
    indices: &[usize],
    pad_inbox: Option<&Path>,
    staged_map: &mut HashMap<String, String>,
) {
    let Some(inbox) = pad_inbox else {
        return;
    };
    let mut newly_rewritten = HashMap::new();
    for &index in indices {
        let Some(old_path) = input.attachments[index].path.clone() else {
            continue;
        };
        let target_path = if let Some(existing) = staged_map.get(&old_path) {
            existing.clone()
        } else {
            match stage_file_into_inbox(Path::new(&old_path), inbox) {
                Ok(staged) => {
                    staged_map.insert(old_path.clone(), staged.clone());
                    staged
                }
                Err(error) => {
                    log::warn!(
                        "[image-input] failed to stage {} into Agent Pad inbox {}: {error}; falling back to original path",
                        old_path,
                        inbox.display()
                    );
                    continue;
                }
            }
        };
        if target_path != old_path {
            input.attachments[index].path = Some(target_path.clone());
            newly_rewritten.insert(old_path, target_path);
        }
    }
    if !newly_rewritten.is_empty() {
        input.text = rewrite_attachment_paths(&input.text, &newly_rewritten);
    }
}

fn stage_file_into_inbox(source: &Path, inbox: &Path) -> Result<String, String> {
    std::fs::create_dir_all(inbox).map_err(|error| error.to_string())?;
    let canonical_inbox = inbox.canonicalize().map_err(|error| error.to_string())?;
    let canonical_source = source.canonicalize().map_err(|error| error.to_string())?;
    if canonical_source.starts_with(&canonical_inbox) && canonical_source != canonical_inbox {
        // Already inside this tab's Agent Pad inbox; reuse in place without duplicating.
        return Ok(codeterm_paths::simplified_path(&canonical_source)
            .to_string_lossy()
            .into_owned());
    }
    let name = staged_filename(source);
    let target = canonical_inbox.join(&name);
    let mut src = std::fs::File::open(&canonical_source).map_err(|error| error.to_string())?;
    let mut temp =
        tempfile::NamedTempFile::new_in(&canonical_inbox).map_err(|error| error.to_string())?;
    std::io::copy(&mut src, temp.as_file_mut()).map_err(|error| error.to_string())?;
    temp.as_file_mut()
        .flush()
        .map_err(|error| error.to_string())?;
    temp.persist(&target).map_err(|error| error.to_string())?;
    Ok(codeterm_paths::simplified_path(&target)
        .to_string_lossy()
        .into_owned())
}

fn staged_filename(source: &Path) -> String {
    let raw_stem = source
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("image");
    let mut stem = String::new();
    let mut prev_dash = false;
    for ch in raw_stem.chars() {
        if stem.len() >= 48 {
            break;
        }
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            stem.push(ch);
            prev_dash = false;
        } else if !prev_dash && !stem.is_empty() {
            stem.push('-');
            prev_dash = true;
        }
    }
    let stem = stem.trim_matches(['-', '_']);
    let stem = if stem.is_empty() { "image" } else { stem };

    let raw_ext = source
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    let ext: String = raw_ext
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .take(16)
        .map(|ch| ch.to_ascii_lowercase())
        .collect();

    let id = uuid::Uuid::new_v4().simple();
    if ext.is_empty() {
        format!("image-{id}-{stem}")
    } else {
        format!("image-{id}-{stem}.{ext}")
    }
}

fn rewrite_attachment_paths(text: &str, rewrites: &HashMap<String, String>) -> String {
    let mut result = String::new();
    let mut cursor = 0;
    for item in parse_envelope_spans(text) {
        match item.segment {
            MessageSegment::Attachment { kind, path, .. } if kind == "image" => {
                let Some(new_path) = rewrites.get(&path) else {
                    continue;
                };
                let raw = &text[item.span.clone()];
                let Some(updated) = replace_path_attribute(raw, new_path) else {
                    continue;
                };
                result.push_str(&text[cursor..item.span.start]);
                result.push_str(&updated);
                cursor = item.span.end;
            }
            MessageSegment::Frame { segments, .. } if !segments.is_empty() => {
                let frame = &text[item.span.clone()];
                let Some(inner_range) = frame_inner_range(frame) else {
                    continue;
                };
                let inner = &frame[inner_range.clone()];
                let rewritten = rewrite_attachment_paths(inner, rewrites);
                if rewritten != inner {
                    result.push_str(&text[cursor..item.span.start]);
                    result.push_str(&frame[..inner_range.start]);
                    result.push_str(&rewritten);
                    result.push_str(&frame[inner_range.end..]);
                    cursor = item.span.end;
                }
            }
            _ => {}
        }
    }
    if cursor == 0 {
        return text.to_string();
    }
    result.push_str(&text[cursor..]);
    result
}

fn frame_inner_range(frame: &str) -> Option<Range<usize>> {
    let close = codeterm_wire::domios::DOMIOS_CLOSE_TAG;
    if !frame.starts_with("<domios") || !frame.ends_with(close) {
        return None;
    }
    let mut quoted = false;
    let mut opening_end = None;
    for (index, ch) in frame.char_indices() {
        match ch {
            '"' => quoted = !quoted,
            '>' if !quoted => {
                opening_end = Some(index + 1);
                break;
            }
            _ => {}
        }
    }
    let start = opening_end?;
    let end = frame.len().checked_sub(close.len())?;
    (start <= end).then_some(start..end)
}

fn replace_path_attribute(raw: &str, new_path: &str) -> Option<String> {
    if !raw.starts_with("<domios ") || !raw.ends_with("/>") {
        return None;
    }
    let bytes = raw.as_bytes();
    let end = raw.len() - 2;
    let mut i = "<domios ".len();
    while i < end {
        while i < end && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= end {
            break;
        }
        let name_start = i;
        while i < end && !bytes[i].is_ascii_whitespace() && bytes[i] != b'=' {
            i += 1;
        }
        let name = &raw[name_start..i];
        while i < end && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= end || bytes[i] != b'=' {
            continue;
        }
        i += 1;
        while i < end && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let value_start = i;
        let value_end = if i < end && bytes[i] == b'"' {
            i += 1;
            while i < end && bytes[i] != b'"' {
                i += 1;
            }
            if i < end {
                i += 1;
            }
            i
        } else {
            while i < end && !bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            i
        };
        if name == "path" {
            let encoded = codeterm_wire::domios::build_opening_tag(&[("path", new_path)]);
            let attr_value = encoded.strip_prefix("<domios path=")?.strip_suffix('>')?;
            let mut out = String::with_capacity(raw.len() + attr_value.len());
            out.push_str(&raw[..value_start]);
            out.push_str(attr_value);
            out.push_str(&raw[value_end..]);
            return Some(out);
        }
    }
    None
}

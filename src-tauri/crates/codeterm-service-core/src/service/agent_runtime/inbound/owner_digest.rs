//! Expands a stored or replayed host-generated owner `inbound-digest` row back into its
//! individual owner `ChatMsg` rows so reload and cross-device reads show each owner bubble
//! in arrival order, never the raw `"System · inbound-digest"` wrapper.
//!
//! Resolution order:
//! 1. Prefer the host's persisted digest membership record for `(provider, session)` when present.
//! 2. Without it, expand only when every section parses unambiguously as host UUID owner sections.
//! 3. Agent-envelope, mixed, and opaque digests stay untouched so agent text never becomes owner text.
//! 4. Ambiguous owner-shaped digests stay one owner bubble with readable text, never split by guess.

use codeterm_types::agent::chat_types::{ChatAttachment, ChatMsg};
use codeterm_wire::envelope::{
    parse_envelope, parse_envelope_without_frames, FrameKind, MessageSegment,
    ENVELOPE_GRAMMAR_VERSION,
};
use std::collections::HashSet;

mod origin;
pub(crate) use origin::{record_owner_batch, record_single_owner};

const DIGEST_CONTEXT: &str = "inbound-digest";
const DIGEST_PREAMBLE: &str =
    "Domios queued these messages in arrival order. Handle each message in this turn.\n";
const OWNER_PREFIX: &str = "From your owner:\n";

struct DigestMember {
    send_id: String,
    body: String,
}

enum DigestResolution {
    KeepSystem,
    OwnerBatch(Vec<DigestMember>),
    SingleOwner(String),
}

fn valid_header_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b':' | b'.'))
}

fn parse_header_line(line: &str) -> Option<(usize, usize, &str)> {
    let rest = line.strip_prefix("--- message ")?.strip_suffix(" ---")?;
    let (counts, id_part) = rest.split_once(" id=")?;
    let (index_raw, total_raw) = counts.split_once('/')?;
    let index = index_raw.parse::<usize>().ok()?;
    let total = total_raw.parse::<usize>().ok()?;
    if total == 0 || index == 0 || index > total || !valid_header_id(id_part) {
        return None;
    }
    Some((index, total, id_part))
}

fn extract_digest_body(row: &ChatMsg) -> Option<String> {
    if row.kind != "user" {
        return None;
    }
    if row.inbound_kind.as_deref() == Some("system")
        && row.from_context.as_deref() == Some(DIGEST_CONTEXT)
    {
        return Some(row.content.clone());
    }
    if row.inbound_kind.is_some() {
        return None;
    }
    if let Some(segments) = row.segments.as_deref() {
        if let [MessageSegment::Frame {
            kind: FrameKind::System,
            from,
            attrs,
            body,
            tip: None,
            ..
        }] = segments
        {
            if from == "system" && attrs.get("context").map(String::as_str) == Some(DIGEST_CONTEXT)
            {
                return Some(body.clone());
            }
        }
        return None;
    }
    if !row.content.contains(DIGEST_CONTEXT) {
        return None;
    }
    let segments = parse_envelope(&row.content);
    let [MessageSegment::Frame {
        kind: FrameKind::System,
        from,
        attrs,
        body,
        tip: None,
        ..
    }] = segments.as_slice()
    else {
        return None;
    };
    if from != "system" || attrs.get("context").map(String::as_str) != Some(DIGEST_CONTEXT) {
        return None;
    }
    Some(body.clone())
}

fn readable_fallback_text(body: &str) -> String {
    let normalized = if body.contains('\r') {
        body.replace("\r\n", "\n")
    } else {
        body.to_owned()
    };
    normalized
        .strip_prefix(DIGEST_PREAMBLE)
        .unwrap_or(&normalized)
        .trim_start_matches('\n')
        .trim_end_matches('\n')
        .to_owned()
}

fn classify_without_record(body: &str) -> DigestResolution {
    let normalized;
    let body = if body.contains('\r') {
        normalized = body.replace("\r\n", "\n");
        normalized.as_str()
    } else {
        body
    };
    let Some(rest) = body
        .strip_prefix(DIGEST_PREAMBLE)
        .and_then(|after| after.strip_prefix('\n'))
    else {
        return DigestResolution::KeepSystem;
    };

    let mut headers: Vec<(usize, usize, usize, usize, &str)> = Vec::new();
    let mut offset = 0;
    for raw_line in rest.split_inclusive('\n') {
        let line_end = offset + raw_line.len();
        let line = raw_line.strip_suffix('\n').unwrap_or(raw_line);
        if let Some((index, total, send_id)) = parse_header_line(line) {
            headers.push((offset, line_end, index, total, send_id));
        }
        offset = line_end;
    }
    if headers.is_empty() {
        return DigestResolution::KeepSystem;
    }

    // Never turn an agent-envelope or mixed digest into owner bubbles.
    let mut saw_owner_section = false;
    for &(_, content_start, _, _, _) in &headers {
        let after = &rest[content_start..];
        if after.trim_start().starts_with("<domios ") {
            return DigestResolution::KeepSystem;
        }
        if after.starts_with(OWNER_PREFIX) {
            saw_owner_section = true;
        }
    }
    if !saw_owner_section {
        return DigestResolution::KeepSystem;
    }

    let fallback = || DigestResolution::SingleOwner(readable_fallback_text(body));
    let expected_total = headers[0].3;
    if expected_total < 2 || headers.len() != expected_total || headers[0].0 != 0 {
        return fallback();
    }
    let mut seen_ids = HashSet::with_capacity(expected_total);
    let mut members = Vec::with_capacity(expected_total);
    for (slot, &(_, content_start, index, total, send_id)) in headers.iter().enumerate() {
        if total != expected_total
            || index != slot + 1
            || uuid::Uuid::parse_str(send_id).is_err()
            || !seen_ids.insert(send_id)
        {
            return fallback();
        }
        let is_last = slot + 1 == expected_total;
        let raw_section = if is_last {
            rest[content_start..]
                .strip_suffix('\n')
                .unwrap_or(&rest[content_start..])
        } else {
            let next_start = headers[slot + 1].0;
            // `inbound::section` terminates every message with `\n` and starts the next header with `\n`.
            let Some(section) = rest[content_start..next_start].strip_suffix("\n\n") else {
                return fallback();
            };
            section
        };
        let Some(owner_body) = raw_section.strip_prefix(OWNER_PREFIX) else {
            return fallback();
        };
        members.push(DigestMember {
            send_id: send_id.to_owned(),
            body: owner_body.to_owned(),
        });
    }
    DigestResolution::OwnerBatch(members)
}

fn resolve_digest(row: &ChatMsg, store: Option<&origin::DigestOriginStore>) -> DigestResolution {
    let Some(body) = extract_digest_body(row) else {
        return DigestResolution::KeepSystem;
    };
    if let Some(entry) = store.and_then(|records| records.lookup(&body)) {
        return match entry {
            origin::RecordedEntry::OwnerBatch { members, .. } => DigestResolution::OwnerBatch(
                members
                    .iter()
                    .map(|member| DigestMember {
                        send_id: member.send_id.clone(),
                        body: member.body.clone(),
                    })
                    .collect(),
            ),
            origin::RecordedEntry::SingleOwner { content, .. } => {
                DigestResolution::SingleOwner(content.clone())
            }
        };
    }
    classify_without_record(&body)
}

fn owner_segments(body: &str) -> Vec<MessageSegment> {
    parse_envelope_without_frames(body)
}

/// Counts media attachment markers per member matching `transport::turn_input`'s deduplication.
fn member_attachment_counts<'a>(members: impl Iterator<Item = &'a str>) -> Vec<usize> {
    let mut seen_paths = HashSet::new();
    members
        .map(|body| {
            let mut count = 0;
            for segment in parse_envelope_without_frames(body) {
                if let MessageSegment::Attachment { kind, path, .. } = segment {
                    if (kind == "image" || kind == "voice")
                        && !path.is_empty()
                        && seen_paths.insert(path)
                    {
                        count += 1;
                    }
                }
            }
            count
        })
        .collect()
}

fn distribute_attachments(
    attachments: Option<Vec<ChatAttachment>>,
    members: &[DigestMember],
) -> (
    Vec<Option<Vec<ChatAttachment>>>,
    Option<Vec<ChatAttachment>>,
) {
    distribute_input_attachments(
        attachments,
        members.iter().map(|member| member.body.as_str()),
    )
}

pub(crate) fn distribute_input_attachments<'a>(
    attachments: Option<Vec<ChatAttachment>>,
    bodies: impl Iterator<Item = &'a str>,
) -> (
    Vec<Option<Vec<ChatAttachment>>>,
    Option<Vec<ChatAttachment>>,
) {
    let counts = member_attachment_counts(bodies);
    let empty = || vec![None; counts.len()];
    let Some(list) = attachments.filter(|items| !items.is_empty()) else {
        return (empty(), None);
    };
    let expected_total: usize = counts.iter().sum();
    if list.len() != expected_total {
        // Never guess which member owns an unmatched attachment block; surface once neutrally at batch end.
        return (empty(), Some(list));
    }
    let mut iter = list.into_iter();
    let assigned = counts
        .into_iter()
        .map(|count| {
            if count == 0 {
                None
            } else {
                Some(iter.by_ref().take(count).collect())
            }
        })
        .collect();
    (assigned, None)
}

pub(crate) fn extract_single_owner_lookalike_body(text: &str) -> Option<String> {
    if !text.contains(DIGEST_CONTEXT) {
        return None;
    }
    let segments = parse_envelope(text);
    let [MessageSegment::Frame {
        kind: FrameKind::System,
        from,
        attrs,
        body,
        tip: None,
        ..
    }] = segments.as_slice()
    else {
        return None;
    };
    if from == "system" && attrs.get("context").map(String::as_str) == Some(DIGEST_CONTEXT) {
        Some(body.clone())
    } else {
        None
    }
}

/// Expands any host-generated owner `inbound-digest` user rows into their individual owner
/// `ChatMsg` rows in arrival order, preserving `runtime_source_item_id` on the head row.
#[cfg(test)]
pub(crate) fn expand_rows(rows: Vec<ChatMsg>) -> Vec<ChatMsg> {
    expand_rows_with_store(rows, None)
}

/// Session-aware variant that prefers the host's persisted digest membership record when present.
pub(crate) fn expand_rows_for_session(
    provider: Option<&str>,
    session: Option<&str>,
    rows: Vec<ChatMsg>,
) -> Vec<ChatMsg> {
    let has_candidate = rows.iter().any(is_candidate_row);
    if !has_candidate {
        return rows;
    }
    let store = origin::load_for_session(provider, session);
    expand_rows_with_store(rows, store.as_ref())
}

fn is_candidate_row(row: &ChatMsg) -> bool {
    row.kind == "user"
        && ((row.inbound_kind.is_none() && row.content.contains(DIGEST_CONTEXT))
            || (row.inbound_kind.as_deref() == Some("system")
                && row.from_context.as_deref() == Some(DIGEST_CONTEXT)))
}

fn expand_rows_with_store(
    rows: Vec<ChatMsg>,
    store: Option<&origin::DigestOriginStore>,
) -> Vec<ChatMsg> {
    if !rows.iter().any(is_candidate_row) {
        return rows;
    }
    let first_seq = rows.first().map_or(0, |row| row.seq);
    let mut expanded_any = false;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        match resolve_digest(&row, store) {
            DigestResolution::KeepSystem => {
                out.push(row);
            }
            DigestResolution::SingleOwner(content) => {
                expanded_any = true;
                let segments = owner_segments(&content);
                out.push(ChatMsg {
                    id: row.id,
                    seq: row.seq,
                    kind: "user".into(),
                    content,
                    segments: Some(segments),
                    segments_version: Some(ENVELOPE_GRAMMAR_VERSION),
                    timestamp: row.timestamp,
                    tool_flow_id: row.tool_flow_id,
                    attachments: row.attachments,
                    runtime_source_item_id: row.runtime_source_item_id,
                    source_record: row.source_record,
                    ..Default::default()
                });
            }
            DigestResolution::OwnerBatch(members) => {
                expanded_any = true;
                let provider_id = row
                    .runtime_source_item_id
                    .clone()
                    .unwrap_or_else(|| row.id.clone());
                let (attachments, unassigned) =
                    distribute_attachments(row.attachments.clone(), &members);
                for (idx, (member, member_attachments)) in
                    members.into_iter().zip(attachments).enumerate()
                {
                    let segments = owner_segments(&member.body);
                    out.push(ChatMsg {
                        id: member.send_id,
                        seq: row.seq,
                        kind: "user".into(),
                        content: member.body,
                        segments: Some(segments),
                        segments_version: Some(ENVELOPE_GRAMMAR_VERSION),
                        timestamp: row.timestamp.clone(),
                        tool_flow_id: row.tool_flow_id.clone(),
                        attachments: member_attachments,
                        runtime_source_item_id: (idx == 0).then(|| provider_id.clone()),
                        source_record: row.source_record.clone(),
                        ..Default::default()
                    });
                }
                if let Some(unassigned) = unassigned {
                    out.push(ChatMsg {
                        id: format!("{provider_id}:attachments"),
                        seq: row.seq,
                        kind: "user".into(),
                        content: String::new(),
                        segments: Some(Vec::new()),
                        segments_version: Some(ENVELOPE_GRAMMAR_VERSION),
                        timestamp: row.timestamp,
                        tool_flow_id: row.tool_flow_id,
                        attachments: Some(unassigned),
                        source_record: row.source_record,
                        ..Default::default()
                    });
                }
            }
        }
    }
    if expanded_any {
        let mut ordinals = std::collections::HashMap::new();
        for (offset, row) in out.iter_mut().enumerate() {
            row.seq = first_seq + offset as i64;
            if let Some(codeterm_types::agent::delivery::SourceRecord::Jsonl {
                incarnation,
                record_start,
                record_row,
            }) = &mut row.source_record
            {
                let next = ordinals
                    .entry((incarnation.clone(), *record_start))
                    .or_insert(*record_row);
                *record_row = (*record_row).max(*next);
                *next = record_row.saturating_add(1);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests;

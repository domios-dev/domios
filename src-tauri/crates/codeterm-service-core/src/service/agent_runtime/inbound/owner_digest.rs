//! Expands a stored or replayed host-generated owner `inbound-digest` row back into its
//! individual owner `ChatMsg` rows so reload and cross-device reads show each owner bubble
//! in arrival order, never the raw `"System · inbound-digest"` wrapper.
//!
//! Strict provenance guard: every section in the digest must match the exact host format
//! and carry the `From your owner:\n` prefix; agent-envelope digests and any mixed or
//! malformed frames stay untouched.

use codeterm_types::agent::chat_types::{ChatAttachment, ChatMsg};
use codeterm_wire::envelope::{parse_envelope, FrameKind, MessageSegment, ENVELOPE_GRAMMAR_VERSION};
use std::collections::HashSet;

const DIGEST_CONTEXT: &str = "inbound-digest";
const DIGEST_PREAMBLE: &str =
    "Domios queued these messages in arrival order. Handle each message in this turn.\n";
const OWNER_PREFIX: &str = "From your owner:\n";

struct DigestMember {
    send_id: String,
    body: String,
}

fn valid_send_id(id: &str) -> bool {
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
    if total < 2 || index == 0 || index > total || !valid_send_id(id_part) {
        return None;
    }
    Some((index, total, id_part))
}

fn digest_body(row: &ChatMsg) -> Option<&str> {
    if row.kind != "user" {
        return None;
    }
    if row.inbound_kind.as_deref() == Some("system")
        && row.from_context.as_deref() == Some(DIGEST_CONTEXT)
    {
        return Some(row.content.as_str());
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
                return Some(body.as_str());
            }
        }
        return None;
    }
    None
}

fn parse_owner_digest_body(body: &str) -> Option<Vec<DigestMember>> {
    let normalized;
    let body = if body.contains('\r') {
        normalized = body.replace("\r\n", "\n");
        normalized.as_str()
    } else {
        body
    };
    let rest = body.strip_prefix(DIGEST_PREAMBLE)?;
    let rest = rest.strip_prefix('\n')?;

    let mut headers: Vec<(usize, usize, usize, usize, &str)> = Vec::new();
    let mut expected_total: Option<usize> = None;
    let mut offset = 0;
    for raw_line in rest.split_inclusive('\n') {
        let line_end = offset + raw_line.len();
        let line = raw_line.strip_suffix('\n').unwrap_or(raw_line);
        if let Some((index, total, send_id)) = parse_header_line(line) {
            if let Some(expected) = expected_total {
                if total != expected {
                    return None;
                }
            } else {
                expected_total = Some(total);
            }
            headers.push((offset, line_end, index, total, send_id));
        }
        offset = line_end;
    }

    let total = expected_total?;
    if headers.len() != total || headers[0].0 != 0 {
        return None;
    }
    let mut seen_ids = HashSet::with_capacity(total);
    let mut members = Vec::with_capacity(total);
    for (slot, &( _, content_start, index, _, send_id)) in headers.iter().enumerate() {
        if index != slot + 1 || !seen_ids.insert(send_id) {
            return None;
        }
        let is_last = slot + 1 == total;
        let raw_section = if is_last {
            rest[content_start..]
                .strip_suffix('\n')
                .unwrap_or(&rest[content_start..])
        } else {
            let next_start = headers[slot + 1].0;
            // `inbound::section` terminates every message with `\n` and starts the next header with `\n`.
            rest[content_start..next_start].strip_suffix("\n\n")?
        };
        let owner_body = raw_section.strip_prefix(OWNER_PREFIX)?;
        members.push(DigestMember {
            send_id: send_id.to_owned(),
            body: owner_body.to_owned(),
        });
    }
    Some(members)
}

fn parse_owner_digest(row: &ChatMsg) -> Option<Vec<DigestMember>> {
    if row.kind != "user" {
        return None;
    }
    if let Some(body) = digest_body(row) {
        return parse_owner_digest_body(body);
    }
    if row.inbound_kind.is_some() || !row.content.contains(DIGEST_CONTEXT) {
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
    parse_owner_digest_body(body)
}

fn owner_segments(body: &str) -> Vec<MessageSegment> {
    let parsed = parse_envelope(body);
    let has_frame = parsed.iter().any(|segment| {
        matches!(
            segment,
            MessageSegment::Frame { .. }
                | MessageSegment::UnknownFrame { .. }
                | MessageSegment::PartialFrame { .. }
        )
    });
    if has_frame {
        vec![MessageSegment::Text {
            text: body.to_owned(),
        }]
    } else {
        parsed
    }
}

fn distribute_attachments(
    attachments: Option<Vec<ChatAttachment>>,
    members: &[DigestMember],
) -> Vec<Option<Vec<ChatAttachment>>> {
    let mut buckets: Vec<Vec<ChatAttachment>> = vec![Vec::new(); members.len()];
    if let Some(list) = attachments {
        for attachment in list {
            let target = attachment
                .path
                .as_deref()
                .filter(|path| !path.is_empty())
                .and_then(|path| members.iter().position(|member| member.body.contains(path)))
                .unwrap_or(0);
            buckets[target].push(attachment);
        }
    }
    buckets
        .into_iter()
        .map(|bucket| (!bucket.is_empty()).then_some(bucket))
        .collect()
}

/// Expands any host-generated owner `inbound-digest` user rows into their individual owner
/// `ChatMsg` rows in arrival order, preserving `runtime_source_item_id` on the head row.
pub(crate) fn expand_rows(rows: Vec<ChatMsg>) -> Vec<ChatMsg> {
    let has_candidate = rows.iter().any(|row| {
        row.kind == "user"
            && ((row.inbound_kind.is_none() && row.content.contains(DIGEST_CONTEXT))
                || (row.inbound_kind.as_deref() == Some("system")
                    && row.from_context.as_deref() == Some(DIGEST_CONTEXT)))
    });
    if !has_candidate {
        return rows;
    }
    let first_seq = rows.first().map_or(0, |row| row.seq);
    let mut expanded_any = false;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(members) = parse_owner_digest(&row) else {
            out.push(row);
            continue;
        };
        expanded_any = true;
        let provider_id = row
            .runtime_source_item_id
            .clone()
            .unwrap_or_else(|| row.id.clone());
        let preserve_segments = row.segments.is_some();
        let attachments = distribute_attachments(row.attachments.clone(), &members);
        for (idx, (member, member_attachments)) in
            members.into_iter().zip(attachments).enumerate()
        {
            let segments = preserve_segments.then(|| owner_segments(&member.body));
            out.push(ChatMsg {
                id: member.send_id,
                seq: row.seq,
                kind: "user".into(),
                content: member.body,
                segments,
                segments_version: preserve_segments.then_some(ENVELOPE_GRAMMAR_VERSION),
                timestamp: row.timestamp.clone(),
                tool_flow_id: row.tool_flow_id.clone(),
                attachments: member_attachments,
                runtime_source_item_id: (idx == 0).then(|| provider_id.clone()),
                source_record: (idx == 0).then(|| row.source_record.clone()).flatten(),
                ..Default::default()
            });
        }
    }
    if expanded_any {
        for (offset, row) in out.iter_mut().enumerate() {
            row.seq = first_seq + offset as i64;
        }
    }
    out
}

#[cfg(test)]
mod tests;

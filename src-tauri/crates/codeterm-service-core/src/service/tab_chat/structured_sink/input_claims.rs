use super::*;
use crate::service::chat_send_transaction::{ChatSendStatus, SourceRecord};

fn owns(row: &ChatMsg, session: &str, status: &ChatSendStatus) -> bool {
    let Some(claim) = &status.matched_row else {
        return false;
    };
    if claim.source.source_session_id != session
        || row.kind != "user"
        || row.inherited_from_session_id.is_some()
        || row
            .source_session_id
            .as_deref()
            .is_some_and(|source| source != session)
    {
        return false;
    }
    match &claim.source.record {
        SourceRecord::Jsonl { .. } => row.source_record.as_ref() == Some(&claim.source.record),
        SourceRecord::Structured { thread_id, item_id } => {
            thread_id == session
                && (row.id == *item_id
                    || row.runtime_source_item_id.as_deref() == Some(item_id.as_str()))
        }
    }
}

pub(super) fn apply(
    session: &str,
    rows: Vec<ChatMsg>,
    statuses: &[ChatSendStatus],
    content: impl Fn(&ChatSendStatus) -> Option<String>,
) -> Result<Vec<ChatMsg>, String> {
    let mut output = Vec::with_capacity(rows.len());
    let mut represented = std::collections::HashSet::new();
    for row in rows {
        let mut claims: Vec<_> = statuses
            .iter()
            .filter(|status| owns(&row, session, status))
            .collect();
        claims.sort_by_key(|status| status.matched_row.as_ref().map(|claim| claim.ordinal));
        if claims.is_empty() {
            output.push(row);
            continue;
        }
        for status in claims {
            if !represented.insert(status.send_id.as_str()) {
                continue;
            }
            let mut mapped = row.clone();
            mapped
                .runtime_source_item_id
                .get_or_insert_with(|| row.id.clone());
            mapped.id.clone_from(&status.send_id);
            if let Some(text) = content(status)
                .or_else(|| status.system_send.as_ref().map(|send| send.content.clone()))
            {
                mapped.content = text;
                mapped.segments = None;
                mapped.segments_version = None;
            }
            output.push(mapped.with_segments());
        }
    }
    if statuses
        .iter()
        .any(|status| !represented.contains(status.send_id.as_str()))
    {
        return Err("Confirmed input has no exact row in its source batch; attach again".into());
    }
    let mut ordinal = std::collections::HashMap::<u64, u64>::new();
    for row in &mut output {
        let Some(SourceRecord::Jsonl { record_start, .. }) = &row.source_record else {
            continue;
        };
        let index = ordinal.entry(*record_start).or_default();
        if *index >= 1024 {
            return Err("Transcript source record exceeds 1024 claimed input rows".into());
        }
        row.seq = record_start
            .checked_mul(1024)
            .and_then(|base| base.checked_add(*index))
            .filter(|seq| *seq < (1_u64 << 53))
            .ok_or("Transcript claimed input exceeds its sequence range")? as i64;
        *index += 1;
    }
    Ok(output)
}

#[cfg(test)]
mod tests;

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
    let templates: std::collections::HashMap<_, _> = rows
        .iter()
        .filter(|row| {
            statuses
                .iter()
                .any(|status| status.send_id == row.id && owns(row, session, status))
        })
        .map(|row| (row.id.as_str(), row))
        .collect();
    for row in &rows {
        let mut claims: Vec<_> = statuses
            .iter()
            .filter(|status| owns(&row, session, status))
            .collect();
        claims.sort_by_key(|status| status.matched_row.as_ref().map(|claim| claim.ordinal));
        if claims.is_empty() {
            output.push(row.clone());
            continue;
        }
        if claims
            .iter()
            .all(|status| represented.contains(status.send_id.as_str()))
        {
            continue;
        }
        let texts: Vec<_> = claims
            .iter()
            .map(|status| {
                content(status)
                    .or_else(|| status.system_send.as_ref().map(|send| send.content.clone()))
                    .unwrap_or_else(|| row.content.clone())
            })
            .collect();
        let expanding = claims.len() > 1
            && claims
                .iter()
                .any(|status| !templates.contains_key(status.send_id.as_str()));
        let (attachments, unassigned) = if expanding {
            crate::service::agent_runtime::inbound::distribute_input_attachments(
                row.attachments.clone(),
                texts.iter().map(String::as_str),
            )
        } else {
            (vec![None; claims.len()], None)
        };
        for (index, status) in claims.into_iter().enumerate() {
            if !represented.insert(status.send_id.as_str()) {
                continue;
            }
            let exact = templates.get(status.send_id.as_str()).copied();
            let mut mapped = match exact {
                Some(template) => template.clone(),
                None if expanding => ChatMsg {
                    kind: "user".into(),
                    timestamp: row.timestamp.clone(),
                    tool_flow_id: row.tool_flow_id.clone(),
                    source_record: row.source_record.clone(),
                    attachments: attachments[index].clone(),
                    ..Default::default()
                },
                None => row.clone(),
            };
            let alias = match &status
                .matched_row
                .as_ref()
                .expect("exact source claim")
                .source
                .record
            {
                SourceRecord::Structured { item_id, .. } => item_id.clone(),
                SourceRecord::Jsonl { .. } => templates
                    .values()
                    .filter(|template| template.source_record == row.source_record)
                    .find_map(|template| template.runtime_source_item_id.clone())
                    .unwrap_or_else(|| row.id.clone()),
            };
            mapped.runtime_source_item_id.get_or_insert(alias);
            mapped.id.clone_from(&status.send_id);
            if exact.is_none() {
                mapped.content.clone_from(&texts[index]);
                mapped.segments = None;
                mapped.segments_version = None;
            }
            output.push(mapped.with_segments());
        }
        if let Some(attachments) = unassigned {
            output.push(ChatMsg {
                id: format!("{}:attachments", row.id),
                kind: "user".into(),
                source_record: row.source_record.clone(),
                attachments: Some(attachments),
                timestamp: row.timestamp.clone(),
                ..Default::default()
            });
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

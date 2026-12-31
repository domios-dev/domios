use super::*;
use crate::agent::chat_types::ChatTimelineMarker;
use codeterm_types::agent::delivery::SourceRecord;

#[cfg(test)]
mod tests;

pub fn visit_end_cursor(
    rows: &[ChatMsg],
    session: &str,
    transport: ContextEpochTransport,
) -> Result<Option<SourceRecord>, String> {
    rows.iter()
        .rev()
        .find(|row| row.kind != "system")
        .map(|row| {
            visit_row_cursor(row, session, transport).ok_or_else(|| {
                "provider_switch_history_unverified: source has no stable transcript cursor".into()
            })
        })
        .transpose()
}

pub fn visit_row_cursor(
    row: &ChatMsg,
    session: &str,
    transport: ContextEpochTransport,
) -> Option<SourceRecord> {
    let item = || {
        row.runtime_source_item_id
            .as_deref()
            .or_else(|| (!row.id.is_empty()).then_some(row.id.as_str()))
            .map(|item| SourceRecord::Structured {
                thread_id: session.into(),
                item_id: item.into(),
            })
    };
    if transport == ContextEpochTransport::ChatBackend {
        if let Some(record @ SourceRecord::Structured { thread_id, .. }) = &row.source_record {
            if thread_id != session {
                return Some(record.clone());
            }
        }
        item()
    } else {
        row.source_record.clone().or_else(item)
    }
}

pub(super) fn for_boundary(
    row: &ChatMsg,
    boundary: &SourceRecord,
    session: &str,
) -> Option<SourceRecord> {
    match boundary {
        SourceRecord::Jsonl { .. } => row.source_record.clone().filter(|record| matches!(record, SourceRecord::Jsonl { incarnation, .. } if !incarnation.is_empty())),
        SourceRecord::Structured { thread_id, .. } if thread_id == session => {
            if let Some(record @ SourceRecord::Structured { thread_id, .. }) = &row.source_record {
                return (thread_id == session).then(|| record.clone());
            }
            visit_row_cursor(row, session, ContextEpochTransport::ChatBackend)
        }
        _ => None,
    }
}

fn position(row: &ChatMsg, boundary: &SourceRecord) -> Result<u64, String> {
    match (&row.source_record, boundary) {
        (
            Some(SourceRecord::Jsonl {
                incarnation,
                record_start,
                ..
            }),
            SourceRecord::Jsonl {
                incarnation: expected,
                ..
            },
        ) if !incarnation.is_empty() && incarnation == expected => Ok(*record_start),
        _ => Err("Visit row has no validated physical position".into()),
    }
}

pub(super) fn mixed_visit(
    archive: &ContextEpochArchive,
    rows: Vec<ChatMsg>,
    lower: &SourceRecord,
    upper: &SourceRecord,
) -> Result<Vec<ChatMsg>, String> {
    let truncated = rows.iter().any(|row| {
        matches!(
            row.timeline_marker,
            Some(ChatTimelineMarker::HistoryGap { .. })
        )
    });
    let lower_visible = rows
        .iter()
        .any(|row| for_boundary(row, lower, &archive.session_id).as_ref() == Some(lower));
    let mut started = matches!(lower, SourceRecord::Jsonl { .. }) || (!lower_visible && truncated);
    let mut ended = false;
    let mut result = Vec::new();
    for row in rows {
        if let Some(ChatTimelineMarker::HistoryGap { before_offset, .. }) =
            row.timeline_marker.as_ref()
        {
            if started
                && !ended
                && !matches!(lower, SourceRecord::Jsonl { record_start, .. } if before_offset <= record_start)
            {
                result.push(row);
            }
            continue;
        }
        if let SourceRecord::Jsonl { record_start, .. } = lower {
            if position(&row, lower)? <= *record_start {
                continue;
            }
        } else {
            let at_lower = for_boundary(&row, lower, &archive.session_id).as_ref() == Some(lower);
            if !started {
                started = at_lower;
                continue;
            }
            if at_lower {
                continue;
            }
        }
        if let SourceRecord::Jsonl { record_start, .. } = upper {
            let at = position(&row, upper)?;
            let end = *record_start;
            ended |= at == end;
            if at <= end {
                result.push(row);
            }
        } else {
            let at_upper = for_boundary(&row, upper, &archive.session_id).as_ref() == Some(upper);
            if ended && !at_upper {
                break;
            }
            ended |= at_upper;
            result.push(row);
        }
    }
    if !started || !ended {
        return Err("visit cursor is outside the available history window".into());
    }
    Ok(result)
}

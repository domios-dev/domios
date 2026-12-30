use super::*;

const ROWS_PER_RECORD: u64 = 1024;
const MAX_EXACT_JS_INTEGER: u64 = (1_u64 << 53) - 1;

pub(super) fn identity(
    session: &str,
    nonce: Option<&str>,
    range: &SourceRange,
) -> Result<String, String> {
    let incarnation = range
        .incarnation
        .as_ref()
        .ok_or("Transcript source incarnation is unavailable")?;
    serde_json::to_string(&(session, nonce, incarnation.boot_id.as_str()))
        .map_err(|error| error.to_string())
}

pub(super) fn rows(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    messages: &[RichMessage],
    range: &SourceRange,
) -> Result<Vec<ChatMsg>, String> {
    let mut rows = project_sourced_rows(svc, tab, session, messages, range)?;
    let target = svc
        .mux
        .read()
        .get_tab(tab)
        .cloned()
        .ok_or("Transcript tab has closed")?;
    if !target.context_epoch_archives.is_empty() {
        rows = super::super::session_segments::current_visit_prefix(
            svc,
            &target,
            rows,
            range.start_offset,
        )?;
    }
    if rows.iter().any(|row| row.kind == "user") {
        let claims = svc
            .pending_delivery_payloads
            .user_sends
            .source_claims(tab)?;
        apply_claims(session, &mut rows, &claims);
    }
    Ok(rows)
}

pub fn project_sourced_rows(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    messages: &[RichMessage],
    range: &SourceRange,
) -> Result<Vec<ChatMsg>, String> {
    let provider = svc
        .mux
        .read()
        .get_tab(tab)
        .and_then(|tab| tab.agent_type.clone());
    let mut ordinals = HashMap::<u64, u64>::new();
    let mut rows = Vec::new();
    for message in messages {
        let Some(start) = message.record_start else {
            continue;
        };
        if start < range.start_offset || start >= range.offset {
            return Err("Transcript row lies outside its complete-record source range".into());
        }
        let ordinal = ordinals.entry(start).or_default();
        let projected =
            super::super::rich_to_chat_msgs_at(message, super::super::RowOrigin::at(start, 0));
        let projected =
            crate::service::agent_runtime::inbound::expand_owner_digest_rows_for_session(
                provider.as_deref(),
                Some(session),
                projected,
            );
        for mut row in projected {
            if *ordinal >= ROWS_PER_RECORD {
                return Err("Transcript source record exceeds 1024 projected rows".into());
            }
            let seq = start
                .checked_mul(ROWS_PER_RECORD)
                .and_then(|base| base.checked_add(*ordinal))
                .filter(|seq| *seq <= MAX_EXACT_JS_INTEGER)
                .ok_or("Transcript file position exceeds the exact row sequence limit")?;
            row.seq = seq as i64;
            row.source_record = Some(codeterm_types::agent::delivery::SourceRecord::Jsonl {
                incarnation: String::new(),
                record_start: start,
                record_row: message.record_row,
            });
            *ordinal += 1;
            rows.push(row);
        }
    }
    let incarnation = range
        .incarnation
        .as_ref()
        .ok_or("Transcript source incarnation is unavailable")?;
    super::super::stamp_record_incarnation(&mut rows, &incarnation.durable_id);
    Ok(rows)
}

pub(super) fn apply_claims(
    session: &str,
    rows: &mut [ChatMsg],
    claims: &[crate::service::chat_send_transaction::SendRowClaim],
) {
    for row in rows.iter_mut().filter(|row| row.kind == "user") {
        let Some(record) = row.source_record.as_ref() else {
            continue;
        };
        let matching: Vec<_> = claims
            .iter()
            .filter(|claim| {
                claim.matched_row.source.source_session_id == session
                    && claim.matched_row.source.record == *record
            })
            .collect();
        if matching.iter().any(|claim| claim.send_id == row.id) {
            continue;
        }
        if let Some(claim) = matching
            .iter()
            .min_by_key(|claim| claim.matched_row.ordinal)
        {
            row.runtime_source_item_id
                .get_or_insert_with(|| row.id.clone());
            row.id.clone_from(&claim.send_id);
        }
    }
}

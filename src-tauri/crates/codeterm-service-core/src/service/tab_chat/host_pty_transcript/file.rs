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
        let ordinal = ordinals.entry(start).or_default();
        let projected =
            super::super::rich_to_chat_msgs_at(message, super::super::RowOrigin::at(start, 0));
        let original: std::collections::HashSet<_> =
            projected.iter().map(|row| row.id.clone()).collect();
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
            if original.contains(&row.id) {
                row.id = format!("record:{start}:{}", *ordinal);
            }
            row.seq = seq as i64;
            *ordinal += 1;
            rows.push(row);
        }
    }
    Ok(rows)
}

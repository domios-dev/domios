use super::*;
use crate::service::chat_send_transaction::{ChatSendStatus, SourceRecord, SourceRowRef};

fn owns(row: &ChatMsg, source: &SourceRowRef) -> bool {
    match &source.record {
        SourceRecord::Jsonl { .. } => row.source_record.as_ref() == Some(&source.record),
        SourceRecord::Structured { thread_id, item_id } => {
            thread_id == &source.source_session_id
                && (row.id == *item_id || row.runtime_source_item_id.as_ref() == Some(item_id))
        }
    }
}

fn resolve(
    source: &Source,
    session: &str,
    statuses: &[ChatSendStatus],
) -> Result<Vec<ChatMsg>, String> {
    let mut resolved = Vec::new();
    let mut positions = std::collections::HashSet::new();
    for status in statuses {
        if status.state != crate::service::chat_send_transaction::ChatSendState::Sent {
            return Err("Transcript identity requires a delivered input claim".into());
        }
        let claim = status
            .matched_row
            .as_ref()
            .ok_or("Delivered input has no exact source claim")?;
        if claim.source.source_session_id != session || claim.ordinal == 0 {
            return Err("Delivered input claim belongs to another source".into());
        }
        let candidates: Vec<_> = source
            .rows
            .values()
            .filter(|row| row.kind == "user" && owns(row, &claim.source))
            .collect();
        let exact: Vec<_> = candidates
            .iter()
            .copied()
            .filter(|row| row.id == status.send_id)
            .collect();
        let row = match exact.as_slice() {
            [row] => *row,
            [] => *candidates
                .get((claim.ordinal - 1) as usize)
                .ok_or("Delivered input source row is not retained; attach again")?,
            _ => return Err("Delivered input source identity is ambiguous".into()),
        };
        if !positions.insert(row.seq) {
            return Err("Multiple delivered inputs claim one projected row".into());
        }
        if source
            .positions
            .get(&status.send_id)
            .is_some_and(|seq| *seq != row.seq)
        {
            return Err("Delivered input identity already belongs to another row".into());
        }
        if row.id != status.send_id {
            if source
                .aliases
                .values()
                .any(|members| members.contains(&row.seq))
            {
                return Err("Delivered input row already has another exact send identity".into());
            }
            let mut mapped = row.clone();
            mapped
                .runtime_source_item_id
                .get_or_insert_with(|| row.id.clone());
            mapped.id.clone_from(&status.send_id);
            resolved.push(mapped);
        }
    }
    Ok(resolved)
}

pub fn remap_claims(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: Option<&str>,
    statuses: &[ChatSendStatus],
) -> Result<(), String> {
    if statuses.is_empty() {
        return Ok(());
    }
    if statuses.iter().any(|status| status.tab_id != tab) {
        return Err("Delivered input claim belongs to another tab".into());
    }
    let mux = svc.mux.read();
    validate_binding(mux.get_tab(tab), session, nonce)?;
    let slot = slot(svc, tab);
    let mut owner = slot.lock();
    let source = owner
        .as_mut()
        .ok_or("Delivered input has no transcript source owner")?;
    if source
        .binding
        .as_ref()
        .is_none_or(|(bound_session, bound_nonce)| {
            bound_session != session || bound_nonce.as_deref() != nonce
        })
    {
        return Err("Delivered input source binding changed".into());
    }
    let rows = resolve(source, session, statuses)?;
    let epoch = source.epoch.clone();
    let revision = source.revision;
    for row in rows {
        let old = source
            .rows
            .get(&row.seq)
            .ok_or("Delivered input row disappeared")?;
        let id = old.id.clone();
        source.aliases.insert(id.clone(), vec![row.seq]);
        source.forget_served(&id);
        source.positions.remove(&id);
        source.revision += 1;
        source.journal.remove(&source.epoch, source.revision, &id);
        source.upsert(row, false)?;
    }
    drop(mux);
    source.emit_since(svc, tab, &epoch, revision);
    Ok(())
}

#[cfg(test)]
mod tests;

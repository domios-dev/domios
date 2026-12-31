use super::*;
use codeterm_types::host_transcript::HostTranscriptCut;

/// Called only by the visit source while its scoped membership lock is held.
#[allow(clippy::too_many_arguments)]
pub(crate) fn commit_history(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: Option<&str>,
    expected_epoch: &str,
    upserts: &[ChatMsg],
    removals: &[String],
    allowed: std::ops::Range<i64>,
) -> Result<HostTranscriptCut, String> {
    if upserts.len().saturating_add(removals.len()) > 512
        || allowed.start < super::super::host_visits::MIN_SEQUENCE
        || allowed.end > 0
        || allowed.start >= allowed.end
    {
        return Err("Transcript history change exceeds its row bound".into());
    }
    let raw_bytes = upserts.iter().try_fold(0usize, |total, row| {
        super::super::host_page_edge::row_bytes(row).map(|size| total.saturating_add(size))
    })?;
    if raw_bytes
        > MAX_BYTES.saturating_add(codeterm_plugin::jsonl_window::MAX_RECORD_BYTES as usize)
    {
        return Err(
            "Transcript history projection exceeds its complete-record admission budget".into(),
        );
    }
    let mut accepted = upserts.to_vec();
    super::super::host_page_edge::project_accepted_rows(&mut accepted)?;
    let upserts = accepted.as_slice();
    let mut ids = std::collections::HashSet::new();
    let mut sequences = std::collections::HashSet::new();
    let mut bytes = removals
        .iter()
        .fold(0usize, |total, id| total.saturating_add(id.len()));
    let mut largest = 0usize;
    for row in upserts {
        let size = super::super::host_page_edge::row_bytes(row)?;
        largest = largest.max(size);
        bytes = bytes.saturating_add(size);
        if !allowed.contains(&row.seq)
            || !ids.insert(&row.id)
            || !sequences.insert(row.seq)
            || size > MAX_RECORD_BYTES
        {
            return Err("Invalid or oversized canonical history change".into());
        }
    }
    let budget = MAX_BYTES.saturating_add(largest);
    if bytes > budget || removals.iter().any(|id| !ids.insert(id)) {
        return Err("Invalid or oversized canonical history removals".into());
    }
    let mux = svc.mux.read();
    let slot = slot(svc, tab);
    let mut owner = slot.lock();
    let source = owner.as_mut().ok_or("Transcript source has changed")?;
    if source
        .binding
        .as_ref()
        .is_none_or(|(bound_session, bound_nonce)| {
            bound_session != session || bound_nonce.as_deref() != nonce
        })
    {
        return Err("Transcript history source binding has changed".into());
    }
    validate_binding(mux.get_tab(tab), session, nonce)?;
    if source.epoch != expected_epoch {
        return Err("Transcript history epoch has changed".into());
    }
    if upserts
        .iter()
        .any(|row| source.positions.contains_key(&row.id) || source.rows.contains_key(&row.seq))
        || removals.iter().any(|id| source.positions.contains_key(id))
    {
        return Err("Transcript history change intersects its current visit".into());
    }
    let revision = source.revision;
    for id in removals {
        source.revision += 1;
        source.journal.remove(&source.epoch, source.revision, id);
    }
    for row in upserts {
        let mut row = row.clone();
        source.revision += 1;
        source
            .journal
            .upsert(&source.epoch, source.revision, &mut row);
    }
    drop(mux);
    source.emit_since(svc, tab, expected_epoch, revision);
    Ok(HostTranscriptCut {
        epoch: source.epoch.clone(),
        revision: source.revision,
    })
}

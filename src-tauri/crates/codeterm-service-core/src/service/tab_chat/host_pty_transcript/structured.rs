use super::*;

const FIRST_SEQUENCE: i64 = 1_i64 << 40;

fn identity(session: &str, nonce: Option<&str>) -> Result<String, String> {
    serde_json::to_string(&("structured", session, nonce)).map_err(|error| error.to_string())
}

fn ordered(source: &Source, rows: &[ChatMsg]) -> Result<Vec<ChatMsg>, String> {
    let rows = source.canonical_input_rows(rows);
    let mut next = source.next_sequence.max(FIRST_SEQUENCE);
    let mut assigned = HashMap::new();
    rows.iter()
        .map(|row| {
            let mut row = row.clone();
            if let Some(current) = source.canonical_row(&row.id) {
                row.id.clone_from(&current.id);
                row.runtime_source_item_id
                    .clone_from(&current.runtime_source_item_id);
            }
            row.seq = match source
                .positions
                .get(&row.id)
                .or_else(|| assigned.get(&row.id))
            {
                Some(seq) => *seq,
                None => {
                    next = next
                        .checked_add(1)
                        .filter(|seq| *seq < (1_i64 << 53))
                        .ok_or("Transcript row order exceeds the exact sequence limit")?;
                    assigned.insert(row.id.clone(), next);
                    next
                }
            };
            Ok(row)
        })
        .collect()
}

fn seed_ordered(source: &Source, rows: &[ChatMsg]) -> Result<Vec<ChatMsg>, String> {
    let rows = source.canonical_input_rows(rows);
    let first = rows.iter().enumerate().find_map(|(index, row)| {
        source
            .canonical_row(&row.id)
            .and_then(|row| row.seq.checked_sub(index as i64))
    });
    let start = first
        .or_else(|| {
            source
                .rows
                .keys()
                .next()
                .and_then(|seq| seq.checked_sub(rows.len() as i64))
        })
        .unwrap_or(FIRST_SEQUENCE);
    let mut assigned = HashMap::new();
    rows.iter()
        .enumerate()
        .map(|(index, row)| {
            let mut row = row.clone();
            if let Some(current) = source.canonical_row(&row.id) {
                row.id.clone_from(&current.id);
                row.runtime_source_item_id
                    .clone_from(&current.runtime_source_item_id);
            }
            row.seq = source
                .positions
                .get(&row.id)
                .or_else(|| assigned.get(&row.id))
                .copied()
                .unwrap_or(
                    start
                        .checked_add(index as i64)
                        .filter(|seq| *seq >= 0)
                        .ok_or("Structured transcript prefix exceeds its sequence range")?,
                );
            if source
                .rows
                .get(&row.seq)
                .is_some_and(|known| known.id != row.id)
            {
                return Err("Structured transcript changed order during its initial read".into());
            }
            assigned.insert(row.id.clone(), row.seq);
            Ok(row)
        })
        .collect()
}

#[allow(clippy::too_many_arguments)]
pub fn seed_structured(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: Option<&str>,
    rows: &[ChatMsg],
    cursor: Option<&str>,
    older: HostTranscriptOlder,
    cut: &ReadCut,
) -> Result<HostTranscriptPage, String> {
    let identity = identity(session, nonce)?;
    let mux = svc.mux.read();
    validate_binding(mux.get_tab(tab), session, nonce)?;
    let slot = slot(svc, tab);
    let mut owner = slot.lock();
    validate_cut(owner.as_ref(), cut, &identity)?;
    let previous = owner
        .as_ref()
        .map(|source| (source.epoch.clone(), source.revision));
    let source = owner.get_or_insert_with(|| Source::new(identity.clone(), older, false));
    if source.identity != identity {
        *source = Source::new(identity, older, false);
    }
    let rows = seed_ordered(source, rows)?;
    source.with_coverage(older, |source| source.ingest(rows, true))?;
    source.binding = Some((session.into(), nonce.map(str::to_owned)));
    if source.cursor.is_none() {
        source.cursor = cursor.map(str::to_owned);
    }
    drop(mux);
    let (epoch, revision) = previous.unwrap_or_default();
    source.emit_since(svc, tab, &epoch, revision);
    reader::tail_page(source)
}

pub fn publish_structured(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: Option<&str>,
    rows: &[ChatMsg],
    from: Option<&str>,
    through: Option<&str>,
) -> Result<(), String> {
    let identity = identity(session, nonce)?;
    let mux = svc.mux.read();
    validate_binding(mux.get_tab(tab), session, nonce)?;
    let slot = slot(svc, tab);
    let mut owner = slot.lock();
    let previous = owner
        .as_ref()
        .map(|source| (source.epoch.clone(), source.revision));
    let source = owner
        .get_or_insert_with(|| Source::new(identity.clone(), HostTranscriptOlder::Lost, false));
    if source.identity != identity || source.cursor.as_deref() != from {
        *source = Source::new(identity, HostTranscriptOlder::Lost, false);
    }
    let (epoch, revision) = previous.unwrap_or_default();
    source.binding = Some((session.into(), nonce.map(str::to_owned)));
    let rows = ordered(source, rows)?;
    source.ingest(rows, false)?;
    source.cursor = through.map(str::to_owned);
    drop(mux);
    source.emit_since(svc, tab, &epoch, revision);
    Ok(())
}

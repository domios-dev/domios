use super::{host_changes::HostChangeLog, host_page_edge::ToolResults, tailer::SourceRange};
use crate::{
    agent::chat_types::{ChatMsg, RichMessage},
    service::ServiceContext,
};
use codeterm_types::host_transcript::{
    HostTranscriptChange, HostTranscriptOlder, HostTranscriptPage, HostTranscriptRead,
};
use parking_lot::Mutex;
use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
};

mod claims;
mod file;
mod retention;
mod served;
use retention::RecordRetention;
pub mod reader;
pub use file::project_sourced_rows;
mod history;
mod structured;
pub use claims::remap_claims;
pub(crate) use history::commit_history;
pub use structured::{publish_structured, seed_structured};

const MAX_ROWS: usize = 8192;
const MAX_BYTES: usize = 32 * 1024 * 1024;
const MAX_RECORD_BYTES: usize = super::host_page_edge::MAX_ROW_BYTES;
const MAX_RESULTS: usize = 1024;
const MAX_RESULT_BYTES: usize = 4 * 1024 * 1024;
const MAX_RETIRED_RESULTS: usize = 8192;
const MAX_RETIRED_RESULT_BYTES: usize = 1024 * 1024;
const MAX_CHANGED_CALLS: usize = 8192;
const MAX_CHANGED_CALL_BYTES: usize = 1024 * 1024;
const RETIREMENT_BUDGET_ERROR: &str =
    "Transcript retired tool-result identities exceeded their epoch bound";
const CANONICAL_CALL_UNAVAILABLE: &str =
    "Transcript completed call is no longer resident at its canonical revision";

pub(crate) fn is_retirement_budget_error(error: &str) -> bool {
    error == RETIREMENT_BUDGET_ERROR
}

pub(crate) fn is_canonical_call_unavailable(error: &str) -> bool {
    error == CANONICAL_CALL_UNAVAILABLE
}

#[derive(Default)]
struct Owners(Mutex<HashMap<String, SourceSlot>>);

type SourceSlot = Arc<Mutex<Option<Source>>>;

#[derive(Clone, Debug)]
pub struct ReadCut {
    pub epoch: Option<String>,
    pub revision: u64,
    pub first: Option<i64>,
    pub through: u64,
}

pub fn cut(svc: &ServiceContext, tab: &str) -> ReadCut {
    let slot = slot(svc, tab);
    let owner = slot.lock();
    let source = owner.as_ref();
    ReadCut {
        epoch: source.map(|source| source.epoch.clone()),
        revision: source.map_or(0, |source| source.revision),
        first: source.and_then(|source| source.rows.keys().next().copied()),
        through: source.map_or(0, |source| source.through),
    }
}

fn validate_cut(source: Option<&Source>, cut: &ReadCut, identity: &str) -> Result<(), String> {
    match (source, cut.epoch.as_deref()) {
        (Some(source), Some(epoch))
            if source.epoch == epoch && source.rows.keys().next().copied() == cut.first =>
        {
            Ok(())
        }
        (Some(source), None) if source.identity == identity => Ok(()),
        (None, None) => Ok(()),
        _ => Err("Transcript source changed during its read; attach again".into()),
    }
}

fn validate_binding(
    tab: Option<&crate::multiplexer::types::Tab>,
    session: &str,
    nonce: Option<&str>,
) -> Result<(), String> {
    let target = tab.ok_or("Transcript tab has closed")?;
    if target.session_binding_nonce.as_deref() != nonce
        || target
            .agent_session_id
            .as_deref()
            .is_some_and(|current| current != session)
    {
        return Err("Transcript binding changed during its read".into());
    }
    Ok(())
}

struct Source {
    identity: String,
    binding: Option<(String, Option<String>)>,
    epoch: String,
    revision: u64,
    rows: BTreeMap<i64, ChatMsg>,
    positions: HashMap<String, i64>,
    served: HashMap<String, i64>,
    served_bytes: usize,
    notices: std::collections::HashSet<String>,
    aliases: HashMap<String, Vec<i64>>,
    groups: std::collections::HashSet<String>,
    sizes: HashMap<i64, usize>,
    records: RecordRetention,
    bytes: usize,
    journal: HostChangeLog,
    results: ToolResults,
    retired_results: std::collections::HashSet<String>,
    retired_result_bytes: usize,
    changed_calls: std::collections::HashSet<String>,
    changed_call_bytes: usize,
    through: u64,
    cursor: Option<String>,
    older: HostTranscriptOlder,
    file_backed: bool,
    next_sequence: i64,
}

struct ToolReconciliation {
    epoch: String,
    results: ToolResults,
    removals: Vec<String>,
    calls: std::collections::HashSet<String>,
    retired_bytes: usize,
    changed_call_bytes: usize,
}

fn paired_calls(results: &ToolResults, rows: &[ChatMsg]) -> std::collections::HashSet<String> {
    let mut seen = std::collections::HashSet::new();
    rows.iter()
        .filter(|row| row.kind == "tool_call")
        .filter(|row| {
            row.tool_id
                .as_deref()
                .is_some_and(|id| results.contains(id) && seen.insert(id.to_owned()))
        })
        .map(|row| row.id.clone())
        .collect()
}

impl Source {
    fn with_coverage<T>(
        &mut self,
        older: HostTranscriptOlder,
        ingest: impl FnOnce(&mut Self) -> Result<T, String>,
    ) -> Result<T, String> {
        let previous = self.older;
        self.older = older;
        let result = ingest(self);
        if result.is_err() {
            self.older = previous;
        }
        result
    }

    fn clear_notices(&mut self) {
        for id in std::mem::take(&mut self.notices) {
            self.forget_served(&id);
            if let Some(seq) = self.positions.remove(&id) {
                self.forget_row(seq);
                self.revision += 1;
                self.journal.remove(&self.epoch, self.revision, &id);
            }
        }
    }
    fn new(identity: String, older: HostTranscriptOlder, file_backed: bool) -> Self {
        Self {
            identity,
            binding: None,
            epoch: uuid::Uuid::new_v4().to_string(),
            revision: 0,
            rows: BTreeMap::new(),
            positions: HashMap::new(),
            served: HashMap::new(),
            served_bytes: 0,
            notices: Default::default(),
            aliases: HashMap::new(),
            groups: Default::default(),
            sizes: HashMap::new(),
            records: RecordRetention::default(),
            bytes: 0,
            journal: HostChangeLog::default(),
            results: ToolResults::default(),
            retired_results: Default::default(),
            retired_result_bytes: 0,
            changed_calls: Default::default(),
            changed_call_bytes: 0,
            through: 0,
            cursor: None,
            older,
            file_backed,
            next_sequence: 1_i64 << 40,
        }
    }

    fn page(&self) -> HostTranscriptPage {
        HostTranscriptPage {
            epoch: self.epoch.clone(),
            revision: self.revision,
            rows: self.rows.values().cloned().collect(),
            start: self.rows.keys().next().copied().unwrap_or(0).max(0) as u64,
            end: self.rows.keys().next_back().copied().unwrap_or(0).max(0) as u64,
            older: self.older,
        }
    }

    fn canonical_row(&self, id: &str) -> Option<&ChatMsg> {
        self.positions
            .get(id)
            .or_else(|| {
                self.aliases
                    .get(id)
                    .filter(|members| members.len() == 1 && !self.groups.contains(id))
                    .and_then(|members| members.first())
            })
            .and_then(|seq| self.rows.get(seq))
    }

    fn canonical_input_rows(&self, rows: &[ChatMsg]) -> Vec<ChatMsg> {
        rows.iter()
            .flat_map(|row| {
                if row.kind == "user" {
                    if let Some(members) = self
                        .aliases
                        .get(&row.id)
                        .filter(|members| members.len() > 1 || self.groups.contains(&row.id))
                    {
                        return members
                            .iter()
                            .filter_map(|seq| self.rows.get(seq))
                            .cloned()
                            .collect::<Vec<_>>();
                    }
                }
                vec![row.clone()]
            })
            .collect()
    }

    fn validate_backfill(
        &self,
        epoch: &str,
        identity: &str,
        end: u64,
        cut: &ReadCut,
    ) -> Result<(), String> {
        if self.epoch != epoch || self.identity != identity || cut.epoch.as_deref() != Some(epoch) {
            return Err("Transcript source changed while reading older records".into());
        }
        if end > cut.through || cut.through > self.through {
            return Err("Older transcript read crossed its immutable source cut".into());
        }
        Ok(())
    }

    fn validate_page_cut(
        &self,
        cut: &ReadCut,
        range: &SourceRange,
        rows: &[ChatMsg],
    ) -> Result<(), String> {
        let changes = self
            .changes(cut.revision)
            .ok_or("Transcript page cut left its retained change log")?;
        let lower = i128::from(range.start_offset) * 1024;
        let upper = i128::from(range.offset) * 1024;
        let ids: std::collections::HashSet<_> = rows.iter().map(|row| row.id.as_str()).collect();
        let inside = |seq: i64| (lower..upper).contains(&i128::from(seq));
        if changes.iter().any(|change| {
            !change.removals.is_empty()
                || change
                    .upserts
                    .iter()
                    .any(|row| ids.contains(row.id.as_str()) || inside(row.seq))
                || change
                    .appends
                    .iter()
                    .any(|row| ids.contains(row.id.as_str()) || inside(row.seq))
        }) {
            return Err("Transcript page changed during its source read".into());
        }
        Ok(())
    }

    fn changes(&self, revision: u64) -> Option<Vec<HostTranscriptChange>> {
        self.journal
            .since(&self.epoch, revision, self.revision)
            .map(|changes| {
                changes
                    .into_iter()
                    .map(|change| (*change).clone())
                    .collect()
            })
    }

    fn emit_since(&mut self, svc: &ServiceContext, tab: &str, epoch: &str, revision: u64) {
        let changes = (self.epoch == epoch)
            .then(|| self.changes(revision))
            .flatten();
        let changes = changes.unwrap_or_else(|| {
            self.revision = self.revision.saturating_add(1);
            self.journal.invalidate(&self.epoch, self.revision);
            vec![HostTranscriptChange {
                epoch: self.epoch.clone(),
                revision: self.revision,
                upserts: Vec::new(),
                removals: Vec::new(),
                appends: Vec::new(),
            }]
        });
        for change in changes {
            svc.ui.emit(
                &format!("tab-chat-msg-{tab}"),
                serde_json::json!({"tab_id":tab,"transcript_change":change}),
            );
        }
    }

    fn upsert(&mut self, mut row: ChatMsg, preserve: bool) -> Result<(), String> {
        super::host_page_edge::project_accepted_row(&mut row)?;
        self.upsert_row(row, preserve, true, true)
    }

    fn upsert_row(
        &mut self,
        mut row: ChatMsg,
        preserve: bool,
        retain: bool,
        publish: bool,
    ) -> Result<(), String> {
        if let Some(current) = self.rows.get(&row.seq).filter(|current| {
            current.kind == "user"
                && current.runtime_source_item_id.as_deref() == Some(row.id.as_str())
                && current.source_record == row.source_record
        }) {
            row.runtime_source_item_id
                .clone_from(&current.runtime_source_item_id);
            row.id.clone_from(&current.id);
        }
        if let Some(seq) = self.positions.get(&row.id).copied() {
            if preserve {
                return Ok(());
            }
            row.seq = seq;
            if self.rows.get(&seq) == Some(&row) {
                return Ok(());
            }
        }
        let bytes = super::host_page_edge::row_bytes(&row)?;
        if bytes > MAX_RECORD_BYTES {
            return Err("Transcript row exceeds the accepted source record size".into());
        }
        if self.file_backed {
            self.records.validate_one(&row, bytes)?;
        }
        self.records.insert(&row, bytes);
        self.bytes = self
            .bytes
            .saturating_sub(self.sizes.insert(row.seq, bytes).unwrap_or(0))
            .saturating_add(bytes);
        if publish {
            self.revision += 1;
            self.journal.upsert(&self.epoch, self.revision, &mut row);
        }
        if row.kind == "user" {
            if let Some(alias) = row
                .runtime_source_item_id
                .as_ref()
                .filter(|alias| **alias != row.id)
            {
                let members = self.aliases.entry(alias.clone()).or_default();
                if !members.contains(&row.seq) {
                    members.push(row.seq);
                    members.sort_unstable();
                }
                if members.len() > 1 {
                    self.groups.insert(alias.clone());
                }
            }
        }
        self.positions.insert(row.id.clone(), row.seq);
        self.next_sequence = self.next_sequence.max(row.seq);
        self.rows.insert(row.seq, row);
        if !self.file_backed
            && self.rows.len() > 1
            && (self.rows.len() > MAX_ROWS || self.bytes > MAX_BYTES)
        {
            let latest = self.rows.pop_last().map(|(_, row)| row);
            let mut fresh = Self::new(self.identity.clone(), HostTranscriptOlder::Lost, false);
            fresh.cursor.clone_from(&self.cursor);
            fresh.binding.clone_from(&self.binding);
            if let Some(row) = latest.filter(|row| {
                self.sizes
                    .get(&row.seq)
                    .is_some_and(|bytes| *bytes <= MAX_RECORD_BYTES)
            }) {
                fresh.upsert(row, false)?;
            }
            fresh.groups.extend(
                self.groups
                    .iter()
                    .filter(|alias| fresh.aliases.contains_key(*alias))
                    .cloned(),
            );
            *self = fresh;
            return Ok(());
        }
        if retain {
            self.retain_records();
        }
        Ok(())
    }

    fn ingest(&mut self, rows: Vec<ChatMsg>, preserve: bool) -> Result<(), String> {
        self.ingest_with_page(rows, preserve, false).map(|_| ())
    }

    fn ingest_with_page(
        &mut self,
        rows: Vec<ChatMsg>,
        preserve: bool,
        capture: bool,
    ) -> Result<Vec<ChatMsg>, String> {
        self.ingest_rows(rows, preserve, capture, true, served::Selection::Tail)
            .map(|(page, _, _)| page)
    }

    fn ingest_rows(
        &mut self,
        mut rows: Vec<ChatMsg>,
        preserve: bool,
        capture: bool,
        publish: bool,
        selection: served::Selection,
    ) -> Result<(Vec<ChatMsg>, bool, bool), String> {
        super::host_page_edge::project_accepted_rows(&mut rows)?;
        let unavailable = self
            .file_backed
            .then(|| {
                rows.iter()
                    .filter(|row| {
                        self.changed_calls.contains(&row.id)
                            && !self.positions.contains_key(&row.id)
                    })
                    .map(|row| row.seq)
                    .max()
            })
            .flatten();
        rows.retain(|row| {
            !self.retired_results.contains(&row.id)
                && unavailable.is_none_or(|boundary| row.seq > boundary)
        });
        if unavailable.is_some_and(
            |boundary| matches!(selection, served::Selection::Around(seq) if seq <= boundary),
        ) {
            return Err(CANONICAL_CALL_UNAVAILABLE.into());
        }
        if preserve {
            for row in &mut rows {
                if let Some(current) = self
                    .positions
                    .get(&row.id)
                    .and_then(|seq| self.rows.get(seq))
                    .or_else(|| {
                        self.rows.get(&row.seq).filter(|current| {
                            current.kind == "user"
                                && current.runtime_source_item_id.as_deref()
                                    == Some(row.id.as_str())
                                && current.source_record == row.source_record
                        })
                    })
                {
                    *row = current.clone();
                }
            }
        }
        let reconciliation = if rows.iter().any(|row| {
            row.kind == "tool_result"
                || (row.kind == "tool_call"
                    && row
                        .tool_id
                        .as_deref()
                        .is_some_and(|id| self.results.contains(id)))
        }) {
            Some(self.stage_tool_results(&mut rows)?)
        } else {
            None
        };
        if let Some(pairing) = reconciliation.as_ref() {
            self.records
                .project_reconciled(&mut rows, &self.positions, &pairing.calls)?;
        }
        self.validate_record_rows(&rows)?;
        let (mut page, clipped) = if !publish {
            served::bounded_page(&rows, selection)?
        } else if capture {
            (rows.clone(), false)
        } else {
            (Vec::new(), false)
        };
        if unavailable.is_some()
            && if capture {
                page.is_empty()
            } else {
                rows.is_empty()
            }
        {
            return Err(CANONICAL_CALL_UNAVAILABLE.into());
        }
        self.adopt_record_rows(
            rows,
            preserve,
            reconciliation.as_ref().map(|pairing| &pairing.calls),
            publish,
        )?;
        if let Some(pairing) = reconciliation.filter(|pairing| pairing.epoch == self.epoch) {
            self.results = pairing.results;
            self.retired_result_bytes = pairing.retired_bytes;
            self.changed_call_bytes = pairing.changed_call_bytes;
            self.changed_calls.extend(pairing.calls);
            self.retired_results
                .extend(pairing.removals.iter().cloned());
            for id in pairing.removals {
                self.forget_served(&id);
                if let Some(seq) = self.positions.remove(&id) {
                    self.forget_row(seq);
                }
                self.revision += 1;
                self.journal.remove(&self.epoch, self.revision, &id);
            }
        }
        page.sort_by_key(|row| row.seq);
        if unavailable.is_some() && self.older == HostTranscriptOlder::Complete {
            self.older = HostTranscriptOlder::Lost;
        }
        Ok((page, clipped, unavailable.is_some()))
    }

    fn stage_tool_results(&self, rows: &mut Vec<ChatMsg>) -> Result<ToolReconciliation, String> {
        let result_ids: std::collections::HashSet<_> = rows
            .iter()
            .filter(|row| row.kind == "tool_result")
            .filter_map(|row| row.tool_id.as_deref())
            .collect();
        let existing: Vec<_> = self
            .rows
            .values()
            .filter(|row| {
                row.kind == "tool_call"
                    && row
                        .tool_id
                        .as_deref()
                        .is_some_and(|id| result_ids.contains(id))
                    && !rows.iter().any(|incoming| incoming.id == row.id)
            })
            .cloned()
            .collect();
        let mut local = ToolResults::default();
        local.retain_results(rows, MAX_RESULTS, MAX_RESULT_BYTES)?;
        rows.extend(existing);
        let mut calls = paired_calls(&local, rows);
        let mut removals = local.reconcile(rows);
        rows.retain(|row| !removals.contains(&row.id));
        let mut results = self.results.clone();
        results.retain(rows, MAX_RESULTS, MAX_RESULT_BYTES)?;
        calls.extend(paired_calls(&results, rows));
        removals.extend(results.reconcile(rows));
        let mut removed_ids = std::collections::HashSet::new();
        removals.retain(|id| removed_ids.insert(id.clone()));
        rows.retain(|row| !removed_ids.contains(&row.id));
        let additional: Vec<_> = removals
            .iter()
            .filter(|id| !self.retired_results.contains(*id))
            .collect();
        let retired_bytes = additional
            .iter()
            .fold(self.retired_result_bytes, |total, id| {
                total.saturating_add(id.len())
            });
        if self.retired_results.len().saturating_add(additional.len()) > MAX_RETIRED_RESULTS
            || retired_bytes > MAX_RETIRED_RESULT_BYTES
        {
            return Err(RETIREMENT_BUDGET_ERROR.into());
        }
        let changed: Vec<_> = calls
            .iter()
            .filter(|id| !self.changed_calls.contains(*id))
            .collect();
        let changed_call_bytes = changed.iter().fold(self.changed_call_bytes, |total, id| {
            total.saturating_add(id.len())
        });
        if self.changed_calls.len().saturating_add(changed.len()) > MAX_CHANGED_CALLS
            || changed_call_bytes > MAX_CHANGED_CALL_BYTES
        {
            return Err(RETIREMENT_BUDGET_ERROR.into());
        }
        for row in rows.iter() {
            super::host_page_edge::row_bytes(row)?;
        }
        Ok(ToolReconciliation {
            epoch: self.epoch.clone(),
            results,
            removals,
            calls,
            retired_bytes,
            changed_call_bytes,
        })
    }
}

fn owners(svc: &ServiceContext) -> &Owners {
    svc.ext_or_init(Owners::default)
}

fn slot(svc: &ServiceContext, tab: &str) -> SourceSlot {
    owners(svc).0.lock().entry(tab.into()).or_default().clone()
}

pub fn clear(svc: &ServiceContext, tab: &str) {
    owners(svc).0.lock().remove(tab);
}

pub fn invalidate(svc: &ServiceContext, tab: &str, session: &str, nonce: Option<&str>) {
    let mux = svc.mux.read();
    if validate_binding(mux.get_tab(tab), session, nonce).is_err() {
        return;
    }
    let source = slot(svc, tab).lock().take();
    drop(mux);
    drop(source);
    emit_epoch_replacement(svc, tab);
}

pub(super) fn emit_epoch_replacement(svc: &ServiceContext, tab: &str) {
    svc.ui.emit(
        &format!("tab-chat-msg-{tab}"),
        serde_json::json!({"tab_id":tab,"transcript_change":HostTranscriptChange {
            epoch: uuid::Uuid::new_v4().to_string(),
            revision: 1,
            upserts: Vec::new(),
            removals: Vec::new(),
            appends: Vec::new(),
        }}),
    );
}

pub fn publish_notices(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: Option<&str>,
    messages: &[RichMessage],
    at: u64,
) -> Result<(), String> {
    let rows: Vec<_> = messages
        .iter()
        .flat_map(|message| super::rich_to_chat_msgs_at(message, super::RowOrigin::at(at, 0)))
        .filter(|row| {
            row.kind == "system" && row.system_subtype.as_deref() == Some("transcript_error")
        })
        .collect();
    if rows.is_empty() {
        return Ok(());
    }
    let mux = svc.mux.read();
    validate_binding(mux.get_tab(tab), session, nonce)?;
    let slot = slot(svc, tab);
    let mut owner = slot.lock();
    let source = owner.get_or_insert_with(|| {
        Source::new(
            format!("unavailable:{session}:{nonce:?}"),
            HostTranscriptOlder::Lost,
            true,
        )
    });
    let binding = Some((session.into(), nonce.map(str::to_owned)));
    if source.binding.is_some() && source.binding != binding {
        *source = Source::new(
            format!("unavailable:{session}:{nonce:?}"),
            HostTranscriptOlder::Lost,
            true,
        );
    }
    source.binding = binding;
    let epoch = source.epoch.clone();
    let revision = source.revision;
    for (index, mut row) in rows.into_iter().enumerate() {
        row.id = format!("host-transcript-error:{at}:{index}");
        row.seq = source.positions.get(&row.id).copied().unwrap_or_else(|| {
            source
                .rows
                .keys()
                .next_back()
                .copied()
                .unwrap_or(-1)
                .saturating_add(1)
        });
        source.notices.insert(row.id.clone());
        source.upsert(row, false)?;
    }
    drop(mux);
    source.emit_since(svc, tab, &epoch, revision);
    Ok(())
}

pub fn read(
    svc: &ServiceContext,
    tab: &str,
    epoch: Option<&str>,
    revision: Option<u64>,
) -> Option<HostTranscriptRead> {
    let slot = slot(svc, tab);
    let owner = slot.lock();
    let source = owner.as_ref()?;
    if let (Some(epoch), Some(revision)) = (epoch, revision) {
        if epoch == source.epoch {
            if let Some(changes) = source.changes(revision) {
                return Some(HostTranscriptRead::Changes {
                    epoch: source.epoch.clone(),
                    revision: source.revision,
                    changes,
                });
            }
        }
    }
    Some(HostTranscriptRead::Page {
        page: source.page(),
    })
}

#[allow(clippy::too_many_arguments)]
pub fn seed_sourced(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: Option<&str>,
    messages: &[RichMessage],
    range: &SourceRange,
    older: HostTranscriptOlder,
    cut: &ReadCut,
) -> Result<HostTranscriptPage, String> {
    let identity = file::identity(session, nonce, range)?;
    let rows = file::rows(svc, tab, session, messages, range)?;
    let mux = svc.mux.read();
    validate_binding(mux.get_tab(tab), session, nonce)?;
    let slot = slot(svc, tab);
    let mut owner = slot.lock();
    validate_cut(owner.as_ref(), cut, &identity)?;
    let previous = owner
        .as_ref()
        .map(|source| (source.epoch.clone(), source.revision));
    let source = owner.get_or_insert_with(|| Source::new(identity.clone(), older, true));
    if source.identity != identity {
        *source = Source::new(identity, older, true);
    }
    if let Err(error) = source.with_coverage(older, |source| source.ingest(rows, true)) {
        if is_retirement_budget_error(&error) {
            let retired = owner.take();
            drop(owner);
            drop(mux);
            drop(retired);
            emit_epoch_replacement(svc, tab);
        }
        return Err(error);
    }
    source.binding = Some((session.into(), nonce.map(str::to_owned)));
    source.clear_notices();
    source.through = source.through.max(range.offset);
    drop(mux);
    let (epoch, revision) = previous.unwrap_or_default();
    source.emit_since(svc, tab, &epoch, revision);
    reader::tail_page(source)
}

pub fn publish_sourced(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: Option<&str>,
    messages: &[RichMessage],
    range: &SourceRange,
) -> Result<(), String> {
    let rows = file::rows(svc, tab, session, messages, range)?;
    publish_sourced_rows(svc, tab, session, nonce, rows, range)
}

pub fn publish_sourced_rows(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: Option<&str>,
    rows: Vec<ChatMsg>,
    range: &SourceRange,
) -> Result<(), String> {
    let identity = file::identity(session, nonce, range)?;
    let mux = svc.mux.read();
    validate_binding(mux.get_tab(tab), session, nonce)?;
    let slot = slot(svc, tab);
    let mut owner = slot.lock();
    let previous = owner
        .as_ref()
        .map(|source| (source.epoch.clone(), source.revision));
    let source = owner
        .get_or_insert_with(|| Source::new(identity.clone(), HostTranscriptOlder::Available, true));
    if source.identity != identity {
        *source = Source::new(identity, HostTranscriptOlder::Available, true);
    }
    if range.start_offset > source.through && source.through != 0 {
        return Err("Transcript source skipped a record range; attach again".into());
    }
    let (epoch, revision) = previous.unwrap_or_default();
    source.binding = Some((session.into(), nonce.map(str::to_owned)));
    source.clear_notices();
    source.ingest(rows, false)?;
    source.through = source.through.max(range.offset);
    drop(mux);
    source.emit_since(svc, tab, &epoch, revision);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn backfill_sourced(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: Option<&str>,
    expected_epoch: &str,
    messages: &[RichMessage],
    range: &SourceRange,
    older: HostTranscriptOlder,
) -> Result<HostTranscriptPage, String> {
    let cut = cut(svc, tab);
    backfill_sourced_at_cut(
        svc,
        tab,
        session,
        nonce,
        expected_epoch,
        messages,
        range,
        older,
        &cut,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn backfill_sourced_at_cut(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: Option<&str>,
    expected_epoch: &str,
    messages: &[RichMessage],
    range: &SourceRange,
    older: HostTranscriptOlder,
    cut: &ReadCut,
    before: Option<i64>,
) -> Result<HostTranscriptPage, String> {
    if range.start_offset > range.offset {
        return Err("Transcript page has an invalid source range".into());
    }
    let rows = file::rows(svc, tab, session, messages, range)?;
    let identity = file::identity(session, nonce, range)?;
    let mux = svc.mux.read();
    validate_binding(mux.get_tab(tab), session, nonce)?;
    let slot = slot(svc, tab);
    let mut owner = slot.lock();
    let source = owner
        .as_mut()
        .ok_or("Transcript source changed while reading older records")?;
    source.validate_backfill(expected_epoch, &identity, range.offset, cut)?;
    source.validate_page_cut(cut, range, &rows)?;
    let epoch = source.epoch.clone();
    let revision = source.revision;
    let retained_older = source.older;
    let (rows, clipped, older_lost) = match source.with_coverage(retained_older, |source| {
        source.ingest_rows(
            rows,
            true,
            true,
            false,
            before.map_or(served::Selection::Tail, served::Selection::Before),
        )
    }) {
        Ok(rows) => rows,
        Err(error) => {
            if is_retirement_budget_error(&error) {
                let retired = owner.take();
                drop(owner);
                drop(mux);
                drop(retired);
                emit_epoch_replacement(svc, tab);
            }
            return Err(error);
        }
    };
    drop(mux);
    source.emit_since(svc, tab, &epoch, revision);
    let page = HostTranscriptPage {
        epoch: source.epoch.clone(),
        revision: source.revision,
        start: rows.first().map_or(0, |row| row.seq.max(0) as u64),
        end: rows
            .last()
            .map_or(0, |row| row.seq.saturating_add(1).max(0) as u64),
        rows,
        older: if clipped {
            HostTranscriptOlder::Available
        } else if older_lost {
            HostTranscriptOlder::Lost
        } else {
            older
        },
    };
    source.remember_page(&page.rows);
    Ok(page)
}

#[cfg(test)]
mod tests;

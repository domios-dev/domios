use super::*;
use crate::agent::chat_types::ChatTimelineMarker;
use std::collections::HashSet;

const MAX_ID_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone)]
pub(super) enum Cursor {
    Initial { archive: Option<ChatMsg> },
    Archive(ChatMsg),
}

pub(super) struct Fetched {
    pub rows: Vec<ChatMsg>,
    pub next: Option<Cursor>,
    pub lost: bool,
}

impl Cursor {
    pub(super) fn read(self, svc: &ServiceContext, tab: &str) -> Result<Fetched, String> {
        match self {
            Self::Initial { archive } => {
                if let Some((mut rows, lost)) =
                    super::super::fork_history::host_inherited_messages(svc, tab)?
                {
                    let target = svc
                        .mux
                        .read()
                        .get_tab(tab)
                        .cloned()
                        .ok_or("History tab closed")?;
                    let scope = format!(
                        "inherited:{tab}:{}:{}",
                        target.session_binding_nonce.as_deref().unwrap_or(""),
                        target.agent_session_id.as_deref().unwrap_or("")
                    );
                    for row in &mut rows {
                        let native = row.inherited_from_session_id.clone().unwrap_or_default();
                        session_segments::scope_archived(row, &scope, &native);
                    }
                    // A missing inherited prefix cannot be bridged to an older visit interval.
                    return Ok(Fetched {
                        rows,
                        next: if lost {
                            None
                        } else {
                            archive.map(Self::Archive)
                        },
                        lost,
                    });
                }
                match archive {
                    Some(gap) => Self::Archive(gap).read(svc, tab),
                    None => Ok(Fetched {
                        rows: Vec::new(),
                        next: None,
                        lost: false,
                    }),
                }
            }
            Self::Archive(gap) => {
                let Some(ChatTimelineMarker::HistoryGap {
                    source,
                    session_id,
                    before_offset,
                    ..
                }) = gap.timeline_marker
                else {
                    return Err("Invalid archived visit cursor".into());
                };
                let mut rows = codeterm_plugin::provider_account::with_context(None, || {
                    codeterm_plugin::provider_account::with_store_environment(None, || {
                        session_segments::archived_history_page(
                            svc,
                            tab,
                            source,
                            &session_id,
                            before_offset,
                        )
                    })
                })?;
                let mut next = None;
                let mut lost = false;
                rows.retain(|row| {
                    if matches!(
                        row.timeline_marker,
                        Some(ChatTimelineMarker::HistoryGap { .. })
                    ) {
                        if next.is_some() {
                            lost = true;
                        }
                        next = Some(Self::Archive(row.clone()));
                        false
                    } else if matches!(
                        row.system_subtype.as_deref(),
                        Some("archived_session_unavailable" | "archived_visit_truncated")
                    ) {
                        lost = true;
                        false
                    } else {
                        true
                    }
                });
                if lost {
                    next = None;
                }
                Ok(Fetched { rows, next, lost })
            }
        }
    }
}

pub(super) struct Source {
    pub epoch: String,
    pub identity: String,
    pub floor: i64,
    pub rows: BTreeMap<i64, ChatMsg>,
    pub positions: HashMap<String, i64>,
    pub cursor: Option<Cursor>,
    retired: HashSet<String>,
    results: host_page_edge::ToolResults,
    bytes: usize,
    lost: bool,
}

pub(super) struct Staged {
    pub upserts: Vec<ChatMsg>,
    pub removals: Vec<String>,
    next: Option<Cursor>,
    results: host_page_edge::ToolResults,
    lost: bool,
    bytes: usize,
}

impl Source {
    pub(super) fn owns_id(&self, id: &str) -> bool {
        self.positions.contains_key(id) || self.retired.contains(id)
    }
    pub(super) fn lost(&self) -> bool {
        self.lost
    }
    pub(super) fn new(
        tab: &str,
        cut: &HostTranscriptCut,
        floor: i64,
        identity: String,
        snapshot: &Tab,
    ) -> Self {
        Self {
            epoch: cut.epoch.clone(),
            identity,
            floor,
            rows: BTreeMap::new(),
            positions: HashMap::new(),
            cursor: Some(Cursor::Initial {
                archive: session_segments::archived_history_gap(
                    tab,
                    &snapshot.context_epoch_archives,
                ),
            }),
            retired: HashSet::new(),
            results: Default::default(),
            bytes: 0,
            lost: false,
        }
    }

    pub(super) fn stage(&self, fetched: Fetched) -> Result<Staged, String> {
        if fetched.rows.len() > 512 {
            return Err("Archived visit read exceeds row bound".into());
        }
        let id_bytes = self
            .positions
            .keys()
            .chain(self.retired.iter())
            .map(String::len)
            .chain(
                fetched
                    .rows
                    .iter()
                    .filter(|row| !self.owns_id(&row.id))
                    .map(|row| row.id.len()),
            )
            .fold(0usize, usize::saturating_add);
        if id_bytes > MAX_ID_BYTES {
            return Err("Archived visit identity metadata exceeds its retained bound".into());
        }
        let mut ids = HashSet::new();
        let mut rows = Vec::new();
        let mut overlap = false;
        for row in fetched.rows {
            if row.id.is_empty() || !ids.insert(row.id.clone()) {
                return Err("Archived visit contains ambiguous row identities".into());
            }
            if self.retired.contains(&row.id) {
                continue;
            }
            if self.positions.contains_key(&row.id) {
                // Exact source rereads must preserve a completion already reconciled into this row.
                overlap = true;
            } else {
                if overlap {
                    return Err("Archived visit overlaps out of source order".into());
                }
                rows.push(row);
            }
        }
        let first = self
            .rows
            .first_key_value()
            .map_or(self.floor, |(seq, _)| *seq);
        let start = first
            .checked_sub(rows.len() as i64)
            .filter(|seq| *seq >= MIN_SEQUENCE)
            .ok_or("Archived visit exhausted its sequence range")?;
        let mut bytes = self.bytes;
        let mut largest = self.rows.values().try_fold(0usize, |largest, row| {
            host_page_edge::row_bytes(row).map(|size| largest.max(size))
        })?;
        for (index, row) in rows.iter_mut().enumerate() {
            row.seq = start + index as i64;
            row.interactive.clear();
            row.fork_cursor = None;
        }
        host_page_edge::project_accepted_rows(&mut rows)?;
        for row in &rows {
            let size = host_page_edge::row_bytes(row)?;
            if size > host_page_edge::MAX_ROW_BYTES {
                return Err("Archived row exceeds the accepted record size".into());
            }
            largest = largest.max(size);
            bytes = bytes.saturating_add(size);
        }
        if self.rows.len() + self.retired.len() + rows.len() > MAX_ROWS
            || bytes > MAX_BYTES.saturating_add(largest)
        {
            return Err("Archived visit exceeds retained history bounds".into());
        }
        let mut results = self.results.clone();
        results.retain_results(&rows, 1024, 4 * PAGE_BYTES)?;
        let removals = results.reconcile(&mut rows);
        let removed: HashSet<_> = removals.iter().cloned().collect();
        for id in &removals {
            if !self.positions.contains_key(id) && !rows.iter().any(|row| &row.id == id) {
                return Err("Archived tool reconciliation removed foreign membership".into());
            }
        }
        rows.retain(|row| !removed.contains(&row.id));
        host_page_edge::project_accepted_rows(&mut rows)?;
        let removals = removals
            .into_iter()
            .filter(|id| self.positions.contains_key(id))
            .collect();
        // Recount the bounded retained set before any canonical publication.
        bytes = 0;
        largest = 0;
        for row in self
            .rows
            .values()
            .filter(|row| !removed.contains(&row.id))
            .chain(rows.iter())
        {
            let size = host_page_edge::row_bytes(row)?;
            largest = largest.max(size);
            bytes = bytes.saturating_add(size);
        }
        if largest > host_page_edge::MAX_ROW_BYTES || bytes > MAX_BYTES.saturating_add(largest) {
            return Err("Archived completed tools exceed retained byte bound".into());
        }
        Ok(Staged {
            upserts: rows,
            removals,
            next: fetched.next,
            results,
            lost: fetched.lost,
            bytes,
        })
    }

    pub(super) fn accept(&mut self, staged: Staged) {
        for id in staged.removals {
            if let Some(seq) = self.positions.remove(&id) {
                self.rows.remove(&seq);
            }
            self.retired.insert(id);
        }
        for row in staged.upserts {
            self.positions.insert(row.id.clone(), row.seq);
            self.rows.insert(row.seq, row);
        }
        self.bytes = staged.bytes;
        self.results = staged.results;
        self.cursor = staged.next;
        self.lost |= staged.lost;
    }

    pub(super) fn commit(
        &mut self,
        staged: Staged,
        publish: impl FnOnce(&[ChatMsg], &[String], &str) -> Result<HostTranscriptCut, String>,
    ) -> Result<Option<HostTranscriptCut>, String> {
        let cut = if staged.upserts.is_empty() && staged.removals.is_empty() {
            None
        } else {
            let cut = publish(&staged.upserts, &staged.removals, &self.epoch)?;
            if cut.epoch != self.epoch {
                return Err("Archived visit owner changed before publication".into());
            }
            Some(cut)
        };
        self.accept(staged);
        Ok(cut)
    }

    pub(super) fn select(
        &self,
        target: Option<&HostTranscriptTarget>,
        cut: &HostTranscriptCut,
    ) -> Result<HostTranscriptPageResult, String> {
        let rows: Vec<_> = self.rows.values().collect();
        let anchor = target.map(|target| match target {
            HostTranscriptTarget::Before { id }
            | HostTranscriptTarget::After { id }
            | HostTranscriptTarget::Around { id } => id,
        });
        let index = anchor.and_then(|id| rows.iter().position(|row| &row.id == id));
        if anchor.is_some() && index.is_none() {
            return Ok(unavailable(HostTranscriptUnavailable::NotFound));
        }
        let (mut start, mut end) = match target {
            None => (rows.len().saturating_sub(PAGE_ROWS), rows.len()),
            Some(HostTranscriptTarget::Before { .. }) => {
                let end = index.unwrap();
                (end.saturating_sub(PAGE_ROWS), end)
            }
            Some(HostTranscriptTarget::After { .. }) => {
                let start = index.unwrap() + 1;
                (start, (start + PAGE_ROWS).min(rows.len()))
            }
            Some(HostTranscriptTarget::Around { .. }) => {
                let start = index.unwrap().saturating_sub(PAGE_ROWS / 2);
                (start, (start + PAGE_ROWS).min(rows.len()))
            }
        };
        // Keep a real input edge when the complete turn fits this page's hard bounds.
        if !matches!(target, Some(HostTranscriptTarget::After { .. })) {
            if let Some(edge) = rows
                .iter()
                .take(start + 1)
                .rposition(|row| row.kind == "user" && row.input_mid_turn != Some(true))
            {
                if end.saturating_sub(edge) <= PAGE_ROWS {
                    start = edge;
                }
            }
        }
        let mut bytes = 0usize;
        let keep_anchor =
            index.filter(|_| matches!(target, Some(HostTranscriptTarget::Around { .. })));
        for row in &rows[start..end] {
            bytes = bytes.saturating_add(host_page_edge::row_bytes(row)?);
        }
        while bytes > PAGE_BYTES && end.saturating_sub(start) > 1 {
            let remove_start = keep_anchor.is_none_or(|anchor| start < anchor)
                && !matches!(target, Some(HostTranscriptTarget::After { .. }));
            let removed = if remove_start {
                let row = rows[start];
                start += 1;
                row
            } else {
                end -= 1;
                rows[end]
            };
            bytes = bytes.saturating_sub(host_page_edge::row_bytes(removed)?);
        }
        if keep_anchor.is_some_and(|anchor| anchor < start || anchor >= end) {
            return Ok(unavailable(HostTranscriptUnavailable::HistoryUnavailable));
        }
        let start_cursor = rows.get(start).map_or_else(
            || {
                anchor
                    .and_then(|id| self.positions.get(id))
                    .copied()
                    .unwrap_or(self.floor)
            },
            |row| row.seq,
        );
        let end_cursor = if start < end {
            rows[end - 1].seq + 1
        } else {
            start_cursor
        };
        let older = if start > 0 || self.cursor.is_some() {
            HostTranscriptOlder::Available
        } else if self.lost {
            HostTranscriptOlder::Lost
        } else {
            HostTranscriptOlder::Complete
        };
        Ok(HostTranscriptPageResult::Page {
            page: HostTranscriptPage {
                epoch: cut.epoch.clone(),
                revision: cut.revision,
                rows: rows[start..end].iter().map(|row| (*row).clone()).collect(),
                start: encoded(start_cursor),
                end: encoded(end_cursor),
                older,
            },
        })
    }
}

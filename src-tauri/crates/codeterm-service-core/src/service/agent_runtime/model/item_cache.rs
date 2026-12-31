use super::HistoryBackfill;
use codeterm_types::agent::chat_types::ChatMsg;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{
        atomic::{AtomicU64, Ordering},
        LazyLock,
    },
};

mod archive;
mod history;
mod missed;
mod prefix;
mod settled;

pub const REREADABLE_CACHE_ROWS: usize = 400;
pub const REREADABLE_CACHE_BYTES: usize = 4 * 1024 * 1024;
/// Anchor for item offsets so negative `row.seq` values from history backfill still map
/// to positive `u64` offsets well within JS `Number.MAX_SAFE_INTEGER` (2^53 - 1).
pub(in crate::service::agent_runtime) const LOADED_ROWS_START: u64 = 1 << 40;
/// A backfill position past every source; matches `SOURCE_END` in `transcript.ts`.
pub(in crate::service::agent_runtime) const SOURCE_END: u64 = (1 << 53) - 1;

static BOOT_COUNTING_PREFIX: LazyLock<String> =
    LazyLock::new(|| uuid::Uuid::new_v4().simple().to_string());
static NEXT_COUNTING_ID: AtomicU64 = AtomicU64::new(1);

pub(in crate::service::agent_runtime) fn next_counting_epoch() -> String {
    format!(
        "{}-{}",
        *BOOT_COUNTING_PREFIX,
        NEXT_COUNTING_ID.fetch_add(1, Ordering::Relaxed)
    )
}

pub(in crate::service::agent_runtime) fn kept_counting_epoch(
    tab: &crate::multiplexer::types::Tab,
) -> String {
    let visits: Vec<_> = tab
        .context_epoch_archives
        .iter()
        .map(|archive| {
            (
                &archive.provider,
                &archive.session_id,
                archive.visit.as_ref().map(|visit| &visit.id),
            )
        })
        .collect();
    format!(
        "kept-{}-{:?}",
        *BOOT_COUNTING_PREFIX,
        (
            &tab.id,
            &tab.session_binding_nonce,
            &tab.agent_type,
            &tab.agent_session_id,
            visits,
        )
    )
}

pub(in crate::service::agent_runtime) fn seq_to_offset(seq: i64) -> u64 {
    LOADED_ROWS_START.saturating_add_signed(seq)
}

pub(in crate::service::agent_runtime) fn offset_to_seq(offset: u64) -> Option<i64> {
    (offset > 0)
        .then(|| i64::try_from(i128::from(offset) - i128::from(LOADED_ROWS_START)).ok())
        .flatten()
}

pub(in crate::service::agent_runtime) fn encode_items_cursor(
    epoch: &str,
    end: Option<u64>,
) -> String {
    match end {
        Some(end) => serde_json::json!({
            "kind": "items",
            "epoch": epoch,
            "end": end,
        })
        .to_string(),
        None => serde_json::json!({
            "kind": "items",
            "epoch": epoch,
        })
        .to_string(),
    }
}

fn row_timestamp_ms(row: &ChatMsg) -> Option<i64> {
    row.timestamp
        .as_deref()
        .and_then(|ts| chrono::DateTime::parse_from_rfc3339(ts).ok())
        .map(|dt| dt.timestamp_millis())
}

pub struct ItemCache {
    pub(super) items: VecDeque<ChatMsg>,
    rereadable: bool,
    pub(super) cached_bytes: usize,
    pub(super) positions: HashMap<String, i64>,
    user_source_ids: HashSet<String>,
    head: i64,
    backfill_generation: u64,
    backfill: HistoryBackfill,
    history_pages: u32,
    pub(super) live_during_backfill: HashSet<String>,
    pub(super) history_origin: HashSet<String>,
    archive_tracking: bool,
    archive_dirty: HashSet<String>,
    archive_pending: archive::PendingRows,
    evicted: settled::EvictedRows,
    evicted_any: bool,
    pub(super) counting_epoch: String,
    revision: u64,
    publication: crate::service::tab_chat::host_changes::HostChangeLog,
    prefix_changes: prefix::Changes,
}

impl Default for ItemCache {
    fn default() -> Self {
        Self {
            items: VecDeque::new(),
            rereadable: false,
            cached_bytes: 0,
            positions: HashMap::new(),
            user_source_ids: HashSet::new(),
            head: 0,
            backfill_generation: 0,
            backfill: HistoryBackfill::default(),
            history_pages: 0,
            live_during_backfill: HashSet::new(),
            history_origin: HashSet::new(),
            archive_tracking: false,
            archive_dirty: HashSet::new(),
            archive_pending: Default::default(),
            evicted: settled::EvictedRows::default(),
            evicted_any: false,
            counting_epoch: next_counting_epoch(),
            revision: 0,
            publication: Default::default(),
            prefix_changes: Default::default(),
        }
    }
}
impl ItemCache {
    pub(in crate::service::agent_runtime) fn rows(
        &self,
    ) -> std::collections::vec_deque::Iter<'_, ChatMsg> {
        self.items.iter()
    }
    pub(in crate::service::agent_runtime) fn counting_epoch(&self) -> &str {
        &self.counting_epoch
    }
    pub(in crate::service::agent_runtime) fn revision(&self) -> u64 {
        self.revision
    }
    pub(super) fn bump_revision(&mut self) {
        self.sync_archive_epoch(true);
        self.revision = self.revision.wrapping_add(1);
        self.publication
            .invalidate(&self.counting_epoch, self.revision);
    }
    pub fn transcript_changes(
        &self,
        epoch: &str,
        revision: u64,
    ) -> Option<Vec<std::sync::Arc<codeterm_types::host_transcript::HostTranscriptChange>>> {
        self.publication.since(epoch, revision, self.revision)
    }
    pub(in crate::service::agent_runtime) fn publication_gap(
        &mut self,
    ) -> codeterm_types::host_transcript::HostTranscriptChange {
        self.bump_revision();
        codeterm_types::host_transcript::HostTranscriptChange {
            epoch: self.counting_epoch.clone(),
            revision: self.revision,
            upserts: Vec::new(),
            removals: Vec::new(),
            appends: Vec::new(),
        }
    }
    fn publish_row(&mut self, row: &mut ChatMsg) {
        if row.seq < 0 {
            self.prefix_changes.mark(&row.id, false);
        }
        self.sync_archive_epoch(true);
        self.revision = self.revision.wrapping_add(1);
        self.publication
            .upsert(&self.counting_epoch, self.revision, row);
        if self.archive_tracking && !self.archive_pending.lost() {
            self.archive_dirty.insert(row.id.clone());
            if self.index(&row.id).is_none() && self.evicted.contains(&row.id) {
                self.archive_pending.retain_ref(row);
            }
        }
    }
    pub(in crate::service::agent_runtime) fn has_evicted(&self) -> bool {
        self.evicted_any
    }
    pub(in crate::service::agent_runtime) fn items_cursor_for(&self, row: &ChatMsg) -> String {
        self.items_cursor_for_seq(row.seq)
    }
    pub(in crate::service::agent_runtime) fn items_cursor_for_seq(&self, seq: i64) -> String {
        encode_items_cursor(
            &self.counting_epoch,
            Some(seq_to_offset(seq.saturating_add(1))),
        )
    }
    /// Start noting changed rows for the host's append-only session log.
    pub fn track_archive(&mut self) {
        self.archive_tracking = true;
        self.sync_archive_epoch(false);
    }
    /// The rows changed since the last call, oldest first.
    pub fn take_archive_rows(&mut self) -> Vec<ChatMsg> {
        self.sync_archive_epoch(true);
        let dirty = std::mem::take(&mut self.archive_dirty);
        let mut pending = self.archive_pending.take();
        for id in dirty {
            if self.archive_pending.retired(&id) {
                continue;
            }
            if let Some(row) = self.get(&id) {
                pending.insert(id, row.clone());
            }
        }
        let mut rows: Vec<_> = pending.into_values().collect();
        rows.sort_by_key(|row| row.seq);
        rows
    }
    /// Put rows back after a failed append, so the next one retries them.
    pub fn mark_archive_rows(&mut self, rows: &[ChatMsg]) {
        self.sync_archive_epoch(true);
        if self.archive_tracking && !self.archive_pending.lost() {
            for row in rows {
                if self.archive_pending.retired(&row.id) {
                    continue;
                }
                self.archive_dirty.insert(row.id.clone());
                if self.get(&row.id).is_none() && !self.archive_pending.contains(&row.id) {
                    self.archive_pending.retain_ref(row);
                }
            }
        }
    }
    pub fn bound_rereadable(&mut self) {
        self.rereadable = true;
        self.cached_bytes = self.items.iter().map(Self::row_bytes).sum();
        self.evict();
    }
    /// Drops cached rows while keeping cache configuration and advancing the backfill generation.
    pub(in crate::service::agent_runtime) fn reset(&mut self) {
        *self = Self {
            rereadable: self.rereadable,
            archive_tracking: self.archive_tracking,
            backfill_generation: self.backfill_generation + 1,
            counting_epoch: next_counting_epoch(),
            revision: self.revision.wrapping_add(1),
            ..Self::default()
        };
    }
    pub fn retained(&self) -> (usize, usize) {
        (self.items.len(), self.cached_bytes)
    }
    pub(crate) fn handoff_origin(
        &self,
    ) -> Option<crate::service::tab_chat::runtime_stored::handoff_origin::HandoffOrigin> {
        self.items.iter().find_map(
            crate::service::tab_chat::runtime_stored::handoff_origin::HandoffOrigin::recorded,
        )
    }
    fn row_bytes(row: &ChatMsg) -> usize {
        serde_json::to_vec(row).map_or(usize::MAX, |bytes| bytes.len())
    }
    fn evict(&mut self) {
        while self.rereadable
            && (self.items.len() > REREADABLE_CACHE_ROWS
                || self.cached_bytes > REREADABLE_CACHE_BYTES)
        {
            let Some(row) = self.items.pop_front() else {
                break;
            };
            self.cached_bytes = self.cached_bytes.saturating_sub(Self::row_bytes(&row));
            self.evicted
                .remember(&row, !self.history_origin.contains(&row.id));
            self.evicted_any = true;
            self.positions.remove(&row.id);
            if let Some(source) = Self::user_source_id(&row) {
                self.user_source_ids.remove(source);
            }
            self.history_origin.remove(&row.id);
            self.live_during_backfill.remove(&row.id);
            self.head += 1;
            if self.archive_tracking && self.archive_dirty.contains(&row.id) {
                self.archive_pending.retain(row);
                if self.archive_pending.lost() {
                    self.archive_dirty.clear();
                }
            }
        }
    }

    fn index(&self, id: &str) -> Option<usize> {
        self.positions
            .get(id)
            .map(|slot| (slot - self.head) as usize)
    }
    fn user_source_id(row: &ChatMsg) -> Option<&str> {
        row.runtime_source_item_id
            .as_deref()
            .filter(|_| row.kind == "user")
    }
    /// Starts a replay and drops rows a previous replay landed, keeping live and host rows,
    /// so every history row of this replay can sit below the surviving minimum.
    pub fn begin_backfill(&mut self) -> u64 {
        self.begin_cached_backfill();
        self.counting_epoch = next_counting_epoch();
        if !self.history_origin.is_empty() {
            let origin = std::mem::take(&mut self.history_origin);
            self.items.retain(|row| !origin.contains(&row.id));
            self.head = 0;
            self.positions = self
                .items
                .iter()
                .enumerate()
                .map(|(index, row)| (row.id.clone(), index as i64))
                .collect();
            self.bump_revision();
        }
        if self.rereadable {
            self.cached_bytes = self.items.iter().map(Self::row_bytes).sum();
        }
        self.backfill_generation
    }
    pub fn begin_cached_backfill(&mut self) -> u64 {
        self.backfill_generation = self.backfill_generation.wrapping_add(1);
        self.backfill = HistoryBackfill::Loading;
        self.history_pages = 0;
        self.live_during_backfill.clear();
        self.backfill_generation
    }
    pub fn backfill_current(&self, generation: u64) -> bool {
        self.backfill_generation == generation
    }
    pub fn finish_backfill(&mut self, generation: u64, outcome: HistoryBackfill) -> bool {
        if self.backfill_generation != generation {
            return false;
        }
        self.backfill = outcome;
        if outcome == HistoryBackfill::Complete {
            self.live_during_backfill.clear();
        }
        true
    }
    pub fn resume_backfill(&mut self, generation: u64) -> bool {
        if !self.backfill_current(generation) || self.backfill != HistoryBackfill::Failed {
            return false;
        }
        self.backfill = HistoryBackfill::Loading;
        true
    }
    pub fn backfill(&self) -> HistoryBackfill {
        self.backfill
    }
    pub fn history_pages(&self) -> u32 {
        self.history_pages
    }
    pub fn note_history_page(&mut self) {
        self.history_pages = self.history_pages.saturating_add(1);
    }
    /// Lands history rows in provider order: rows before the first known row prepend below the
    /// minimum, rows after a known row land after it, and a strictly newer disjoint respawn page
    /// appends at the tail so newer answers never land above older surviving live rows.
    pub fn reconcile_backfill(&mut self, page: Vec<ChatMsg>) -> usize {
        let mut landed = 0;
        let mut before_front: Vec<ChatMsg> = Vec::new();
        let mut after_anchors: Vec<(String, ChatMsg)> = Vec::new();
        let mut anchor_id: Option<String> = None;
        for mut item in page {
            // A history echo preserves the host row's body, routing metadata and sequence.
            if item.kind == "user" {
                let twin = if self.user_source_ids.contains(&item.id) {
                    self.items
                        .iter()
                        .find(|row| Self::user_source_id(row) == Some(item.id.as_str()))
                        .map(|row| row.id.clone())
                } else {
                    self.get(&item.id)
                        .filter(|row| Self::user_source_id(row).is_some())
                        .map(|row| row.id.clone())
                };
                if let Some(id) = twin {
                    anchor_id = Some(id);
                    continue;
                }
            }
            let provider_terminal_tool = item.kind == "tool_call"
                && item.tool_completed_at_ms.is_some()
                && item
                    .tool_status
                    .as_deref()
                    .is_some_and(|status| status != "running")
                && self.get(&item.id).is_some_and(|current| {
                    current.tool_status.as_deref() == Some("interrupted")
                        && current.tool_result.is_none()
                });
            if self.live_during_backfill.contains(&item.id) && !provider_terminal_tool {
                if self.positions.contains_key(&item.id) {
                    anchor_id = Some(item.id);
                }
                continue;
            }
            item.runtime_source_item_id = None;
            crate::service::tab_chat::fork_history::sanitize_row_fork_cursor(&mut item);
            if self.positions.contains_key(&item.id) {
                let id = item.id.clone();
                self.reconcile_inner(item);
                anchor_id = Some(id);
                landed += 1;
                continue;
            }
            item = item.with_segments();
            match &anchor_id {
                None => match before_front.iter_mut().find(|row| row.id == item.id) {
                    Some(row) => *row = item,
                    None => before_front.push(item),
                },
                Some(after) => match after_anchors.iter_mut().find(|(_, row)| row.id == item.id) {
                    Some((_, row)) => *row = item,
                    None => after_anchors.push((after.clone(), item)),
                },
            }
        }
        if !before_front.is_empty() && !after_anchors.is_empty() {
            let later_ids: HashSet<String> = after_anchors
                .iter()
                .map(|(_, row)| row.id.clone())
                .collect();
            before_front.retain(|row| !later_ids.contains(&row.id));
        }
        let append_disjoint_newer = after_anchors.is_empty()
            && !before_front.is_empty()
            && !self.items.is_empty()
            && self.live_during_backfill.is_empty()
            && self
                .items
                .back()
                .and_then(row_timestamp_ms)
                .zip(before_front.first().and_then(row_timestamp_ms))
                .is_some_and(|(cached_last, page_first)| cached_last < page_first);
        if append_disjoint_newer {
            landed += before_front.len();
            self.append_history_rows(before_front);
            self.evict();
            return landed;
        }
        landed += before_front.len();
        self.prepend_history_rows(before_front);
        if !after_anchors.is_empty() {
            landed += after_anchors.len();
            self.insert_anchored_history_rows(after_anchors);
        }
        self.evict();
        landed
    }
    fn prepend_history_rows(&mut self, block: Vec<ChatMsg>) {
        if block.is_empty() {
            return;
        }
        let base = self.items.front().map_or(0, |row| row.seq) - block.len() as i64;
        for (offset, mut item) in block.into_iter().enumerate().rev() {
            item.seq = base + offset as i64;
            self.head -= 1;
            self.positions.insert(item.id.clone(), self.head);
            self.history_origin.insert(item.id.clone());
            if self.rereadable {
                self.cached_bytes = self.cached_bytes.saturating_add(Self::row_bytes(&item));
            }
            self.items.push_front(item);
        }
        self.bump_revision();
    }
    fn append_history_rows(&mut self, rows: Vec<ChatMsg>) {
        if rows.is_empty() {
            return;
        }
        for mut item in rows {
            item.seq = self.items.back().map_or(0, |row| row.seq + 1);
            self.positions
                .insert(item.id.clone(), self.head + self.items.len() as i64);
            self.history_origin.insert(item.id.clone());
            if self.rereadable {
                self.cached_bytes = self.cached_bytes.saturating_add(Self::row_bytes(&item));
            }
            self.items.push_back(item);
        }
        self.bump_revision();
    }
    fn insert_anchored_history_rows(&mut self, entries: Vec<(String, ChatMsg)>) {
        let count = entries.len();
        let len = self.items.len();
        let slotted: Vec<(usize, ChatMsg)> = entries
            .into_iter()
            .map(|(after_id, row)| {
                let slot = self.index(&after_id).map_or(len, |index| index + 1);
                (slot, row)
            })
            .collect();
        if slotted.iter().all(|(slot, _)| *slot == len) {
            self.append_history_rows(slotted.into_iter().map(|(_, row)| row).collect());
            return;
        }
        let known = std::mem::take(&mut self.items);
        let known_len = known.len();
        let mut buckets: Vec<Vec<ChatMsg>> = vec![Vec::new(); known_len + 1];
        for (slot, item) in slotted {
            buckets[slot.min(known_len)].push(item);
        }
        let mut items = VecDeque::with_capacity(known_len + count);
        let mut next = known.front().map_or(0, |row| row.seq);
        let mut renumbered = false;
        for (index, mut row) in known.into_iter().enumerate() {
            for mut inserted in std::mem::take(&mut buckets[index]) {
                inserted.seq = next;
                next += 1;
                self.history_origin.insert(inserted.id.clone());
                items.push_back(inserted);
            }
            if row.seq < next {
                row.seq = next;
                renumbered = true;
            }
            next = row.seq + 1;
            items.push_back(row);
        }
        for mut inserted in std::mem::take(&mut buckets[known_len]) {
            inserted.seq = next;
            next += 1;
            self.history_origin.insert(inserted.id.clone());
            items.push_back(inserted);
        }
        self.items = items;
        self.head = 0;
        self.positions = self
            .items
            .iter()
            .enumerate()
            .map(|(index, row)| (row.id.clone(), index as i64))
            .collect();
        if self.rereadable {
            self.cached_bytes = self.items.iter().map(Self::row_bytes).sum();
        }
        if renumbered {
            self.counting_epoch = next_counting_epoch();
        }
        if count > 0 {
            self.bump_revision();
        }
    }
    pub fn reconcile_live(&mut self, item: ChatMsg, at: u64) -> ChatMsg {
        if self.backfill != HistoryBackfill::Complete {
            self.live_during_backfill.insert(item.id.clone());
        }
        let item = self.stamped(item, at);
        self.reconcile(item)
    }
    /// Fills what this update leaves out from the row it updates, and times from the host clock.
    fn stamped(&self, mut item: ChatMsg, at: u64) -> ChatMsg {
        if item.timestamp.is_none() {
            item.timestamp = self
                .index(&item.id)
                .and_then(|index| self.items[index].timestamp.clone())
                .or_else(|| {
                    (item.kind == "system"
                        && matches!(
                            item.system_subtype.as_deref(),
                            Some("runtime_warning" | "model_unavailable")
                        ))
                    .then(|| {
                        chrono::DateTime::from_timestamp_millis(at as i64).map(|t| t.to_rfc3339())
                    })
                    .flatten()
                });
        }
        if let Some(status) = item.tool_status.as_deref() {
            let previous = self.index(&item.id).map(|index| &self.items[index]);
            if let Some(previous) = previous
                .filter(|previous| item.kind == "tool_call" && previous.tool_id == item.tool_id)
            {
                item.tool_kind = item.tool_kind.or_else(|| previous.tool_kind.clone());
                item.tool_name = item.tool_name.or_else(|| previous.tool_name.clone());
                item.tool_input = item.tool_input.or_else(|| previous.tool_input.clone());
                item.tool_args = item.tool_args.or_else(|| previous.tool_args.clone());
                item.attachments = item.attachments.or_else(|| previous.attachments.clone());
                item.tool_summary = item.tool_summary.or_else(|| previous.tool_summary.clone());
                // A provider that had no room for these leaves them out; a failed call drops them.
                if matches!(status, "running" | "completed") {
                    item.tool_edits = item.tool_edits.or_else(|| previous.tool_edits.clone());
                    item.file_diffs = item.file_diffs.or_else(|| previous.file_diffs.clone());
                }
                if item.tool_background_task_id.is_some()
                    && item.tool_background_task_id == previous.tool_background_task_id
                {
                    item.tool_result = item.tool_result.or_else(|| previous.tool_result.clone());
                    item.tool_exit_code = item.tool_exit_code.or(previous.tool_exit_code);
                }
            }
            item.tool_started_at_ms = item
                .tool_started_at_ms
                .or_else(|| previous.and_then(|row| row.tool_started_at_ms))
                .or_else(|| (status == "running").then_some(at));
            if status != "running" {
                item.tool_completed_at_ms = item
                    .tool_completed_at_ms
                    .or_else(|| previous.and_then(|row| row.tool_completed_at_ms))
                    .or(Some(at));
            }
        }
        item
    }
    fn normalized(mut item: ChatMsg) -> ChatMsg {
        crate::service::tab_chat::fork_history::sanitize_row_fork_cursor(&mut item);
        item.with_segments()
    }
    pub fn reconcile(&mut self, item: ChatMsg) -> ChatMsg {
        let item = self.reconcile_inner(item);
        self.evict();
        item
    }
    fn reconcile_inner(&mut self, item: ChatMsg) -> ChatMsg {
        let mut item = Self::normalized(item);
        if self.archive_tracking && !self.archive_pending.lost() {
            self.archive_dirty.insert(item.id.clone());
        }
        if let Some(index) = self.index(&item.id) {
            let previous = &self.items[index];
            crate::service::tab_chat::host_page_edge::keep_earliest_position(
                &mut item,
                previous.source_record.as_ref(),
            );
            if item.kind == "user"
                && previous.kind == "user"
                && item.input_mid_turn.is_none()
                && (item.tool_flow_id.is_none() || item.tool_flow_id == previous.tool_flow_id)
            {
                item.input_mid_turn = previous.input_mid_turn;
                item.input_after_id = previous.input_after_id.clone();
                item.tool_flow_id = item.tool_flow_id.or_else(|| previous.tool_flow_id.clone());
            }
            item.seq = previous.seq;
            if item == *previous {
                return item;
            }
            if let Some(previous) = Self::user_source_id(&self.items[index]) {
                if Some(previous) != Self::user_source_id(&item) {
                    self.user_source_ids.remove(previous);
                }
            }
            item.seq = self.items[index].seq;
            if self.rereadable {
                self.cached_bytes = self
                    .cached_bytes
                    .saturating_sub(Self::row_bytes(&self.items[index]))
                    .saturating_add(Self::row_bytes(&item));
            }
            self.items[index] = item.clone();
        } else {
            item.seq = self
                .items
                .back()
                .map_or(0, |row| row.seq.saturating_add(1).max(0));
            self.positions
                .insert(item.id.clone(), self.head + self.items.len() as i64);
            if self.rereadable {
                self.cached_bytes = self.cached_bytes.saturating_add(Self::row_bytes(&item));
            }
            self.items.push_back(item.clone());
        }
        if let Some(source) = Self::user_source_id(&item) {
            self.user_source_ids.insert(source.into());
        }
        self.history_origin.remove(&item.id);
        self.publish_row(&mut item);
        item
    }
    pub fn next_ordinal(&self) -> u64 {
        self.items
            .back()
            .map_or(0, |row| row.seq.saturating_add(1).max(0) as u64)
    }
    pub fn restore_transcript(&mut self, rows: Vec<ChatMsg>) {
        for row in rows {
            if self.positions.contains_key(&row.id) {
                continue;
            }
            let seq = row.seq;
            let id = row.id.clone();
            self.reconcile(row);
            // A restored row came from disk, so it has nothing new to append.
            self.archive_dirty.remove(&id);
            self.archive_pending.remove(&id);
            if let Some(index) = self.index(&id) {
                self.items[index].seq = seq;
            }
        }
    }
    /// Completion evidence borrows a bounded recent window; it never clones transcript rows.
    pub(crate) fn terminal_evidence(&self) -> (String, bool) {
        use serde::Serialize;
        if self.items.len() <= TERMINAL_ROWS {
            let mut budget = TerminalBudget {
                scalars: TERMINAL_BYTES,
                nodes: TERMINAL_BYTES,
                depth: 0,
            };
            if self.items.serialize(&mut budget).is_ok() {
                let mut output = TerminalWriter(Vec::new());
                if serde_json::to_writer(&mut output, &self.items).is_ok() {
                    return (String::from_utf8(output.0).expect("JSON is UTF8"), true);
                }
            }
        }
        let mut remaining = TERMINAL_BYTES - PARTIAL_TERMINAL.len();
        let mut pieces = Vec::new();
        for row in self.items.iter().rev().take(TERMINAL_ROWS) {
            if remaining <= 1 {
                break;
            }
            let take = remaining.saturating_sub(1).min(row.content.len());
            let mut start = row.content.len() - take;
            while !row.content.is_char_boundary(start) {
                start += 1;
            }
            let part = &row.content[start..];
            remaining -= part.len() + 1;
            pieces.push(part);
        }
        let mut output = String::with_capacity(TERMINAL_BYTES);
        output.push_str(PARTIAL_TERMINAL);
        for part in pieces.into_iter().rev() {
            output.push_str(part);
            output.push('\n');
        }
        (output, false)
    }

    pub fn snapshot(&self) -> Vec<ChatMsg> {
        self.items.iter().cloned().collect()
    }
    pub fn get(&self, id: &str) -> Option<&ChatMsg> {
        self.index(id).map(|index| &self.items[index])
    }
    pub fn has_turn(&self, turn: &str) -> bool {
        self.items
            .iter()
            .any(|item| item.tool_flow_id.as_deref() == Some(turn))
    }
    pub fn truncate_after_turn(&mut self, turn: &str) -> bool {
        let Some(end) = self
            .items
            .iter()
            .rposition(|item| item.tool_flow_id.as_deref() == Some(turn))
        else {
            return false;
        };
        let mut truncated = false;
        while self.items.len() > end + 1 {
            if let Some(item) = self.items.pop_back() {
                truncated = true;
                self.positions.remove(&item.id);
                if let Some(source) = Self::user_source_id(&item) {
                    self.user_source_ids.remove(source);
                }
                self.history_origin.remove(&item.id);
                self.live_during_backfill.remove(&item.id);
                if self.rereadable {
                    self.cached_bytes = self.cached_bytes.saturating_sub(Self::row_bytes(&item));
                }
            }
        }
        if truncated {
            self.counting_epoch = next_counting_epoch();
            self.bump_revision();
        }
        true
    }
    /// Drops a row shown for a message that turned out never to have reached the agent.
    pub fn withdraw(&mut self, id: &str) {
        if self.get(id).is_some_and(|row| row.seq < 0) || self.evicted.contains(id) {
            self.prefix_changes.mark(id, true);
        }
        self.sync_archive_epoch(true);
        self.archive_dirty.remove(id);
        if self.archive_tracking {
            self.archive_pending.withdraw(id);
        }
        let Some(index) = self.index(id) else {
            if self.evicted.contains(id) {
                self.revision = self.revision.wrapping_add(1);
                self.publication
                    .remove(&self.counting_epoch, self.revision, id);
            }
            return;
        };
        let Some(row) = self.items.remove(index) else {
            return;
        };
        self.positions.remove(id);
        for (offset, later) in self.items.iter().enumerate().skip(index) {
            self.positions
                .insert(later.id.clone(), self.head + offset as i64);
        }
        if let Some(source) = Self::user_source_id(&row) {
            self.user_source_ids.remove(source);
        }
        self.history_origin.remove(id);
        self.live_during_backfill.remove(id);
        self.archive_dirty.remove(id);
        if self.rereadable {
            self.cached_bytes = self.cached_bytes.saturating_sub(Self::row_bytes(&row));
        }
        self.revision = self.revision.wrapping_add(1);
        self.publication
            .remove(&self.counting_epoch, self.revision, id);
    }
    pub fn last_message_id(&self) -> Option<&str> {
        self.items.back().map(|row| row.id.as_str())
    }

    pub fn tail(&self, limit: usize) -> Vec<ChatMsg> {
        self.items
            .range(self.items.len().saturating_sub(limit)..)
            .cloned()
            .collect()
    }
}

const TERMINAL_ROWS: usize = 32;
const TERMINAL_BYTES: usize = 8 * 1024;
const TERMINAL_DEPTH: usize = 8;
const PARTIAL_TERMINAL: &str = "PARTIAL recent content projection; metadata omitted; full transcript bytecount/digest unavailable\n";

struct TerminalWriter(Vec<u8>);
impl std::io::Write for TerminalWriter {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if bytes.len() > TERMINAL_BYTES.saturating_sub(self.0.len()) {
            return Err(std::io::Error::other("terminal evidence byte cap"));
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

// Admission only: reject large scalars/containers before the JSON escaper can traverse them.
struct TerminalBudget {
    scalars: usize,
    nodes: usize,
    depth: usize,
}
struct TerminalFields<'a>(&'a mut TerminalBudget);
impl TerminalFields<'_> {
    fn visit<T: ?Sized + serde::Serialize>(&mut self, value: &T) -> Result<(), serde_json::Error> {
        value.serialize(&mut *self.0)
    }
}
fn terminal_limit() -> serde_json::Error {
    <serde_json::Error as serde::ser::Error>::custom("terminal evidence traversal cap")
}
impl TerminalBudget {
    fn node(&mut self) -> Result<(), serde_json::Error> {
        self.nodes = self.nodes.checked_sub(1).ok_or_else(terminal_limit)?;
        Ok(())
    }
    fn scalar(&mut self, bytes: usize) -> Result<(), serde_json::Error> {
        self.scalars = self.scalars.checked_sub(bytes).ok_or_else(terminal_limit)?;
        self.node()
    }
    fn fields(&mut self) -> Result<TerminalFields<'_>, serde_json::Error> {
        self.node()?;
        if self.depth >= TERMINAL_DEPTH {
            return Err(terminal_limit());
        }
        self.depth += 1;
        Ok(TerminalFields(self))
    }
}
impl Drop for TerminalFields<'_> {
    fn drop(&mut self) {
        self.0.depth -= 1;
    }
}

macro_rules! terminal_primitive {
    ($($method:ident: $kind:ty),* $(,)?) => { $(fn $method(self, _: $kind) -> Result<(), Self::Error> { self.node() })* };
}
impl<'a> serde::Serializer for &'a mut TerminalBudget {
    type Ok = ();
    type Error = serde_json::Error;
    type SerializeSeq = TerminalFields<'a>;
    type SerializeTuple = TerminalFields<'a>;
    type SerializeTupleStruct = TerminalFields<'a>;
    type SerializeTupleVariant = TerminalFields<'a>;
    type SerializeMap = TerminalFields<'a>;
    type SerializeStruct = TerminalFields<'a>;
    type SerializeStructVariant = TerminalFields<'a>;
    terminal_primitive!(serialize_bool:bool, serialize_i8:i8, serialize_i16:i16, serialize_i32:i32, serialize_i64:i64, serialize_i128:i128,
        serialize_u8:u8, serialize_u16:u16, serialize_u32:u32, serialize_u64:u64, serialize_u128:u128, serialize_f32:f32, serialize_f64:f64, serialize_char:char);
    fn serialize_str(self, value: &str) -> Result<(), Self::Error> {
        self.scalar(value.len())?;
        let escaped_extra: usize = value
            .bytes()
            .map(|byte| match byte {
                b'"' | b'\\' | b'\x08' | b'\x0c' | b'\n' | b'\r' | b'\t' => 1,
                0x00..=0x1f => 5,
                _ => 0,
            })
            .sum();
        if escaped_extra > 0 {
            self.scalars = self
                .scalars
                .checked_sub(escaped_extra)
                .ok_or_else(terminal_limit)?;
        }
        Ok(())
    }
    fn serialize_bytes(self, value: &[u8]) -> Result<(), Self::Error> {
        self.scalar(value.len())
    }
    fn serialize_none(self) -> Result<(), Self::Error> {
        self.node()
    }
    fn serialize_some<T: ?Sized + serde::Serialize>(self, value: &T) -> Result<(), Self::Error> {
        self.node()?;
        value.serialize(self)
    }
    fn serialize_unit(self) -> Result<(), Self::Error> {
        self.node()
    }
    fn serialize_unit_struct(self, _: &'static str) -> Result<(), Self::Error> {
        self.node()
    }
    fn serialize_unit_variant(
        self,
        _: &'static str,
        _: u32,
        variant: &'static str,
    ) -> Result<(), Self::Error> {
        self.scalar(variant.len())
    }
    fn serialize_newtype_struct<T: ?Sized + serde::Serialize>(
        self,
        _: &'static str,
        value: &T,
    ) -> Result<(), Self::Error> {
        let mut fields = self.fields()?;
        fields.visit(value)
    }
    fn serialize_newtype_variant<T: ?Sized + serde::Serialize>(
        self,
        _: &'static str,
        _: u32,
        variant: &'static str,
        value: &T,
    ) -> Result<(), Self::Error> {
        self.scalar(variant.len())?;
        let mut fields = self.fields()?;
        fields.visit(value)
    }
    fn serialize_seq(self, _: Option<usize>) -> Result<Self::SerializeSeq, Self::Error> {
        self.fields()
    }
    fn serialize_tuple(self, _: usize) -> Result<Self::SerializeTuple, Self::Error> {
        self.fields()
    }
    fn serialize_tuple_struct(
        self,
        _: &'static str,
        _: usize,
    ) -> Result<Self::SerializeTupleStruct, Self::Error> {
        self.fields()
    }
    fn serialize_tuple_variant(
        self,
        _: &'static str,
        _: u32,
        variant: &'static str,
        _: usize,
    ) -> Result<Self::SerializeTupleVariant, Self::Error> {
        self.scalar(variant.len())?;
        self.fields()
    }
    fn serialize_map(self, _: Option<usize>) -> Result<Self::SerializeMap, Self::Error> {
        self.fields()
    }
    fn serialize_struct(
        self,
        _: &'static str,
        _: usize,
    ) -> Result<Self::SerializeStruct, Self::Error> {
        self.fields()
    }
    fn serialize_struct_variant(
        self,
        _: &'static str,
        _: u32,
        variant: &'static str,
        _: usize,
    ) -> Result<Self::SerializeStructVariant, Self::Error> {
        self.scalar(variant.len())?;
        self.fields()
    }
    fn collect_str<T: ?Sized + std::fmt::Display>(self, _: &T) -> Result<(), Self::Error> {
        Err(terminal_limit())
    }
}
macro_rules! terminal_sequence {
    ($trait:ident, $method:ident) => {
        impl serde::ser::$trait for TerminalFields<'_> {
            type Ok = ();
            type Error = serde_json::Error;
            fn $method<T: ?Sized + serde::Serialize>(
                &mut self,
                value: &T,
            ) -> Result<(), Self::Error> {
                value.serialize(&mut *self.0)
            }
            fn end(self) -> Result<(), Self::Error> {
                Ok(())
            }
        }
    };
}
terminal_sequence!(SerializeSeq, serialize_element);
terminal_sequence!(SerializeTuple, serialize_element);
terminal_sequence!(SerializeTupleStruct, serialize_field);
terminal_sequence!(SerializeTupleVariant, serialize_field);
impl serde::ser::SerializeMap for TerminalFields<'_> {
    type Ok = ();
    type Error = serde_json::Error;
    fn serialize_key<T: ?Sized + serde::Serialize>(
        &mut self,
        value: &T,
    ) -> Result<(), Self::Error> {
        value.serialize(&mut *self.0)
    }
    fn serialize_value<T: ?Sized + serde::Serialize>(
        &mut self,
        value: &T,
    ) -> Result<(), Self::Error> {
        value.serialize(&mut *self.0)
    }
    fn end(self) -> Result<(), Self::Error> {
        Ok(())
    }
}
macro_rules! terminal_struct {
    ($trait:ident) => {
        impl serde::ser::$trait for TerminalFields<'_> {
            type Ok = ();
            type Error = serde_json::Error;
            fn serialize_field<T: ?Sized + serde::Serialize>(
                &mut self,
                key: &'static str,
                value: &T,
            ) -> Result<(), Self::Error> {
                self.0.scalar(key.len())?;
                value.serialize(&mut *self.0)
            }
            fn end(self) -> Result<(), Self::Error> {
                Ok(())
            }
        }
    };
}
terminal_struct!(SerializeStruct);
terminal_struct!(SerializeStructVariant);

#[cfg(test)]
#[path = "item_cache/respawn_tests.rs"]
mod respawn_tests;

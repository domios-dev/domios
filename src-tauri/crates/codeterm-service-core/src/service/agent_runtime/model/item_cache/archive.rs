use super::*;
use std::io::Write;

const MAX_PENDING_ROWS: usize = 512;
const MAX_PENDING_BYTES: usize =
    REREADABLE_CACHE_BYTES + 2 * codeterm_plugin::agent_runtime::MAX_RUNTIME_VALUE_BYTES;

#[derive(Default)]
pub(super) struct PendingRows {
    epoch: String,
    rows: HashMap<String, (ChatMsg, usize)>,
    retired: HashSet<String>,
    retired_bytes: usize,
    bytes: usize,
    lost: bool,
}

struct CountBytes(usize);

impl Write for CountBytes {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0 = self.0.saturating_add(bytes.len());
        if self.0 > MAX_PENDING_BYTES {
            return Err(std::io::ErrorKind::WriteZero.into());
        }
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl PendingRows {
    pub(super) fn synchronize(&mut self, epoch: &str) -> bool {
        if self.epoch == epoch {
            return false;
        }
        *self = Self {
            epoch: epoch.into(),
            ..Default::default()
        };
        true
    }
    pub(super) fn contains(&self, id: &str) -> bool {
        self.rows.contains_key(id)
    }
    pub(super) fn retired(&self, id: &str) -> bool {
        self.retired.contains(id)
    }
    pub(super) fn lost(&self) -> bool {
        self.lost
    }

    pub(super) fn pressure(&self) -> bool {
        self.lost || self.bytes >= REREADABLE_CACHE_BYTES / 2
    }

    fn admit(&mut self, row: &ChatMsg) -> Option<usize> {
        if self.lost || self.retired(&row.id) {
            return None;
        }
        let mut size = CountBytes(0);
        let encoded = serde_json::to_writer(&mut size, &row);
        let size = size
            .0
            .saturating_add(std::mem::size_of::<ChatMsg>())
            .saturating_add(row.id.len())
            .saturating_add(128);
        if encoded.is_err()
            || self
                .bytes
                .saturating_sub(self.rows.get(&row.id).map_or(0, |(_, bytes)| *bytes))
                .saturating_add(self.retired_bytes)
                .saturating_add(size)
                > MAX_PENDING_BYTES
        {
            self.lost = true;
            return None;
        }
        Some(size)
    }

    fn store(&mut self, row: ChatMsg, size: usize) {
        self.bytes = self
            .bytes
            .saturating_sub(self.rows.get(&row.id).map_or(0, |(_, bytes)| *bytes))
            .saturating_add(size);
        self.rows.insert(row.id.clone(), (row, size));
    }

    pub(super) fn retain(&mut self, row: ChatMsg) {
        if let Some(size) = self.admit(&row) {
            self.store(row, size);
        }
    }

    pub(super) fn retain_ref(&mut self, row: &ChatMsg) {
        if let Some(size) = self.admit(row) {
            self.store(row.clone(), size);
        }
    }

    pub(super) fn remove(&mut self, id: &str) {
        if let Some((_, bytes)) = self.rows.remove(id) {
            self.bytes = self.bytes.saturating_sub(bytes);
        }
    }

    pub(super) fn withdraw(&mut self, id: &str) {
        self.remove(id);
        if self.retired(id) {
            return;
        }
        let bytes = id.len().saturating_add(std::mem::size_of::<String>() + 64);
        if self
            .bytes
            .saturating_add(self.retired_bytes)
            .saturating_add(bytes)
            > MAX_PENDING_BYTES
        {
            self.lost = true;
        } else if !self.lost {
            self.retired.insert(id.into());
            self.retired_bytes += bytes;
        }
    }

    pub(super) fn take(&mut self) -> HashMap<String, ChatMsg> {
        self.bytes = 0;
        self.rows.drain().map(|(id, (row, _))| (id, row)).collect()
    }
}

impl ItemCache {
    pub(in crate::service::agent_runtime) fn archive_rows_lost(&self) -> bool {
        self.archive_pending.lost()
    }

    pub(in crate::service::agent_runtime) fn archive_pressure(&self) -> bool {
        self.archive_tracking && self.archive_pending.pressure()
    }

    pub(in crate::service::agent_runtime) fn track_epoch_archive(&mut self) {
        self.archive_tracking = true;
        self.sync_archive_epoch(true);
        self.archive_dirty.extend(
            self.items
                .iter()
                .filter(|row| row.seq >= 0)
                .map(|row| row.id.clone()),
        );
    }

    pub(super) fn sync_archive_epoch(&mut self, retain_live: bool) {
        if self.archive_pending.synchronize(&self.counting_epoch) {
            self.archive_dirty.clear();
            if retain_live && self.archive_tracking {
                self.archive_dirty.extend(
                    self.items
                        .iter()
                        .filter(|row| row.seq >= 0)
                        .map(|row| row.id.clone()),
                );
            }
        }
    }

    pub fn seed_prefix(&mut self, rows: Vec<ChatMsg>) -> Result<(), String> {
        let mut ids = HashSet::new();
        let mut positions = HashSet::new();
        for row in &rows {
            if row.seq >= 0
                || row.seq < -(1_i64 << 40)
                || !ids.insert(&row.id)
                || !positions.insert(row.seq)
            {
                return Err(
                    "Provider prefix must have distinct canonical negative row sequences and IDs"
                        .into(),
                );
            }
            if self
                .items
                .iter()
                .any(|known| known.seq == row.seq && known.id != row.id)
            {
                return Err("Provider prefix changed a canonical row position".into());
            }
        }
        for mut row in rows {
            if self.positions.contains_key(&row.id)
                || self.archive_pending.contains(&row.id)
                || self.archive_pending.retired(&row.id)
                || self.evicted.contains(&row.id)
            {
                continue;
            }
            self.history_origin.insert(row.id.clone());
            if let Some(source) = Self::user_source_id(&row) {
                self.user_source_ids.insert(source.into());
            }
            self.revision = self.revision.wrapping_add(1);
            self.publication
                .upsert(&self.counting_epoch, self.revision, &mut row);
            self.items.push_back(row);
        }
        self.items.make_contiguous().sort_by_key(|row| row.seq);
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
        self.evict();
        Ok(())
    }

    pub fn publish_prefix_changes(
        &mut self,
        upserts: &[ChatMsg],
        removals: &[String],
    ) -> Result<(), String> {
        if upserts.len() > MAX_PENDING_ROWS || removals.len() > MAX_PENDING_ROWS {
            return Err("Provider prefix reconciliation exceeds its retained row bound".into());
        }
        let removed: HashSet<_> = removals.iter().collect();
        if removed.len() != removals.len() {
            return Err("Provider prefix removals contain duplicate IDs".into());
        }
        let mut ids = HashSet::new();
        let mut sequences = HashSet::new();
        let mut bytes = CountBytes(0);
        for row in upserts {
            if row.seq >= 0
                || row.seq < -(1_i64 << 40)
                || !ids.insert(&row.id)
                || !sequences.insert(row.seq)
                || removed.contains(&row.id)
            {
                return Err(
                    "Provider prefix reconciliation has ambiguous canonical placement".into(),
                );
            }
            serde_json::to_writer(&mut bytes, row).map_err(|error| error.to_string())?;
            if self.archive_pending.retired(&row.id)
                || self.archive_pending.contains(&row.id)
                || self.evicted.live_override(&row.id)
                || self.get(&row.id).is_some_and(|known| {
                    known.seq != row.seq || (!self.history_origin.contains(&row.id) && known != row)
                })
            {
                return Err(
                    "Provider prefix reconciliation intersects a newer canonical row".into(),
                );
            }
            if self.items.iter().any(|known| {
                known.seq == row.seq && known.id != row.id && !removed.contains(&known.id)
            }) {
                return Err("Provider prefix reconciliation changed a canonical position".into());
            }
        }
        for id in removals {
            if self.evicted.live_override(id)
                || self
                    .get(id)
                    .is_some_and(|row| row.seq >= 0 || !self.history_origin.contains(id))
            {
                return Err("Provider prefix removal intersects a live canonical row".into());
            }
        }
        for id in removals {
            if let Some(index) = self.index(id) {
                if let Some(row) = self.items.remove(index) {
                    if let Some(source) = Self::user_source_id(&row) {
                        self.user_source_ids.remove(source);
                    }
                }
                self.positions.remove(id);
                self.head = 0;
                self.positions = self
                    .items
                    .iter()
                    .enumerate()
                    .map(|(index, row)| (row.id.clone(), index as i64))
                    .collect();
            }
            self.history_origin.remove(id);
            self.live_during_backfill.remove(id);
            self.revision = self.revision.wrapping_add(1);
            self.publication
                .remove(&self.counting_epoch, self.revision, id);
        }
        for row in upserts {
            let mut row = row.clone();
            self.revision = self.revision.wrapping_add(1);
            self.publication
                .upsert(&self.counting_epoch, self.revision, &mut row);
            if let Some(index) = self.index(&row.id) {
                self.items[index] = row;
            } else {
                self.evicted.remember(&row, false);
            }
        }
        if self.rereadable {
            self.cached_bytes = self.items.iter().map(Self::row_bytes).sum();
        }
        self.evict();
        Ok(())
    }
}

#[cfg(test)]
mod tests;

use super::*;
use std::ops::Range;

impl ItemCache {
    /// The visit source validates scoped membership before calling this owner-only journal seam.
    pub fn publish_history_changes(
        &mut self,
        upserts: &[ChatMsg],
        removals: &[String],
        allowed: Range<i64>,
    ) -> Result<(), String> {
        if allowed.start < -(1_i64 << 53) + 1
            || allowed.end > -(1_i64 << 40)
            || allowed.start >= allowed.end
            || upserts.len() > 512
            || removals.len() > 512
        {
            return Err("Invalid archived visit journal range or batch bound".into());
        }
        let mut ids = HashSet::new();
        let mut sequences = HashSet::new();
        let mut bytes = 0usize;
        let mut largest = 0usize;
        for row in upserts {
            let size = crate::service::tab_chat::host_page_edge::row_bytes(row)?;
            largest = largest.max(size);
            bytes = bytes.saturating_add(size);
            if !allowed.contains(&row.seq)
                || !ids.insert(&row.id)
                || !sequences.insert(row.seq)
                || size > crate::service::tab_chat::host_page_edge::MAX_ROW_BYTES
                || self.positions.contains_key(&row.id)
                || self.archive_pending.contains(&row.id)
                || self.archive_pending.retired(&row.id)
                || self.evicted.contains(&row.id)
                || self.items.iter().any(|known| known.seq == row.seq)
            {
                return Err(
                    "Archived visit intersects a current canonical row or exceeds bounds".into(),
                );
            }
        }
        if bytes > (32 * 1024 * 1024usize).saturating_add(largest) {
            return Err("Archived visit exceeds retained history byte bounds".into());
        }
        for id in removals {
            if !ids.insert(id)
                || self.positions.contains_key(id)
                || self.archive_pending.contains(id)
                || self.archive_pending.retired(id)
                || self.evicted.contains(id)
            {
                return Err("Archived visit removal intersects a current canonical row".into());
            }
        }
        for id in removals {
            self.revision = self.revision.wrapping_add(1);
            self.publication
                .remove(&self.counting_epoch, self.revision, id);
        }
        for row in upserts {
            let mut row = row.clone();
            self.revision = self.revision.wrapping_add(1);
            self.publication
                .upsert(&self.counting_epoch, self.revision, &mut row);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;

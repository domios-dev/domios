use crate::service::agent_runtime::model::ItemCache;
use codeterm_types::agent::chat_types::ChatMsg;
use std::collections::HashSet;

pub(super) const CHANGED: &str = "transcript_read_cut_changed";

pub(super) struct ReadCut {
    pub epoch: String,
    pub revision: u64,
    first: Option<(i64, String)>,
}

impl ReadCut {
    pub fn capture(cache: &ItemCache) -> Self {
        Self {
            epoch: cache.counting_epoch().to_owned(),
            revision: cache.revision(),
            first: cache.rows().next().map(|row| (row.seq, row.id.clone())),
        }
    }

    pub fn kept(epoch: &str, rows: &[ChatMsg]) -> Self {
        Self {
            epoch: epoch.to_owned(),
            revision: 0,
            first: rows.first().map(|row| (row.seq, row.id.clone())),
        }
    }

    pub fn finish(self, cache: &ItemCache, rows: &[ChatMsg]) -> Result<Self, String> {
        let current = Self::capture(cache);
        if self.epoch != current.epoch || self.first != current.first {
            return Err(CHANGED.into());
        }
        if self.revision == current.revision {
            return Ok(current);
        }
        let ids: HashSet<_> = rows.iter().map(|row| row.id.as_str()).collect();
        let changes = cache
            .transcript_changes(&self.epoch, self.revision)
            .ok_or(CHANGED)?;
        if changes.iter().any(|change| {
            change
                .upserts
                .iter()
                .any(|row| ids.contains(row.id.as_str()))
                || change
                    .appends
                    .iter()
                    .any(|row| ids.contains(row.id.as_str()))
                || change.removals.iter().any(|id| ids.contains(id.as_str()))
        }) {
            return Err(CHANGED.into());
        }
        Ok(current)
    }
}

#[cfg(test)]
mod tests;

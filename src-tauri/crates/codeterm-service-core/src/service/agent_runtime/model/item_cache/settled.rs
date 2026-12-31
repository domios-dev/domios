//! What the host remembers about rows, so a provider may forget the ones it finished.

use super::*;
use std::hash::{Hash, Hasher};

/// Identities kept for rows that left the cache; about 1 MB for the longest chats.
pub const EVICTED_IDENTITIES: usize = 8192;

#[derive(Clone)]
struct Evicted {
    seq: i64,
    timestamp: Option<String>,
    digest: u64,
    closed: bool,
    from_live: bool,
}

#[derive(Default)]
pub(super) struct EvictedRows {
    known: HashMap<String, Evicted>,
    order: VecDeque<String>,
}

impl EvictedRows {
    pub(super) fn contains(&self, id: &str) -> bool {
        self.known.contains_key(id)
    }
    pub(super) fn live_override(&self, id: &str) -> bool {
        self.known.get(id).is_some_and(|row| row.from_live)
    }
    pub(super) fn remember(&mut self, row: &ChatMsg, from_live: bool) {
        let entry = Evicted {
            seq: row.seq,
            timestamp: row.timestamp.clone(),
            digest: digest(row),
            closed: closed_tool(row),
            from_live,
        };
        if self.known.insert(row.id.clone(), entry).is_none() {
            self.order.push_back(row.id.clone());
        }
        while self.order.len() > EVICTED_IDENTITIES {
            if let Some(oldest) = self.order.pop_front() {
                self.known.remove(&oldest);
            }
        }
    }
}

/// Host clocks fill missing times, so a repeated row differs only in them.
fn digest(row: &ChatMsg) -> u64 {
    let row = ChatMsg {
        seq: 0,
        timestamp: None,
        tool_started_at_ms: None,
        tool_completed_at_ms: None,
        ..row.clone()
    };
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    serde_json::to_vec(&row)
        .unwrap_or_default()
        .hash(&mut hasher);
    hasher.finish()
}

/// An interrupted tool may still report its real result, and an agent or a background task can
/// work again after it finished.
fn closed_tool(row: &ChatMsg) -> bool {
    row.kind == "tool_call"
        && row.tool_kind.as_deref() != Some("agent")
        && row.tool_background_task_id.is_none()
        && matches!(
            row.tool_status.as_deref(),
            Some("completed" | "failed" | "error" | "abandoned")
        )
}

impl ItemCache {
    /// Whether a late start would show a finished tool as running again.
    pub fn reopens(&self, item: &ChatMsg) -> bool {
        item.tool_status.as_deref() == Some("running")
            && item.tool_background_task_id.is_none()
            && match self.get(&item.id) {
                Some(row) => closed_tool(row),
                None => self
                    .evicted
                    .known
                    .get(&item.id)
                    .is_some_and(|row| row.closed),
            }
    }

    /// Takes one live row and returns it only when the chat has something new to show.
    pub fn show_live(&mut self, mut item: ChatMsg, at: u64) -> Option<ChatMsg> {
        if self.archive_pending.retired(&item.id) {
            return None;
        }
        if let Some(previous) = self.get(&item.id).cloned() {
            let archived = !self.archive_dirty.contains(&item.id);
            let row = self.reconcile_live(item, at);
            if row != previous {
                return Some(row);
            }
            if archived {
                self.archive_dirty.remove(&row.id);
            }
            return None;
        }
        let Some(known) = self.evicted.known.get(&item.id).cloned() else {
            return Some(self.reconcile_live(item, at));
        };
        item.timestamp = item.timestamp.or(known.timestamp);
        // The row keeps its old place. Adding it again would show it a second time at the end.
        let mut row = Self::normalized(self.stamped(item, at));
        row.seq = known.seq;
        if digest(&row) == known.digest {
            return None;
        }
        self.evicted.remember(&row, true);
        self.publish_row(&mut row);
        Some(row)
    }
}

#[cfg(test)]
mod tests;

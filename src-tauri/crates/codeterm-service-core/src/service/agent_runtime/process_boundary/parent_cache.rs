use super::SnapshotFreshness;
use parking_lot::Mutex;
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};

/// Bounds staleness for shared background process-tree reads across concurrent runtimes;
/// never signals readiness and adds no timer-driven polling.
pub(super) const SHARED_PARENT_SNAPSHOT_TTL: Duration = Duration::from_millis(200);

#[derive(Debug, Default)]
pub(super) struct ParentSnapshot {
    parents: HashMap<u32, u32>,
    children: HashMap<u32, Vec<u32>>,
}

impl ParentSnapshot {
    pub(super) fn from_parents(parents: HashMap<u32, u32>) -> Self {
        let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
        for (&pid, &parent_pid) in &parents {
            children.entry(parent_pid).or_default().push(pid);
        }
        Self { parents, children }
    }

    pub(super) fn parent_of(&self, pid: u32) -> Option<u32> {
        self.parents.get(&pid).copied()
    }

    pub(super) fn children_of(&self, parent_pid: u32) -> &[u32] {
        self.children
            .get(&parent_pid)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }
}

struct CachedSnapshot {
    taken_at: Instant,
    snapshot: Arc<ParentSnapshot>,
}

/// Coalesces concurrent background parent-table reads within a short TTL.
#[derive(Default)]
pub(super) struct ParentSnapshotCache {
    cached: Mutex<Option<CachedSnapshot>>,
}

impl ParentSnapshotCache {
    pub(super) fn new() -> Self {
        Self::default()
    }

    pub(super) fn get_or_refresh(
        &self,
        ttl: Duration,
        freshness: SnapshotFreshness,
        fetch: impl FnOnce() -> Result<HashMap<u32, u32>, String>,
    ) -> Result<Arc<ParentSnapshot>, String> {
        self.get_or_refresh_at(ttl, freshness, Instant::now, fetch)
    }

    pub(super) fn get_or_refresh_at(
        &self,
        ttl: Duration,
        freshness: SnapshotFreshness,
        now: impl Fn() -> Instant,
        fetch: impl FnOnce() -> Result<HashMap<u32, u32>, String>,
    ) -> Result<Arc<ParentSnapshot>, String> {
        let min_taken_at = match freshness {
            SnapshotFreshness::Exact => {
                return Ok(Arc::new(ParentSnapshot::from_parents(fetch()?)));
            }
            SnapshotFreshness::Shared { min_taken_at } => min_taken_at,
        };
        let mut slot = self.cached.lock();
        let current = now();
        if let Some(entry) = slot.as_ref() {
            let within_ttl = current.saturating_duration_since(entry.taken_at) < ttl;
            let fresh_enough = min_taken_at.is_none_or(|floor| entry.taken_at >= floor);
            if within_ttl && fresh_enough {
                return Ok(Arc::clone(&entry.snapshot));
            }
        }
        // Stamp taken_at before fetch so a concurrent turn ending mid-snapshot never reuses it.
        let started_at = now();
        let snapshot = Arc::new(ParentSnapshot::from_parents(fetch()?));
        *slot = Some(CachedSnapshot {
            taken_at: started_at,
            snapshot: Arc::clone(&snapshot),
        });
        Ok(snapshot)
    }
}

#[cfg(windows)]
pub(super) fn parents_for_observe(
    freshness: SnapshotFreshness,
    fetch: impl FnOnce() -> Result<HashMap<u32, u32>, String>,
) -> Result<Arc<ParentSnapshot>, String> {
    static CACHE: std::sync::OnceLock<ParentSnapshotCache> = std::sync::OnceLock::new();
    CACHE.get_or_init(ParentSnapshotCache::new).get_or_refresh(
        SHARED_PARENT_SNAPSHOT_TTL,
        freshness,
        fetch,
    )
}

/// Collects descendant and extra Job-member processes using one shared `ParentSnapshot`,
/// so Job-member parent resolution never triggers a second OS process-table snapshot.
pub(super) fn collect_members_with_parents<M>(
    root_pid: u32,
    parents: &ParentSnapshot,
    descendants: Vec<(u32, u32, M)>,
    job_pids: Option<Vec<u32>>,
    mut open_job_member: impl FnMut(u32) -> Option<M>,
) -> HashMap<u32, (u32, M)> {
    let mut members: HashMap<u32, (u32, M)> = HashMap::with_capacity(descendants.len());
    for (pid, parent_pid, member) in descendants {
        members.insert(pid, (parent_pid, member));
    }
    if let Some(job_pids) = job_pids {
        for pid in job_pids {
            if pid == root_pid || members.contains_key(&pid) || members.len() >= 256 {
                continue;
            }
            if let Some(member) = open_job_member(pid) {
                let parent = parents.parent_of(pid).unwrap_or(root_pid);
                members.insert(pid, (parent, member));
            }
        }
    }
    members
}

#[cfg(test)]
mod tests;

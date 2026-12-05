use std::collections::HashMap;
use std::sync::{Arc, Weak};

use parking_lot::Mutex;

use super::ServiceContext;

#[derive(Default)]
struct TeamAdmissions {
    entries: Mutex<HashMap<String, Weak<Mutex<()>>>>,
}

impl TeamAdmissions {
    fn with_teams<R>(&self, team_ids: &[&str], operation: impl FnOnce() -> R) -> Result<R, String> {
        if team_ids.is_empty() || team_ids.iter().any(|id| id.is_empty() || id.trim() != *id) {
            return Err("Team admission requires nonempty, trimmed Team ids".into());
        }
        let mut ids = team_ids.to_vec();
        ids.sort_unstable();
        ids.dedup();
        let locks: Vec<Arc<Mutex<()>>> = {
            let mut entries = self.entries.lock();
            entries.retain(|_, entry| entry.strong_count() > 0);
            ids.into_iter()
                .map(|id| {
                    if let Some(lock) = entries.get(id).and_then(Weak::upgrade) {
                        lock
                    } else {
                        let lock = Arc::new(Mutex::new(()));
                        entries.insert(id.to_string(), Arc::downgrade(&lock));
                        lock
                    }
                })
                .collect()
        };
        let _guards: Vec<_> = locks.iter().map(|lock| lock.lock()).collect();
        Ok(operation())
    }
}

impl ServiceContext {
    /// Acquire canonical Team ids before mux or store locks; never nest admission or await inside.
    pub fn with_team_lifecycle_admission<R>(
        &self,
        team_ids: &[&str],
        operation: impl FnOnce() -> R,
    ) -> Result<R, String> {
        self.ext_or_init::<TeamAdmissions>(TeamAdmissions::default)
            .with_teams(team_ids, operation)
    }
}

#[cfg(test)]
mod tests;

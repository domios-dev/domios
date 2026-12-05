use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Weak};

use parking_lot::{Mutex, RwLock};

use super::ServiceContext;

#[derive(Default)]
struct TeamAdmissions {
    entries: Mutex<HashMap<String, Weak<Mutex<()>>>>,
}

#[derive(Default)]
struct AppRootAdmission {
    gate: RwLock<()>,
    epoch: AtomicU64,
    identity: Arc<()>,
}

#[derive(Clone, Debug)]
pub struct AppRootEpoch {
    identity: Arc<()>,
    value: u64,
}

pub struct AppRootWrite<'a> {
    identity: &'a Arc<()>,
    previous: u64,
    current: u64,
}

impl AppRootWrite<'_> {
    pub fn epoch(&self) -> AppRootEpoch {
        AppRootEpoch {
            identity: Arc::clone(self.identity),
            value: self.current,
        }
    }

    pub fn unchanged_since(&self, epoch: &AppRootEpoch) -> bool {
        Arc::ptr_eq(self.identity, &epoch.identity) && self.previous == epoch.value
    }
}

impl AppRootAdmission {
    fn advance(&self) -> Result<(u64, u64), String> {
        let previous = self
            .epoch
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |value| {
                Some(value.saturating_add(1))
            })
            .map_err(|_| "app root epoch is unavailable".to_string())?;
        if previous >= u64::MAX - 1 {
            return Err("app root epoch is exhausted".to_string());
        }
        Ok((previous, previous + 1))
    }

    fn read<R>(&self, operation: impl FnOnce() -> R) -> Result<R, String> {
        let _guard = self.gate.read();
        self.advance()?;
        Ok(operation())
    }

    fn write<R>(&self, operation: impl FnOnce(&AppRootWrite<'_>) -> R) -> Result<R, String> {
        let _guard = self.gate.write();
        let (previous, current) = self.advance()?;
        Ok(operation(&AppRootWrite {
            identity: &self.identity,
            previous,
            current,
        }))
    }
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
    /// Acquire before Team admission; never nest app-root admission or await inside.
    pub fn with_app_root_read<R>(&self, operation: impl FnOnce() -> R) -> Result<R, String> {
        self.ext_or_init::<AppRootAdmission>(AppRootAdmission::default)
            .read(operation)
    }

    /// Capture an epoch or verify it at root cutover; never acquire Team admission inside.
    pub fn with_app_root_write<R>(
        &self,
        operation: impl FnOnce(&AppRootWrite<'_>) -> R,
    ) -> Result<R, String> {
        self.ext_or_init::<AppRootAdmission>(AppRootAdmission::default)
            .write(operation)
    }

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

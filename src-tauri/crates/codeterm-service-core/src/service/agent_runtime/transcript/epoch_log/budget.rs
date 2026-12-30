use super::*;
use std::{
    collections::HashMap,
    sync::{LazyLock, Weak},
    time::Instant,
};

const CHAT_BYTES: u64 = 256 * 1024 * 1024;
const TOTAL_BYTES: u64 = 2 * 1024 * 1024 * 1024;

#[derive(Debug)]
enum Limit {
    Chat,
    Total,
}

impl std::fmt::Display for Limit {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::Chat => "Epoch transcript reached its per-chat disk budget",
            Self::Total => "Epoch transcripts reached their total disk budget",
        })
    }
}

impl std::error::Error for Limit {}

pub(in crate::service::agent_runtime::transcript) fn permanent_disk_limit(
    error: &std::io::Error,
) -> bool {
    error
        .get_ref()
        .and_then(|error| error.downcast_ref::<Limit>())
        .is_some_and(|limit| matches!(limit, Limit::Chat))
}

struct Registered {
    owner: Weak<EpochFiles>,
    created: Instant,
}

#[derive(Default)]
struct DiskBudget(Mutex<HashMap<PathBuf, Registered>>);

static DISK: LazyLock<DiskBudget> = LazyLock::new(DiskBudget::default);

fn used(root: &Path) -> std::io::Result<u64> {
    let mut entries = match std::fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(_) if root.is_file() => return std::fs::metadata(root).map(|metadata| metadata.len()),
        Err(error) => return Err(error),
    };
    entries.try_fold(0u64, |total, entry| {
        let metadata = entry?.metadata()?;
        if !metadata.is_file() {
            return Err(std::io::Error::other(
                "Unexpected directory in epoch transcript storage",
            ));
        }
        Ok(total.saturating_add(metadata.len()))
    })
}

impl DiskBudget {
    fn write<T>(
        &self,
        log: &EpochLog,
        additional: u64,
        chat_limit: u64,
        total_limit: u64,
        write: impl FnOnce() -> std::io::Result<T>,
    ) -> std::io::Result<T> {
        let mut entries = self.0.lock();
        entries
            .entry(log.files.root.clone())
            .or_insert_with(|| Registered {
                owner: Arc::downgrade(&log.files),
                created: Instant::now(),
            });
        let mut closed: Vec<_> = entries
            .iter()
            .filter(|(_, entry)| entry.owner.strong_count() == 0)
            .map(|(root, entry)| (root.clone(), entry.created))
            .collect();
        closed.sort_by_key(|(_, created)| *created);
        for (root, _) in closed {
            match std::fs::remove_dir_all(&root) {
                Ok(()) => {
                    entries.remove(&root);
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    entries.remove(&root);
                }
                Err(_) => (),
            }
        }
        let own = used(&log.files.root)?;
        if own.saturating_add(additional) > chat_limit {
            return Err(std::io::Error::other(Limit::Chat));
        }
        let total = entries.keys().fold(0u64, |total, root| {
            total.saturating_add(used(root).unwrap_or(CHAT_BYTES))
        });
        if total.saturating_add(additional) > total_limit {
            return Err(std::io::Error::other(Limit::Total));
        }
        // The serialized disk gate lives only on blocking workers, outside every cache guard.
        write()
    }
}

pub(in crate::service::agent_runtime::transcript) fn with_disk_budget<T>(
    log: &EpochLog,
    additional: u64,
    write: impl FnOnce() -> std::io::Result<T>,
) -> std::io::Result<T> {
    DISK.write(log, additional, CHAT_BYTES, TOTAL_BYTES, write)
}

#[cfg(test)]
mod tests;

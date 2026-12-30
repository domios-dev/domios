use super::*;

const DIRECTORY: &str = "runtime-epoch-transcripts";

#[derive(Clone)]
pub(super) struct EpochLog {
    pub(super) epoch: String,
    pub(super) first_sequence: i64,
    files: Arc<EpochFiles>,
}

struct EpochFiles {
    root: PathBuf,
    lost: AtomicBool,
}

impl Drop for EpochFiles {
    fn drop(&mut self) {
        let path = self.root.clone();
        drop(crate::async_runtime::spawn_blocking(move || {
            if let Err(error) = std::fs::remove_dir_all(&path) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    log::debug!("[runtime-transcript] retired epoch log cleanup failed: {error}");
                }
            }
        }));
    }
}

impl EpochLog {
    pub(super) fn paths(&self) -> [PathBuf; 3] {
        [
            "archive.prev.jsonl",
            "unused-snapshot.jsonl",
            "archive.jsonl",
        ]
        .map(|name| self.files.root.join(name))
    }

    pub(super) fn mark_lost(&self) {
        self.files.lost.store(true, Ordering::Release);
    }
}

/// Called once during daemon startup on a blocking worker, before sessions can create epoch logs.
pub(crate) fn cleanup_epoch_logs() -> std::io::Result<()> {
    let root = crate::paths::data_dir().join(DIRECTORY);
    match std::fs::remove_dir_all(&root) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    std::fs::create_dir_all(root)
}

pub(super) fn current(session: &Session) -> Option<EpochLog> {
    let cache = session.cache.lock();
    let log = session
        .transcript_io
        .epoch_log
        .lock()
        .as_ref()
        .filter(|log| log.epoch == cache.counting_epoch())
        .cloned();
    log
}

pub(crate) fn has_epoch_log(session: &Session) -> bool {
    current(session).is_some()
}

/// Activate only after the provider prefix has been seeded; these rows are never copied into the log.
pub(crate) fn start_epoch_log(session: &Arc<Session>) {
    if !session
        .adapter
        .lock()
        .as_ref()
        .and_then(|adapter| adapter.agent_runtime())
        .is_some_and(|capability| capability.stored_history)
    {
        return;
    }
    let io = &session.transcript_io;
    let mut writer = io.archive.lock();
    let mut cache = session.cache.lock();
    activate(
        io,
        &mut cache,
        &mut writer,
        crate::paths::data_dir()
            .join(DIRECTORY)
            .join(uuid::Uuid::new_v4().to_string()),
    );
}

fn activate(
    io: &TranscriptIo,
    cache: &mut ItemCache,
    writer: &mut Option<ArchiveWriter>,
    root: PathBuf,
) -> EpochLog {
    let mut log = io.epoch_log.lock();
    if let Some(log) = log
        .as_ref()
        .filter(|log| log.epoch == cache.counting_epoch())
    {
        return log.clone();
    }
    let first_sequence = cache
        .rows()
        .last()
        .map_or(0, |row| row.seq.saturating_add(1));
    drop(cache.take_archive_rows());
    cache.track_archive();
    *io.pending_withdrawals.lock() = Default::default();
    *writer = None;
    let activated = EpochLog {
        epoch: cache.counting_epoch().to_owned(),
        first_sequence,
        files: Arc::new(EpochFiles {
            root,
            lost: AtomicBool::new(false),
        }),
    };
    *log = Some(activated.clone());
    activated
}

pub(super) fn older_rows(
    log: &EpochLog,
    loaded: &LoadedRows,
    skip: usize,
) -> std::io::Result<RetainedPage> {
    if log.files.lost.load(Ordering::Acquire) {
        return Ok(RetainedPage {
            messages: Vec::new(),
            more: false,
            lost: true,
        });
    }
    retained::page_before_from(
        &log.paths(),
        loaded,
        skip,
        OLDER_PAGE_ROWS,
        chatbackend_history::PAGE_BYTES,
        log.first_sequence,
    )
    .map(|page| {
        page.unwrap_or(RetainedPage {
            messages: Vec::new(),
            more: false,
            lost: loaded
                .first_sequence()
                .is_some_and(|seq| seq > log.first_sequence),
        })
    })
}

#[cfg(test)]
mod tests;

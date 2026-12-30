use super::*;

#[derive(Clone)]
pub(super) struct Withdrawal {
    epoch: String,
    revision: u64,
    row: Option<ChatMsg>,
}

impl TranscriptIo {
    pub(super) fn record_withdrawal(&self, cache: &ItemCache, id: &str, row: Option<ChatMsg>) {
        let epoch = cache.counting_epoch().to_owned();
        let mut pending = self.pending_withdrawals.lock();
        pending.retain(|_, entry| entry.epoch == epoch);
        pending.insert(
            id.into(),
            Withdrawal {
                epoch,
                revision: cache.revision(),
                row,
            },
        );
    }

    pub(super) fn flush_archive(
        &self,
        writer: &mut Option<ArchiveWriter>,
        cache: &Mutex<ItemCache>,
        path: &Path,
        rotated: &Path,
        rotate_at: u64,
    ) -> std::io::Result<()> {
        let (rows, pending) = {
            let mut cache = cache.lock();
            let epoch = cache.counting_epoch().to_owned();
            let rows = cache.take_archive_rows();
            let pending: Vec<_> = self
                .pending_withdrawals
                .lock()
                .iter()
                .filter(|(_, entry)| entry.epoch == epoch)
                .map(|(id, entry)| (id.clone(), entry.clone()))
                .collect();
            (rows, pending)
        };
        if rows.is_empty() && pending.is_empty() {
            return Ok(());
        }
        let result = (|| {
            let log = archive_log(writer, path, rotated, rotate_at)?;
            let bounded: Vec<_> = rows.iter().cloned().map(|row| bounded_row(row).0).collect();
            if !bounded.is_empty() {
                log.try_upsert(&bounded)?;
            }
            for (id, entry) in &pending {
                if let Some(row) = entry.row.as_ref() {
                    log.try_upsert(&[bounded_row(row.clone()).0])?;
                }
                if !log.remove(id) {
                    return Err(std::io::Error::other(
                        "Transcript withdrawal could not be fenced",
                    ));
                }
            }
            Ok(())
        })();
        if result.is_err() {
            cache.lock().mark_archive_rows(&rows);
            return result;
        }
        let mut current = self.pending_withdrawals.lock();
        for (id, entry) in pending {
            if current
                .get(&id)
                .is_some_and(|held| held.epoch == entry.epoch && held.revision == entry.revision)
            {
                current.remove(&id);
            }
        }
        Ok(())
    }
}

pub(super) fn older_session_rows(
    session: &Arc<Session>,
    loaded: &LoadedRows,
    skip: usize,
) -> std::io::Result<RetainedPage> {
    let context = session.context.lock().clone();
    let thread = context
        .thread_id
        .as_deref()
        .ok_or_else(|| std::io::Error::other("Transcript session has no thread"))?;
    let paths = retained_paths(&session.provider, thread);
    let io = &session.transcript_io;
    let mut writer = io.archive.lock();
    io.flush_archive(
        &mut writer,
        &session.cache,
        &paths[2],
        &paths[0],
        chatbackend_history::ARCHIVE_ROTATE_BYTES,
    )?;
    if !same_binding(&session.context.lock(), &context) {
        return Err(std::io::Error::other(
            "Transcript source changed during its writer fence",
        ));
    }
    older_thread_rows(&session.provider, thread, loaded, skip)
}

#[cfg(test)]
mod tests;

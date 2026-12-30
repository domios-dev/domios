use super::*;

const MAX_PENDING_WITHDRAWALS: usize = 4096;

#[derive(Default)]
pub(super) struct Withdrawals {
    pub(super) epoch: String,
    pub(super) entries: std::collections::HashMap<String, Withdrawal>,
    pub(super) lost: bool,
}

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
        if pending.epoch != epoch {
            *pending = Withdrawals {
                epoch: epoch.clone(),
                ..Default::default()
            };
        }
        if pending.lost {
            return;
        }
        if pending.entries.len() >= MAX_PENDING_WITHDRAWALS && !pending.entries.contains_key(id) {
            pending.entries.clear();
            pending.lost = true;
            return;
        }
        pending.entries.insert(
            id.into(),
            Withdrawal {
                epoch,
                revision: cache.revision(),
                row: row.map(|row| ChatMsg {
                    id: row.id,
                    seq: row.seq,
                    kind: row.kind,
                    ..Default::default()
                }),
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
        expected_epoch: Option<&str>,
    ) -> std::io::Result<()> {
        self.flush_archive_with_log(
            writer,
            cache,
            path,
            rotated,
            rotate_at,
            expected_epoch,
            None,
        )
    }

    pub(super) fn flush_epoch_archive(
        &self,
        writer: &mut Option<ArchiveWriter>,
        cache: &Mutex<ItemCache>,
        log: &epoch_log::EpochLog,
    ) -> std::io::Result<()> {
        let paths = log.paths();
        self.flush_archive_with_log(
            writer,
            cache,
            &paths[2],
            &paths[0],
            u64::MAX,
            Some(&log.epoch),
            Some(log),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn flush_archive_with_log(
        &self,
        writer: &mut Option<ArchiveWriter>,
        cache: &Mutex<ItemCache>,
        path: &Path,
        rotated: &Path,
        rotate_at: u64,
        expected_epoch: Option<&str>,
        epoch_log: Option<&epoch_log::EpochLog>,
    ) -> std::io::Result<()> {
        let (epoch, rows, pending) = {
            let mut cache = cache.lock();
            if expected_epoch.is_some_and(|epoch| cache.counting_epoch() != epoch) {
                return Err(std::io::Error::other(
                    "Transcript epoch changed before its writer fence",
                ));
            }
            if cache.archive_rows_lost() {
                return Err(std::io::Error::other(
                    "Transcript archive queue exceeded its retained bound",
                ));
            }
            let epoch = cache.counting_epoch().to_owned();
            let pending = self.pending_withdrawals.lock();
            if pending.epoch == epoch && pending.lost {
                return Err(std::io::Error::other(
                    "Transcript withdrawal fence exceeded its retained bound",
                ));
            }
            let rows = cache.take_archive_rows();
            let pending: Vec<_> = pending
                .entries
                .iter()
                .filter(|(_, entry)| entry.epoch == epoch)
                .map(|(id, entry)| (id.clone(), entry.clone()))
                .collect();
            (epoch, rows, pending)
        };
        if rows.is_empty() && pending.is_empty() {
            return Ok(());
        }
        let result = (|| {
            let bounded: Vec<_> = rows.iter().cloned().map(|row| bounded_row(row).0).collect();
            let mut additional = bounded.iter().try_fold(0u64, |total, row| {
                crate::service::tab_chat::host_page_edge::row_bytes(row)
                    .map(|bytes| total.saturating_add(bytes as u64 + 1))
                    .map_err(std::io::Error::other)
            })?;
            for (id, entry) in &pending {
                let id_bytes = serde_json::to_string(id)
                    .map_err(std::io::Error::other)?
                    .len() as u64;
                additional = additional.saturating_add(id_bytes.saturating_mul(3) + 512);
                if let Some(row) = entry.row.as_ref() {
                    additional = additional.saturating_add(
                        crate::service::tab_chat::host_page_edge::row_bytes(row)
                            .map_err(std::io::Error::other)? as u64
                            + 1,
                    );
                }
            }
            let mut write = || {
                let log = archive_log(writer, path, rotated, rotate_at)?;
                if !bounded.is_empty() {
                    log.try_upsert(&bounded)?;
                }
                for (id, entry) in &pending {
                    if let Some(row) = entry.row.as_ref() {
                        log.try_upsert(&[bounded_row(row.clone()).0])?;
                    }
                    log.fence_remove(id)?;
                }
                Ok(())
            };
            match epoch_log {
                Some(log) => epoch_log::with_disk_budget(log, additional, write),
                None => write(),
            }
        })();
        if let Err(error) = &result {
            if let Some(log) = epoch_log {
                if epoch_log::permanent_disk_limit(error) {
                    log.mark_lost();
                }
            }
            let mut cache = cache.lock();
            if cache.counting_epoch() == epoch {
                cache.mark_archive_rows(&rows);
            }
            return result;
        }
        let mut current = self.pending_withdrawals.lock();
        for (id, entry) in pending {
            if current
                .entries
                .get(&id)
                .is_some_and(|held| held.epoch == entry.epoch && held.revision == entry.revision)
            {
                current.entries.remove(&id);
            }
        }
        Ok(())
    }
}

pub(in crate::service::agent_runtime) fn older_session_rows(
    session: &Arc<Session>,
    loaded: &LoadedRows,
    skip: usize,
) -> std::io::Result<RetainedPage> {
    let context = session.context.lock().clone();
    let thread = context
        .thread_id
        .as_deref()
        .ok_or_else(|| std::io::Error::other("Transcript session has no thread"))?;
    let io = &session.transcript_io;
    let mut writer = io.archive.lock();
    let epoch_log = epoch_log::current(session);
    if epoch_log.is_none() && !selected(session) {
        return Err(std::io::Error::other("Transcript epoch log is not active"));
    }
    let epoch = epoch_log
        .as_ref()
        .map(|log| log.epoch.clone())
        .unwrap_or_else(|| session.cache.lock().counting_epoch().to_owned());
    let paths = epoch_log.as_ref().map_or_else(
        || retained_paths(&session.provider, thread),
        |log| log.paths(),
    );
    let flushed = if let Some(log) = epoch_log.as_ref() {
        io.flush_epoch_archive(&mut writer, &session.cache, log)
    } else {
        io.flush_archive(
            &mut writer,
            &session.cache,
            &paths[2],
            &paths[0],
            chatbackend_history::ARCHIVE_ROTATE_BYTES,
            Some(&epoch),
        )
    };
    if let Err(error) = flushed {
        if let Some(log) = epoch_log.as_ref() {
            log.mark_write_failed(io, &session.cache);
        }
        return Err(error);
    }
    if let Some(log) = epoch_log.as_ref() {
        log.mark_recovered();
    }
    if !same_binding(&session.context.lock(), &context) {
        return Err(std::io::Error::other(
            "Transcript source changed during its writer fence",
        ));
    }
    match epoch_log {
        Some(log) => epoch_log::older_rows(&log, loaded, skip),
        None => older_thread_rows(&session.provider, thread, loaded, skip),
    }
}

#[cfg(test)]
mod tests;

pub(in crate::service::agent_runtime) fn session_page_at_id(
    session: &Arc<Session>,
    target: &codeterm_types::host_transcript::HostTranscriptTarget,
) -> std::io::Result<
    Option<(
        RetainedPage,
        codeterm_types::host_transcript::HostTranscriptCut,
    )>,
> {
    let context = session.context.lock().clone();
    let thread = context
        .thread_id
        .as_deref()
        .ok_or_else(|| std::io::Error::other("Transcript session has no thread"))?;
    let io = &session.transcript_io;
    let mut writer = io.archive.lock();
    let log = epoch_log::current(session);
    if log.is_none() && !selected(session) {
        return Err(std::io::Error::other("Transcript log is not active"));
    }
    let cut = {
        let cache = session.cache.lock();
        codeterm_types::host_transcript::HostTranscriptCut {
            epoch: cache.counting_epoch().to_owned(),
            revision: cache.revision(),
        }
    };
    let paths = log.as_ref().map_or_else(
        || retained_paths(&session.provider, thread),
        |log| log.paths(),
    );
    let flushed = if let Some(log) = log.as_ref() {
        io.flush_epoch_archive(&mut writer, &session.cache, log)
    } else {
        io.flush_archive(
            &mut writer,
            &session.cache,
            &paths[2],
            &paths[0],
            chatbackend_history::ARCHIVE_ROTATE_BYTES,
            Some(&cut.epoch),
        )
    };
    if let Err(error) = flushed {
        if let Some(log) = log.as_ref() {
            log.mark_write_failed(io, &session.cache);
        }
        return Err(error);
    }
    if let Some(log) = log.as_ref() {
        log.mark_recovered();
    }
    if log.as_ref().is_some_and(|log| log.is_lost()) {
        return Err(std::io::Error::other(
            "Transcript epoch history is unavailable",
        ));
    }
    let page = retained::page_at_id(
        &paths,
        target,
        OLDER_PAGE_ROWS,
        chatbackend_history::PAGE_BYTES,
        log.as_ref().map_or(0, |log| log.first_sequence),
    )?;
    if !same_binding(&session.context.lock(), &context) {
        return Err(std::io::Error::other(
            "Transcript source changed during exact page read",
        ));
    }
    let cache = session.cache.lock();
    if cache.counting_epoch() != cut.epoch || cache.revision() != cut.revision {
        return Err(std::io::Error::other(
            "Transcript changed during exact page read",
        ));
    }
    Ok(page.map(|page| (page, cut)))
}

use crate::service::tab_chat::structured_sink::append::RowAppendTracker;
use codeterm_types::{agent::chat_types::ChatMsg, host_transcript::HostTranscriptChange};
use std::{collections::VecDeque, io::Write, sync::Arc};

const MAX_CHANGES: usize = 512;
const MAX_BYTES: usize = 4 * 1024 * 1024;

#[derive(Default)]
pub(crate) struct HostChangeLog {
    epoch: String,
    floor: u64,
    bytes: usize,
    changes: VecDeque<(Arc<HostTranscriptChange>, usize)>,
    appends: RowAppendTracker,
}

impl HostChangeLog {
    pub(crate) fn invalidate(&mut self, epoch: &str, revision: u64) {
        self.epoch = epoch.to_owned();
        self.floor = revision;
        self.bytes = 0;
        self.changes.clear();
        self.appends = RowAppendTracker::default();
    }

    pub(crate) fn upsert(&mut self, epoch: &str, revision: u64, row: &mut ChatMsg) {
        self.synchronize(epoch, revision.saturating_sub(1));
        let append = if row.image_data.is_some() || row.attachments.is_some() {
            self.appends.remove(&row.id);
            None
        } else {
            self.appends.track(row)
        };
        let (upserts, appends) = match append {
            Some(append) => (Vec::new(), vec![append]),
            None => (vec![row.clone()], Vec::new()),
        };
        self.push(HostTranscriptChange {
            epoch: epoch.to_owned(),
            revision,
            upserts,
            appends,
            removals: Vec::new(),
        });
    }

    pub(crate) fn remove(&mut self, epoch: &str, revision: u64, id: &str) {
        self.synchronize(epoch, revision.saturating_sub(1));
        self.appends.remove(id);
        self.push(HostTranscriptChange {
            epoch: epoch.to_owned(),
            revision,
            upserts: Vec::new(),
            appends: Vec::new(),
            removals: vec![id.to_owned()],
        });
    }

    pub(crate) fn since(
        &self,
        epoch: &str,
        revision: u64,
        current: u64,
    ) -> Option<Vec<Arc<HostTranscriptChange>>> {
        if self.epoch != epoch || revision < self.floor || revision > current {
            return None;
        }
        Some(
            self.changes
                .iter()
                .filter(|(change, _)| change.revision > revision)
                .map(|(change, _)| Arc::clone(change))
                .collect(),
        )
    }

    fn synchronize(&mut self, epoch: &str, previous: u64) {
        let last = self
            .changes
            .back()
            .map_or(self.floor, |(change, _)| change.revision);
        if self.epoch != epoch || last != previous {
            self.invalidate(epoch, previous);
        }
    }

    fn push(&mut self, change: HostTranscriptChange) {
        let mut size = WireBytes::default();
        if serde_json::to_writer(&mut size, &change).is_err() {
            self.invalidate(&change.epoch, change.revision);
            return;
        }
        self.bytes += size.0;
        self.changes.push_back((Arc::new(change), size.0));
        while self.changes.len() > 1 && (self.changes.len() > MAX_CHANGES || self.bytes > MAX_BYTES)
        {
            if let Some((change, bytes)) = self.changes.pop_front() {
                self.bytes -= bytes;
                self.floor = change.revision;
            }
        }
    }
}

#[derive(Default)]
struct WireBytes(usize);

impl Write for WireBytes {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0 = self.0.saturating_add(bytes.len());
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests;

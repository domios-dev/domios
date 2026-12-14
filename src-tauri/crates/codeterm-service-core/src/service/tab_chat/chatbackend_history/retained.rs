//! One session's rows across its log files. Only each row's place is indexed, so a page
//! of older rows costs the memory of that page.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, BufRead, BufReader};
use std::path::PathBuf;

use super::{removed_id, versions, ChatMsg, META_PREFIX, REMOVED_PREFIX};

struct Place {
    seq: i64,
    file: usize,
    at: u64,
}

pub struct RetainedRows {
    files: Vec<File>,
    places: HashMap<String, Place>,
}

pub struct RetainedPage {
    pub messages: Vec<ChatMsg>,
    /// Older rows remain below this page.
    pub more: bool,
    /// Order number of the oldest retained row.
    pub oldest_seq: Option<i64>,
}

impl RetainedRows {
    /// Indexes `paths`, oldest file first; the newest record of a row wins. `None` when no file exists.
    pub fn open(paths: &[PathBuf]) -> io::Result<Option<Self>> {
        let mut rows = Self {
            files: Vec::new(),
            places: HashMap::new(),
        };
        for path in paths {
            match File::open(path) {
                Ok(file) => rows.index(file)?,
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        }
        Ok((!rows.files.is_empty()).then_some(rows))
    }

    fn index(&mut self, file: File) -> io::Result<()> {
        let mut reader = BufReader::new(&file);
        let mut raw = Vec::new();
        let mut at = 0;
        loop {
            raw.clear();
            let count = reader.read_until(b'\n', &mut raw)?;
            if count == 0 || raw.last() != Some(&b'\n') {
                break;
            }
            let start = at;
            at += count as u64;
            let Ok(line) = std::str::from_utf8(&raw) else {
                continue;
            };
            let line = line.trim();
            if line.is_empty() || line.starts_with(META_PREFIX) {
                continue;
            }
            if line.starts_with(REMOVED_PREFIX) {
                if let Some(id) = removed_id(line) {
                    self.places.remove(&id);
                }
            } else if let Ok((id, seq)) = versions::placement(line) {
                let seq = seq
                    .or_else(|| self.places.get(&id).map(|place| place.seq))
                    .unwrap_or_default();
                let file = self.files.len();
                self.places.insert(
                    id,
                    Place {
                        seq,
                        file,
                        at: start,
                    },
                );
            }
        }
        drop(reader);
        self.files.push(file);
        Ok(())
    }

    pub fn all(self) -> io::Result<Vec<ChatMsg>> {
        self.page_before(&[], 0, usize::MAX, u64::MAX)
            .map(|page| page.messages)
    }

    /// Up to `limit` rows or about `budget` bytes, ending `skip` rows above the first `loaded` row.
    pub fn page_before(
        mut self,
        loaded: &[ChatMsg],
        skip: usize,
        limit: usize,
        budget: u64,
    ) -> io::Result<RetainedPage> {
        let first = loaded.first().map(|row| (row.seq, row.id.as_str()));
        let loaded: HashSet<&str> = loaded.iter().map(|row| row.id.as_str()).collect();
        let mut older: Vec<(String, Place)> = self
            .places
            .drain()
            .filter(|(id, place)| {
                !loaded.contains(id.as_str())
                    && first.is_none_or(|first| (place.seq, id.as_str()) < first)
            })
            .collect();
        older.sort_unstable_by(|(left, at), (right, other)| {
            at.seq.cmp(&other.seq).then_with(|| left.cmp(right))
        });
        let mut start = older.len().saturating_sub(skip);
        let mut bytes = 0;
        let mut messages = Vec::new();
        while start > 0 && messages.len() < limit && bytes < budget {
            start -= 1;
            let (id, place) = &older[start];
            let line = versions::resolve(&mut self.files[place.file], place.at, id)?;
            bytes += line.len() as u64;
            messages.push(
                serde_json::from_str::<ChatMsg>(&line)
                    .map_err(io::Error::other)?
                    .with_segments(),
            );
        }
        messages.reverse();
        Ok(RetainedPage {
            messages,
            more: start > 0,
            oldest_seq: older.first().map(|(_, place)| place.seq),
        })
    }
}

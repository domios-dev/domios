//! One session's rows across its log files. Only each row's place is indexed, so a page
//! of older rows costs the memory of that page.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, BufRead, BufReader, Seek, SeekFrom};
use std::path::PathBuf;
use std::time::SystemTime;

use parking_lot::Mutex;

use super::{removed_id, versions, ChatMsg, META_PREFIX, REMOVED_PREFIX};

#[derive(Clone, Copy)]
struct Place {
    seq: i64,
    file: usize,
    at: u64,
}

#[derive(Default)]
struct Index {
    places: HashMap<String, Place>,
    /// Size and time of each file when it was indexed; `None` for a missing one.
    stamps: Vec<Option<(u64, SystemTime)>>,
    /// Where the newest file, the only one that grows, was read to.
    read_to: u64,
}

/// The chat being scrolled: its next page reads only what its log gained meanwhile.
static LAST: Mutex<Option<(Vec<PathBuf>, Index)>> = Mutex::new(None);

pub struct RetainedPage {
    pub messages: Vec<ChatMsg>,
    /// Older rows remain below this page.
    pub more: bool,
    /// Order number of the oldest retained row.
    pub oldest_seq: Option<i64>,
}

/// Every row of `paths`, oldest file first; the newest record of a row wins. `None` when no file exists.
pub fn all(paths: &[PathBuf]) -> io::Result<Option<Vec<ChatMsg>>> {
    let Some((mut files, index)) = open(paths, Index::default())? else {
        return Ok(None);
    };
    page_of(&mut files, &index, &[], 0, usize::MAX, u64::MAX).map(|page| Some(page.messages))
}

/// Up to `limit` rows or about `budget` bytes, ending `skip` rows above the first `loaded` row.
pub fn page_before(
    paths: &[PathBuf],
    loaded: &[ChatMsg],
    skip: usize,
    limit: usize,
    budget: u64,
) -> io::Result<Option<RetainedPage>> {
    let known = LAST
        .lock()
        .take()
        .filter(|(indexed, _)| indexed == paths)
        .map(|(_, index)| index)
        .unwrap_or_default();
    let Some((mut files, index)) = open(paths, known)? else {
        return Ok(None);
    };
    let page = page_of(&mut files, &index, loaded, skip, limit, budget)?;
    *LAST.lock() = Some((paths.to_vec(), index));
    Ok(Some(page))
}

/// Opens `paths` and brings `known` up to date with them.
fn open(paths: &[PathBuf], known: Index) -> io::Result<Option<(Vec<Option<File>>, Index)>> {
    let mut files = Vec::new();
    let mut stamps = Vec::new();
    for path in paths {
        let file = match File::open(path) {
            Ok(file) => Some(file),
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(error) => return Err(error),
        };
        stamps.push(match &file {
            Some(file) => {
                let metadata = file.metadata()?;
                Some((metadata.len(), metadata.modified()?))
            }
            None => None,
        });
        files.push(file);
    }
    if files.iter().all(Option::is_none) {
        return Ok(None);
    }
    let newest = files.len() - 1;
    let length = stamps[newest].map_or(0, |(length, _)| length);
    let current = known.stamps.len() == stamps.len()
        && known.stamps[..newest] == stamps[..newest]
        && length >= known.read_to;
    let mut index = if current { known } else { Index::default() };
    for (number, file) in files.iter().enumerate() {
        let Some(file) = file.as_ref().filter(|_| !current || number == newest) else {
            continue;
        };
        let from = if number == newest { index.read_to } else { 0 };
        let end = scan(&mut index.places, file, number, from)?;
        if number == newest {
            index.read_to = end;
        }
    }
    index.stamps = stamps;
    Ok(Some((files, index)))
}

/// Indexes the complete records of `file` from `from` on; answers where they end.
fn scan(
    places: &mut HashMap<String, Place>,
    mut file: &File,
    number: usize,
    from: u64,
) -> io::Result<u64> {
    file.seek(SeekFrom::Start(from))?;
    let mut reader = BufReader::new(file);
    let mut raw = Vec::new();
    let mut end = from;
    loop {
        raw.clear();
        let count = reader.read_until(b'\n', &mut raw)?;
        if count == 0 || raw.last() != Some(&b'\n') {
            return Ok(end);
        }
        let at = end;
        end += count as u64;
        let Ok(line) = std::str::from_utf8(&raw) else {
            continue;
        };
        let line = line.trim();
        if line.is_empty() || line.starts_with(META_PREFIX) {
            continue;
        }
        if line.starts_with(REMOVED_PREFIX) {
            if let Some(id) = removed_id(line) {
                places.remove(&id);
            }
        } else if let Ok((id, seq)) = versions::placement(line) {
            let seq = seq
                .or_else(|| places.get(&id).map(|place| place.seq))
                .unwrap_or_default();
            places.insert(
                id,
                Place {
                    seq,
                    file: number,
                    at,
                },
            );
        }
    }
}

fn page_of(
    files: &mut [Option<File>],
    index: &Index,
    loaded: &[ChatMsg],
    skip: usize,
    limit: usize,
    budget: u64,
) -> io::Result<RetainedPage> {
    let first = loaded.first().map(|row| (row.seq, row.id.as_str()));
    let loaded: HashSet<&str> = loaded.iter().map(|row| row.id.as_str()).collect();
    let mut older: Vec<(i64, &str, Place)> = index
        .places
        .iter()
        .map(|(id, place)| (place.seq, id.as_str(), *place))
        .filter(|(seq, id, _)| {
            !loaded.contains(id) && first.is_none_or(|first| (*seq, *id) < first)
        })
        .collect();
    older.sort_unstable_by_key(|(seq, id, _)| (*seq, *id));
    let mut start = older.len().saturating_sub(skip);
    let mut bytes = 0;
    let mut messages = Vec::new();
    while start > 0 && messages.len() < limit && bytes < budget {
        start -= 1;
        let (_, id, place) = older[start];
        let file = files[place.file]
            .as_mut()
            .ok_or_else(|| io::Error::other("history file is gone"))?;
        let line = versions::resolve(file, place.at, id)?;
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
        oldest_seq: older.first().map(|(seq, _, _)| *seq),
    })
}

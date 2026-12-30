//! One session's rows across its log files. Only each row's place is indexed, so a page
//! of older rows costs the memory of that page.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, BufRead, BufReader, Seek, SeekFrom};
use std::path::PathBuf;
use std::time::SystemTime;

use parking_lot::Mutex;

use super::{removed_id, versions, ChatMsg, META_PREFIX, REMOVED_PREFIX};

#[derive(Default)]
struct FileIndex {
    /// Order number and position of the newest record of each row.
    places: HashMap<String, (i64, u64)>,
    /// Rows taken back, with their order number when this file also recorded them.
    removed: HashMap<String, Option<i64>>,
    /// Size and time of the file when it was indexed; `None` for a missing one.
    stamp: Option<(u64, SystemTime)>,
    read_to: u64,
}

struct Index {
    paths: Vec<PathBuf>,
    files: Vec<FileIndex>,
}

/// Chats being scrolled, newest last: the next page of one reads only what its logs gained.
static RECENT: Mutex<Vec<Index>> = Mutex::new(Vec::new());
const INDEXED_CHATS: usize = 4;

/// What memory already shows of a chat, as far as finding the rows above it needs.
#[derive(Default)]
pub struct LoadedRows {
    first: Option<(i64, String)>,
    ids: HashSet<String>,
}

impl LoadedRows {
    pub fn first_sequence(&self) -> Option<i64> {
        self.first.as_ref().map(|(seq, _)| *seq)
    }

    pub fn of<'a>(rows: impl IntoIterator<Item = &'a ChatMsg>) -> Self {
        let mut loaded = Self::default();
        for row in rows {
            loaded
                .first
                .get_or_insert_with(|| (row.seq, row.id.clone()));
            loaded.ids.insert(row.id.clone());
        }
        loaded
    }
}

pub struct RetainedPage {
    pub messages: Vec<ChatMsg>,
    /// Older rows remain below this page.
    pub more: bool,
    /// The page ends at the oldest row still kept, and rows before that one existed.
    pub lost: bool,
}

/// A consecutive canonical interval, selected by an exact row identity.
pub fn page_at_id(
    paths: &[PathBuf],
    target: &codeterm_types::host_transcript::HostTranscriptTarget,
    limit: usize,
    budget: u64,
    first_sequence: i64,
) -> io::Result<Option<RetainedPage>> {
    use codeterm_types::host_transcript::HostTranscriptTarget;
    let Some((mut files, index)) = open(paths, None)? else {
        return Ok(None);
    };
    let (rows, withdrawn) = canonical(&index);
    let mut ordered: Vec<_> = rows
        .into_iter()
        .filter(|(_, (seq, ..))| *seq >= first_sequence)
        .map(|(id, (seq, file, at))| (seq, id, file, at))
        .collect();
    ordered.sort_unstable();
    let id = match target {
        HostTranscriptTarget::Before { id }
        | HostTranscriptTarget::After { id }
        | HostTranscriptTarget::Around { id } => id,
    };
    let Some(anchor) = ordered
        .iter()
        .position(|(_, candidate, ..)| *candidate == id)
    else {
        return Ok(None);
    };
    let (mut start, end, reverse) = match target {
        HostTranscriptTarget::Before { .. } => (anchor.saturating_sub(limit), anchor, true),
        HostTranscriptTarget::After { .. } => (
            anchor + 1,
            (anchor + 1).saturating_add(limit).min(ordered.len()),
            false,
        ),
        HostTranscriptTarget::Around { .. } => {
            let start = anchor;
            (start, start.saturating_add(limit).min(ordered.len()), false)
        }
    };
    let mut messages = Vec::new();
    let mut bytes = 0;
    let positions: Box<dyn Iterator<Item = usize>> = if reverse {
        Box::new((start..end).rev())
    } else {
        Box::new(start..end)
    };
    for position in positions {
        let (_, id, number, at) = ordered[position];
        let file = files[number]
            .as_mut()
            .ok_or_else(|| io::Error::other("history file is gone"))?;
        let line = versions::resolve(file, at, id)?;
        if !messages.is_empty() && bytes + line.len() as u64 > budget {
            break;
        }
        bytes += line.len() as u64;
        messages.push(
            serde_json::from_str::<ChatMsg>(&line)
                .map_err(io::Error::other)?
                .with_segments(),
        );
        if reverse {
            start = position;
        }
    }
    if reverse {
        messages.reverse();
    }
    let oldest = ordered.first().map_or(first_sequence, |(seq, ..)| *seq);
    let withdrawn: HashSet<_> = withdrawn.into_values().collect();
    Ok(Some(RetainedPage {
        messages,
        more: start > 0,
        lost: start == 0 && (first_sequence..oldest).any(|seq| !withdrawn.contains(&seq)),
    }))
}

/// Every row of `paths`, oldest file first; the newest record of a row wins. `None` when no file exists.
pub fn all(paths: &[PathBuf]) -> io::Result<Option<Vec<ChatMsg>>> {
    let Some((mut files, index)) = open(paths, None)? else {
        return Ok(None);
    };
    let nothing = LoadedRows::default();
    page_of(&mut files, &index, &nothing, 0, usize::MAX, u64::MAX, 0)
        .map(|page| Some(page.messages))
}

/// Up to `limit` rows or about `budget` bytes, ending `skip` rows above the first `loaded` row.
pub fn page_before(
    paths: &[PathBuf],
    loaded: &LoadedRows,
    skip: usize,
    limit: usize,
    budget: u64,
) -> io::Result<Option<RetainedPage>> {
    page_before_from(paths, loaded, skip, limit, budget, 0)
}

/// A post-seed log begins at `first_sequence`; its provider-owned prefix is outside this log.
pub fn page_before_from(
    paths: &[PathBuf],
    loaded: &LoadedRows,
    skip: usize,
    limit: usize,
    budget: u64,
    first_sequence: i64,
) -> io::Result<Option<RetainedPage>> {
    let known = {
        let mut recent = RECENT.lock();
        let at = recent.iter().position(|index| index.paths == paths);
        at.map(|at| recent.remove(at))
    };
    let Some((mut files, index)) = open(paths, known)? else {
        return Ok(None);
    };
    let page = page_of(
        &mut files,
        &index,
        loaded,
        skip,
        limit,
        budget,
        first_sequence,
    )?;
    let mut recent = RECENT.lock();
    recent.retain(|other| other.paths != index.paths);
    recent.push(index);
    if recent.len() > INDEXED_CHATS {
        recent.remove(0);
    }
    Ok(Some(page))
}

/// Opens `paths` and brings `known` up to date with them.
fn open(paths: &[PathBuf], known: Option<Index>) -> io::Result<Option<(Vec<Option<File>>, Index)>> {
    let mut files = Vec::new();
    for path in paths {
        files.push(match File::open(path) {
            Ok(file) => Some(file),
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(error) => return Err(error),
        });
    }
    if files.iter().all(Option::is_none) {
        return Ok(None);
    }
    let mut index = known.unwrap_or_else(|| Index {
        paths: paths.to_vec(),
        files: paths.iter().map(|_| FileIndex::default()).collect(),
    });
    let newest = files.len() - 1;
    let mut rotated = false;
    for (number, (file, indexed)) in files.iter().zip(&mut index.files).enumerate() {
        let stamp = match file {
            Some(file) => {
                let metadata = file.metadata()?;
                Some((metadata.len(), metadata.modified()?))
            }
            None => None,
        };
        if number == 0 {
            rotated = stamp != indexed.stamp;
        }
        if stamp == indexed.stamp && !(rotated && number == newest) {
            continue;
        }
        // Only the newest file grows by appending, until it moves to the oldest place.
        let grew = number == newest
            && !rotated
            && stamp.is_some_and(|(length, _)| length >= indexed.read_to);
        if !grew {
            *indexed = FileIndex::default();
        }
        if let Some(file) = file {
            scan(indexed, file)?;
        }
        indexed.stamp = stamp;
    }
    Ok(Some((files, index)))
}

/// Indexes the complete records `file` gained since it was last read.
fn scan(index: &mut FileIndex, mut file: &File) -> io::Result<()> {
    file.seek(SeekFrom::Start(index.read_to))?;
    let mut reader = BufReader::new(file);
    let mut raw = Vec::new();
    loop {
        raw.clear();
        let count = reader.read_until(b'\n', &mut raw)?;
        if count == 0 || raw.last() != Some(&b'\n') {
            return Ok(());
        }
        let at = index.read_to;
        index.read_to += count as u64;
        let Ok(line) = std::str::from_utf8(&raw) else {
            continue;
        };
        let line = line.trim();
        if line.is_empty() || line.starts_with(META_PREFIX) {
            continue;
        }
        if line.starts_with(REMOVED_PREFIX) {
            if let Some(id) = removed_id(line) {
                let seq = index.places.remove(&id).map(|(seq, _)| seq);
                index.removed.insert(id, seq);
            }
        } else if let Ok((id, seq)) = versions::placement(line) {
            let seq = seq
                .or_else(|| index.places.get(&id).map(|(seq, _)| *seq))
                .unwrap_or_default();
            index.removed.remove(&id);
            index.places.insert(id, (seq, at));
        }
    }
}

fn page_of(
    files: &mut [Option<File>],
    index: &Index,
    loaded: &LoadedRows,
    skip: usize,
    limit: usize,
    budget: u64,
    first_sequence: i64,
) -> io::Result<RetainedPage> {
    let (rows, withdrawn) = canonical(index);
    let first = loaded.first.as_ref().map(|(seq, id)| (*seq, id.as_str()));
    let mut older: Vec<(i64, &str, usize, u64)> = rows
        .into_iter()
        .map(|(id, (seq, file, at))| (seq, id, file, at))
        .filter(|(seq, id, ..)| {
            !loaded.ids.contains(*id) && first.is_none_or(|first| (*seq, *id) < first)
        })
        .collect();
    older.sort_unstable();
    let mut start = older.len().saturating_sub(skip);
    let mut bytes = 0;
    let mut messages = Vec::new();
    while start > 0 && messages.len() < limit && bytes < budget {
        start -= 1;
        let (_, id, file, at) = older[start];
        let file = files[file]
            .as_mut()
            .ok_or_else(|| io::Error::other("history file is gone"))?;
        let line = versions::resolve(file, at, id)?;
        bytes += line.len() as u64;
        messages.push(
            serde_json::from_str::<ChatMsg>(&line)
                .map_err(io::Error::other)?
                .with_segments(),
        );
    }
    messages.reverse();
    let oldest = older
        .iter()
        .find(|(seq, ..)| *seq >= first_sequence)
        .map(|(seq, ..)| *seq)
        .or(first
            .filter(|(seq, _)| *seq >= first_sequence)
            .map(|(seq, _)| seq))
        .unwrap_or(first_sequence);
    let withdrawn: HashSet<i64> = withdrawn.into_values().collect();
    Ok(RetainedPage {
        messages,
        more: start > 0,
        lost: start == 0 && (first_sequence..oldest).any(|seq| !withdrawn.contains(&seq)),
    })
}

type Places<'a> = HashMap<&'a str, (i64, usize, u64)>;

fn canonical(index: &Index) -> (Places<'_>, HashMap<&str, i64>) {
    let mut rows: HashMap<&str, (i64, usize, u64)> = HashMap::new();
    let mut withdrawn: HashMap<&str, i64> = HashMap::new();
    for (number, file) in index.files.iter().enumerate() {
        for (id, seq) in &file.removed {
            let placed = rows.remove(id.as_str()).map(|(seq, ..)| seq);
            if let Some(seq) = seq.or(placed) {
                withdrawn.insert(id, seq);
            }
        }
        for (id, (seq, at)) in &file.places {
            withdrawn.remove(id.as_str());
            rows.insert(id, (*seq, number, *at));
        }
    }
    (rows, withdrawn)
}

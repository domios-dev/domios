//! Remembers where `<root>/<project>/<file>` was found, so an exact-id lookup
//! stops probing every project directory once the transcript is known.

use parking_lot::Mutex;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

/// A directory whose entries named like `needle` change when a session's store does.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionStoreSignal {
    pub directory: PathBuf,
    pub needle: String,
    pub recursive: bool,
}

const CAPACITY: usize = 4096;

static INDEX: LazyLock<Mutex<Index>> = LazyLock::new(Mutex::default);

#[derive(Default)]
struct Index(HashMap<PathBuf, PathBuf>);

impl Index {
    fn known(&self, key: &Path) -> Option<PathBuf> {
        self.0.get(key).cloned()
    }

    fn remember(&mut self, key: PathBuf, found: PathBuf) {
        if self.0.len() >= CAPACITY && !self.0.contains_key(&key) {
            self.0.clear();
        }
        self.0.insert(key, found);
    }
}

pub(crate) fn locate(root: &Path, session_id: &str, file_name: &str) -> Option<PathBuf> {
    resolve(
        &INDEX,
        root,
        file_name,
        || crate::session_evidence::stored_transcript_path(session_id),
        |path| crate::provider_account::read_allowed(path) && path.is_file(),
        || probe(root, file_name),
    )
}

/// Known location, then hook-reported evidence, and a directory scan only on a miss.
/// Misses are not remembered: the transcript may appear at any time.
fn resolve(
    index: &Mutex<Index>,
    root: &Path,
    file_name: &str,
    evidence: impl FnOnce() -> Option<PathBuf>,
    present: impl Fn(&Path) -> bool,
    scan: impl FnOnce() -> Option<PathBuf>,
) -> Option<PathBuf> {
    let key = root.join(file_name);
    let known = index.lock().known(&key);
    if let Some(path) = known.filter(|path| present(path)) {
        return Some(path);
    }
    let reported = evidence().filter(|path| {
        path.file_name().is_some_and(|name| name == file_name)
            && path.parent().and_then(Path::parent) == Some(root)
            && present(path)
    });
    let found = reported.or_else(scan)?;
    index.lock().remember(key, found.clone());
    Some(found)
}

fn probe(root: &Path, file_name: &str) -> Option<PathBuf> {
    crate::provider_account::read_directory(root)
        .ok()?
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path().join(file_name))
        .find(|path| path.is_file())
}

#[cfg(test)]
mod tests;

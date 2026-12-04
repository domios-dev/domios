//! File events that can end a transient start failure, coalesced into one pending wake-up.
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use std::path::{Path, PathBuf};
use tokio::sync::mpsc;

pub(super) struct ServerSignals {
    _watcher: RecommendedWatcher,
    wakes: mpsc::Receiver<()>,
}

impl ServerSignals {
    /// Blocking: resolves each target's directory the way the file system reports its events.
    pub(super) fn watch(targets: Vec<PathBuf>) -> Result<Self, String> {
        let targets: Vec<PathBuf> = targets.into_iter().map(resolved).collect();
        // Capacity one: a burst of staging writes is one wake-up, never a queue of attempts.
        let (wake, wakes) = mpsc::channel(1);
        let matched = targets.clone();
        let mut watcher =
            notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
                if event.is_ok_and(|event| touches_target(&event.paths, &matched)) {
                    let _ = wake.try_send(());
                }
            })
            .map_err(|error| error.to_string())?;
        let mut watched = 0;
        for directory in watch_directories(&targets) {
            match watcher.watch(&directory, RecursiveMode::NonRecursive) {
                Ok(()) => watched += 1,
                Err(error) => {
                    log::debug!("[frontend-shell] server signal directory skipped: {error}")
                }
            }
        }
        if watched == 0 {
            return Err("No server signal directory can be watched".into());
        }
        Ok(Self {
            _watcher: watcher,
            wakes,
        })
    }

    pub(super) async fn next(&mut self) -> Option<()> {
        self.wakes.recv().await
    }
}

fn resolved(target: PathBuf) -> PathBuf {
    let canonical = target
        .parent()
        .zip(target.file_name())
        .and_then(|(parent, name)| parent.canonicalize().ok().map(|parent| parent.join(name)));
    canonical.unwrap_or(target)
}

pub(super) fn watch_directories(targets: &[PathBuf]) -> Vec<PathBuf> {
    let mut directories: Vec<PathBuf> = Vec::new();
    for directory in targets.iter().filter_map(|target| target.parent()) {
        if !directories.iter().any(|known| same_path(known, directory)) {
            directories.push(directory.to_path_buf());
        }
    }
    directories
}

pub(super) fn touches_target(paths: &[PathBuf], targets: &[PathBuf]) -> bool {
    paths
        .iter()
        .any(|path| targets.iter().any(|target| same_path(path, target)))
}

/// Windows and macOS file systems ignore case, so their event paths may differ from ours only in case.
fn same_path(left: &Path, right: &Path) -> bool {
    if !cfg!(any(windows, target_os = "macos")) {
        return left == right;
    }
    let (mut left, mut right) = (left.components(), right.components());
    loop {
        match (left.next(), right.next()) {
            (None, None) => return true,
            (Some(left), Some(right))
                if left.as_os_str().eq_ignore_ascii_case(right.as_os_str()) => {}
            _ => return false,
        }
    }
}

#[cfg(test)]
mod tests;

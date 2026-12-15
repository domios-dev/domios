use std::path::Path;

/// Runs a detached task's blocking write under `path`. Test fixtures wait for admitted writes and
/// refuse later ones with `None` before removing their directory; production always runs `write`.
pub fn admit<T>(path: &Path, write: impl FnOnce() -> T) -> Option<T> {
    #[cfg(any(test, feature = "test-support"))]
    let _live = fixture::enter(path)?;
    #[cfg(not(any(test, feature = "test-support")))]
    let _ = path;
    Some(write())
}

#[cfg(any(test, feature = "test-support"))]
pub(crate) use fixture::seal;

#[cfg(any(test, feature = "test-support"))]
mod fixture {
    use parking_lot::{Condvar, Mutex};
    use std::path::{Path, PathBuf};

    struct Writes {
        live: Vec<PathBuf>,
        sealed: Vec<PathBuf>,
    }

    static WRITES: Mutex<Writes> = Mutex::new(Writes {
        live: Vec::new(),
        sealed: Vec::new(),
    });
    static FINISHED: Condvar = Condvar::new();

    pub(super) struct LiveWrite(PathBuf);

    pub(super) fn enter(path: &Path) -> Option<LiveWrite> {
        let mut writes = WRITES.lock();
        if writes.sealed.iter().any(|root| path.starts_with(root)) {
            return None;
        }
        writes.live.push(path.to_path_buf());
        Some(LiveWrite(path.to_path_buf()))
    }

    impl Drop for LiveWrite {
        fn drop(&mut self) {
            let mut writes = WRITES.lock();
            if let Some(index) = writes.live.iter().position(|path| *path == self.0) {
                writes.live.swap_remove(index);
            }
            FINISHED.notify_all();
        }
    }

    /// Refuses new writes under `root`, then waits for the admitted ones; false past `deadline`.
    pub(crate) fn seal(root: &Path, deadline: std::time::Duration) -> bool {
        let mut writes = WRITES.lock();
        writes.sealed.push(root.to_path_buf());
        !FINISHED
            .wait_while_for(
                &mut writes,
                |writes| writes.live.iter().any(|path| path.starts_with(root)),
                deadline,
            )
            .timed_out()
    }
}

//! The server's pre-logger trail in `<data>/logs/server-bootstrap.log`, so a boot that dies
//! before logging exists still states how far it got. Progress also feeds the launcher's bound.

use std::{
    fs::OpenOptions,
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};

const MAX_FILE_BYTES: u64 = 256 * 1024;
const MAX_PENDING_LINES: usize = 32;

#[derive(Default)]
struct Trail {
    path: Option<PathBuf>,
    pending: Vec<String>,
}

static TRAIL: Mutex<Trail> = Mutex::new(Trail {
    path: None,
    pending: Vec::new(),
});
static REPORT_TO_LAUNCHER: AtomicBool = AtomicBool::new(false);

/// Only a bootstrap child on private pipes has a launcher that reads progress.
pub fn report_to_launcher() {
    REPORT_TO_LAUNCHER.store(true, Ordering::Release);
}

/// Lines recorded before the data directory was known are flushed here.
pub fn open(data: &Path) {
    let mut trail = TRAIL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let path = data.join("logs/server-bootstrap.log");
    if path
        .parent()
        .and_then(|dir| std::fs::create_dir_all(dir).ok())
        .is_none()
    {
        return;
    }
    if std::fs::metadata(&path).is_ok_and(|meta| meta.len() > MAX_FILE_BYTES) {
        let _ = std::fs::rename(&path, path.with_file_name("server-bootstrap.prev.log"));
    }
    let pending = std::mem::take(&mut trail.pending);
    append(&path, &pending);
    trail.path = Some(path);
}

pub fn is_open() -> bool {
    TRAIL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .path
        .is_some()
}

pub fn note(message: &str) {
    let at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis())
        .unwrap_or_default();
    let line = format!("{at_ms} pid={} {message}", std::process::id());
    let mut trail = TRAIL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    match &trail.path {
        Some(path) => append(path, std::slice::from_ref(&line)),
        None if trail.pending.len() < MAX_PENDING_LINES => trail.pending.push(line),
        None => {}
    }
}

/// A completed boot step. `eprintln!` would panic once the launcher closed its pipe.
pub fn progress(step: &str) {
    note(step);
    if REPORT_TO_LAUNCHER.load(Ordering::Acquire) {
        let _ = writeln!(
            std::io::stderr().lock(),
            "{}{step}",
            codeterm_types::server_bootstrap::BOOTSTRAP_PROGRESS_PREFIX
        );
    }
}

pub fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        note(&format!("panic: {info}"));
        previous(info);
    }));
}

/// Opened per write: a held handle would pin the data directory while the server claims it.
fn append(path: &Path, lines: &[String]) {
    let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) else {
        return;
    };
    for line in lines {
        let _ = writeln!(file, "{line}");
    }
}

//! Domios' own Node.js copy: one official executable in Domios' folder, checked against the
//! SHA-256 below. Nothing on the person's PATH and no Node.js they installed is touched.

use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use codeterm_util::private_file;
use parking_lot::{Condvar, Mutex, MutexGuard};
use sha2::{Digest, Sha256};

const DIST: &str = "https://nodejs.org/dist";
/// Raise together with every checksum in [`build`], from that version's `SHASUMS256.txt`.
const VERSION: &str = "22.24.0";
const STAGING: &str = ".staging-";
const CONNECT: Duration = Duration::from_secs(15);
/// Bounds each read, so a stalled connection ends while a slow one keeps going.
const STALL: Duration = Duration::from_secs(30);
const LIMIT: Duration = Duration::from_secs(15 * 60);
const MAX_ARCHIVE: u64 = 256 * 1024 * 1024;
const MAX_NODE: u64 = 512 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Failure {
    /// No official build runs here, so another attempt cannot help.
    Unsupported,
    /// The verified copy did not start this time, for example because a virus scanner holds it.
    Blocked(String),
    Failed(String),
}

impl From<String> for Failure {
    fn from(reason: String) -> Self {
        Self::Failed(reason)
    }
}

impl From<&str> for Failure {
    fn from(reason: &str) -> Self {
        Self::Failed(reason.into())
    }
}

#[derive(Debug, PartialEq, Eq)]
struct Release {
    archive: String,
    sha256: &'static str,
}

/// The pinned official build and the system loader it needs, if any.
fn build(os: &str, arch: &str) -> Option<(Release, Option<&'static str>)> {
    let (suffix, sha256, loader) = match (os, arch) {
        ("windows", "x86_64") => (
            "win-x64.zip",
            "4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366",
            None,
        ),
        ("windows", "aarch64") => (
            "win-arm64.zip",
            "05f458a6f16a9f035b1ee8e007416892b081fc3e3ce89f8f60feba99a8efae61",
            None,
        ),
        ("macos", "x86_64") => (
            "darwin-x64.tar.gz",
            "c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741",
            None,
        ),
        ("macos", "aarch64") => (
            "darwin-arm64.tar.gz",
            "3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b",
            None,
        ),
        ("linux", "x86_64") => (
            "linux-x64.tar.gz",
            "041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463",
            Some("/lib64/ld-linux-x86-64.so.2"),
        ),
        ("linux", "aarch64") => (
            "linux-arm64.tar.gz",
            "c43161714546e5d65752727747aa2cec49248b03429bc26d406a8c1b097cee85",
            Some("/lib/ld-linux-aarch64.so.1"),
        ),
        _ => return None,
    };
    let archive = format!("node-v{VERSION}-{suffix}");
    Some((Release { archive, sha256 }, loader))
}

/// Set when this Linux is too old for the verified build, so it is not downloaded again for nothing.
static UNFIT: AtomicBool = AtomicBool::new(false);

/// The build for this computer. A Linux without glibc (musl) lacks the loader it needs.
fn supported() -> Result<Release, Failure> {
    let (release, loader) = build(std::env::consts::OS, std::env::consts::ARCH)
        .filter(|_| !UNFIT.load(Ordering::Relaxed))
        .ok_or(Failure::Unsupported)?;
    if loader.is_some_and(|loader| !Path::new(loader).exists()) {
        return Err(Failure::Unsupported);
    }
    Ok(release)
}

/// Whether an official Node.js build runs on this computer at all.
pub(super) fn available() -> bool {
    supported().is_ok()
}

/// Only copies of the pinned version live here, each published after its archive was verified.
fn root() -> Option<PathBuf> {
    Some(dirs::home_dir()?.join(".domios").join("node"))
}

fn target(root: &Path) -> PathBuf {
    root.join(format!("v{VERSION}"))
        .join(if cfg!(windows) { "node.exe" } else { "node" })
}

/// Domios' verified copy, when it has one.
pub(crate) fn installed() -> Option<PathBuf> {
    root()
        .map(|root| target(&root))
        .filter(|path| path.is_file())
}

#[derive(Clone)]
enum Progress {
    Running(u8),
    Done(Result<PathBuf, Failure>),
}

/// A download in flight. Every start that needs it shows the same progress and gets its result.
struct Download {
    progress: Mutex<Progress>,
    changed: Condvar,
}

type Slot = Mutex<Option<Arc<Download>>>;
static CURRENT: Slot = Mutex::new(None);

impl Download {
    fn set(&self, progress: Progress) {
        *self.progress.lock() = progress;
        self.changed.notify_all();
    }

    fn follow(&self, show: &dyn Fn(u8)) -> Result<PathBuf, Failure> {
        let mut progress = self.progress.lock();
        let mut shown = None;
        loop {
            let percent = match &*progress {
                Progress::Done(result) => return result.clone(),
                Progress::Running(percent) => *percent,
            };
            if shown.replace(percent) != Some(percent) {
                MutexGuard::unlocked(&mut progress, || show(percent));
                continue;
            }
            self.changed.wait(&mut progress);
        }
    }
}

/// Releases the slot and wakes the followers however the download ends.
struct Lead<'a> {
    slot: &'a Slot,
    download: Arc<Download>,
    result: Result<PathBuf, Failure>,
}

impl Drop for Lead<'_> {
    fn drop(&mut self) {
        *self.slot.lock() = None;
        self.download.set(Progress::Done(self.result.clone()));
    }
}

fn share(
    slot: &Slot,
    show: &dyn Fn(u8),
    work: impl FnOnce(&dyn Fn(u8)) -> Result<PathBuf, Failure>,
) -> Result<PathBuf, Failure> {
    let mut current = slot.lock();
    if let Some(download) = current.clone() {
        drop(current);
        return download.follow(show);
    }
    let download = Arc::new(Download {
        progress: Mutex::new(Progress::Running(0)),
        changed: Condvar::new(),
    });
    *current = Some(download.clone());
    drop(current);
    let mut lead = Lead {
        slot,
        download: download.clone(),
        result: Err("the download was interrupted".into()),
    };
    lead.result = work(&|percent| {
        download.set(Progress::Running(percent));
        show(percent);
    });
    lead.result.clone()
}

/// Returns Domios' copy, downloading it first when there is none. Blocks; `progress` gets percent.
pub(crate) fn ensure(min_version: &str, progress: &dyn Fn(u8)) -> Result<PathBuf, Failure> {
    if cfg!(any(test, feature = "test-support")) {
        return Err("downloads are disabled in unit tests".into());
    }
    share(&CURRENT, progress, |progress| {
        // Another start or another Domios may have finished it in the meantime.
        match installed().filter(|path| runs(path, min_version).is_ok()) {
            Some(path) => Ok(path),
            None => install(min_version, progress),
        }
    })
}

fn runs(path: &Path, min_version: &str) -> Result<String, String> {
    crate::service::agent_runtime::sdk_runtime_preflight::probe_host_runtime_version(
        path,
        min_version,
    )
}

struct Staging(PathBuf);

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Removes what a download left behind when Domios was closed in the middle of it.
fn sweep(root: &Path, now: SystemTime) {
    for entry in std::fs::read_dir(root).into_iter().flatten().flatten() {
        let abandoned = entry.file_name().to_string_lossy().starts_with(STAGING)
            && entry
                .metadata()
                .and_then(|metadata| metadata.modified())
                .is_ok_and(|at| now.duration_since(at).is_ok_and(|age| age > 2 * LIMIT));
        if abandoned {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// Moves a verified copy into place. Another Domios may publish the same one first, and Windows
/// refuses to replace a running file, so a usable copy that is already there wins.
fn publish(
    staged: &Path,
    target: &Path,
    usable: &dyn Fn(&Path) -> bool,
) -> Result<PathBuf, String> {
    if let Some(parent) = target.parent() {
        private_file::create_dir_all(parent)
            .map_err(|error| format!("{}: {error}", parent.display()))?;
    }
    if !usable(target) {
        if let Err(error) = std::fs::rename(staged, target) {
            if !usable(target) {
                return Err(format!("{}: {error}", target.display()));
            }
        }
    }
    Ok(target.into())
}

fn install(min_version: &str, progress: &dyn Fn(u8)) -> Result<PathBuf, Failure> {
    let release = supported()?;
    let root = root().ok_or("the home folder is unavailable")?;
    private_file::create_dir_all(&root)
        .and_then(|()| private_file::restrict_dir(&root))
        .map_err(|error| format!("{}: {error}", root.display()))?;
    sweep(&root, SystemTime::now());
    // The blocking client applies `timeout` to each read, not to the whole download.
    let client = reqwest::blocking::Client::builder()
        .https_only(true)
        .connect_timeout(CONNECT)
        .timeout(STALL)
        .build()
        .map_err(|error| error.to_string())?;
    let staging = Staging(root.join(format!("{STAGING}{}", uuid::Uuid::new_v4())));
    private_file::create_dir_all(&staging.0)
        .map_err(|error| format!("{}: {error}", root.display()))?;
    let archive = staging.0.join(&release.archive);
    download(&client, &release, &archive, progress)?;

    let staged = staging
        .0
        .join(if cfg!(windows) { "node.exe" } else { "node" });
    extract(&archive, &release, &staged)?;
    // A virus scanner may hold a new program past the first check, so try a second time.
    if let Err(reason) = runs(&staged, min_version).or_else(|_| runs(&staged, min_version)) {
        log::warn!("[node-install] the official Node.js does not run here: {reason}");
        if cfg!(target_os = "linux") {
            UNFIT.store(true, Ordering::Relaxed);
            return Err(Failure::Unsupported);
        }
        return Err(Failure::Blocked(reason));
    }
    let usable = |path: &Path| path.is_file() && runs(path, min_version).is_ok();
    Ok(publish(&staged, &target(&root), &usable)?)
}

fn get(
    client: &reqwest::blocking::Client,
    file: &str,
) -> Result<reqwest::blocking::Response, String> {
    client
        .get(format!("{DIST}/v{VERSION}/{file}"))
        .send()
        .and_then(reqwest::blocking::Response::error_for_status)
        .map_err(|error| format!("{file}: {error}"))
}

fn download(
    client: &reqwest::blocking::Client,
    release: &Release,
    target: &Path,
    progress: &dyn Fn(u8),
) -> Result<(), String> {
    let mut response = get(client, &release.archive)?;
    let total = response.content_length().filter(|total| *total > 0);
    let mut output = File::create(target).map_err(|error| error.to_string())?;
    let started = Instant::now();
    let mut hash = Sha256::new();
    let mut received = 0u64;
    let mut buffer = vec![0u8; 64 * 1024];
    progress(0);
    loop {
        let read = response
            .read(&mut buffer)
            .map_err(|error| format!("download: {error}"))?;
        if read == 0 {
            break;
        }
        received += read as u64;
        if received > MAX_ARCHIVE || started.elapsed() > LIMIT {
            return Err("the download took too long or was too large".into());
        }
        hash.update(&buffer[..read]);
        output
            .write_all(&buffer[..read])
            .map_err(|error| format!("{}: {error}", target.display()))?;
        if let Some(total) = total {
            progress((received.min(total) * 100 / total) as u8);
        }
    }
    if format!("{:x}", hash.finalize()) != release.sha256 {
        return Err("the download does not match the expected checksum".into());
    }
    Ok(())
}

/// Takes only the Node.js executable; the rest of the archive is never written.
fn extract(archive: &Path, release: &Release, target: &Path) -> Result<(), String> {
    let source = File::open(archive).map_err(|error| error.to_string())?;
    let missing = || "the archive has no Node.js executable".to_string();
    if let Some(folder) = release.archive.strip_suffix(".zip") {
        let wanted = format!("{folder}/node.exe");
        let mut zip = zip::ZipArchive::new(source).map_err(|error| error.to_string())?;
        for index in 0..zip.len() {
            let mut item = zip.by_index(index).map_err(|error| error.to_string())?;
            let name = item.name().map_err(|error| error.to_string())?.to_string();
            if name == wanted {
                return write_executable(&mut item, target);
            }
        }
        return Err(missing());
    }
    let folder = release
        .archive
        .strip_suffix(".tar.gz")
        .ok_or_else(missing)?;
    let wanted = format!("{folder}/bin/node");
    let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(source));
    for item in tar.entries().map_err(|error| error.to_string())? {
        let mut item = item.map_err(|error| error.to_string())?;
        let matches = item
            .path()
            .is_ok_and(|path| path.to_str() == Some(wanted.as_str()));
        if matches && item.header().entry_type().is_file() {
            return write_executable(&mut item, target);
        }
    }
    Err(missing())
}

fn write_executable(source: &mut impl Read, target: &Path) -> Result<(), String> {
    let mut output = File::create(target).map_err(|error| error.to_string())?;
    let written = std::io::copy(&mut source.take(MAX_NODE + 1), &mut output)
        .map_err(|error| format!("{}: {error}", target.display()))?;
    if written == 0 || written > MAX_NODE {
        return Err("the Node.js executable in the archive is damaged".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(target, std::fs::Permissions::from_mode(0o755))
            .map_err(|error| error.to_string())?;
    }
    output
        .sync_all()
        .map_err(|error| format!("{}: {error}", target.display()))
}

#[cfg(test)]
mod tests;

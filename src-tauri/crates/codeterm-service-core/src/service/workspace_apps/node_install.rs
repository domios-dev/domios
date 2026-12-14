//! Domios' own Node.js copy: one official executable in Domios' folder, checked against its
//! published SHA-256. Nothing on the person's PATH and no Node.js they installed is touched.

use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use sha2::{Digest, Sha256};

use super::node_runtime::{managed, managed_location};

const DIST: &str = "https://nodejs.org/dist/latest-v22.x";
const CONNECT: Duration = Duration::from_secs(15);
/// Bounds each read, so a stalled connection ends while a slow one keeps going.
const STALL: Duration = Duration::from_secs(30);
const LIMIT: Duration = Duration::from_secs(15 * 60);
const MAX_SUMS: u64 = 256 * 1024;
const MAX_ARCHIVE: u64 = 256 * 1024 * 1024;
const MAX_NODE: u64 = 512 * 1024 * 1024;

/// One download at a time; starts that waited for a failed one share its result.
static LAST_FAILURE: Mutex<Option<(Instant, String)>> = Mutex::new(None);

#[derive(Debug, PartialEq, Eq)]
struct Release {
    version: String,
    archive: String,
    sha256: String,
}

fn archive_suffix(os: &str, arch: &str) -> Option<&'static str> {
    Some(match (os, arch) {
        ("windows", "x86_64") => "win-x64.zip",
        ("windows", "aarch64") => "win-arm64.zip",
        ("macos", "x86_64") => "darwin-x64.tar.gz",
        ("macos", "aarch64") => "darwin-arm64.tar.gz",
        ("linux", "x86_64") => "linux-x64.tar.gz",
        ("linux", "aarch64") => "linux-arm64.tar.gz",
        _ => return None,
    })
}

fn release(sums: &str, suffix: &str) -> Option<Release> {
    sums.lines().find_map(|line| {
        let mut words = line.split_whitespace();
        let (sha256, archive) = (words.next()?, words.next()?);
        let version = archive
            .strip_prefix("node-v")?
            .strip_suffix(suffix)?
            .strip_suffix('-')?;
        semver::Version::parse(version).ok()?;
        (sha256.len() == 64 && sha256.bytes().all(|byte| byte.is_ascii_hexdigit())).then(|| {
            Release {
                version: version.into(),
                archive: archive.into(),
                sha256: sha256.to_ascii_lowercase(),
            }
        })
    })
}

/// Returns Domios' copy, downloading it first when there is none. Blocks; `progress` gets percent.
pub(crate) fn ensure(min_version: &str, progress: &dyn Fn(u8)) -> Result<PathBuf, String> {
    if cfg!(any(test, feature = "test-support")) {
        return Err("downloads are disabled in unit tests".into());
    }
    let asked = Instant::now();
    let mut last_failure = LAST_FAILURE.lock();
    // Another start may have finished the download while this one waited.
    if let Some(path) = managed().filter(|path| runs(path, min_version).is_ok()) {
        return Ok(path);
    }
    if let Some((_, reason)) = last_failure.as_ref().filter(|(at, _)| *at >= asked) {
        return Err(reason.clone());
    }
    let result = install(min_version, progress);
    *last_failure = result
        .as_ref()
        .err()
        .map(|reason| (Instant::now(), reason.clone()));
    result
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

fn install(min_version: &str, progress: &dyn Fn(u8)) -> Result<PathBuf, String> {
    let suffix = archive_suffix(std::env::consts::OS, std::env::consts::ARCH)
        .ok_or("no official Node.js build for this computer")?;
    let (root, executable) = managed_location().ok_or("the home folder is unavailable")?;
    // The blocking client applies `timeout` to each read, not to the whole download.
    let client = reqwest::blocking::Client::builder()
        .https_only(true)
        .connect_timeout(CONNECT)
        .timeout(STALL)
        .build()
        .map_err(|error| error.to_string())?;
    let mut sums = String::new();
    get(&client, "SHASUMS256.txt")?
        .take(MAX_SUMS)
        .read_to_string(&mut sums)
        .map_err(|error| format!("release list: {error}"))?;
    let release =
        release(&sums, suffix).ok_or("the release list names no build for this computer")?;

    let staging = Staging(root.join(format!(".domios-{}", uuid::Uuid::new_v4())));
    std::fs::create_dir_all(&staging.0).map_err(|error| format!("{}: {error}", root.display()))?;
    let archive = staging.0.join(&release.archive);
    download(&client, &release, &archive, progress)?;

    let name = Path::new(executable)
        .file_name()
        .ok_or("invalid Node.js layout")?;
    let staged = staging.0.join(name);
    extract(&archive, &release, &staged)?;
    // A copy that cannot run here must never be published: Workspace Apps would pick it up too.
    runs(&staged, min_version)?;
    let target = root.join(format!("v{}", release.version)).join(executable);
    let parent = target.parent().ok_or("invalid Node.js layout")?;
    std::fs::create_dir_all(parent).map_err(|error| format!("{}: {error}", parent.display()))?;
    std::fs::rename(&staged, &target).map_err(|error| format!("{}: {error}", target.display()))?;
    Ok(target)
}

fn get(
    client: &reqwest::blocking::Client,
    file: &str,
) -> Result<reqwest::blocking::Response, String> {
    client
        .get(format!("{DIST}/{file}"))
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
        return Err("the download does not match its published checksum".into());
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
    Ok(())
}

#[cfg(test)]
mod tests;

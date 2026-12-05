use super::{archive, resolve_binary, AgentRuntimeCommand};
use codeterm_plugin::agent_runtime::{install_validation, RuntimeProfileInstall};
use sha2::{Digest, Sha256};
use std::io::Write;
use std::{path::Path, process::Stdio, time::Duration};

const MAX_EXECUTABLE: u64 = 128 * 1024 * 1024;

pub(super) fn read_executable(path: &Path) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .map_err(|_| "Installed executable unavailable")?
        .take(MAX_EXECUTABLE + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Installed executable unavailable")?;
    if bytes.len() as u64 > MAX_EXECUTABLE {
        return Err("Oversized installed executable".into());
    }
    Ok(bytes)
}

fn command(binary: &Path) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(binary);
    crate::process_util::no_window_tokio(&mut command);
    command.env_clear();
    for name in [
        "PATH",
        "HOME",
        "USERPROFILE",
        "SystemRoot",
        "TEMP",
        "TMP",
        "TMPDIR",
        "LOCALAPPDATA",
        "APPDATA",
    ] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    command
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    command
}

pub(super) async fn python(
    target: &Path,
    pin: &str,
) -> Result<(AgentRuntimeCommand, String), String> {
    install_validation::exact_python(pin).ok_or("An exact Python package version is required")?;
    let uv = resolve_binary("uv", &[])?.ok_or("uv is not installed")?;
    tokio::fs::create_dir_all(target)
        .await
        .map_err(|_| "Install directory unavailable")?;
    let target = target
        .canonicalize()
        .map_err(|_| "Install directory unavailable")?;
    let bin = target.join("bin");
    let mut install = command(&uv);
    install
        .args([
            "tool",
            "install",
            "--no-config",
            "--no-progress",
            "--no-build",
            "--no-python-downloads",
            "--python-preference",
            "only-system",
            "--default-index",
            "https://pypi.org/simple",
            pin,
        ])
        .env("UV_TOOL_DIR", target.join("tools"))
        .env("UV_TOOL_BIN_DIR", &bin)
        .env("UV_CACHE_DIR", target.join("cache"))
        .current_dir(&target)
        .stdout(Stdio::null());
    let status = tokio::time::timeout(Duration::from_secs(120), install.status())
        .await
        .map_err(|_| "Python package install deadline exceeded")?
        .map_err(|_| "Python package installer unavailable")?;
    if !status.success() {
        return Err("Pinned Python package install failed (a system Python and prebuilt wheels are required)".into());
    }
    let mut entries = tokio::fs::read_dir(&bin)
        .await
        .map_err(|_| "Python package has no executable")?;
    let mut executable = None;
    while let Some(entry) = entries
        .next_entry()
        .await
        .map_err(|_| "Python executable unavailable")?
    {
        let path = entry.path();
        if cfg!(windows) && path.extension().is_none_or(|extension| extension != "exe") {
            continue;
        }
        if !path.is_file() {
            continue;
        }
        if executable.is_some() {
            return Err(
                "Python package declares multiple executables; use an installed local command"
                    .into(),
            );
        }
        executable = Some(
            path.canonicalize()
                .map_err(|_| "Python executable unavailable")?,
        );
    }
    let executable = executable.ok_or("Python package has no executable")?;
    if !executable.starts_with(&target) {
        return Err("Python executable escapes its installation".into());
    }
    let sha = format!("{:x}", Sha256::digest(read_executable(&executable)?));
    Ok((
        AgentRuntimeCommand {
            binary: executable.to_string_lossy().into_owned(),
            args: vec![],
        },
        sha,
    ))
}

const MAX_BINARY_DOWNLOAD: u64 = 512 * 1024 * 1024;

#[cfg(test)]
pub(super) fn verify(bytes: &[u8], expected: &str) -> Result<(), String> {
    if !install_validation::sha256(expected)
        || !expected.eq_ignore_ascii_case(&format!("{:x}", Sha256::digest(bytes)))
    {
        return Err("Binary distribution checksum mismatch".into());
    }
    Ok(())
}

fn check_download_size(
    declared: Option<u64>,
    observed: Option<u64>,
    limit: u64,
) -> Result<(), String> {
    if let Some(size) = observed.filter(|size| *size > limit) {
        let declared = declared.map_or_else(
            || "unknown content length".to_string(),
            |len| format!("declared {len} bytes"),
        );
        return Err(format!(
            "Binary download observed {size} bytes ({declared}) exceeds limit {limit} bytes"
        ));
    }
    if let Some(size) = declared.filter(|size| *size > limit) {
        return Err(format!(
            "Binary download declared {size} bytes exceeds limit {limit} bytes"
        ));
    }
    Ok(())
}

async fn stream_download<S, E>(
    stream: S,
    declared: Option<u64>,
    output: &mut std::fs::File,
    limit: u64,
) -> Result<String, String>
where
    S: futures_core::Stream<Item = Result<bytes::Bytes, E>>,
{
    use futures_util::StreamExt;
    check_download_size(declared, None, limit)?;
    let mut stream = Box::pin(stream);
    let mut sha = Sha256::new();
    let mut observed = 0u64;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| "Binary download interrupted")?;
        observed = observed
            .checked_add(chunk.len() as u64)
            .ok_or("Binary download size overflow")?;
        check_download_size(declared, Some(observed), limit)?;
        output
            .write_all(&chunk)
            .map_err(|_| "Binary archive could not be saved")?;
        sha.update(&chunk);
    }
    if declared.is_some_and(|length| length != observed) {
        return Err(format!(
            "Binary download interrupted: declared {} bytes, observed {observed} bytes",
            declared.unwrap_or_default()
        ));
    }
    output
        .flush()
        .map_err(|_| "Binary archive could not be saved")?;
    Ok(format!("{:x}", sha.finalize()))
}

fn reject_disguised_archive(path: &Path) -> Result<(), String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path).map_err(|_| "Binary unavailable")?;
    let mut header = [0u8; 263];
    let count = file.read(&mut header).map_err(|_| "Binary unavailable")?;
    let header = &header[..count];
    if header.starts_with(b"PK\x03\x04")
        || header.starts_with(b"PK\x05\x06")
        || header.starts_with(b"\x1f\x8b")
        || header.starts_with(b"\xfd7zXZ\x00")
        || header.starts_with(b"BZh")
        || header.starts_with(b"\x28\xb5\x2f\xfd")
        || (header.len() >= 262 && &header[257..262] == b"ustar")
    {
        return Err("Archive format does not match its download URL".into());
    }
    Ok(())
}

struct CancelOnDrop(std::sync::Arc<std::sync::atomic::AtomicBool>);
impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, std::sync::atomic::Ordering::Relaxed);
    }
}

static ACTIVE_STAGES: std::sync::LazyLock<std::sync::Mutex<std::collections::BTreeSet<String>>> =
    std::sync::LazyLock::new(Default::default);

pub(super) fn stage_active(operation: &str) -> bool {
    ACTIVE_STAGES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .contains(operation)
}

pub(super) struct Stage {
    path: std::path::PathBuf,
    operation: String,
    retained: bool,
}
impl Stage {
    pub(super) fn new(root: &Path, operation: &str) -> Result<Self, String> {
        let path = root.join(format!("install-{operation}"));
        std::fs::create_dir(&path).map_err(|_| "Install staging unavailable")?;
        ACTIVE_STAGES
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(operation.into());
        Ok(Self {
            path,
            operation: operation.into(),
            retained: false,
        })
    }
    pub(super) fn path(&self) -> &Path {
        &self.path
    }
    pub(super) fn keep(mut self) {
        self.retained = true;
    }
}
impl Drop for Stage {
    fn drop(&mut self) {
        if !self.retained {
            let _ = std::fs::remove_dir_all(&self.path);
        }
        ACTIVE_STAGES
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&self.operation);
    }
}

pub(super) async fn binary(
    profile_dir: &Path,
    spec: &RuntimeProfileInstall,
    operation: &str,
) -> Result<(AgentRuntimeCommand, String, Stage), String> {
    let url = spec
        .url
        .as_deref()
        .filter(|url| install_validation::https(url))
        .ok_or("Invalid binary URL")?;
    let expected = spec
        .sha256
        .as_deref()
        .filter(|sha| install_validation::sha256(sha))
        .ok_or("Binary sha256 is required")?;
    let executable = spec
        .executable
        .as_deref()
        .filter(|name| install_validation::relative_executable(name))
        .ok_or("Invalid binary executable path")?
        .trim_start_matches("./")
        .to_owned();
    let redirects = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 5 || !install_validation::https(attempt.url().as_str()) {
            attempt.error("Unsafe binary download redirect")
        } else {
            attempt.follow()
        }
    });
    let client = reqwest::Client::builder()
        .redirect(redirects)
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|_| "Binary downloader unavailable")?;
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|_| "Binary download failed")?
        .error_for_status()
        .map_err(|_| "Binary download failed")?;
    let length = response.content_length();
    check_download_size(length, None, MAX_BINARY_DOWNLOAD)?;
    std::fs::create_dir_all(profile_dir).map_err(|_| "Install directory unavailable")?;
    let parent = profile_dir
        .parent()
        .ok_or("Install directory unavailable")?
        .canonicalize()
        .map_err(|_| "Install directory unavailable")?;
    if std::fs::symlink_metadata(profile_dir)
        .map_err(|_| "Install directory unavailable")?
        .file_type()
        .is_symlink()
    {
        return Err("Install directory is a link".into());
    }
    let profile_dir = profile_dir
        .canonicalize()
        .map_err(|_| "Install directory unavailable")?;
    if profile_dir.parent() != Some(parent.as_path()) {
        return Err("Install directory escapes profile root".into());
    }
    let stage = Stage::new(&profile_dir, operation)?;
    let download = stage.path().join("download.archive");
    let mut output =
        std::fs::File::create(&download).map_err(|_| "Binary archive could not be saved")?;
    let observed_sha = stream_download(
        response.bytes_stream(),
        length,
        &mut output,
        MAX_BINARY_DOWNLOAD,
    )
    .await?;
    drop(output);
    if !expected.eq_ignore_ascii_case(&observed_sha) {
        return Err("Binary distribution checksum mismatch".into());
    }
    let observed = std::fs::metadata(&download)
        .map_err(|_| "Binary archive unavailable")?
        .len();
    let url_path = url::Url::parse(url)
        .map_err(|_| "Invalid binary URL")?
        .path()
        .to_owned();
    let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let guard = CancelOnDrop(cancelled.clone());
    let task = tokio::task::spawn_blocking(move || {
        let tree = stage.path().join("tree");
        std::fs::create_dir(&tree).map_err(|_| "Install directory unavailable")?;
        if [".tar.xz", ".tar.bz2", ".tar.zst"]
            .iter()
            .any(|suffix| url_path.ends_with(suffix))
        {
            return Err("Unsupported binary archive format".into());
        }
        if [".zip", ".tar.gz", ".tgz", ".tar"]
            .iter()
            .any(|suffix| url_path.ends_with(suffix))
        {
            archive::extract(&download, &tree, &url_path, &cancelled)?;
        } else {
            reject_disguised_archive(&download)?;
            let dest = tree.join(&executable);
            std::fs::create_dir_all(dest.parent().ok_or("Invalid executable path")?)
                .map_err(|_| "Install directory unavailable")?;
            if observed > archive::MAX_ENTRY {
                return Err(format!(
                    "Binary entry size {observed} bytes exceeds limit {} bytes",
                    archive::MAX_ENTRY
                ));
            }
            std::fs::copy(&download, dest).map_err(|_| "Binary could not be saved")?;
        }
        std::fs::remove_file(download).map_err(|_| "Binary archive cleanup failed")?;
        let binary = tree.join(&executable);
        let meta = std::fs::symlink_metadata(&binary)
            .map_err(|_| "Declared executable unavailable in archive")?;
        if !meta.is_file() || meta.len() == 0 {
            return Err("Declared executable unavailable in archive".into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700))
                .map_err(|_| "Executable permissions could not be set")?;
        }
        super::durable::sync_tree(&tree)?;
        super::durable::sync_parents(stage.path())?;
        let hash = archive::tree_hash_cancellable(&tree, &cancelled)?;
        Ok((
            AgentRuntimeCommand {
                binary: binary.to_string_lossy().into_owned(),
                args: vec![],
            },
            hash,
            stage,
        ))
    });
    let result = tokio::time::timeout(Duration::from_secs(30), task)
        .await
        .map_err(|_| "Archive reader deadline exceeded; staging cleanup is pending")?
        .map_err(|_| "Archive reader failed")?;
    drop(guard);
    result
}

#[cfg(test)]
mod tests;

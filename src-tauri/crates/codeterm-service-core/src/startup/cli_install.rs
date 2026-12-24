//! Install bundled CLI binary to the active data-dir bin/ + prod PATH integration.

/// Compute hex-encoded sha256 of a file. Returns `None` on I/O error.
pub(crate) fn file_sha256(path: &std::path::Path) -> Option<String> {
    use sha2::{Digest, Sha256};
    let mut file = std::fs::File::open(path).ok()?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut file, &mut hasher).ok()?;
    let bytes = hasher.finalize();
    Some(bytes.iter().map(|b| format!("{:02x}", b)).collect())
}

fn cli_bin_name() -> &'static str {
    if cfg!(windows) {
        "codeterm.exe"
    } else {
        "codeterm"
    }
}

fn cli_alias_name() -> &'static str {
    if cfg!(windows) {
        "domios.exe"
    } else {
        "domios"
    }
}

const SWAP_STAGE_PREFIX: &str = ".domios-cli-swap-stage-";
const SWAP_OLD_PREFIX: &str = ".domios-cli-swap-old-";
const CLI_UPDATE_FAILED_TITLE_PREFIX: &str = "External CLI update failed";
const VERSION_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

fn bundled_cli_resource_names() -> Vec<String> {
    #[cfg(all(windows, target_arch = "x86_64"))]
    let target_name = Some("cli/codeterm-x86_64-pc-windows-msvc.exe");
    #[cfg(all(windows, target_arch = "aarch64"))]
    let target_name = Some("cli/codeterm-aarch64-pc-windows-msvc.exe");
    #[cfg(all(windows, target_arch = "x86"))]
    let target_name = Some("cli/codeterm-i686-pc-windows-msvc.exe");
    #[cfg(not(windows))]
    let target_name: Option<&str> = None;

    // The release stage ships only the plain name; an upgrade can leave the old triple-named
    // copy behind, and preferring it pins a stale CLI the server refuses to run.
    std::iter::once(format!("cli/{}", cli_bin_name()))
        .chain(target_name.map(str::to_string))
        .collect()
}

#[cfg(windows)]
fn windows_pe_machine(path: &std::path::Path) -> std::io::Result<u16> {
    use std::io::{Read, Seek, SeekFrom};

    let mut file = std::fs::File::open(path)?;
    let mut dos = [0u8; 64];
    file.read_exact(&mut dos)?;
    if &dos[..2] != b"MZ" {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "missing DOS header",
        ));
    }
    let pe_offset = u32::from_le_bytes(dos[60..64].try_into().unwrap()) as u64;
    file.seek(SeekFrom::Start(pe_offset))?;
    let mut header = [0u8; 6];
    file.read_exact(&mut header)?;
    if &header[..4] != b"PE\0\0" {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "missing PE header",
        ));
    }
    Ok(u16::from_le_bytes([header[4], header[5]]))
}

#[cfg(windows)]
fn bundled_cli_matches_host(path: &std::path::Path) -> bool {
    #[cfg(target_arch = "x86_64")]
    const EXPECTED: u16 = 0x8664;
    #[cfg(target_arch = "aarch64")]
    const EXPECTED: u16 = 0xaa64;
    #[cfg(target_arch = "x86")]
    const EXPECTED: u16 = 0x014c;

    match windows_pe_machine(path) {
        Ok(machine) if machine == EXPECTED => true,
        Ok(machine) => {
            log::error!(
                "[cli-install] refusing incompatible bundled CLI {} (PE machine=0x{:04x}, expected=0x{:04x})",
                path.display(),
                machine,
                EXPECTED
            );
            false
        }
        Err(error) => {
            log::error!(
                "[cli-install] refusing invalid bundled CLI {}: {}",
                path.display(),
                error
            );
            false
        }
    }
}

#[cfg(not(windows))]
fn bundled_cli_matches_host(_path: &std::path::Path) -> bool {
    true
}

fn should_install_bundled_cli(is_dev: bool) -> bool {
    !is_dev
}

/// Resolve the bundled CLI inside the app's Resources. None in dev (no bundle).
pub fn resolve_bundled_cli_src(
    shell: &dyn crate::ports::host::Shell,
) -> Option<std::path::PathBuf> {
    let resource_dir = shell.resource_dir().ok()?;
    bundled_cli_resource_names().into_iter().find_map(|name| {
        let path = resource_dir.join(name);
        (path.exists() && bundled_cli_matches_host(&path)).then_some(path)
    })
}

/// The boundary every persistent user-PATH addition crosses. `refresh_installed_cli`
/// only ever hands a directory to this, so a test that supplies its own
/// implementation cannot reach `HKCU\Environment` at all.
pub(crate) trait UserPathWriter {
    fn add_dir(&self, dir: &std::path::Path);
}

struct SystemUserPath;

impl UserPathWriter for SystemUserPath {
    fn add_dir(&self, dir: &std::path::Path) {
        codeterm_util::user_path::add_to_user_path(dir);
    }
}

pub(crate) trait SwapOps {
    fn copy(&self, from: &std::path::Path, to: &std::path::Path) -> std::io::Result<u64>;
    fn rename(&self, from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()>;
    fn link_alias(&self, binary: &std::path::Path, alias: &std::path::Path) -> std::io::Result<()>;
    fn write_hint(&self, path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()>;
}

pub(crate) struct FsSwapOps;

impl SwapOps for FsSwapOps {
    fn copy(&self, from: &std::path::Path, to: &std::path::Path) -> std::io::Result<u64> {
        std::fs::copy(from, to)
    }

    fn rename(&self, from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()> {
        std::fs::rename(from, to)
    }

    fn link_alias(&self, binary: &std::path::Path, alias: &std::path::Path) -> std::io::Result<()> {
        #[cfg(unix)]
        std::os::unix::fs::symlink(binary, alias)?;
        #[cfg(windows)]
        std::fs::hard_link(binary, alias)?;
        Ok(())
    }

    fn write_hint(&self, path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
        codeterm_util::private_file::write_atomic(path, bytes)
    }
}

fn swap_sibling_path(dest_dir: &std::path::Path, prefix: &str, name: &str) -> std::path::PathBuf {
    let token = uuid::Uuid::new_v4().simple();
    dest_dir.join(format!("{prefix}{name}-{token}"))
}

fn is_owned_swap_leftover(name: &std::ffi::OsStr) -> bool {
    let Some(name) = name.to_str() else {
        return false;
    };
    name.starts_with(SWAP_OLD_PREFIX) || name.starts_with(SWAP_STAGE_PREFIX)
}

fn try_remove_leftover(path: &std::path::Path) {
    match std::fs::remove_file(path) {
        Ok(()) => {
            log::debug!("[cli-install] Removed swap leftover {}", path.display());
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            log::debug!(
                "[cli-install] Leaving swap leftover {} for a later start: {}",
                path.display(),
                e
            );
        }
    }
}

/// Remove files previously created by this module's swap path once no running process holds them.
fn cleanup_swap_leftovers(dest_dir: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(dest_dir) else {
        return;
    };
    for entry in entries.flatten() {
        if !is_owned_swap_leftover(&entry.file_name()) {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !(file_type.is_file() || file_type.is_symlink()) {
            continue;
        }
        try_remove_leftover(&entry.path());
    }
}

fn path_exists_entry(path: &std::path::Path) -> bool {
    std::fs::symlink_metadata(path).is_ok()
}

fn ensure_not_directory(path: &std::path::Path) -> std::io::Result<()> {
    if std::fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_dir()) {
        return Err(std::io::Error::other(format!(
            "refusing to replace directory at {}",
            path.display()
        )));
    }
    Ok(())
}

fn alias_is_current(
    binary: &std::path::Path,
    alias: &std::path::Path,
    binary_sha256: &str,
) -> bool {
    #[cfg(unix)]
    {
        let _ = binary_sha256;
        std::fs::read_link(alias).is_ok_and(|target| target == binary)
    }
    #[cfg(windows)]
    {
        let _ = binary;
        alias.exists() && file_sha256(alias).as_deref() == Some(binary_sha256)
    }
}

fn remove_or_park_for_rollback(path: &std::path::Path, dest_dir: &std::path::Path, name: &str) {
    match std::fs::remove_file(path) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => {
            let parked = swap_sibling_path(dest_dir, SWAP_OLD_PREFIX, name);
            let _ = std::fs::rename(path, parked);
        }
    }
}

struct SwapRollback<'a> {
    dest_dir: &'a std::path::Path,
    dest: &'a std::path::Path,
    alias: &'a std::path::Path,
    staged_dest: Option<std::path::PathBuf>,
    old_dest: Option<std::path::PathBuf>,
    dest_placed: bool,
    old_alias: Option<std::path::PathBuf>,
    alias_placed: bool,
}

impl SwapRollback<'_> {
    fn rollback(&mut self) {
        if self.alias_placed {
            remove_or_park_for_rollback(self.alias, self.dest_dir, cli_alias_name());
            self.alias_placed = false;
        }
        if let Some(old_alias) = self.old_alias.take() {
            if let Err(e) = std::fs::rename(&old_alias, self.alias) {
                log::error!(
                    "[cli-install] Failed to restore CLI alias {} from {}: {}",
                    self.alias.display(),
                    old_alias.display(),
                    e
                );
            }
        }
        if self.dest_placed {
            remove_or_park_for_rollback(self.dest, self.dest_dir, cli_bin_name());
            self.dest_placed = false;
        }
        if let Some(old_dest) = self.old_dest.take() {
            if let Err(e) = std::fs::rename(&old_dest, self.dest) {
                log::error!(
                    "[cli-install] Failed to restore CLI binary {} from {}: {}",
                    self.dest.display(),
                    old_dest.display(),
                    e
                );
            }
        }
        if let Some(staged) = self.staged_dest.take() {
            let _ = std::fs::remove_file(staged);
        }
    }

    fn cleanup_replaced_backups(&mut self) {
        for old in [self.old_dest.take(), self.old_alias.take()]
            .into_iter()
            .flatten()
        {
            try_remove_leftover(&old);
        }
    }
}

/// Copy the bundled CLI (`src`) to the active data-dir `bin/` iff it differs by content
/// (sha256, not size — same-size builds can differ, e.g. the v1.1.5→1.1.6
/// incident that broke mesh signing). Renames running targets aside in the same
/// directory on swap, rolls back on failure, cleans up freed leftovers from earlier
/// swaps, and repairs the `~/.local/bin` symlink on unix for prod installs only.
/// Returns `Ok(true)` when it (re)installed, `Ok(false)` when already up-to-date.
#[cfg(test)]
pub(crate) fn refresh_installed_cli_with(
    src: &std::path::Path,
    home: &std::path::Path,
    data_dir: &std::path::Path,
    user_path: &dyn UserPathWriter,
) -> std::io::Result<bool> {
    refresh_installed_cli_with_ops(src, home, data_dir, user_path, &FsSwapOps)
}

pub(crate) fn refresh_installed_cli_with_ops(
    src: &std::path::Path,
    home: &std::path::Path,
    data_dir: &std::path::Path,
    user_path: &dyn UserPathWriter,
    ops: &dyn SwapOps,
) -> std::io::Result<bool> {
    let bin_name = cli_bin_name();
    let alias_name = cli_alias_name();
    let dest_dir = data_dir.join("bin");
    let dest = dest_dir.join(bin_name);
    let alias = dest_dir.join(alias_name);
    let hint_path = dest_dir.join(codeterm_types::server_bootstrap::CLI_RESOURCE_HINT_FILE);
    let prod_dest_dir = home.join(".domios").join("bin");
    let is_prod_dest = dest_dir == prod_dest_dir;

    std::fs::create_dir_all(&dest_dir)?;
    cleanup_swap_leftovers(&dest_dir);

    let mut needs_copy = true;
    if dest.exists() {
        match (file_sha256(src), file_sha256(&dest)) {
            (Some(src_hash), Some(dest_hash)) if src_hash == dest_hash => {
                log::debug!(
                    "[cli-install] CLI already up-to-date (sha256={}), skipping",
                    &src_hash[..12.min(src_hash.len())]
                );
                needs_copy = false;
            }
            (Some(src_hash), Some(dest_hash)) => {
                log::info!(
                    "[cli-install] CLI hash mismatch — overwriting (src={}, dest={})",
                    &src_hash[..12.min(src_hash.len())],
                    &dest_hash[..12.min(dest_hash.len())]
                );
            }
            _ => {
                log::warn!("[cli-install] Could not hash existing CLI — proceeding with copy");
            }
        }
    }

    let resources = src
        .parent()
        .and_then(std::path::Path::parent)
        .ok_or_else(|| std::io::Error::other("CLI resource root unavailable"))?
        .canonicalize()?;

    let mut swap = SwapRollback {
        dest_dir: &dest_dir,
        dest: &dest,
        alias: &alias,
        staged_dest: None,
        old_dest: None,
        dest_placed: false,
        old_alias: None,
        alias_placed: false,
    };

    let (installed_sha256, copied_bytes) = if needs_copy {
        ensure_not_directory(&dest)?;
        let staged = swap_sibling_path(&dest_dir, SWAP_STAGE_PREFIX, bin_name);
        swap.staged_dest = Some(staged.clone());
        let bytes = match ops.copy(src, &staged) {
            Ok(bytes) => bytes,
            Err(error) => {
                swap.rollback();
                return Err(error);
            }
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o755));
        }
        let Some(sha) = file_sha256(&staged) else {
            swap.rollback();
            return Err(std::io::Error::other("Installed CLI digest unavailable"));
        };
        (sha, Some(bytes))
    } else {
        let sha = file_sha256(&dest)
            .ok_or_else(|| std::io::Error::other("Installed CLI digest unavailable"))?;
        (sha, None)
    };

    let hint = codeterm_types::server_bootstrap::CliResourceHint {
        resources,
        cli_sha256: installed_sha256.clone(),
    };
    let hint_bytes = match serde_json::to_vec(&hint).map_err(std::io::Error::other) {
        Ok(bytes) => bytes,
        Err(error) => {
            swap.rollback();
            return Err(error);
        }
    };

    let needs_alias = needs_copy || !alias_is_current(&dest, &alias, &installed_sha256);

    if needs_copy {
        if path_exists_entry(&dest) {
            let backup = swap_sibling_path(&dest_dir, SWAP_OLD_PREFIX, bin_name);
            if let Err(error) = ops.rename(&dest, &backup) {
                swap.rollback();
                return Err(error);
            }
            swap.old_dest = Some(backup);
        }
        let staged = swap.staged_dest.take().expect("staged binary present");
        if let Err(error) = ops.rename(&staged, &dest) {
            swap.staged_dest = Some(staged);
            swap.rollback();
            return Err(error);
        }
        swap.dest_placed = true;
    }

    if needs_alias {
        if let Err(error) = ensure_not_directory(&alias) {
            swap.rollback();
            return Err(error);
        }
        if path_exists_entry(&alias) {
            let backup = swap_sibling_path(&dest_dir, SWAP_OLD_PREFIX, alias_name);
            if let Err(error) = ops.rename(&alias, &backup) {
                swap.rollback();
                return Err(error);
            }
            swap.old_alias = Some(backup);
        }
        if let Err(error) = ops.link_alias(&dest, &alias) {
            swap.rollback();
            return Err(error);
        }
        swap.alias_placed = true;
    }

    if let Err(error) = ops.write_hint(&hint_path, &hint_bytes) {
        swap.rollback();
        return Err(error);
    }

    swap.cleanup_replaced_backups();

    if let Some(bytes) = copied_bytes {
        let hash_short = &installed_sha256[..12.min(installed_sha256.len())];
        log::info!(
            "[cli-install] Installed CLI ({} bytes, sha256={}) to {}",
            bytes,
            hash_short,
            dest.display()
        );
    }

    #[cfg(unix)]
    {
        if is_prod_dest {
            // Repair stale ~/.local/bin symlinks (e.g. old launcher) so PATH calls hit this install.
            // Otherwise PATH dispatch can no-op by re-entering the daemon launcher.
            let local_bin = home.join(".local").join("bin");
            let _ = std::fs::create_dir_all(&local_bin);
            for name in ["domios", "codeterm"] {
                let link = local_bin.join(name);
                let needs_create = match std::fs::symlink_metadata(&link) {
                    Ok(meta) if meta.file_type().is_symlink() => match std::fs::read_link(&link) {
                        Ok(target) if target == dest => false,
                        Ok(stale) => {
                            log::warn!(
                                "[cli-install] Replacing stale symlink {} -> {}",
                                link.display(),
                                stale.display()
                            );
                            let _ = std::fs::remove_file(&link);
                            true
                        }
                        Err(_) => {
                            let _ = std::fs::remove_file(&link);
                            true
                        }
                    },
                    Ok(_) => {
                        // Regular file or directory — user/installer placed a real binary here. Don't clobber; log and skip.
                        log::warn!(
                            "[cli-install] {} exists and is not a symlink; refusing to replace",
                            link.display()
                        );
                        false
                    }
                    Err(_) => true,
                };
                if needs_create {
                    if let Err(e) = std::os::unix::fs::symlink(&dest, &link) {
                        log::debug!("[cli-install] Symlink to ~/.local/bin failed: {}", e);
                    }
                }
            }
        }
    }
    if is_prod_dest {
        user_path.add_dir(&dest_dir);
    }

    Ok(needs_copy)
}

pub(crate) fn parse_cli_version_output(stdout: &str) -> Option<String> {
    let line = stdout.lines().find(|line| !line.trim().is_empty())?.trim();
    let token = line.split_whitespace().last()?.trim_start_matches('v');
    if token.is_empty() || !token.chars().next()?.is_ascii_digit() {
        return None;
    }
    Some(token.to_string())
}

fn probe_cli_version(binary: &std::path::Path) -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    use wait_timeout::ChildExt;

    if !binary.is_file() {
        return None;
    }
    let mut cmd = Command::new(binary);
    cmd.arg("--version")
        .env_remove("CODETERM_CLI_SCOPE")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    crate::process_util::no_window_std(&mut cmd);
    let mut child = cmd.spawn().ok()?;
    let status = match child.wait_timeout(VERSION_PROBE_TIMEOUT) {
        Ok(Some(status)) => status,
        Ok(None) | Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
    };
    if !status.success() {
        return None;
    }
    let mut out = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        let _ = stdout.take(256).read_to_end(&mut out);
    }
    parse_cli_version_output(&String::from_utf8_lossy(&out))
}

pub(crate) trait CliVersionProbe {
    fn installed_version(&self, dest: &std::path::Path, alias: &std::path::Path) -> String;
    fn bundled_version(&self, src: &std::path::Path) -> String;
}

struct SystemVersionProbe;

impl CliVersionProbe for SystemVersionProbe {
    fn installed_version(&self, dest: &std::path::Path, alias: &std::path::Path) -> String {
        if let Some(version) = probe_cli_version(dest).or_else(|| probe_cli_version(alias)) {
            return version;
        }
        if !path_exists_entry(dest) && !path_exists_entry(alias) {
            "not installed".to_string()
        } else {
            "unknown".to_string()
        }
    }

    fn bundled_version(&self, src: &std::path::Path) -> String {
        codeterm_build_info::installed_version()
            .map(str::to_owned)
            .or_else(|| probe_cli_version(src))
            .unwrap_or_else(|| "unknown".to_string())
    }
}

fn format_cli_update_failure_notice(
    installed_version: &str,
    bundled_version: &str,
    dest_dir: &std::path::Path,
    error: &std::io::Error,
) -> (String, String) {
    let title =
        format!("{CLI_UPDATE_FAILED_TITLE_PREFIX}: {installed_version} -> {bundled_version}");
    let body = format!(
        "External CLI in {} stayed on {installed_version} instead of updating to {bundled_version}: {error}",
        dest_dir.display()
    );
    (title, body)
}

fn clear_cli_update_failure_notices(service: &crate::service::ServiceContext) {
    let existing: Vec<String> = {
        let store = service.notif.lock();
        store
            .list(false)
            .into_iter()
            .filter(|notice| notice.title.starts_with(CLI_UPDATE_FAILED_TITLE_PREFIX))
            .map(|notice| notice.id.clone())
            .collect()
    };
    for id in existing {
        service.clear_notifications(Some(&id));
    }
}

fn record_cli_update_failure_notice(
    service: &crate::service::ServiceContext,
    title: String,
    body: String,
) {
    let mut already_present = false;
    let mut stale_ids = Vec::new();
    {
        let store = service.notif.lock();
        for notice in store.list(false) {
            if !notice.title.starts_with(CLI_UPDATE_FAILED_TITLE_PREFIX) {
                continue;
            }
            if !already_present
                && !notice.read
                && notice.title == title
                && notice.body.as_deref() == Some(body.as_str())
            {
                already_present = true;
            } else {
                stale_ids.push(notice.id.clone());
            }
        }
    }
    for id in stale_ids {
        service.clear_notifications(Some(&id));
    }
    if !already_present {
        service.create_local_warning_notice(title, Some(body));
    }
}

pub(crate) fn refresh_bundled_cli_at_with(
    service: &crate::service::ServiceContext,
    src: &std::path::Path,
    home: &std::path::Path,
    data_dir: &std::path::Path,
    user_path: &dyn UserPathWriter,
    ops: &dyn SwapOps,
    versions: &dyn CliVersionProbe,
) -> std::io::Result<bool> {
    match refresh_installed_cli_with_ops(src, home, data_dir, user_path, ops) {
        Ok(installed) => {
            clear_cli_update_failure_notices(service);
            Ok(installed)
        }
        Err(error) => {
            let dest_dir = data_dir.join("bin");
            let dest = dest_dir.join(cli_bin_name());
            let alias = dest_dir.join(cli_alias_name());
            let installed_version = versions.installed_version(&dest, &alias);
            let bundled_version = versions.bundled_version(src);
            log::error!(
                "[cli-install] Failed to update CLI ({} -> {}): {}",
                installed_version,
                bundled_version,
                error
            );
            let (title, body) = format_cli_update_failure_notice(
                &installed_version,
                &bundled_version,
                &dest_dir,
                &error,
            );
            record_cli_update_failure_notice(service, title, body);
            Err(error)
        }
    }
}

/// Install bundled CLI binary to the active data-dir bin/ on startup (runs in background).
pub fn install_bundled_cli(
    service: crate::service::ServiceState,
) -> Option<std::thread::JoinHandle<()>> {
    if !should_install_bundled_cli(std::env::var("CODETERM_DEV").as_deref() == Ok("1")) {
        log::debug!("[cli-install] Dev CLI is owned by build.sh, skipping bundled refresh");
        return None;
    }
    let Some(src) = resolve_bundled_cli_src(service.shell.as_ref()) else {
        log::debug!("[cli-install] No bundled CLI found (dev mode?), skipping");
        return None;
    };
    let Some(home) = dirs::home_dir() else {
        log::error!("[cli-install] Cannot determine home directory");
        return None;
    };
    let data_dir = crate::paths::data_dir();
    // Run in background to not block app startup.
    Some(std::thread::spawn(move || {
        let _ = refresh_bundled_cli_at_with(
            &service,
            &src,
            &home,
            &data_dir,
            &SystemUserPath,
            &FsSwapOps,
            &SystemVersionProbe,
        );
    }))
}

/// Refresh the installed CLI right after an in-app update applies the new
/// bundle, so `~/.domios/bin/codeterm` matches the freshly-installed app's
/// resource CLI without waiting for (or depending on) the next cold startup.
/// Synchronous: the caller is already off the UI hot path (update apply).
pub fn refresh_bundled_cli(service: &crate::service::ServiceContext) {
    let Some(src) = resolve_bundled_cli_src(service.shell.as_ref()) else {
        log::debug!("[cli-install] post-update: no bundled CLI in resources, skipping");
        return;
    };
    let Some(home) = dirs::home_dir() else {
        log::error!("[cli-install] post-update: cannot determine home directory");
        return;
    };
    let data_dir = crate::paths::data_dir();
    match refresh_bundled_cli_at_with(
        service,
        &src,
        &home,
        &data_dir,
        &SystemUserPath,
        &FsSwapOps,
        &SystemVersionProbe,
    ) {
        Ok(true) => log::info!("[cli-install] post-update CLI refresh complete"),
        Ok(false) => log::debug!("[cli-install] post-update: CLI already current"),
        Err(_) => {}
    }
}

#[cfg(test)]
mod tests;

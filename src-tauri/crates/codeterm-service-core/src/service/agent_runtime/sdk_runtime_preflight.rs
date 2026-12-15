use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use codeterm_plugin::{
    agent_runtime::RuntimeSdkHost,
    provider::{AgentProvider, ProviderTrust},
};
use serde::Deserialize;
use sha2::{Digest, Sha256};

const VENDOR_DIR_NAME: &str = "vendor";
const DISALLOWED_SHELLS: &[&str] = &[
    "sh",
    "bash",
    "zsh",
    "fish",
    "dash",
    "csh",
    "tcsh",
    "ksh",
    "cmd",
    "powershell",
    "pwsh",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct VerifiedSdkVendor {
    pub sha256: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VendorSdkManifest {
    schema: u32,
    package: String,
    version: String,
    entry: String,
    sha256: String,
    min_host_runtime_version: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HostPlatform {
    WindowsX64,
    WindowsArm64,
    LinuxX64,
    LinuxArm64,
    MacosX64,
    MacosArm64,
    Other,
}

impl HostPlatform {
    pub(crate) fn current() -> Self {
        match (std::env::consts::OS, std::env::consts::ARCH) {
            ("windows", "x86_64") => Self::WindowsX64,
            ("windows", "aarch64") => Self::WindowsArm64,
            ("linux", "x86_64") => Self::LinuxX64,
            ("linux", "aarch64") => Self::LinuxArm64,
            ("macos", "x86_64") => Self::MacosX64,
            ("macos", "aarch64") => Self::MacosArm64,
            _ => Self::Other,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::WindowsX64 => "windows/x64",
            Self::WindowsArm64 => "windows/arm64",
            Self::LinuxX64 => "linux/x64",
            Self::LinuxArm64 => "linux/arm64",
            Self::MacosX64 => "macos/x64",
            Self::MacosArm64 => "macos/arm64",
            Self::Other => "unknown",
        }
    }
}

pub(crate) fn verify_plugin_trust(adapter: &dyn AgentProvider) -> Result<(), String> {
    if adapter.trust() == ProviderTrust::Unverified {
        return Err(format!(
            "{} plugin bundle integrity verification failed (unverified or tampered files). Reinstall Domios or run `domios plugin update-system {}` to restore the verified bundle.",
            adapter.display_name(),
            adapter.id(),
        ));
    }
    Ok(())
}

/// The interface recognises this sentence, see `describeError.ts`.
pub(crate) fn missing_host_runtime_diagnostic(agent: &str) -> String {
    format!("{agent} needs Node.js, and Domios could not download its own copy. Check your internet connection, then try again.")
}

/// For a verified copy that did not start. The interface recognises this sentence too.
pub(crate) fn blocked_host_runtime_diagnostic(agent: &str) -> String {
    format!("{agent} needs Node.js, and the copy Domios downloaded did not start. A virus scanner may still be checking it. Wait a moment, then try again.")
}

/// For a system no official Node.js build runs on. The interface recognises this sentence too.
pub(crate) fn unsupported_host_runtime_diagnostic(agent: &str, min_version: &str) -> String {
    format!("{agent} needs Node.js {min_version} or newer, and Domios has no copy that runs on this system. Install Node.js, then try again.")
}

pub(crate) fn verify_min_runtime_version(
    raw_output: &str,
    min_version: &str,
) -> Result<String, String> {
    let required = semver::Version::parse(min_version)
        .map_err(|_| format!("Invalid minimum host runtime version '{min_version}'"))?;
    let token = raw_output
        .split_whitespace()
        .find_map(|part| {
            let trimmed = part.trim_start_matches(['v', 'V']);
            semver::Version::parse(trimmed).ok()
        })
        .ok_or_else(|| {
            format!("Host runtime version could not be verified against required >= {min_version}")
        })?;
    if token < required {
        return Err(format!(
            "Host runtime version {token} is below required minimum {min_version}. Upgrade Node.js to >= {min_version} (LTS 22+ recommended)."
        ));
    }
    if cfg!(windows) && starts_batch_files(&token) {
        return Err(format!(
            "Node.js {token} passes arguments to cmd.exe unchecked (CVE-2024-27980)"
        ));
    }
    Ok(token.to_string())
}

/// Until these releases Node.js started .cmd files on Windows and let cmd.exe read their arguments.
pub(super) fn starts_batch_files(node: &semver::Version) -> bool {
    let fixed = match node.major {
        18 => semver::Version::new(18, 20, 2),
        20 => semver::Version::new(20, 12, 2),
        21 => semver::Version::new(21, 7, 3),
        major => return major < 22,
    };
    *node < fixed
}

pub(crate) fn probe_host_runtime_version(
    binary: &Path,
    min_version: &str,
) -> Result<String, String> {
    let mut command = codeterm_plugin::provider_command::command(binary)?;
    #[cfg(windows)]
    crate::process_util::no_window_std(&mut command);
    command
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    let mut child = command.spawn().map_err(|error| {
        format!(
            "Host runtime version probe failed for {}: {error}",
            binary.display()
        )
    })?;
    let mut stdout = child.stdout.take();
    let timeout = std::time::Duration::from_secs(5);
    let status = match wait_timeout::ChildExt::wait_timeout(&mut child, timeout) {
        Ok(Some(status)) => status,
        Ok(None) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "Host runtime version probe timed out for {}",
                binary.display()
            ));
        }
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "Host runtime version probe failed for {}: {error}",
                binary.display()
            ));
        }
    };
    let mut bytes = Vec::new();
    if let Some(reader) = stdout.take() {
        let _ = Read::read_to_end(&mut Read::take(reader, 4096), &mut bytes);
    }
    if !status.success() {
        return Err(format!(
            "Host runtime version probe for {} exited with code {:?}",
            binary.display(),
            status.code()
        ));
    }
    verify_min_runtime_version(&String::from_utf8_lossy(&bytes), min_version)
}

pub(crate) fn verify_executable_binary(path: &Path, label: &str) -> Result<(), String> {
    if !path.is_absolute() {
        return Err(format!("{label} path must be absolute: {}", path.display()));
    }
    let stem = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let normalized = stem
        .strip_suffix(".exe")
        .or_else(|| stem.strip_suffix(".cmd"))
        .or_else(|| stem.strip_suffix(".bat"))
        .or_else(|| stem.strip_suffix(".ps1"))
        .unwrap_or(&stem);
    if DISALLOWED_SHELLS.contains(&normalized) {
        return Err(format!(
            "{label} cannot be a shell wrapper: {}",
            path.display()
        ));
    }
    let metadata = fs::metadata(path)
        .map_err(|error| format!("{label} at {} is unreadable: {error}", path.display()))?;
    if !metadata.is_file() {
        return Err(format!(
            "{label} at {} is not a regular file",
            path.display()
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return Err(format!(
                "{label} at {} lacks execute permissions; run chmod +x or reinstall",
                path.display()
            ));
        }
    }
    let mut header = Vec::new();
    let mut file = fs::File::open(path)
        .map_err(|error| format!("{label} at {} cannot be opened: {error}", path.display()))?;
    file.by_ref()
        .take(4096)
        .read_to_end(&mut header)
        .map_err(|error| format!("{label} at {} cannot be read: {error}", path.display()))?;
    validate_executable_header(&header, HostPlatform::current(), label)
}

pub(crate) fn validate_executable_header(
    bytes: &[u8],
    host: HostPlatform,
    label: &str,
) -> Result<(), String> {
    if host == HostPlatform::Other || bytes.len() < 4 {
        return Ok(());
    }
    if bytes.starts_with(b"MZ") {
        let Some(pe_offset_bytes) = bytes.get(0x3c..0x40) else {
            return Err(format!("{label} PE header is truncated"));
        };
        let pe_offset = u32::from_le_bytes([
            pe_offset_bytes[0],
            pe_offset_bytes[1],
            pe_offset_bytes[2],
            pe_offset_bytes[3],
        ]) as usize;
        let Some(sig_end) = pe_offset.checked_add(4) else {
            return Err(format!("{label} PE signature offset overflows"));
        };
        let Some(sig) = bytes.get(pe_offset..sig_end) else {
            return Err(format!("{label} PE signature is outside header bounds"));
        };
        if sig != b"PE\0\0" {
            return Err(format!("{label} has an invalid PE signature"));
        }
        let Some(machine_end) = pe_offset.checked_add(6) else {
            return Err(format!("{label} PE machine offset overflows"));
        };
        let Some(machine_bytes) = bytes.get(sig_end..machine_end) else {
            return Err(format!("{label} PE machine field is truncated"));
        };
        let machine = u16::from_le_bytes([machine_bytes[0], machine_bytes[1]]);
        let found = match machine {
            0x8664 => "windows/x64",
            0xaa64 => "windows/arm64",
            other => return Err(format!("{label} has unsupported PE machine 0x{other:04x}")),
        };
        let expected_ok = matches!(
            (host, machine),
            (HostPlatform::WindowsX64, 0x8664) | (HostPlatform::WindowsArm64, 0xaa64)
        );
        if !expected_ok {
            return Err(format!(
                "{label} native architecture mismatch: expected {}, found {found}",
                host.label()
            ));
        }
        return Ok(());
    }
    if bytes.starts_with(b"\x7fELF") {
        if bytes.len() < 20 || bytes[4] != 2 || bytes[5] != 1 {
            return Err(format!("{label} must be 64-bit little-endian ELF"));
        }
        let machine = u16::from_le_bytes([bytes[18], bytes[19]]);
        let found = match machine {
            62 => "linux/x64",
            183 => "linux/arm64",
            other => return Err(format!("{label} has unsupported ELF machine {other}")),
        };
        let expected_ok = matches!(
            (host, machine),
            (HostPlatform::LinuxX64, 62) | (HostPlatform::LinuxArm64, 183)
        );
        if !expected_ok {
            return Err(format!(
                "{label} native architecture mismatch: expected {}, found {found}",
                host.label()
            ));
        }
        return Ok(());
    }
    let magic_le = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    if magic_le == 0xfeed_facf {
        let Some(cpu_bytes) = bytes.get(4..8) else {
            return Err(format!("{label} Mach-O header is truncated"));
        };
        let cputype = u32::from_le_bytes([cpu_bytes[0], cpu_bytes[1], cpu_bytes[2], cpu_bytes[3]]);
        let found = match cputype {
            0x0100_0007 => "macos/x64",
            0x0100_000c => "macos/arm64",
            other => {
                return Err(format!(
                    "{label} has unsupported Mach-O cputype 0x{other:08x}"
                ))
            }
        };
        let expected_ok = matches!(
            (host, cputype),
            (HostPlatform::MacosX64, 0x0100_0007) | (HostPlatform::MacosArm64, 0x0100_000c)
        );
        if !expected_ok {
            return Err(format!(
                "{label} native architecture mismatch: expected {}, found {found}",
                host.label()
            ));
        }
        return Ok(());
    }
    let magic_be = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    if magic_be == 0xcafe_babe {
        let Some(count_bytes) = bytes.get(4..8) else {
            return Err(format!("{label} universal Mach-O header is truncated"));
        };
        let count = u32::from_be_bytes([
            count_bytes[0],
            count_bytes[1],
            count_bytes[2],
            count_bytes[3],
        ]) as usize;
        let expected_cpu = match host {
            HostPlatform::MacosX64 => Some(0x0100_0007u32),
            HostPlatform::MacosArm64 => Some(0x0100_000cu32),
            _ => None,
        };
        let Some(expected_cpu) = expected_cpu else {
            return Err(format!(
                "{label} native architecture mismatch: expected {}, found macos/universal",
                host.label()
            ));
        };
        let max_slices = count.min(16);
        let mut matched = false;
        for index in 0..max_slices {
            let offset = 8 + index * 20;
            let Some(cpu_bytes) = bytes.get(offset..offset + 4) else {
                break;
            };
            let cputype =
                u32::from_be_bytes([cpu_bytes[0], cpu_bytes[1], cpu_bytes[2], cpu_bytes[3]]);
            if cputype == expected_cpu {
                matched = true;
                break;
            }
        }
        if !matched {
            return Err(format!(
                "{label} universal Mach-O binary lacks a slice for {}",
                host.label()
            ));
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PlatformScanMode {
    MandatoryVendor,
    OptionalDependencyTree,
}

fn is_link_or_reparse_point(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

fn valid_package_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment.len() <= 128
        && !segment.starts_with('.')
        && !segment.contains("..")
        && segment
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn parse_sdk_package_name(package: &str) -> Result<&str, String> {
    if package.is_empty() || package.len() > 128 || package.contains(['\\', '\0']) {
        return Err(format!("SDK package identifier '{package}' is invalid"));
    }
    if let Some(rest) = package.strip_prefix('@') {
        let Some((scope_name, pkg_name)) = rest.split_once('/') else {
            return Err(format!(
                "Scoped SDK package identifier '{package}' is missing package name"
            ));
        };
        if pkg_name.contains('/')
            || !valid_package_segment(scope_name)
            || !valid_package_segment(pkg_name)
        {
            return Err(format!("SDK package identifier '{package}' is invalid"));
        }
        Ok(pkg_name)
    } else {
        if package.contains('/') || !valid_package_segment(package) {
            return Err(format!("SDK package identifier '{package}' is invalid"));
        }
        Ok(package)
    }
}

pub(crate) fn verify_packaged_sdk_vendor(
    adapter: &dyn AgentProvider,
    script_path: &Path,
    bundle_dir: &Path,
    sdk: &RuntimeSdkHost,
) -> Result<VerifiedSdkVendor, String> {
    let provider_name = adapter.display_name();
    let provider_id = adapter.id();
    let package_name = parse_sdk_package_name(&sdk.sdk_package)?;
    let vendor_manifest_file = format!("{package_name}.manifest.json");
    if Path::new(&vendor_manifest_file).components().count() != 1 {
        return Err(format!(
            "Packaged {provider_name} SDK manifest name '{vendor_manifest_file}' is invalid"
        ));
    }
    let forbidden_prefix = format!("{package_name}-");
    let required_cli = sdk
        .required_cli_binary
        .as_deref()
        .or_else(|| adapter.cli_binary());

    let canonical_root = fs::canonicalize(bundle_dir).map_err(|error| {
        format!(
            "SDK runtime bundle root {} is unreadable: {error}",
            bundle_dir.display()
        )
    })?;
    let script_meta = fs::symlink_metadata(script_path).map_err(|error| {
        format!(
            "SDK runtime script {} is missing: {error}",
            script_path.display()
        )
    })?;
    if is_link_or_reparse_point(&script_meta) || !script_meta.is_file() {
        return Err(format!(
            "SDK runtime script {} must be a regular non-symlink file",
            script_path.display()
        ));
    }
    let script_dir = script_path.parent().ok_or_else(|| {
        format!(
            "SDK runtime script {} has no parent directory",
            script_path.display()
        )
    })?;
    let vendor_dir = script_dir.join(VENDOR_DIR_NAME);
    let vendor_meta = fs::symlink_metadata(&vendor_dir).map_err(|_| {
        format!(
            "Packaged {provider_name} SDK runtime directory is missing at {}. Reinstall Domios or run `domios plugin update-system {provider_id}`.",
            vendor_dir.display()
        )
    })?;
    if is_link_or_reparse_point(&vendor_meta) || !vendor_meta.is_dir() {
        return Err(format!(
            "Packaged {provider_name} SDK runtime directory {} must be a regular directory",
            vendor_dir.display()
        ));
    }
    let canonical_vendor = fs::canonicalize(&vendor_dir).map_err(|error| {
        format!(
            "Packaged {provider_name} SDK runtime directory {} cannot be resolved: {error}",
            vendor_dir.display()
        )
    })?;
    if !canonical_vendor.starts_with(&canonical_root) {
        return Err(format!(
            "Packaged {provider_name} SDK runtime directory {} escapes plugin root",
            vendor_dir.display()
        ));
    }
    let mut visited_vendor = HashSet::from([canonical_vendor.clone()]);
    reject_forbidden_platform_packages(
        &canonical_vendor,
        &canonical_root,
        &forbidden_prefix,
        provider_name,
        required_cli,
        PlatformScanMode::MandatoryVendor,
        &mut visited_vendor,
    )?;
    inspect_optional_node_modules(
        &canonical_root,
        &forbidden_prefix,
        provider_name,
        required_cli,
    )?;

    let manifest_path = canonical_vendor.join(&vendor_manifest_file);
    let manifest_meta = fs::symlink_metadata(&manifest_path).map_err(|_| {
        format!(
            "Packaged {provider_name} SDK manifest is missing at {}. Reinstall Domios or run `domios plugin update-system {provider_id}`.",
            manifest_path.display()
        )
    })?;
    if is_link_or_reparse_point(&manifest_meta) || !manifest_meta.is_file() {
        return Err(format!(
            "Packaged {provider_name} SDK manifest {} must be a regular non-symlink file",
            manifest_path.display()
        ));
    }
    let canonical_manifest = fs::canonicalize(&manifest_path).map_err(|error| {
        format!(
            "Packaged {provider_name} SDK manifest {} cannot be resolved: {error}",
            manifest_path.display()
        )
    })?;
    if !canonical_manifest.starts_with(&canonical_vendor) {
        return Err(format!(
            "Packaged {provider_name} SDK manifest {} escapes vendor directory",
            manifest_path.display()
        ));
    }
    let raw_manifest = fs::read_to_string(&canonical_manifest).map_err(|error| {
        format!(
            "Packaged {provider_name} SDK manifest {} is unreadable: {error}",
            manifest_path.display()
        )
    })?;
    let manifest: VendorSdkManifest = serde_json::from_str(&raw_manifest).map_err(|error| {
        format!(
            "Packaged {provider_name} SDK manifest {} is invalid JSON: {error}",
            manifest_path.display()
        )
    })?;
    if manifest.schema != 1 {
        return Err(format!(
            "Packaged {provider_name} SDK manifest {} has unsupported schema {}",
            manifest_path.display(),
            manifest.schema
        ));
    }
    if manifest.package != sdk.sdk_package || manifest.version != sdk.sdk_version {
        return Err(format!(
            "Packaged {provider_name} SDK mismatch: expected {}@{}, found {}@{}. Reinstall Domios or run `domios plugin update-system {provider_id}`.",
            sdk.sdk_package, sdk.sdk_version, manifest.package, manifest.version
        ));
    }
    if manifest.min_host_runtime_version != sdk.min_host_runtime_version {
        return Err(format!(
            "Packaged {provider_name} SDK minimum host runtime mismatch: expected {}, found {}",
            sdk.min_host_runtime_version, manifest.min_host_runtime_version
        ));
    }
    if manifest.entry.is_empty()
        || manifest.entry.starts_with('.')
        || manifest.entry.contains(['/', '\\', '\0'])
        || manifest.entry.contains("..")
        || Path::new(&manifest.entry).components().count() != 1
    {
        return Err(format!(
            "Packaged {provider_name} SDK manifest entry '{}' is invalid",
            manifest.entry
        ));
    }
    if manifest.sha256.len() != 64
        || !manifest
            .sha256
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err(format!(
            "Packaged {provider_name} SDK manifest digest is invalid"
        ));
    }

    let entry_path = canonical_vendor.join(&manifest.entry);
    let entry_meta = fs::symlink_metadata(&entry_path).map_err(|_| {
        format!(
            "Packaged {provider_name} SDK module is missing at {}. Reinstall Domios or run `domios plugin update-system {provider_id}`.",
            entry_path.display()
        )
    })?;
    if is_link_or_reparse_point(&entry_meta) || !entry_meta.is_file() {
        return Err(format!(
            "Packaged {provider_name} SDK module {} must be a regular non-symlink file",
            entry_path.display()
        ));
    }
    let canonical_entry = fs::canonicalize(&entry_path).map_err(|error| {
        format!(
            "Packaged {provider_name} SDK module {} cannot be resolved: {error}",
            entry_path.display()
        )
    })?;
    if !canonical_entry.starts_with(&canonical_vendor) {
        return Err(format!(
            "Packaged {provider_name} SDK module {} escapes vendor directory",
            entry_path.display()
        ));
    }
    let bytes = fs::read(&canonical_entry).map_err(|error| {
        format!(
            "Packaged {provider_name} SDK module {} cannot be read: {error}",
            canonical_entry.display()
        )
    })?;
    let actual_sha256 = sha256_normalized(&bytes);
    if actual_sha256 != manifest.sha256 {
        return Err(format!(
            "Packaged {provider_name} SDK integrity check failed for {}: expected sha256 {}, observed {}. Reinstall Domios or run `domios plugin update-system {provider_id}`.",
            canonical_entry.display(),
            manifest.sha256,
            actual_sha256
        ));
    }
    Ok(VerifiedSdkVendor {
        sha256: actual_sha256,
    })
}

fn inspect_optional_node_modules(
    canonical_root: &Path,
    forbidden_prefix: &str,
    provider_name: &str,
    required_cli: Option<&str>,
) -> Result<(), String> {
    let node_modules_dir = canonical_root.join("node_modules");
    let meta = match fs::symlink_metadata(&node_modules_dir) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(format!(
                "Packaged {provider_name} SDK optional directory {} could not be inspected: {error}",
                node_modules_dir.display()
            ));
        }
    };
    if is_link_or_reparse_point(&meta) {
        return Err(format!(
            "Packaged {provider_name} SDK directory {} cannot be a symlink or junction",
            node_modules_dir.display()
        ));
    }
    if !meta.is_dir() {
        return Err(format!(
            "Packaged {provider_name} SDK path {} must be a regular directory",
            node_modules_dir.display()
        ));
    }
    let canonical_node_modules = fs::canonicalize(&node_modules_dir).map_err(|error| {
        format!(
            "Packaged {provider_name} SDK directory {} cannot be resolved: {error}",
            node_modules_dir.display()
        )
    })?;
    if !canonical_node_modules.starts_with(canonical_root) {
        return Err(format!(
            "Packaged {provider_name} SDK directory {} escapes plugin root",
            node_modules_dir.display()
        ));
    }
    let mut visited = HashSet::from([canonical_node_modules.clone()]);
    reject_forbidden_platform_packages(
        &canonical_node_modules,
        canonical_root,
        forbidden_prefix,
        provider_name,
        required_cli,
        PlatformScanMode::OptionalDependencyTree,
        &mut visited,
    )
}

fn reject_forbidden_platform_packages(
    dir: &Path,
    canonical_root: &Path,
    forbidden_prefix: &str,
    provider_name: &str,
    required_cli: Option<&str>,
    mode: PlatformScanMode,
    visited: &mut HashSet<PathBuf>,
) -> Result<(), String> {
    let entries = fs::read_dir(dir).map_err(|error| {
        format!(
            "Packaged {provider_name} SDK directory {} could not be inspected: {error}",
            dir.display()
        )
    })?;
    for entry in entries {
        let entry = entry.map_err(|error| {
            format!(
                "Packaged {provider_name} SDK directory {} entry could not be read: {error}",
                dir.display()
            )
        })?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let path = entry.path();
        if name.starts_with(forbidden_prefix) {
            let cli_requirement = match required_cli {
                Some(cli) => format!("the explicit installed {cli} CLI"),
                None => "an explicit installed provider CLI".to_string(),
            };
            return Err(format!(
                "Forbidden optional {provider_name} SDK platform binary package detected at {}; Domios requires {cli_requirement}.",
                path.display()
            ));
        }
        let meta = fs::symlink_metadata(&path).map_err(|error| {
            format!(
                "Packaged {provider_name} SDK entry {} metadata could not be inspected: {error}",
                path.display()
            )
        })?;
        if is_link_or_reparse_point(&meta) {
            match mode {
                PlatformScanMode::MandatoryVendor => {
                    return Err(format!(
                        "Packaged {provider_name} SDK entry {} cannot be a symlink or junction",
                        path.display()
                    ));
                }
                // Treat ordinary linked optional dependencies (e.g. pnpm symlinks/junctions)
                // as opaque leaves without following or traversing outside targets.
                PlatformScanMode::OptionalDependencyTree => continue,
            }
        }
        if meta.is_dir() {
            let canonical_child = fs::canonicalize(&path).map_err(|error| {
                format!(
                    "Packaged {provider_name} SDK directory {} cannot be resolved: {error}",
                    path.display()
                )
            })?;
            if !canonical_child.starts_with(canonical_root) {
                return Err(format!(
                    "Packaged {provider_name} SDK directory {} escapes plugin root",
                    path.display()
                ));
            }
            if !visited.insert(canonical_child.clone()) {
                continue;
            }
            reject_forbidden_platform_packages(
                &canonical_child,
                canonical_root,
                forbidden_prefix,
                provider_name,
                required_cli,
                mode,
                visited,
            )?;
        }
    }
    Ok(())
}

pub(crate) fn sha256_normalized(raw: &[u8]) -> String {
    let mut normalized = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        let b = raw[i];
        if b == b'\r' {
            normalized.push(b'\n');
            if i + 1 < raw.len() && raw[i + 1] == b'\n' {
                i += 2;
            } else {
                i += 1;
            }
        } else {
            normalized.push(b);
            i += 1;
        }
    }
    let digest = Sha256::digest(&normalized);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

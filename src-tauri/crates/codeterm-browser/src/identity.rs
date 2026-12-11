use crate::locator::{BrowserFamily, HostOs};
use serde::Serialize;
use serde_json::Value;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;

const VERSION_PROBE_DEADLINE: Duration = Duration::from_secs(2);
const MAX_RSRC_BYTES: usize = 4 * 1024 * 1024;
const MAX_PE_SECTIONS: usize = 96;
const VS_VERSION_INFO_UTF16LE: &[u8] = &[
    b'V', 0, b'S', 0, b'_', 0, b'V', 0, b'E', 0, b'R', 0, b'S', 0, b'I', 0, b'O', 0, b'N', 0, b'_',
    0, b'I', 0, b'N', 0, b'F', 0, b'O', 0, 0, 0,
];
const VS_FIXEDFILEINFO_SIG: [u8; 4] = 0xFEEF_04BD_u32.to_le_bytes();

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostArch {
    X86_64,
    X86,
    Arm64,
    Arm32,
}

impl HostArch {
    pub fn current() -> Self {
        if cfg!(target_arch = "aarch64") {
            Self::Arm64
        } else if cfg!(target_arch = "arm") {
            Self::Arm32
        } else if cfg!(target_arch = "x86") {
            Self::X86
        } else {
            Self::X86_64
        }
    }

    pub fn architecture(self) -> &'static str {
        match self {
            Self::Arm64 | Self::Arm32 => "arm",
            Self::X86_64 | Self::X86 => "x86",
        }
    }

    pub fn bitness(self) -> &'static str {
        match self {
            Self::X86_64 | Self::Arm64 => "64",
            Self::X86 | Self::Arm32 => "32",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostIdentity {
    pub os: HostOs,
    pub arch: HostArch,
    pub platform_version: String,
}

impl HostIdentity {
    pub fn current() -> Self {
        static CACHED: OnceLock<HostIdentity> = OnceLock::new();
        CACHED
            .get_or_init(|| {
                let os = HostOs::current();
                Self {
                    os,
                    arch: HostArch::current(),
                    platform_version: probe_host_platform_version(os),
                }
            })
            .clone()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProductKind {
    Chrome,
    Edge,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BrowserVersionInfo {
    pub product: String,
    pub user_agent: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct BrandVersion {
    pub brand: String,
    pub version: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserAgentMetadata {
    pub brands: Vec<BrandVersion>,
    pub full_version_list: Vec<BrandVersion>,
    pub full_version: String,
    pub platform: String,
    pub platform_version: String,
    pub architecture: String,
    pub bitness: String,
    pub model: String,
    pub mobile: bool,
    pub wow64: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserAgentOverride {
    pub user_agent: String,
    pub user_agent_metadata: UserAgentMetadata,
}

fn ua_system_token(os: HostOs) -> &'static str {
    match os {
        HostOs::Windows => "Windows NT 10.0; Win64; x64",
        HostOs::MacOs => "Macintosh; Intel Mac OS X 10_15_7",
        HostOs::Linux => "X11; Linux x86_64",
    }
}

fn ua_platform_name(os: HostOs) -> &'static str {
    match os {
        HostOs::Windows => "Windows",
        HostOs::MacOs => "macOS",
        HostOs::Linux => "Linux",
    }
}

fn parse_major_version(version: &str) -> Option<&str> {
    let trimmed = version.trim();
    let len = trimmed.bytes().take_while(u8::is_ascii_digit).count();
    (len > 0).then(|| &trimmed[..len])
}

pub fn family_for_binary(family: BrowserFamily, binary: &Path) -> BrowserFamily {
    if family != BrowserFamily::Configured {
        return family;
    }
    let stem = binary
        .file_stem()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase);
    if stem.is_some_and(|name| {
        name.contains("msedge")
            || name.contains("microsoft-edge")
            || name.contains("microsoft edge")
    }) {
        BrowserFamily::Edge
    } else {
        BrowserFamily::Chrome
    }
}

pub fn launch_user_agent(version: &str, os: HostOs, family: BrowserFamily) -> Option<String> {
    let major = parse_major_version(version)?;
    let system = ua_system_token(os);
    let base = format!(
        "Mozilla/5.0 ({system}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36"
    );
    match family {
        BrowserFamily::Edge => Some(format!("{base} Edg/{major}.0.0.0")),
        BrowserFamily::Chrome | BrowserFamily::Chromium | BrowserFamily::Configured => Some(base),
    }
}

pub fn parse_product_version(product: &str) -> Option<(ProductKind, String, String)> {
    let trimmed = product.trim();
    let (kind, rest) = if let Some(rest) = trimmed
        .strip_prefix("HeadlessChrome/")
        .or_else(|| trimmed.strip_prefix("Chrome/"))
    {
        (ProductKind::Chrome, rest)
    } else if let Some(rest) = trimmed
        .strip_prefix("HeadlessEdg/")
        .or_else(|| trimmed.strip_prefix("Edg/"))
    {
        (ProductKind::Edge, rest)
    } else {
        return None;
    };
    let len = rest
        .bytes()
        .take_while(|byte| byte.is_ascii_digit() || *byte == b'.')
        .count();
    let full = rest[..len].trim_end_matches('.');
    let major = parse_major_version(full)?;
    Some((kind, full.to_string(), major.to_string()))
}

pub fn brand_list(kind: ProductKind, major: &str, full_version: Option<&str>) -> Vec<BrandVersion> {
    const GREASY_CHARS: [char; 11] = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
    const GREASY_VERSIONS: [&str; 3] = ["8", "99", "24"];
    const ORDERS: [[usize; 3]; 6] = [
        [0, 1, 2],
        [0, 2, 1],
        [1, 0, 2],
        [1, 2, 0],
        [2, 0, 1],
        [2, 1, 0],
    ];
    let seed = major.parse::<usize>().unwrap_or(0);
    let grease_brand = format!(
        "Not{}A{}Brand",
        GREASY_CHARS[seed % GREASY_CHARS.len()],
        GREASY_CHARS[(seed + 1) % GREASY_CHARS.len()]
    );
    let grease_short = GREASY_VERSIONS[seed % GREASY_VERSIONS.len()];
    let grease_version = match full_version {
        Some(_) => format!("{grease_short}.0.0.0"),
        None => grease_short.to_string(),
    };
    let browser_version = full_version.unwrap_or(major).to_string();
    let product_brand = match kind {
        ProductKind::Chrome => "Google Chrome",
        ProductKind::Edge => "Microsoft Edge",
    };
    let grease = BrandVersion {
        brand: grease_brand,
        version: grease_version,
    };
    let chromium = BrandVersion {
        brand: "Chromium".to_string(),
        version: browser_version.clone(),
    };
    let product = BrandVersion {
        brand: product_brand.to_string(),
        version: browser_version,
    };
    match ORDERS[seed % ORDERS.len()] {
        [0, 1, 2] => vec![grease, chromium, product],
        [0, 2, 1] => vec![grease, product, chromium],
        [1, 0, 2] => vec![chromium, grease, product],
        [1, 2, 0] => vec![product, grease, chromium],
        [2, 0, 1] => vec![chromium, product, grease],
        _ => vec![product, chromium, grease],
    }
}

fn replace_product_token(user_agent: &str, prefix: &str, replacement: &str) -> String {
    let Some(start) = user_agent.find(prefix) else {
        return user_agent.to_string();
    };
    let ver_start = start + prefix.len();
    let ver_len = user_agent[ver_start..]
        .bytes()
        .take_while(|byte| byte.is_ascii_digit() || *byte == b'.')
        .count();
    if ver_len == 0 {
        return user_agent.to_string();
    }
    format!(
        "{}{}{}",
        &user_agent[..start],
        replacement,
        &user_agent[ver_start + ver_len..]
    )
}

pub fn chrome_identity(
    browser: &BrowserVersionInfo,
    host: &HostIdentity,
) -> Option<UserAgentOverride> {
    let (kind, full_version, major) = parse_product_version(&browser.product)?;
    let user_agent = if browser.user_agent.trim().is_empty() {
        let family = match kind {
            ProductKind::Chrome => BrowserFamily::Chrome,
            ProductKind::Edge => BrowserFamily::Edge,
        };
        launch_user_agent(&full_version, host.os, family)?
    } else {
        let ua = replace_product_token(
            &browser.user_agent,
            "HeadlessChrome/",
            &format!("Chrome/{major}.0.0.0"),
        );
        replace_product_token(&ua, "HeadlessEdg/", &format!("Edg/{major}.0.0.0"))
    };
    Some(UserAgentOverride {
        user_agent,
        user_agent_metadata: UserAgentMetadata {
            brands: brand_list(kind, &major, None),
            full_version_list: brand_list(kind, &major, Some(&full_version)),
            full_version,
            platform: ua_platform_name(host.os).to_string(),
            platform_version: host.platform_version.clone(),
            architecture: host.arch.architecture().to_string(),
            bitness: host.arch.bitness().to_string(),
            model: String::new(),
            mobile: false,
            wow64: false,
        },
    })
}

pub fn parse_browser_version_reply(value: &Value) -> Option<BrowserVersionInfo> {
    let product = value.get("product").and_then(Value::as_str)?.to_string();
    let user_agent = value
        .get("userAgent")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    Some(BrowserVersionInfo {
        product,
        user_agent,
    })
}

pub fn parse_version_output(output: &str) -> Option<String> {
    output.split_whitespace().find_map(|token| {
        let candidate = token.trim_matches(|ch: char| !ch.is_ascii_digit());
        let mut parts = candidate.split('.');
        let first = parts.next()?;
        let second = parts.next()?;
        if first.is_empty() || second.is_empty() {
            return None;
        }
        let valid = std::iter::once(first)
            .chain(std::iter::once(second))
            .chain(parts)
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()));
        valid.then(|| candidate.to_string())
    })
}

pub fn parse_plist_string_value(xml: &str, key: &str) -> Option<String> {
    let needle = format!("<key>{key}</key>");
    let after_key = &xml[xml.find(&needle)? + needle.len()..];
    let string_start = after_key.find("<string>")?;
    if let Some(next_key) = after_key.find("<key>") {
        if next_key < string_start {
            return None;
        }
    }
    let value_start = string_start + "<string>".len();
    let value_end = after_key[value_start..].find("</string>")?;
    let value = after_key[value_start..value_start + value_end].trim();
    (!value.is_empty()).then(|| value.to_string())
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

pub fn parse_pe_product_version_from_rsrc(rsrc: &[u8]) -> Option<String> {
    let mut cursor = 0;
    while cursor < rsrc.len() {
        let rel = find_subslice(&rsrc[cursor..], VS_VERSION_INFO_UTF16LE)?;
        let after_marker = cursor + rel + VS_VERSION_INFO_UTF16LE.len();
        let search_end = (after_marker + 64).min(rsrc.len());
        if let Some(sig_rel) = find_subslice(&rsrc[after_marker..search_end], &VS_FIXEDFILEINFO_SIG)
        {
            let sig_pos = after_marker + sig_rel;
            if sig_pos + 24 <= rsrc.len() {
                let prod_ms = u32::from_le_bytes(rsrc[sig_pos + 16..sig_pos + 20].try_into().ok()?);
                let prod_ls = u32::from_le_bytes(rsrc[sig_pos + 20..sig_pos + 24].try_into().ok()?);
                let major = prod_ms >> 16;
                let minor = prod_ms & 0xFFFF;
                let build = prod_ls >> 16;
                let patch = prod_ls & 0xFFFF;
                if major > 0 {
                    return Some(format!("{major}.{minor}.{build}.{patch}"));
                }
            }
        }
        cursor += rel + 1;
    }
    None
}

pub fn read_pe_product_version(path: &Path) -> Option<String> {
    let mut file = std::fs::File::open(path).ok()?;
    let mut dos = [0u8; 64];
    file.read_exact(&mut dos).ok()?;
    if &dos[0..2] != b"MZ" {
        return None;
    }
    let pe_offset = u32::from_le_bytes(dos[60..64].try_into().ok()?) as u64;
    file.seek(SeekFrom::Start(pe_offset)).ok()?;
    let mut pe = [0u8; 24];
    file.read_exact(&mut pe).ok()?;
    if &pe[0..4] != b"PE\0\0" {
        return None;
    }
    let section_count = (u16::from_le_bytes([pe[6], pe[7]]) as usize).min(MAX_PE_SECTIONS);
    let optional_size = u16::from_le_bytes([pe[20], pe[21]]) as u64;
    let sections_offset = pe_offset.checked_add(24)?.checked_add(optional_size)?;
    file.seek(SeekFrom::Start(sections_offset)).ok()?;
    let mut section = [0u8; 40];
    for _ in 0..section_count {
        file.read_exact(&mut section).ok()?;
        let name_end = section[0..8]
            .iter()
            .position(|byte| *byte == 0)
            .unwrap_or(8);
        if &section[..name_end] == b".rsrc" {
            let raw_size = u32::from_le_bytes(section[16..20].try_into().ok()?) as usize;
            let raw_ptr = u32::from_le_bytes(section[20..24].try_into().ok()?) as u64;
            let to_read = raw_size.min(MAX_RSRC_BYTES);
            if to_read < 24 {
                return None;
            }
            file.seek(SeekFrom::Start(raw_ptr)).ok()?;
            let mut rsrc = vec![0u8; to_read];
            file.read_exact(&mut rsrc).ok()?;
            return parse_pe_product_version_from_rsrc(&rsrc);
        }
    }
    None
}

pub fn windows_ua_platform_version(raw: &str) -> String {
    let mut parts = raw.trim().split('.').map(|part| part.parse::<u32>().ok());
    let (Some(Some(major)), Some(Some(_minor)), Some(Some(build))) =
        (parts.next(), parts.next(), parts.next())
    else {
        return String::new();
    };
    if major > 10 || (major == 10 && build >= 26100) {
        "19.0.0".to_string()
    } else if major == 10 && build >= 22621 {
        "15.0.0".to_string()
    } else if major == 10 && build >= 22000 {
        "13.0.0".to_string()
    } else if major == 10 && build >= 19041 {
        "10.0.0".to_string()
    } else if major == 10 && build >= 18363 {
        "8.0.0".to_string()
    } else if major == 10 && build >= 18362 {
        "7.0.0".to_string()
    } else if major == 10 && build >= 17763 {
        "6.0.0".to_string()
    } else if major == 10 && build >= 17134 {
        "5.0.0".to_string()
    } else if major == 10 && build >= 16299 {
        "4.0.0".to_string()
    } else if major == 10 && build >= 15063 {
        "3.0.0".to_string()
    } else if major == 10 && build >= 14393 {
        "2.0.0".to_string()
    } else if major == 10 && build >= 10586 {
        "1.0.0".to_string()
    } else if major == 10 && build >= 10240 {
        "0.3.0".to_string()
    } else {
        String::new()
    }
}

pub fn macos_ua_platform_version(raw: &str) -> String {
    let nums: Vec<u32> = raw
        .trim()
        .split('.')
        .take(3)
        .filter_map(|part| part.parse::<u32>().ok())
        .collect();
    match nums.as_slice() {
        [major, minor, patch] => format!("{major}.{minor}.{patch}"),
        [major, minor] => format!("{major}.{minor}.0"),
        _ => String::new(),
    }
}

pub fn linux_ua_platform_version(raw: &str) -> String {
    let prefix: String = raw
        .trim()
        .chars()
        .take_while(|ch| ch.is_ascii_digit() || *ch == '.')
        .collect();
    let nums: Vec<u32> = prefix
        .trim_end_matches('.')
        .split('.')
        .take(3)
        .filter_map(|part| part.parse::<u32>().ok())
        .collect();
    match nums.as_slice() {
        [major, minor, patch] => format!("{major}.{minor}.{patch}"),
        [major, minor] => format!("{major}.{minor}.0"),
        _ => String::new(),
    }
}

pub fn probe_host_platform_version(os: HostOs) -> String {
    match os {
        HostOs::Windows => {
            let root = std::env::var_os("SystemRoot")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
            let kernel32 = root.join("System32").join("kernel32.dll");
            read_pe_product_version(&kernel32)
                .map(|raw| windows_ua_platform_version(&raw))
                .unwrap_or_default()
        }
        HostOs::MacOs => {
            std::fs::read_to_string("/System/Library/CoreServices/SystemVersion.plist")
                .ok()
                .and_then(|xml| parse_plist_string_value(&xml, "ProductVersion"))
                .map(|raw| macos_ua_platform_version(&raw))
                .unwrap_or_default()
        }
        HostOs::Linux => std::fs::read_to_string("/proc/sys/kernel/osrelease")
            .ok()
            .map(|raw| linux_ua_platform_version(&raw))
            .unwrap_or_default(),
    }
}

fn macos_bundle_info_plist(binary: &Path) -> Option<PathBuf> {
    let macos = binary
        .parent()
        .filter(|dir| dir.ends_with("Contents/MacOS"))?;
    let contents = macos.parent()?;
    Some(contents.join("Info.plist"))
}

async fn probe_version_via_cli(binary: &Path) -> Option<String> {
    let mut command = tokio::process::Command::new(binary);
    codeterm_util::process_util::no_window_tokio(&mut command);
    command
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let output = tokio::time::timeout(VERSION_PROBE_DEADLINE, command.output())
        .await
        .ok()?
        .ok()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_version_output(&stdout).or_else(|| {
        let stderr = String::from_utf8_lossy(&output.stderr);
        parse_version_output(&stderr)
    })
}

pub async fn probe_binary_version(os: HostOs, binary: &Path) -> Option<String> {
    match os {
        HostOs::Windows => {
            let path = binary.to_path_buf();
            // Windows GUI subsystem binaries write nothing to stdout for `--version`.
            tokio::task::spawn_blocking(move || read_pe_product_version(&path))
                .await
                .ok()
                .flatten()
        }
        HostOs::MacOs => {
            if let Some(plist_path) = macos_bundle_info_plist(binary) {
                let from_plist = tokio::task::spawn_blocking(move || {
                    std::fs::read_to_string(&plist_path).ok().and_then(|xml| {
                        parse_plist_string_value(&xml, "CFBundleShortVersionString")
                    })
                })
                .await
                .ok()
                .flatten();
                if from_plist.is_some() {
                    return from_plist;
                }
            }
            probe_version_via_cli(binary).await
        }
        HostOs::Linux => probe_version_via_cli(binary).await,
    }
}

#[cfg(test)]
mod tests;

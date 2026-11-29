use std::fs;
use std::net::Ipv4Addr;
use std::path::{Component, Path, PathBuf};

use url::{Host, Url};

use super::types::WorkspaceAppError;

const DEFAULT_API_PORTS: [u16; 2] = [7685, 7686];
const MAX_SLUG_LEN: usize = 64;
const MAX_TITLE_LEN: usize = 160;
const MAX_DESC_LEN: usize = 240;
const MAX_ICON_LEN: usize = 32;
const MAX_BUNDLED_TEAM_LEN: usize = 128;
const MAX_OPEN_HANDLES: usize = 32;
const MAX_HANDLE_LEN: usize = 64;

pub fn is_windows_reserved_name(name: &str) -> bool {
    let base = name.split('.').next().unwrap_or(name);
    let upper = base.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

pub fn validate_slug(slug: &str) -> Result<(), WorkspaceAppError> {
    if slug.is_empty() || slug.len() > MAX_SLUG_LEN {
        return Err(WorkspaceAppError::BadRequest(
            "App slug must be 1..=64 lowercase alphanumeric or hyphen characters".into(),
        ));
    }
    let bytes = slug.as_bytes();
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return Err(WorkspaceAppError::BadRequest(
            "App slug must start with a lowercase letter or digit".into(),
        ));
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
    {
        return Err(WorkspaceAppError::BadRequest(
            "App slug may contain only lowercase letters, digits, and hyphens".into(),
        ));
    }
    if is_windows_reserved_name(slug) {
        return Err(WorkspaceAppError::BadRequest(format!(
            "App slug '{slug}' is a reserved device name"
        )));
    }
    Ok(())
}

pub fn validate_path_segment(value: &str, label: &str) -> Result<(), WorkspaceAppError> {
    if value.is_empty()
        || value.len() > 128
        || value.contains(['/', '\\', ':', '\0'])
        || value.chars().any(char::is_control)
        || is_windows_reserved_name(value)
    {
        return Err(WorkspaceAppError::BadRequest(format!("Invalid {label}")));
    }
    let path = Path::new(value);
    if path.components().count() != 1
        || !matches!(path.components().next(), Some(Component::Normal(_)))
    {
        return Err(WorkspaceAppError::BadRequest(format!("Invalid {label}")));
    }
    Ok(())
}

pub fn validate_entry(entry: &str) -> Result<String, WorkspaceAppError> {
    if entry.is_empty()
        || entry.len() > 256
        || entry.starts_with('/')
        || entry.ends_with('/')
        || entry.contains(['\\', ':', '\0'])
        || entry.chars().any(char::is_control)
    {
        return Err(WorkspaceAppError::BadRequest(
            "App entry must be a relative file path without traversal".into(),
        ));
    }
    for segment in entry.split('/') {
        if segment.is_empty()
            || segment == "."
            || segment == ".."
            || is_windows_reserved_name(segment)
        {
            return Err(WorkspaceAppError::BadRequest(
                "App entry contains a forbidden path segment".into(),
            ));
        }
    }
    Ok(entry.to_string())
}

pub fn normalize_title(title: Option<String>) -> Result<String, WorkspaceAppError> {
    let value = title.unwrap_or_else(|| "Untitled App".to_string());
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_TITLE_LEN || trimmed.chars().any(char::is_control)
    {
        return Err(WorkspaceAppError::BadRequest(
            "App title must be 1..=160 non-control characters".into(),
        ));
    }
    Ok(trimmed.to_string())
}

pub fn normalize_optional_text(
    value: Option<String>,
    max_len: usize,
    label: &str,
) -> Result<Option<String>, WorkspaceAppError> {
    let Some(raw) = value else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > max_len || trimmed.chars().any(char::is_control) {
        return Err(WorkspaceAppError::BadRequest(format!(
            "App {label} exceeds length or contains control characters"
        )));
    }
    Ok(Some(trimmed.to_string()))
}

pub fn validate_required_description(desc: Option<String>) -> Result<String, WorkspaceAppError> {
    let raw = desc.ok_or_else(|| {
        WorkspaceAppError::BadRequest("App description is required (1..=240 characters)".into())
    })?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(WorkspaceAppError::BadRequest(
            "App description must not be blank (1..=240 characters)".into(),
        ));
    }
    if trimmed.chars().count() > MAX_DESC_LEN || trimmed.chars().any(char::is_control) {
        return Err(WorkspaceAppError::BadRequest(format!(
            "App description must be 1..={MAX_DESC_LEN} non-control characters"
        )));
    }
    Ok(trimmed.to_string())
}

pub fn validate_required_icon(icon: Option<String>) -> Result<String, WorkspaceAppError> {
    let raw = icon.ok_or_else(|| {
        WorkspaceAppError::BadRequest(
            "App icon is required (e.g. box, gamepad, monitor, sparkles)".into(),
        )
    })?;
    let normalized = raw.trim().to_ascii_lowercase();
    let bytes = normalized.as_bytes();
    if bytes.is_empty()
        || bytes.len() > MAX_ICON_LEN
        || (!bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit())
        || !bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(*b, b'_' | b'-'))
    {
        return Err(WorkspaceAppError::BadRequest(
            "App icon is required and must match ^[a-z0-9][a-z0-9_-]{0,31}$".into(),
        ));
    }
    Ok(normalized)
}

pub fn normalize_bundled_by_team(
    value: Option<String>,
) -> Result<Option<String>, WorkspaceAppError> {
    normalize_optional_text(value, MAX_BUNDLED_TEAM_LEN, "bundled_by_team")
}

fn is_valid_concrete_handle(handle: &str) -> bool {
    let bytes = handle.as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_HANDLE_LEN {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(*b, b'_' | b'.' | b'-'))
}

pub fn validate_post_handle(raw: &str) -> Result<String, WorkspaceAppError> {
    let normalized = raw.trim().to_ascii_lowercase();
    if !is_valid_concrete_handle(&normalized) {
        return Err(WorkspaceAppError::BadRequest(
            "App handle must match ^[a-z0-9][a-z0-9_.-]{0,63}$".into(),
        ));
    }
    Ok(normalized)
}

pub fn validate_open_handles(handles: &[String]) -> Result<Vec<String>, WorkspaceAppError> {
    let mut out = Vec::with_capacity(handles.len().min(MAX_OPEN_HANDLES));
    for raw in handles {
        let normalized = raw.trim().to_ascii_lowercase();
        if normalized != "*" && !is_valid_concrete_handle(&normalized) {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Invalid open handle '{raw}': must be '*' or match ^[a-z0-9][a-z0-9_.-]{{0,63}}$"
            )));
        }
        if !out.contains(&normalized) {
            if out.len() >= MAX_OPEN_HANDLES {
                return Err(WorkspaceAppError::BadRequest(format!(
                    "Workspace app may declare at most {MAX_OPEN_HANDLES} open handles"
                )));
            }
            out.push(normalized);
        }
    }
    Ok(out)
}

fn has_explicit_http_port(raw: &str) -> bool {
    let Some(rest) = raw.strip_prefix("http://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let Some((_, port_part)) = authority.rsplit_once(':') else {
        return false;
    };
    !port_part.is_empty() && port_part.bytes().all(|b| b.is_ascii_digit())
}

pub fn validate_local_url(raw: &str, forbidden_ports: &[u16]) -> Result<String, WorkspaceAppError> {
    let trimmed = raw.trim();
    let parsed =
        Url::parse(trimmed).map_err(|_| WorkspaceAppError::BadRequest("Invalid app URL".into()))?;
    if parsed.scheme() != "http" {
        return Err(WorkspaceAppError::BadRequest(
            "App URL must use http:// on localhost or 127.0.0.1".into(),
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(WorkspaceAppError::BadRequest(
            "App URL must not include credentials".into(),
        ));
    }
    let allowed_host = match parsed.host() {
        Some(Host::Domain(host)) => host.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(ip)) => ip == Ipv4Addr::LOCALHOST,
        _ => false,
    };
    if !allowed_host {
        return Err(WorkspaceAppError::BadRequest(
            "App URL host must be strictly 127.0.0.1 or localhost".into(),
        ));
    }
    if !has_explicit_http_port(trimmed) {
        return Err(WorkspaceAppError::BadRequest(
            "App URL must specify an explicit port".into(),
        ));
    }
    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| WorkspaceAppError::BadRequest("App URL port is required".into()))?;
    if port == 0 {
        return Err(WorkspaceAppError::BadRequest(
            "App URL port must be non-zero".into(),
        ));
    }
    if DEFAULT_API_PORTS.contains(&port) || forbidden_ports.contains(&port) {
        return Err(WorkspaceAppError::BadRequest(format!(
            "App URL port {port} is reserved for Domios API"
        )));
    }
    Ok(parsed.to_string())
}

#[derive(Debug, PartialEq, Eq)]
pub enum PathResolveError {
    Forbidden,
    NotFound,
}

pub fn resolve_safe_file(root: &Path, rel_path: &str) -> Result<PathBuf, PathResolveError> {
    if rel_path.is_empty()
        || rel_path.starts_with('/')
        || rel_path.contains(['\\', ':', '\0'])
        || rel_path.chars().any(char::is_control)
    {
        return Err(PathResolveError::Forbidden);
    }
    let mut relative = PathBuf::new();
    for segment in rel_path.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(PathResolveError::Forbidden);
        }
        if is_windows_reserved_name(segment) {
            return Err(PathResolveError::Forbidden);
        }
        relative.push(segment);
    }
    let canonical_root = root
        .canonicalize()
        .map_err(|_| PathResolveError::NotFound)?;
    let candidate = canonical_root.join(&relative);
    let canonical_file = match candidate.canonicalize() {
        Ok(path) => path,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(PathResolveError::NotFound);
        }
        Err(_) => return Err(PathResolveError::Forbidden),
    };
    if !canonical_file.starts_with(&canonical_root) || canonical_file == canonical_root {
        return Err(PathResolveError::Forbidden);
    }
    let metadata = fs::metadata(&canonical_file).map_err(|_| PathResolveError::NotFound)?;
    if !metadata.is_file() {
        return Err(PathResolveError::NotFound);
    }
    Ok(canonical_file)
}

pub fn is_path_within(candidate: &Path, allowed_root: &Path) -> bool {
    let Ok(canonical_candidate) = candidate.canonicalize() else {
        return false;
    };
    let Ok(canonical_root) = allowed_root.canonicalize() else {
        return false;
    };
    canonical_candidate.starts_with(&canonical_root)
}

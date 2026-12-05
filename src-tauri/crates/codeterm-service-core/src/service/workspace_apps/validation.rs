use std::collections::BTreeMap;
use std::fs;
use std::net::Ipv4Addr;
use std::path::{Component, Path, PathBuf};

use url::{Host, Url};

use super::types::{
    AppBackendSpec, AppCliSpec, AppEmbedHeightSpec, AppEmbedSpec, WorkspaceAppError,
    DEFAULT_EMBED_HEIGHT_PX, MAX_BACKEND_STARTUP_TIMEOUT_MS, MAX_EMBED_HEIGHT_PX,
    MAX_EMBED_THROTTLE_MS, MIN_EMBED_HEIGHT_PX, MIN_EMBED_THROTTLE_MS,
};

const DEFAULT_API_PORTS: [u16; 2] = [7685, 7686];
const MAX_SLUG_LEN: usize = 64;
const MAX_TITLE_LEN: usize = 160;
const MAX_DESC_LEN: usize = 240;
const MAX_ICON_LEN: usize = 32;
const MAX_BUNDLED_TEAM_LEN: usize = 128;
const MAX_OPEN_HANDLES: usize = 32;
const MAX_OPENS: usize = 32;
const MAX_EMBEDS: usize = 16;
const MAX_EMBED_ID_LEN: usize = 64;
const MAX_EMBED_TITLE_LEN: usize = 120;
const MAX_EMBED_ROUTE_LEN: usize = 256;
const MAX_EMBED_PARAMS_SCHEMA_BYTES: usize = 16 * 1024;
const MAX_EMBED_OPEN_OBJECT_LEN: usize = 64;
const MAX_HANDLE_LEN: usize = 64;
const MAX_OPEN_LINK_OBJECT_LEN: usize = 512;
const MAX_WHEN_ENTRIES: usize = 16;
const MAX_WHEN_LEN: usize = 120;
const MAX_CLI_CMD_LEN: usize = 128;
const MAX_CLI_HELP_LEN: usize = 240;
const MAX_SKILL_LEN: usize = 64;
const MAX_BACKEND_CMD_LEN: usize = 512;
const MAX_BACKEND_ARGS: usize = 64;
const MAX_BACKEND_ARG_LEN: usize = 1024;
const MAX_BACKEND_MOUNT_LEN: usize = 64;
const MAX_BACKEND_HEALTH_LEN: usize = 128;
const MAX_BACKEND_ENV_ENTRIES: usize = 32;
const MAX_BACKEND_ENV_KEY_LEN: usize = 64;
const MAX_BACKEND_ENV_VALUE_LEN: usize = 4096;
const MAX_BACKEND_CWD_LEN: usize = 512;

const FORBIDDEN_BACKEND_ENV_VARS: &[&str] = &[
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "NODE_OPTIONS",
    "PYTHONSTARTUP",
    "PYTHONPATH",
    "PATH",
];

pub fn is_windows_reserved_name(name: &str) -> bool {
    let base = name
        .trim_end_matches([' ', '.'])
        .split('.')
        .next()
        .unwrap_or(name)
        .trim_end_matches([' ', '.']);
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

pub fn slugify_title(title: &str) -> String {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in title.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !slug.is_empty() && !prev_dash {
            slug.push('-');
            prev_dash = true;
        }
        if slug.len() >= 48 {
            break;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    if slug.is_empty() || is_windows_reserved_name(&slug) {
        return "workspace-app".to_string();
    }
    slug
}

pub fn resolve_open_save_slug(
    save: bool,
    slug: Option<&str>,
    title: &str,
) -> Result<Option<String>, WorkspaceAppError> {
    let explicit = slug.map(str::trim).filter(|s| !s.is_empty());
    if !save {
        if explicit.is_some() {
            return Err(WorkspaceAppError::BadRequest(
                "Specify 'save: true' when providing 'slug' on open".into(),
            ));
        }
        return Ok(None);
    }
    let resolved = match explicit {
        Some(raw) => {
            validate_slug(raw)?;
            raw.to_string()
        }
        None => {
            let derived = slugify_title(title);
            validate_slug(&derived)?;
            derived
        }
    };
    Ok(Some(resolved))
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

pub fn validate_opens(kinds: &[String]) -> Result<Vec<String>, WorkspaceAppError> {
    let mut out = Vec::with_capacity(kinds.len().min(MAX_OPENS));
    for raw in kinds {
        let normalized = raw.trim().to_ascii_lowercase();
        if !is_valid_concrete_handle(&normalized) {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Invalid app 'opens' object kind '{raw}': must match ^[a-z0-9][a-z0-9_.-]{{0,63}}$"
            )));
        }
        if !out.contains(&normalized) {
            if out.len() >= MAX_OPENS {
                return Err(WorkspaceAppError::BadRequest(format!(
                    "Workspace app may declare at most {MAX_OPENS} 'opens' object kinds"
                )));
            }
            out.push(normalized);
        }
    }
    Ok(out)
}

pub fn validate_open_link_object(raw: &str) -> Result<String, WorkspaceAppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_OPEN_LINK_OBJECT_LEN
        || trimmed.chars().any(char::is_control)
    {
        return Err(WorkspaceAppError::BadRequest(format!(
            "Target object identifier must be 1..={MAX_OPEN_LINK_OBJECT_LEN} non-control characters"
        )));
    }
    Ok(trimmed.to_string())
}

fn is_valid_embed_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_EMBED_ID_LEN {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(*b, b'_' | b'-'))
}

fn validate_embed_route(raw: &str) -> Result<String, WorkspaceAppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_EMBED_ROUTE_LEN
        || !trimmed.starts_with('/')
        || trimmed.starts_with("//")
        || trimmed.contains(['\\', '\0'])
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(WorkspaceAppError::BadRequest(format!(
            "Embed route '{raw}' must start with '/', contain no whitespace or '//', and be <= {MAX_EMBED_ROUTE_LEN} chars"
        )));
    }
    let path_part = trimmed.split(['?', '#']).next().unwrap_or(trimmed);
    if path_part.split('/').any(|seg| seg == ".." || seg == ".") || trimmed.contains("..") {
        return Err(WorkspaceAppError::BadRequest(format!(
            "Embed route '{raw}' must not contain '.' or '..' path segments"
        )));
    }
    Ok(trimmed.to_string())
}

fn validate_embed_height(
    raw: Option<&AppEmbedHeightSpec>,
) -> Result<Option<AppEmbedHeightSpec>, WorkspaceAppError> {
    let Some(spec) = raw else {
        return Ok(None);
    };
    let min = spec
        .min
        .unwrap_or(MIN_EMBED_HEIGHT_PX)
        .clamp(MIN_EMBED_HEIGHT_PX, MAX_EMBED_HEIGHT_PX);
    let max = spec
        .max
        .unwrap_or(MAX_EMBED_HEIGHT_PX)
        .clamp(MIN_EMBED_HEIGHT_PX, MAX_EMBED_HEIGHT_PX);
    if min > max {
        return Err(WorkspaceAppError::BadRequest(format!(
            "Embed height.min ({min}) must not exceed height.max ({max})"
        )));
    }
    let default = spec
        .default
        .unwrap_or(DEFAULT_EMBED_HEIGHT_PX)
        .clamp(min, max);
    Ok(Some(AppEmbedHeightSpec {
        min: Some(min),
        max: Some(max),
        default: Some(default),
    }))
}

pub fn validate_embeds(embeds: &[AppEmbedSpec]) -> Result<Vec<AppEmbedSpec>, WorkspaceAppError> {
    if embeds.len() > MAX_EMBEDS {
        return Err(WorkspaceAppError::BadRequest(format!(
            "Workspace app may declare at most {MAX_EMBEDS} embed views"
        )));
    }
    let mut out = Vec::with_capacity(embeds.len());
    for raw in embeds {
        let id = raw.id.trim().to_ascii_lowercase();
        if !is_valid_embed_id(&id) {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Invalid embed id '{}': must match ^[a-z0-9][a-z0-9_-]{{0,63}}$",
                raw.id
            )));
        }
        if out.iter().any(|existing: &AppEmbedSpec| existing.id == id) {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Duplicate embed view id '{id}'"
            )));
        }
        let title = raw.title.trim();
        if title.is_empty()
            || title.chars().count() > MAX_EMBED_TITLE_LEN
            || title.chars().any(char::is_control)
        {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Embed '{id}' title must be 1..={MAX_EMBED_TITLE_LEN} non-control characters"
            )));
        }
        let description = match raw.description.as_deref() {
            Some(text) => {
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    None
                } else if trimmed.chars().count() > MAX_DESC_LEN
                    || trimmed.chars().any(char::is_control)
                {
                    return Err(WorkspaceAppError::BadRequest(format!(
                        "Embed '{id}' description must be 1..={MAX_DESC_LEN} non-control characters"
                    )));
                } else {
                    Some(trimmed.to_string())
                }
            }
            None => None,
        };
        let route = validate_embed_route(&raw.route)?;
        let params = match raw.params.as_ref() {
            Some(schema) => {
                if !schema.is_object() {
                    return Err(WorkspaceAppError::BadRequest(format!(
                        "Embed '{id}' params schema must be a JSON object"
                    )));
                }
                let serialized_len = serde_json::to_vec(schema)
                    .map(|bytes| bytes.len())
                    .unwrap_or(usize::MAX);
                if serialized_len > MAX_EMBED_PARAMS_SCHEMA_BYTES {
                    return Err(WorkspaceAppError::BadRequest(format!(
                        "Embed '{id}' params schema exceeds {MAX_EMBED_PARAMS_SCHEMA_BYTES} bytes"
                    )));
                }
                Some(schema.clone())
            }
            None => None,
        };
        let height = validate_embed_height(raw.height.as_ref())?;
        let throttle_ms = raw
            .throttle_ms
            .map(|ms| ms.clamp(MIN_EMBED_THROTTLE_MS, MAX_EMBED_THROTTLE_MS));
        let open_object = match raw.open_object.as_deref() {
            Some(key) => {
                let trimmed = key.trim();
                if trimmed.is_empty() {
                    None
                } else if trimmed.len() > MAX_EMBED_OPEN_OBJECT_LEN
                    || !trimmed
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                {
                    return Err(WorkspaceAppError::BadRequest(format!(
                        "Embed '{id}' open_object must be a valid parameter key name"
                    )));
                } else {
                    Some(trimmed.to_string())
                }
            }
            None => None,
        };
        out.push(AppEmbedSpec {
            id,
            title: title.to_string(),
            description,
            route,
            params,
            height,
            live: raw.live,
            throttle_ms,
            open_object,
        });
    }
    Ok(out)
}

pub fn validate_when(phrases: &[String]) -> Result<Vec<String>, WorkspaceAppError> {
    let mut out = Vec::with_capacity(phrases.len().min(MAX_WHEN_ENTRIES));
    for raw in phrases {
        let trimmed = raw.trim();
        if trimmed.is_empty()
            || trimmed.chars().count() > MAX_WHEN_LEN
            || trimmed.chars().any(char::is_control)
        {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Each app 'when' trigger must be 1..={MAX_WHEN_LEN} non-control characters"
            )));
        }
        if !out.iter().any(|existing| existing == trimmed) {
            if out.len() >= MAX_WHEN_ENTRIES {
                return Err(WorkspaceAppError::BadRequest(format!(
                    "Workspace app may declare at most {MAX_WHEN_ENTRIES} 'when' triggers"
                )));
            }
            out.push(trimmed.to_string());
        }
    }
    Ok(out)
}

pub fn validate_cli_spec(spec: &AppCliSpec) -> Result<AppCliSpec, WorkspaceAppError> {
    let command = spec.command.trim();
    if command.is_empty()
        || command.chars().count() > MAX_CLI_CMD_LEN
        || command.chars().any(char::is_control)
    {
        return Err(WorkspaceAppError::BadRequest(format!(
            "App cli.command must be 1..={MAX_CLI_CMD_LEN} non-control characters"
        )));
    }
    let help = match spec.help.as_deref() {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else if trimmed.chars().count() > MAX_CLI_HELP_LEN
                || trimmed.chars().any(char::is_control)
            {
                return Err(WorkspaceAppError::BadRequest(format!(
                    "App cli.help must be 1..={MAX_CLI_HELP_LEN} non-control characters"
                )));
            } else {
                Some(trimmed.to_string())
            }
        }
        None => None,
    };
    Ok(AppCliSpec {
        command: command.to_string(),
        help,
    })
}

pub fn validate_skill_slug(raw: &str) -> Result<String, WorkspaceAppError> {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.is_empty()
        || bytes.len() > MAX_SKILL_LEN
        || (!bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit())
        || !bytes.iter().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(*b, b'.' | b'_' | b'-')
        })
        || trimmed.contains("..")
        || is_windows_reserved_name(trimmed)
    {
        return Err(WorkspaceAppError::BadRequest(
            "App skill must match ^[a-z0-9][a-z0-9._-]{0,63}$ and not be a reserved name".into(),
        ));
    }
    Ok(trimmed.to_string())
}

pub fn validate_optional_skill(raw: Option<String>) -> Result<Option<String>, WorkspaceAppError> {
    match raw {
        Some(value) => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                return Err(WorkspaceAppError::BadRequest(
                    "App skill must not be blank".into(),
                ));
            }
            validate_skill_slug(trimmed).map(Some)
        }
        None => Ok(None),
    }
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

fn is_valid_env_key(key: &str) -> bool {
    let bytes = key.as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_BACKEND_ENV_KEY_LEN {
        return false;
    }
    if !(bytes[0].is_ascii_alphabetic() || bytes[0] == b'_') {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
}

pub fn validate_backend_mount(raw: &str) -> Result<String, WorkspaceAppError> {
    if raw.is_empty()
        || raw.len() > MAX_BACKEND_MOUNT_LEN
        || !raw.starts_with('/')
        || raw == "/"
        || raw.contains(['?', '#', '\\', '\0'])
        || raw.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(WorkspaceAppError::BadRequest(
            "Backend mount must start with '/', not be '/', contain no whitespace/query/fragment, and be <= 64 chars".into(),
        ));
    }
    let trimmed = raw.strip_suffix('/').unwrap_or(raw);
    if trimmed.is_empty() || trimmed.starts_with("//") {
        return Err(WorkspaceAppError::BadRequest(
            "Backend mount must not be '/' or start with '//'".into(),
        ));
    }
    for segment in trimmed.strip_prefix('/').unwrap_or("").split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(WorkspaceAppError::BadRequest(
                "Backend mount must not contain empty or dot path segments".into(),
            ));
        }
    }
    Ok(trimmed.to_string())
}

pub fn validate_backend_health_path(raw: &str) -> Result<String, WorkspaceAppError> {
    if raw.is_empty()
        || raw.len() > MAX_BACKEND_HEALTH_LEN
        || !raw.starts_with('/')
        || raw.contains(['\\', '\0'])
        || raw.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(WorkspaceAppError::BadRequest(
            "Backend health_path must start with '/', contain no whitespace or control characters, and be <= 128 chars".into(),
        ));
    }
    let path_part = raw.split(['?', '#']).next().unwrap_or(raw);
    if path_part.split('/').any(|seg| seg == "..") || raw.contains("..") {
        return Err(WorkspaceAppError::BadRequest(
            "Backend health_path must not contain '..'".into(),
        ));
    }
    Ok(raw.to_string())
}

pub fn validate_backend_spec(spec: &AppBackendSpec) -> Result<AppBackendSpec, WorkspaceAppError> {
    let command = spec.command.trim();
    if command.is_empty()
        || command.len() > MAX_BACKEND_CMD_LEN
        || command.contains('\0')
        || command.chars().any(char::is_control)
    {
        return Err(WorkspaceAppError::BadRequest(
            "Backend command must be 1..=512 non-control characters".into(),
        ));
    }
    if spec.args.len() > MAX_BACKEND_ARGS {
        return Err(WorkspaceAppError::BadRequest(format!(
            "Backend args may contain at most {MAX_BACKEND_ARGS} entries"
        )));
    }
    for arg in &spec.args {
        if arg.len() > MAX_BACKEND_ARG_LEN || arg.contains('\0') {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Each backend arg must be <= {MAX_BACKEND_ARG_LEN} chars and contain no NUL"
            )));
        }
    }
    let mount = validate_backend_mount(&spec.mount)?;
    let health_path = match spec.health_path.as_deref() {
        Some(path) if !path.is_empty() => Some(validate_backend_health_path(path)?),
        Some(_) => {
            return Err(WorkspaceAppError::BadRequest(
                "Backend health_path must not be blank".into(),
            ));
        }
        None => None,
    };
    if let Some(ms) = spec.startup_timeout_ms {
        if ms == 0 || ms > MAX_BACKEND_STARTUP_TIMEOUT_MS {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Backend startup_timeout_ms must be between 1 and {MAX_BACKEND_STARTUP_TIMEOUT_MS}"
            )));
        }
    }
    if spec.env.len() > MAX_BACKEND_ENV_ENTRIES {
        return Err(WorkspaceAppError::BadRequest(format!(
            "Backend env may contain at most {MAX_BACKEND_ENV_ENTRIES} entries"
        )));
    }
    let mut env = BTreeMap::new();
    for (key, value) in &spec.env {
        if !is_valid_env_key(key) {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Invalid backend env key '{key}': must match ^[A-Za-z_][A-Za-z0-9_]{{0,63}}$"
            )));
        }
        let upper = key.to_ascii_uppercase();
        if FORBIDDEN_BACKEND_ENV_VARS.contains(&upper.as_str()) {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Backend env variable '{key}' is forbidden for security"
            )));
        }
        if value.len() > MAX_BACKEND_ENV_VALUE_LEN || value.contains('\0') {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Backend env value for '{key}' exceeds limit or contains NUL"
            )));
        }
        env.insert(key.clone(), value.clone());
    }
    let cwd = match spec.cwd.as_deref() {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty()
                || trimmed.len() > MAX_BACKEND_CWD_LEN
                || trimmed.contains('\0')
                || trimmed.chars().any(char::is_control)
            {
                return Err(WorkspaceAppError::BadRequest(
                    "Backend cwd must be 1..=512 non-control characters".into(),
                ));
            }
            let path = Path::new(trimmed);
            if path.components().any(|c| matches!(c, Component::ParentDir)) {
                return Err(WorkspaceAppError::BadRequest(
                    "Backend cwd must not contain '..' path traversal".into(),
                ));
            }
            Some(trimmed.to_string())
        }
        None => None,
    };
    Ok(AppBackendSpec {
        command: command.to_string(),
        args: spec.args.clone(),
        cwd,
        env,
        mount,
        health_path,
        startup_timeout_ms: spec.startup_timeout_ms,
    })
}

pub fn resolve_backend_cwd(
    cwd: Option<&str>,
    app_dir: Option<&Path>,
    fallback_base: Option<&Path>,
) -> Result<PathBuf, WorkspaceAppError> {
    let base = app_dir.or(fallback_base);
    let Some(raw) = cwd else {
        let dir = base.ok_or_else(|| {
            WorkspaceAppError::BadRequest(
                "Managed backend requires an app directory or explicit cwd".into(),
            )
        })?;
        return dir.canonicalize().map_err(|e| {
            WorkspaceAppError::BadRequest(format!("Backend working directory is unreadable: {e}"))
        });
    };

    let candidate_path = Path::new(raw);
    if candidate_path
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(WorkspaceAppError::BadRequest(
            "Backend cwd must not contain '..' path traversal".into(),
        ));
    }

    if candidate_path.is_relative() {
        let root = base.ok_or_else(|| {
            WorkspaceAppError::BadRequest("Relative backend cwd requires an app directory".into())
        })?;
        let canonical_root = root.canonicalize().map_err(|e| {
            WorkspaceAppError::BadRequest(format!("App directory is unreadable: {e}"))
        })?;
        let joined = canonical_root.join(candidate_path);
        let canonical_cwd = joined.canonicalize().map_err(|e| {
            WorkspaceAppError::BadRequest(format!("Backend cwd does not exist: {e}"))
        })?;
        if !canonical_cwd.starts_with(&canonical_root) {
            return Err(WorkspaceAppError::BadRequest(
                "Relative backend cwd escaped the app directory".into(),
            ));
        }
        if !canonical_cwd.is_dir() {
            return Err(WorkspaceAppError::BadRequest(
                "Backend cwd is not a directory".into(),
            ));
        }
        return Ok(canonical_cwd);
    }

    let canonical_cwd = candidate_path
        .canonicalize()
        .map_err(|e| WorkspaceAppError::BadRequest(format!("Backend cwd is unreadable: {e}")))?;
    if !canonical_cwd.is_dir() {
        return Err(WorkspaceAppError::BadRequest(
            "Backend cwd is not a directory".into(),
        ));
    }
    Ok(canonical_cwd)
}

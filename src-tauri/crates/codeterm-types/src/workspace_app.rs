use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const MIN_EMBED_HEIGHT_PX: u32 = 80;
pub const MAX_EMBED_HEIGHT_PX: u32 = 640;
pub const DEFAULT_EMBED_HEIGHT_PX: u32 = 260;
pub const MIN_EMBED_THROTTLE_MS: u64 = 500;
pub const MAX_EMBED_THROTTLE_MS: u64 = 5_000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppEmbedHeightSpec {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppEmbedSpec {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub route: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<AppEmbedHeightSpec>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub live: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub throttle_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_object: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppCliSpec {
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub help: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CoreAppAudience {
    #[default]
    Managers,
    All,
}

const MAX_DESC_LEN: usize = 240;
const MAX_EMBEDS: usize = 16;
const MAX_EMBED_ID_LEN: usize = 64;
const MAX_EMBED_TITLE_LEN: usize = 120;
const MAX_EMBED_ROUTE_LEN: usize = 256;
const MAX_EMBED_PARAMS_SCHEMA_BYTES: usize = 16 * 1024;
const MAX_EMBED_OPEN_OBJECT_LEN: usize = 64;
const MAX_WHEN_ENTRIES: usize = 16;
const MAX_WHEN_LEN: usize = 120;
const MAX_CLI_CMD_LEN: usize = 128;
const MAX_CLI_ENTRY_LEN: usize = 256;
const MAX_CLI_HELP_LEN: usize = 240;
const MAX_SKILL_LEN: usize = 64;
pub const ALLOWED_CLI_RUNTIMES: &[&str] = &[
    "node", "python", "python3", "bun", "deno", "bash", "sh", "pwsh",
];

fn bad_request(value: String) -> String {
    value
}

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

fn validate_embed_route(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_EMBED_ROUTE_LEN
        || !trimmed.starts_with('/')
        || trimmed.starts_with("//")
        || trimmed.contains(['\\', '\0'])
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(bad_request(format!(
            "Embed route '{raw}' must start with '/', contain no whitespace or '//', and be <= {MAX_EMBED_ROUTE_LEN} chars"
        )));
    }
    let path_part = trimmed.split(['?', '#']).next().unwrap_or(trimmed);
    if path_part.split('/').any(|seg| seg == ".." || seg == ".") || trimmed.contains("..") {
        return Err(bad_request(format!(
            "Embed route '{raw}' must not contain '.' or '..' path segments"
        )));
    }
    Ok(trimmed.to_string())
}

fn validate_embed_height(
    raw: Option<&AppEmbedHeightSpec>,
) -> Result<Option<AppEmbedHeightSpec>, String> {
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
        return Err(bad_request(format!(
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

pub fn validate_embeds(embeds: &[AppEmbedSpec]) -> Result<Vec<AppEmbedSpec>, String> {
    if embeds.len() > MAX_EMBEDS {
        return Err(bad_request(format!(
            "Workspace app may declare at most {MAX_EMBEDS} embed views"
        )));
    }
    let mut out = Vec::with_capacity(embeds.len());
    for raw in embeds {
        let id = raw.id.trim().to_ascii_lowercase();
        if !is_valid_embed_id(&id) {
            return Err(bad_request(format!(
                "Invalid embed id '{}': must match ^[a-z0-9][a-z0-9_-]{{0,63}}$",
                raw.id
            )));
        }
        if out.iter().any(|existing: &AppEmbedSpec| existing.id == id) {
            return Err(bad_request(format!("Duplicate embed view id '{id}'")));
        }
        let title = raw.title.trim();
        if title.is_empty()
            || title.chars().count() > MAX_EMBED_TITLE_LEN
            || title.chars().any(char::is_control)
        {
            return Err(bad_request(format!(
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
                    return Err(bad_request(format!(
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
                    return Err(bad_request(format!(
                        "Embed '{id}' params schema must be a JSON object"
                    )));
                }
                let serialized_len = serde_json::to_vec(schema)
                    .map(|bytes| bytes.len())
                    .unwrap_or(usize::MAX);
                if serialized_len > MAX_EMBED_PARAMS_SCHEMA_BYTES {
                    return Err(bad_request(format!(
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
                    return Err(bad_request(format!(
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

pub fn validate_when(phrases: &[String]) -> Result<Vec<String>, String> {
    let mut out = Vec::with_capacity(phrases.len().min(MAX_WHEN_ENTRIES));
    for raw in phrases {
        let trimmed = raw.trim();
        if trimmed.is_empty()
            || trimmed.chars().count() > MAX_WHEN_LEN
            || trimmed.chars().any(char::is_control)
        {
            return Err(bad_request(format!(
                "Each app 'when' trigger must be 1..={MAX_WHEN_LEN} non-control characters"
            )));
        }
        if !out.iter().any(|existing| existing == trimmed) {
            if out.len() >= MAX_WHEN_ENTRIES {
                return Err(bad_request(format!(
                    "Workspace app may declare at most {MAX_WHEN_ENTRIES} 'when' triggers"
                )));
            }
            out.push(trimmed.to_string());
        }
    }
    Ok(out)
}

pub fn validate_cli_entry(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_CLI_ENTRY_LEN
        || trimmed.starts_with('/')
        || trimmed.ends_with('/')
        || trimmed.contains(['\\', ':', '\0'])
        || trimmed.chars().any(char::is_control)
    {
        return Err(bad_request(
            "App cli.entry must be a relative file path inside the app directory without traversal"
                .into(),
        ));
    }
    for segment in trimmed.split('/') {
        if segment.is_empty()
            || segment == "."
            || segment == ".."
            || is_windows_reserved_name(segment)
        {
            return Err(bad_request(
                "App cli.entry contains a forbidden path segment".into(),
            ));
        }
    }
    Ok(trimmed.to_string())
}

pub fn validate_cli_runtime(raw: &str) -> Result<String, String> {
    let normalized = raw.trim().to_ascii_lowercase();
    if ALLOWED_CLI_RUNTIMES.contains(&normalized.as_str()) {
        Ok(normalized)
    } else {
        Err(bad_request(format!(
            "Unsupported app cli.runtime '{raw}'; expected one of: {}",
            ALLOWED_CLI_RUNTIMES.join(", ")
        )))
    }
}

pub fn infer_cli_runtime(entry: &str) -> Result<&'static str, String> {
    let file_name = entry.rsplit('/').next().unwrap_or(entry);
    let ext = file_name
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase());
    match ext.as_deref() {
        Some("mjs" | "js" | "cjs") => Ok("node"),
        Some("py") => Ok("python"),
        Some("sh") => Ok("sh"),
        Some("ps1") => Ok("pwsh"),
        _ => Err(bad_request(format!(
            "Cannot infer runtime for app cli.entry '{entry}'; use .mjs/.js/.cjs/.py/.sh/.ps1 or declare cli.runtime"
        ))),
    }
}

pub fn validate_cli_spec(spec: &AppCliSpec) -> Result<AppCliSpec, String> {
    let command = spec.command.trim();
    if command.is_empty()
        || command.chars().count() > MAX_CLI_CMD_LEN
        || command.chars().any(char::is_control)
    {
        return Err(bad_request(format!(
            "App cli.command must be 1..={MAX_CLI_CMD_LEN} non-control characters"
        )));
    }
    let entry = spec.entry.as_deref().map(validate_cli_entry).transpose()?;
    let runtime = spec
        .runtime
        .as_deref()
        .map(validate_cli_runtime)
        .transpose()?;
    if runtime.is_some() && entry.is_none() {
        return Err(bad_request("App cli.runtime requires cli.entry".into()));
    }
    if let (Some(entry_path), None) = (entry.as_deref(), runtime.as_deref()) {
        infer_cli_runtime(entry_path)?;
    }
    let help = match spec.help.as_deref() {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else if trimmed.chars().count() > MAX_CLI_HELP_LEN
                || trimmed.chars().any(char::is_control)
            {
                return Err(bad_request(format!(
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
        entry,
        runtime,
        help,
    })
}

pub fn validate_skill_slug(raw: &str) -> Result<String, String> {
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
        return Err(bad_request(
            "App skill must match ^[a-z0-9][a-z0-9._-]{0,63}$ and not be a reserved name".into(),
        ));
    }
    Ok(trimmed.to_string())
}

pub fn validate_optional_skill(raw: Option<String>) -> Result<Option<String>, String> {
    match raw {
        Some(value) => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                return Err(bad_request("App skill must not be blank".into()));
            }
            validate_skill_slug(trimmed).map(Some)
        }
        None => Ok(None),
    }
}

use std::collections::BTreeSet;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::diagnostics::Sink;
use crate::scalar::{resolve_plain, PlainKind};
pub use crate::validate::is_harness;
use crate::yaml::{self, Node, NodeValue, ScalarStyle};
use crate::Limits;

pub const MAX_SPECIALIZATION_FILE_BYTES: usize = 64 * 1024;
pub const MAX_SPECIALIZATION_BASE_PROMPT_BYTES: usize = 32 * 1024;
pub const MAX_SPECIALIZATION_PINNED_STATE_BYTES: usize = 16 * 1024;
pub const MAX_SPECIALIZATION_COMPACT_INSTRUCTIONS_BYTES: usize = 4096;
pub const MAX_SPECIALIZATION_SUMMARY_CHARS: usize = 240;
pub const MAX_SPECIALIZATION_DISPLAY_NAME_CHARS: usize = 120;
pub const MAX_SPECIALIZATION_TOOLS: usize = 64;
pub const MAX_SPECIALIZATION_TOOL_LEN: usize = 128;
pub const MAX_SPECIALIZATION_ID_LEN: usize = 64;
pub const MAX_KEEP_RECENT_TURNS: u32 = 64;
pub const MIN_CONTEXT_WINDOW_TOKENS: u32 = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpecializationSource<'a> {
    Bundled,
    Team,
    Plugin(&'a str),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum SpecializationPromptMode {
    Normal,
    FullCustom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum SpecializationContextMode {
    Compact,
    Limited,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum SpecializationToolPolicy {
    #[default]
    Default,
    Exclusive,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SpecializationContextConfig {
    pub mode: SpecializationContextMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub window_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub compact_threshold: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub compact_instructions: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reserve_output_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub keep_recent_turns: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pinned_state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pin_initial_user_turn: Option<bool>,
}

fn normalized_f64_bits(value: Option<f64>) -> Option<u64> {
    value.map(|n| {
        if n == 0.0 {
            0.0f64.to_bits()
        } else {
            n.to_bits()
        }
    })
}

impl PartialEq for SpecializationContextConfig {
    fn eq(&self, other: &Self) -> bool {
        self.mode == other.mode
            && self.window_tokens == other.window_tokens
            && normalized_f64_bits(self.compact_threshold)
                == normalized_f64_bits(other.compact_threshold)
            && self.compact_instructions == other.compact_instructions
            && self.reserve_output_tokens == other.reserve_output_tokens
            && self.keep_recent_turns == other.keep_recent_turns
            && self.pinned_state == other.pinned_state
            && self.pin_initial_user_turn == other.pin_initial_user_turn
    }
}

impl Eq for SpecializationContextConfig {}

impl SpecializationContextConfig {
    pub fn validate(&self) -> Result<(), String> {
        if let Some(window_tokens) = self.window_tokens {
            if window_tokens < MIN_CONTEXT_WINDOW_TOKENS {
                return Err(format!(
                    "specialization context.windowTokens must be at least {MIN_CONTEXT_WINDOW_TOKENS}"
                ));
            }
        }
        if let Some(threshold) = self.compact_threshold {
            if !threshold.is_finite() || threshold <= 0.0 || threshold >= 1.0 {
                return Err(
                    "specialization context.compactThreshold must be a finite ratio strictly in (0, 1)"
                        .into(),
                );
            }
        }
        if let Some(instructions) = &self.compact_instructions {
            if instructions.trim().is_empty()
                || instructions.len() > MAX_SPECIALIZATION_COMPACT_INSTRUCTIONS_BYTES
                || instructions.contains('\0')
            {
                return Err(format!(
                    "specialization context.compactInstructions must be non-empty, NUL-free, and at most {MAX_SPECIALIZATION_COMPACT_INSTRUCTIONS_BYTES} bytes"
                ));
            }
        }
        if let (Some(reserve), Some(window)) = (self.reserve_output_tokens, self.window_tokens) {
            if reserve >= window {
                return Err(
                    "specialization context.reserveOutputTokens must be less than context.windowTokens"
                        .into(),
                );
            }
        }
        if let Some(turns) = self.keep_recent_turns {
            if turns > MAX_KEEP_RECENT_TURNS {
                return Err(format!(
                    "specialization context.keepRecentTurns cannot exceed {MAX_KEEP_RECENT_TURNS}"
                ));
            }
        }
        if let Some(pinned_state) = &self.pinned_state {
            if pinned_state.len() > MAX_SPECIALIZATION_PINNED_STATE_BYTES
                || pinned_state.contains('\0')
            {
                return Err(format!(
                    "specialization context.pinnedState must be NUL-free and at most {MAX_SPECIALIZATION_PINNED_STATE_BYTES} bytes"
                ));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SpecializationToolsConfig {
    #[serde(default)]
    pub policy: SpecializationToolPolicy,
    #[serde(default)]
    pub allow: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deny: Vec<String>,
}

fn validate_tool_list(label: &str, tools: &[String]) -> Result<(), String> {
    if tools.len() > MAX_SPECIALIZATION_TOOLS {
        return Err(format!(
            "specialization tools.{label} may contain at most {MAX_SPECIALIZATION_TOOLS} entries"
        ));
    }
    let mut seen = BTreeSet::new();
    for tool in tools {
        if !is_valid_specialization_tool(tool) {
            return Err(format!(
                "invalid specialization tools.{label} entry `{tool}`"
            ));
        }
        if !seen.insert(tool.as_str()) {
            return Err(format!(
                "duplicate specialization tools.{label} entry `{tool}`"
            ));
        }
    }
    Ok(())
}

impl SpecializationToolsConfig {
    pub fn validate(&self) -> Result<(), String> {
        validate_tool_list("allow", &self.allow)?;
        validate_tool_list("deny", &self.deny)?;
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SpecializationProfile {
    pub id: String,
    pub harness: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub base_prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub prompt_mode: Option<SpecializationPromptMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub context: Option<SpecializationContextConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub tools: Option<SpecializationToolsConfig>,
}

impl SpecializationProfile {
    pub fn validate(&self) -> Result<(), String> {
        if !is_specialization_id(&self.id) {
            return Err(format!(
                "invalid specialization id `{}`: must match ^[a-z0-9][a-z0-9_-]{{0,63}}$",
                self.id
            ));
        }
        if !is_harness(&self.harness) {
            return Err(format!("invalid specialization harness `{}`", self.harness));
        }
        if let Some(display_name) = &self.display_name {
            let trimmed = display_name.trim();
            if trimmed.is_empty()
                || trimmed.chars().count() > MAX_SPECIALIZATION_DISPLAY_NAME_CHARS
                || trimmed.chars().any(char::is_control)
            {
                return Err(format!(
                    "specialization displayName must be 1..={MAX_SPECIALIZATION_DISPLAY_NAME_CHARS} non-control characters"
                ));
            }
        }
        if let Some(summary) = &self.summary {
            validate_specialization_summary(summary)?;
        }
        if let Some(base_prompt) = &self.base_prompt {
            if base_prompt.trim().is_empty()
                || base_prompt.len() > MAX_SPECIALIZATION_BASE_PROMPT_BYTES
                || base_prompt.contains('\0')
            {
                return Err(format!(
                    "specialization basePrompt must be non-empty, NUL-free, and at most {MAX_SPECIALIZATION_BASE_PROMPT_BYTES} bytes"
                ));
            }
        }
        if let Some(context) = &self.context {
            context.validate()?;
        }
        if let Some(tools) = &self.tools {
            tools.validate()?;
        }
        Ok(())
    }

    pub fn referenced_plugin_verbs(&self) -> Vec<(&str, &str)> {
        let Some(tools) = &self.tools else {
            return Vec::new();
        };
        tools
            .allow
            .iter()
            .filter_map(|entry| parse_plugin_verb_tool(entry))
            .collect()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct RoleSpecialization {
    pub harness: String,
    pub profile: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub file: Option<String>,
}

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

pub fn is_specialization_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_SPECIALIZATION_ID_LEN
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes.iter().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(*byte, b'-' | b'_')
        })
        && !is_windows_reserved_name(id)
}

pub fn parse_specialization_source(raw: &str) -> Option<SpecializationSource<'_>> {
    match raw {
        "bundled" => Some(SpecializationSource::Bundled),
        "team" => Some(SpecializationSource::Team),
        _ => raw
            .strip_prefix("plugin:")
            .filter(|plugin_id| is_harness(plugin_id))
            .map(SpecializationSource::Plugin),
    }
}

pub fn validate_specialization_summary(summary: &str) -> Result<(), String> {
    let trimmed = summary.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_SPECIALIZATION_SUMMARY_CHARS
        || trimmed.chars().any(char::is_control)
    {
        return Err(format!(
            "specialization summary must be 1..={MAX_SPECIALIZATION_SUMMARY_CHARS} non-control characters"
        ));
    }
    Ok(())
}

pub fn parse_plugin_verb_tool(entry: &str) -> Option<(&str, &str)> {
    let rest = entry.strip_prefix("plugin:")?;
    let (plugin_id, verb) = rest.split_once(':')?;
    if !is_harness(plugin_id) || !is_verb_token(verb) {
        return None;
    }
    Some((plugin_id, verb))
}

fn is_verb_token(verb: &str) -> bool {
    let bytes = verb.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes.iter().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(*byte, b'-' | b'_')
        })
}

pub fn is_valid_specialization_tool(entry: &str) -> bool {
    if entry.is_empty()
        || entry.len() > MAX_SPECIALIZATION_TOOL_LEN
        || entry
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return false;
    }
    if let Some((prefix, rest)) = entry.split_once(':') {
        match prefix {
            "plugin" => parse_plugin_verb_tool(entry).is_some(),
            "mcp" | "blueprint" => !rest.is_empty() && !rest.starts_with(':'),
            _ => false,
        }
    } else {
        let bytes = entry.as_bytes();
        bytes.len() <= 64
            && bytes[0].is_ascii_alphanumeric()
            && bytes
                .iter()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'_' | b'-' | b'.'))
    }
}

pub fn has_specialization_extension(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".json") || lower.ends_with(".yaml") || lower.ends_with(".yml")
}

pub fn parse_specialization_text(path: &str, text: &str) -> Result<SpecializationProfile, String> {
    if text.len() > MAX_SPECIALIZATION_FILE_BYTES {
        return Err(format!(
            "specialization file `{path}` exceeds {MAX_SPECIALIZATION_FILE_BYTES} bytes"
        ));
    }
    let lower = path.to_ascii_lowercase();
    let profile: SpecializationProfile = if lower.ends_with(".json") {
        serde_json::from_str(text)
            .map_err(|error| format!("invalid specialization JSON `{path}`: {error}"))?
    } else if lower.ends_with(".yaml") || lower.ends_with(".yml") {
        parse_specialization_yaml(path, text)?
    } else {
        return Err(format!(
            "specialization file `{path}` must end with .json, .yaml, or .yml"
        ));
    };
    profile.validate()?;
    Ok(profile)
}

fn parse_specialization_yaml(path: &str, text: &str) -> Result<SpecializationProfile, String> {
    let limits = Limits {
        max_yaml_bytes: MAX_SPECIALIZATION_FILE_BYTES,
        max_string_bytes: MAX_SPECIALIZATION_BASE_PROMPT_BYTES,
        max_depth: 12,
        max_items: 256,
        max_nodes: 2048,
        ..Limits::default()
    };
    let mut sink = Sink::new(path);
    let Some(loaded) = yaml::load(text, &limits, &mut sink) else {
        let message = sink
            .diagnostics
            .first()
            .map(|diagnostic| diagnostic.message.clone())
            .unwrap_or_else(|| "invalid YAML".into());
        return Err(format!("invalid specialization YAML `{path}`: {message}"));
    };
    if let Some(error) = sink
        .diagnostics
        .iter()
        .find(|diagnostic| diagnostic.is_error())
    {
        return Err(format!(
            "invalid specialization YAML `{path}`: {}",
            error.message
        ));
    }
    let value = node_to_json(&loaded.root)?;
    serde_json::from_value(value)
        .map_err(|error| format!("invalid specialization YAML `{path}`: {error}"))
}

fn node_to_json(node: &Node) -> Result<serde_json::Value, String> {
    match &node.value {
        NodeValue::Scalar { text, style } => {
            if *style != ScalarStyle::Plain {
                return Ok(serde_json::Value::String(text.clone()));
            }
            Ok(match resolve_plain(text) {
                PlainKind::Null => serde_json::Value::Null,
                PlainKind::Bool(value) => serde_json::Value::Bool(value),
                PlainKind::Int => {
                    if let Ok(value) = text.parse::<i64>() {
                        serde_json::Value::from(value)
                    } else if let Ok(value) = text.parse::<u64>() {
                        serde_json::Value::from(value)
                    } else {
                        serde_json::Value::String(text.clone())
                    }
                }
                PlainKind::Float => text
                    .parse::<f64>()
                    .ok()
                    .and_then(serde_json::Number::from_f64)
                    .map(serde_json::Value::Number)
                    .unwrap_or_else(|| serde_json::Value::String(text.clone())),
                PlainKind::Str => serde_json::Value::String(text.clone()),
            })
        }
        NodeValue::Seq(items) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                out.push(node_to_json(item)?);
            }
            Ok(serde_json::Value::Array(out))
        }
        NodeValue::Map(entries) => {
            let mut map = serde_json::Map::with_capacity(entries.len());
            for (key, value) in entries {
                map.insert(key.text.clone(), node_to_json(value)?);
            }
            Ok(serde_json::Value::Object(map))
        }
    }
}

#[cfg(test)]
mod tests;

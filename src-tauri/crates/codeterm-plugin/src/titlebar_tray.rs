use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::capability::CapabilityRegistry;

pub const TITLEBAR_TRAY_CONTRIBUTION_KIND: &str = "titlebar_tray";

pub const DEFAULT_TRAY_REFRESH_MS: u64 = 10_000;
pub const MIN_TRAY_REFRESH_MS: u64 = 2_000;
pub const MAX_TRAY_REFRESH_MS: u64 = 300_000;

pub const MAX_TRAY_ITEMS: usize = 16;
pub const MAX_TRAY_METRICS: usize = 8;
pub const MAX_TRAY_ITEM_ACTIONS: usize = 4;
pub const MAX_TRAY_FOOTER_ACTIONS: usize = 4;

pub const MAX_TRAY_ID_CHARS: usize = 64;
pub const MAX_TRAY_BADGE_CHARS: usize = 16;
pub const MAX_TRAY_LABEL_CHARS: usize = 48;
pub const MAX_TRAY_TITLE_CHARS: usize = 80;
pub const MAX_TRAY_SUBTITLE_CHARS: usize = 120;
pub const MAX_TRAY_DETAIL_CHARS: usize = 160;
pub const MAX_TRAY_TOOLTIP_CHARS: usize = 200;
pub const MAX_TRAY_METRIC_VALUE_CHARS: usize = 48;
pub const MAX_TRAY_ICON_CHARS: usize = 64;

pub const TRAY_STATUS_TIMEOUT: Duration = Duration::from_secs(4);
pub const TRAY_ACTION_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrayError {
    InvalidInput(String),
    ActionUnsupported,
    TimedOut,
    Malformed(String),
    Execution(String),
}

impl std::fmt::Display for TrayError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidInput(msg) => write!(f, "invalid tray request: {msg}"),
            Self::ActionUnsupported => write!(f, "plugin does not implement trayAction"),
            Self::TimedOut => write!(f, "plugin tray request timed out"),
            Self::Malformed(msg) => write!(f, "malformed tray status snapshot: {msg}"),
            Self::Execution(msg) => write!(f, "plugin tray execution failed: {msg}"),
        }
    }
}

impl std::error::Error for TrayError {}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "lowercase")]
pub enum TrayTone {
    #[default]
    Idle,
    Active,
    Warning,
    Error,
}

impl TrayTone {
    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "idle" => Some(Self::Idle),
            "active" => Some(Self::Active),
            "warning" => Some(Self::Warning),
            "error" => Some(Self::Error),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct TrayMetric {
    pub label: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct TrayAction {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub tone: Option<TrayTone>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct TrayItem {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub tone: Option<TrayTone>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional)]
    pub actions: Vec<TrayAction>,
}

fn default_visible() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct TrayStatusSnapshot {
    #[serde(default = "default_visible")]
    pub visible: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub badge: Option<String>,
    #[serde(default)]
    pub tone: TrayTone,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub tooltip: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional)]
    pub metrics: Vec<TrayMetric>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional)]
    pub items: Vec<TrayItem>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional)]
    pub actions: Vec<TrayAction>,
}

impl TrayStatusSnapshot {
    pub fn hidden() -> Self {
        Self {
            visible: false,
            badge: None,
            tone: TrayTone::Idle,
            tooltip: None,
            title: None,
            subtitle: None,
            metrics: Vec::new(),
            items: Vec::new(),
            actions: Vec::new(),
        }
    }

    pub fn default_for_meta(meta: &TitlebarTrayMeta) -> Self {
        let title = meta
            .label
            .clone()
            .unwrap_or_else(|| meta.display_name.clone());
        Self {
            visible: true,
            badge: None,
            tone: TrayTone::Idle,
            tooltip: Some(truncate_chars(&title, MAX_TRAY_TOOLTIP_CHARS)),
            title: Some(truncate_chars(&title, MAX_TRAY_TITLE_CHARS)),
            subtitle: None,
            metrics: Vec::new(),
            items: Vec::new(),
            actions: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct TitlebarTrayMeta {
    pub plugin_id: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon_svg: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub label: Option<String>,
    pub refresh_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct TitlebarTrayPluginState {
    pub plugin_id: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon_svg: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub label: Option<String>,
    pub refresh_ms: u64,
    pub snapshot: TrayStatusSnapshot,
}

impl TitlebarTrayPluginState {
    pub fn from_parts(meta: TitlebarTrayMeta, snapshot: TrayStatusSnapshot) -> Self {
        Self {
            plugin_id: meta.plugin_id,
            display_name: meta.display_name,
            icon: meta.icon,
            icon_svg: meta.icon_svg,
            icon_color: meta.icon_color,
            label: meta.label,
            refresh_ms: meta.refresh_ms,
            snapshot,
        }
    }
}

pub fn normalize_refresh_ms(refresh_ms: Option<u64>) -> u64 {
    refresh_ms
        .unwrap_or(DEFAULT_TRAY_REFRESH_MS)
        .clamp(MIN_TRAY_REFRESH_MS, MAX_TRAY_REFRESH_MS)
}

pub fn truncate_chars(value: &str, max_chars: usize) -> String {
    value.trim().chars().take(max_chars).collect()
}

pub fn sanitize_optional_text(value: Option<&str>, max_chars: usize) -> Option<String> {
    let trimmed = value?.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(truncate_chars(trimmed, max_chars))
}

pub fn validate_action_args(
    action_id: &str,
    item_id: Option<&str>,
) -> Result<(String, Option<String>), TrayError> {
    let action_id = action_id.trim();
    if action_id.is_empty() {
        return Err(TrayError::InvalidInput("actionId must not be empty".into()));
    }
    if action_id.chars().count() > MAX_TRAY_ID_CHARS {
        return Err(TrayError::InvalidInput(format!(
            "actionId exceeds {MAX_TRAY_ID_CHARS} characters"
        )));
    }
    let item_id = match item_id {
        None => None,
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(TrayError::InvalidInput(
                    "itemId must not be empty when provided".into(),
                ));
            }
            if trimmed.chars().count() > MAX_TRAY_ID_CHARS {
                return Err(TrayError::InvalidInput(format!(
                    "itemId exceeds {MAX_TRAY_ID_CHARS} characters"
                )));
            }
            Some(trimmed.to_owned())
        }
    };
    Ok((action_id.to_owned(), item_id))
}

fn optional_string_field(
    obj: &serde_json::Map<String, Value>,
    field: &str,
    max_chars: usize,
) -> Result<Option<String>, TrayError> {
    match obj.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(sanitize_optional_text(Some(text), max_chars)),
        Some(_) => Err(TrayError::Malformed(format!("`{field}` must be a string"))),
    }
}

fn required_string_field(
    obj: &serde_json::Map<String, Value>,
    field: &str,
    max_chars: usize,
) -> Result<String, TrayError> {
    match obj.get(field) {
        Some(Value::String(text)) => {
            let clean = truncate_chars(text, max_chars);
            if clean.is_empty() {
                return Err(TrayError::Malformed(format!(
                    "`{field}` must be a non-empty string"
                )));
            }
            Ok(clean)
        }
        _ => Err(TrayError::Malformed(format!(
            "`{field}` must be a non-empty string"
        ))),
    }
}

fn optional_tone_field(
    obj: &serde_json::Map<String, Value>,
    field: &str,
) -> Result<Option<TrayTone>, TrayError> {
    match obj.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => TrayTone::parse(raw)
            .map(Some)
            .ok_or_else(|| TrayError::Malformed(format!("unknown `{field}` value `{raw}`"))),
        Some(_) => Err(TrayError::Malformed(format!("`{field}` must be a string"))),
    }
}

fn parse_actions(
    obj: &serde_json::Map<String, Value>,
    field: &str,
    max_count: usize,
) -> Result<Vec<TrayAction>, TrayError> {
    let Some(raw) = obj.get(field) else {
        return Ok(Vec::new());
    };
    if raw.is_null() {
        return Ok(Vec::new());
    }
    let array = raw
        .as_array()
        .ok_or_else(|| TrayError::Malformed(format!("`{field}` must be an array")))?;
    let mut out = Vec::with_capacity(array.len().min(max_count));
    for entry in array.iter().take(max_count) {
        let map = entry
            .as_object()
            .ok_or_else(|| TrayError::Malformed(format!("`{field}` entries must be objects")))?;
        let id = required_string_field(map, "id", MAX_TRAY_ID_CHARS)?;
        let label = required_string_field(map, "label", MAX_TRAY_LABEL_CHARS)?;
        let tone = optional_tone_field(map, "tone")?;
        out.push(TrayAction { id, label, tone });
    }
    Ok(out)
}

fn parse_metrics(obj: &serde_json::Map<String, Value>) -> Result<Vec<TrayMetric>, TrayError> {
    let Some(raw) = obj.get("metrics") else {
        return Ok(Vec::new());
    };
    if raw.is_null() {
        return Ok(Vec::new());
    }
    let array = raw
        .as_array()
        .ok_or_else(|| TrayError::Malformed("`metrics` must be an array".into()))?;
    let mut out = Vec::with_capacity(array.len().min(MAX_TRAY_METRICS));
    for entry in array.iter().take(MAX_TRAY_METRICS) {
        let map = entry
            .as_object()
            .ok_or_else(|| TrayError::Malformed("`metrics` entries must be objects".into()))?;
        let label = required_string_field(map, "label", MAX_TRAY_LABEL_CHARS)?;
        let value = required_string_field(map, "value", MAX_TRAY_METRIC_VALUE_CHARS)?;
        out.push(TrayMetric { label, value });
    }
    Ok(out)
}

fn parse_items(obj: &serde_json::Map<String, Value>) -> Result<Vec<TrayItem>, TrayError> {
    let Some(raw) = obj.get("items") else {
        return Ok(Vec::new());
    };
    if raw.is_null() {
        return Ok(Vec::new());
    }
    let array = raw
        .as_array()
        .ok_or_else(|| TrayError::Malformed("`items` must be an array".into()))?;
    let mut out = Vec::with_capacity(array.len().min(MAX_TRAY_ITEMS));
    for entry in array.iter().take(MAX_TRAY_ITEMS) {
        let map = entry
            .as_object()
            .ok_or_else(|| TrayError::Malformed("`items` entries must be objects".into()))?;
        let id = required_string_field(map, "id", MAX_TRAY_ID_CHARS)?;
        let title = required_string_field(map, "title", MAX_TRAY_TITLE_CHARS)?;
        let detail = optional_string_field(map, "detail", MAX_TRAY_DETAIL_CHARS)?;
        let tone = optional_tone_field(map, "tone")?;
        let actions = parse_actions(map, "actions", MAX_TRAY_ITEM_ACTIONS)?;
        out.push(TrayItem {
            id,
            title,
            detail,
            tone,
            actions,
        });
    }
    Ok(out)
}

pub fn sanitize_snapshot(raw: Value) -> Result<TrayStatusSnapshot, TrayError> {
    if raw.is_null() {
        return Ok(TrayStatusSnapshot::hidden());
    }
    let obj = raw
        .as_object()
        .ok_or_else(|| TrayError::Malformed("trayStatus must return an object or null".into()))?;
    let visible = match obj.get("visible") {
        None | Some(Value::Null) => true,
        Some(Value::Bool(flag)) => *flag,
        Some(_) => return Err(TrayError::Malformed("`visible` must be a boolean".into())),
    };
    let badge = optional_string_field(obj, "badge", MAX_TRAY_BADGE_CHARS)?;
    let tone = optional_tone_field(obj, "tone")?.unwrap_or_default();
    let tooltip = optional_string_field(obj, "tooltip", MAX_TRAY_TOOLTIP_CHARS)?;
    let title = optional_string_field(obj, "title", MAX_TRAY_TITLE_CHARS)?;
    let subtitle = optional_string_field(obj, "subtitle", MAX_TRAY_SUBTITLE_CHARS)?;
    let metrics = parse_metrics(obj)?;
    let items = parse_items(obj)?;
    let actions = parse_actions(obj, "actions", MAX_TRAY_FOOTER_ACTIONS)?;

    Ok(TrayStatusSnapshot {
        visible,
        badge,
        tone,
        tooltip,
        title,
        subtitle,
        metrics,
        items,
        actions,
    })
}

pub fn export_protocol_contracts(config: &ts_rs::Config) -> Result<(), Box<dyn std::error::Error>> {
    use ts_rs::TS;
    TrayTone::export_all(config)?;
    TrayMetric::export_all(config)?;
    TrayAction::export_all(config)?;
    TrayItem::export_all(config)?;
    TrayStatusSnapshot::export_all(config)?;
    TitlebarTrayPluginState::export_all(config)?;
    Ok(())
}

#[async_trait]
pub trait TitlebarTrayProvider: Send + Sync {
    fn id(&self) -> &str;
    fn meta(&self) -> TitlebarTrayMeta;
    async fn status(&self) -> Result<TrayStatusSnapshot, TrayError>;
    async fn action(
        &self,
        action_id: &str,
        item_id: Option<&str>,
    ) -> Result<TrayStatusSnapshot, TrayError>;
}

pub type TitlebarTrayRegistry = CapabilityRegistry<dyn TitlebarTrayProvider>;
pub type TitlebarTrayRegistryHandle = Arc<TitlebarTrayRegistry>;

#[cfg(test)]
mod tests;

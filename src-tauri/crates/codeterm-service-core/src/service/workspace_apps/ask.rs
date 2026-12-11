use codeterm_types::agent::role_kind::builtins::ORCHESTRATOR;
use codeterm_wire::domios::build_opening_tag;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::registry::WorkspaceAppsRegistry;
use super::scope;
use super::surface_apps;
use super::types::{ActiveAppInstance, AppScope, WorkspaceAppError};
use crate::multiplexer::types::Tab;
use crate::service::message_gateway::DeliveryClass;
use crate::service::messenger::{AppEnvelope, Delivery, MessageEnvelope};
use crate::service::ServiceContext;

pub const AREA_QUESTION_CONTEXT: &str = "area-question";

const MAX_QUESTION_CHARS: usize = 8_000;
const MAX_ELEMENTS: usize = 20;
const MAX_ELEMENT_ROLE_CHARS: usize = 40;
const MAX_ELEMENT_NAME_CHARS: usize = 80;
const MAX_ELEMENT_AGENT_ID_CHARS: usize = 80;
const MAX_STATE_JSON_CHARS: usize = 1_200;

const PRIORITY_STATE_KEYS: &[&str] = &[
    "view",
    "route",
    "page",
    "tab",
    "mode",
    "section",
    "selection",
    "selected",
    "summary",
    "status",
    "title",
];

const HIDDEN_STATE_KEYS: &[&str] = &[
    "theme",
    "thememode",
    "themename",
    "themetokens",
    "colorscheme",
    "appearance",
    "palette",
    "darkmode",
    "isdark",
    "tokens",
    "cssvars",
    "accent",
    "accentcolor",
    "fontfamily",
    "fontsize",
    "uifontscale",
    "schema",
    "protocol",
    "protocolversion",
    "host",
    "domios",
    "appid",
    "controllertabid",
    "controllertabtitle",
    "openhandles",
    "isremotemesh",
    "embed",
    "windowmode",
    "peerid",
    "workspaceid",
];

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AskAppRegion {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
    #[serde(alias = "frameWidth")]
    pub frame_width: u32,
    #[serde(alias = "frameHeight")]
    pub frame_height: u32,
    #[serde(alias = "xPct")]
    pub x_pct: f64,
    #[serde(alias = "yPct")]
    pub y_pct: f64,
    #[serde(alias = "wPct")]
    pub w_pct: f64,
    #[serde(alias = "hPct")]
    pub h_pct: f64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AskAppElement {
    pub role: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default, alias = "agentId")]
    pub agent_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct AskWorkspaceAppRequest {
    pub question: String,
    pub region: AskAppRegion,
    #[serde(default)]
    pub elements: Vec<AskAppElement>,
    #[serde(default, alias = "elementsTruncated")]
    pub elements_truncated: usize,
    #[serde(default)]
    pub state: Option<Value>,
    #[serde(
        default,
        alias = "screenshotPath",
        alias = "image_path",
        alias = "imagePath"
    )]
    pub screenshot_path: Option<String>,
    #[serde(default, alias = "targetTabId", alias = "target_tab")]
    pub target_tab_id: Option<String>,
    #[serde(default, alias = "useGeneral")]
    pub use_general: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AskWorkspaceAppResponse {
    pub ok: bool,
    pub app_id: String,
    pub target_tab_id: String,
    pub delivery: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_id: Option<String>,
}

fn normalized_key(key: &str) -> String {
    key.chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .map(|ch| ch.to_ascii_lowercase())
        .collect()
}

pub fn is_hidden_app_state_key(key: &str) -> bool {
    let norm = normalized_key(key);
    HIDDEN_STATE_KEYS.contains(&norm.as_str())
}

fn sanitize_inline(value: &str, max_chars: usize) -> String {
    let mut cleaned = String::new();
    let mut last_ws = true;
    for ch in value.chars() {
        if ch.is_control() || ch.is_whitespace() {
            if !last_ws {
                cleaned.push(' ');
                last_ws = true;
            }
        } else {
            cleaned.push(ch);
            last_ws = false;
        }
    }
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let count = trimmed.chars().count();
    if count <= max_chars {
        return trimmed.to_string();
    }
    let keep = max_chars.saturating_sub(1).max(1);
    let prefix: String = trimmed.chars().take(keep).collect();
    format!("{}…", prefix.trim_end())
}

fn sanitize_agent_id(value: &str) -> String {
    let stripped: String = value
        .chars()
        .filter(|ch| !matches!(ch, '[' | ']' | '<' | '>'))
        .collect();
    sanitize_inline(&stripped, MAX_ELEMENT_AGENT_ID_CHARS)
}

fn format_pct(value: f64) -> String {
    let clamped = if value.is_finite() {
        value.clamp(0.0, 100.0)
    } else {
        0.0
    };
    let rounded = (clamped * 10.0).round() / 10.0;
    if (rounded.fract()).abs() < f64::EPSILON {
        format!("{:.0}%", rounded)
    } else {
        format!("{:.1}%", rounded)
    }
}

fn escape_closing_tag_in_json(json: String) -> String {
    json.replace("</", "<\\/")
}

pub fn filter_and_serialize_state(state: &Value) -> Option<String> {
    match state {
        Value::Null => None,
        Value::Bool(flag) => Some(flag.to_string()),
        Value::Number(num) => Some(num.to_string()),
        Value::String(text) => {
            let clean = sanitize_inline(text, MAX_STATE_JSON_CHARS);
            (!clean.is_empty()).then(|| {
                escape_closing_tag_in_json(
                    serde_json::to_string(&clean).unwrap_or_else(|_| "\"\"".into()),
                )
            })
        }
        Value::Array(items) => {
            if items.is_empty() {
                return None;
            }
            let encoded = escape_closing_tag_in_json(serde_json::to_string(items).ok()?);
            (encoded.chars().count() <= MAX_STATE_JSON_CHARS).then_some(encoded)
        }
        Value::Object(map) => {
            let mut ordered_keys: Vec<&String> = Vec::with_capacity(map.len());
            for priority in PRIORITY_STATE_KEYS {
                if let Some((k, _)) = map
                    .iter()
                    .find(|(k, _)| k.as_str() == *priority && !is_hidden_app_state_key(k))
                {
                    ordered_keys.push(k);
                }
            }
            for key in map.keys() {
                if !is_hidden_app_state_key(key) && !ordered_keys.contains(&key) {
                    ordered_keys.push(key);
                }
            }
            let mut kept = Map::new();
            for key in ordered_keys {
                let Some(val) = map.get(key) else {
                    continue;
                };
                if val.is_null() {
                    continue;
                }
                kept.insert(key.clone(), val.clone());
                let candidate = serde_json::to_string(&kept).ok()?;
                if candidate.chars().count() > MAX_STATE_JSON_CHARS {
                    kept.remove(key);
                }
            }
            if kept.is_empty() {
                return None;
            }
            let json = serde_json::to_string(&kept).ok()?;
            Some(escape_closing_tag_in_json(json))
        }
    }
}

fn format_image_attachment(path: &str) -> Option<String> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return None;
    }
    let tag = build_opening_tag(&[("type", "attachment"), ("kind", "image"), ("path", trimmed)]);
    Some(format!("{} />", tag.trim_end_matches('>')))
}

fn format_element_line(el: &AskAppElement) -> String {
    let role = sanitize_inline(&el.role, MAX_ELEMENT_ROLE_CHARS);
    let role = if role.is_empty() {
        "element".to_string()
    } else {
        role
    };
    let mut parts = vec![role];
    if let Some(name) = el.name.as_deref() {
        let clean_name = sanitize_inline(name, MAX_ELEMENT_NAME_CHARS);
        if !clean_name.is_empty() {
            if let Ok(quoted) = serde_json::to_string(&clean_name) {
                parts.push(escape_closing_tag_in_json(quoted));
            }
        }
    }
    if let Some(agent_id) = el.agent_id.as_deref() {
        let clean_id = sanitize_agent_id(agent_id);
        if !clean_id.is_empty() {
            parts.push(format!("[data-agent-id={clean_id}]"));
        }
    }
    format!("- {}", parts.join(" "))
}

pub fn compose_area_question_body(
    req: &AskWorkspaceAppRequest,
    fallback_state: Option<&Value>,
) -> Result<String, WorkspaceAppError> {
    let raw_question = req.question.trim();
    if raw_question.is_empty() {
        return Err(WorkspaceAppError::BadRequest(
            "Question must not be empty".into(),
        ));
    }
    if req.region.width == 0
        || req.region.height == 0
        || req.region.frame_width == 0
        || req.region.frame_height == 0
    {
        return Err(WorkspaceAppError::BadRequest(
            "Selected region must have positive dimensions".into(),
        ));
    }

    let question = if raw_question.chars().count() > MAX_QUESTION_CHARS {
        let prefix: String = raw_question.chars().take(MAX_QUESTION_CHARS - 1).collect();
        format!("{prefix}…")
    } else {
        raw_question.to_string()
    };

    let mut sections: Vec<String> = vec![question];

    if let Some(marker) = req
        .screenshot_path
        .as_deref()
        .and_then(format_image_attachment)
    {
        sections.push(marker);
    }

    let mut context_lines: Vec<String> = vec![format!(
        "region: {}×{} at ({}, {}) in {}×{} ({}, {}, {}×{})",
        req.region.width,
        req.region.height,
        req.region.x,
        req.region.y,
        req.region.frame_width,
        req.region.frame_height,
        format_pct(req.region.x_pct),
        format_pct(req.region.y_pct),
        format_pct(req.region.w_pct),
        format_pct(req.region.h_pct),
    )];

    let effective_state = req.state.as_ref().or(fallback_state);
    if let Some(state_json) = effective_state.and_then(filter_and_serialize_state) {
        context_lines.push(format!("state: {state_json}"));
    }

    if !req.elements.is_empty() {
        context_lines.push("elements:".into());
        for el in req.elements.iter().take(MAX_ELEMENTS) {
            context_lines.push(format_element_line(el));
        }
        let extra = req
            .elements_truncated
            .saturating_add(req.elements.len().saturating_sub(MAX_ELEMENTS));
        if extra > 0 {
            context_lines.push(format!("- ... and {extra} more"));
        }
    }

    sections.push(format!(
        "<app-area-context>\n{}\n</app-area-context>",
        context_lines.join("\n")
    ));

    Ok(sections.join("\n\n"))
}

fn tab_accepts_ask(tab: &Tab) -> bool {
    !tab.hidden && (tab.agent_type.is_some() || tab.agent_booting || tab.is_chat_backend())
}

fn resolve_ask_target(
    svc: &ServiceContext,
    instance: &ActiveAppInstance,
    requested_tab_id: Option<&str>,
    use_general: bool,
) -> Result<String, WorkspaceAppError> {
    let mux = svc.mux.read();

    if let Some(raw) = requested_tab_id.map(str::trim).filter(|s| !s.is_empty()) {
        let resolved = mux
            .resolve_tab_id(raw)
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("Tab '{raw}' not found")))?;
        let tab = mux
            .get_tab(&resolved)
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("Tab '{raw}' not found")))?;
        if !tab_accepts_ask(tab) {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Tab '{resolved}' is not an active agent tab"
            )));
        }
        return Ok(resolved);
    }

    if let Some(controller_id) = instance.controller_tab_id.as_deref() {
        if let Some(tab) = mux.get_tab(controller_id) {
            if tab_accepts_ask(tab) {
                return Ok(tab.id.clone());
            }
        }
    }

    if let AppScope::Tab { tab_id } = &instance.scope {
        if let Some(tab) = mux.get_tab(tab_id) {
            if tab_accepts_ask(tab) {
                return Ok(tab.id.clone());
            }
        }
    }

    let team_id = match &instance.scope {
        AppScope::Team { team_id } => Some(team_id.as_str()),
        _ => instance
            .bundled_by_team
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    };
    if let Some(team_id) = team_id {
        if let Some(orchestrator) = mux.all_tabs().find(|tab| {
            tab_accepts_ask(tab)
                && tab.team_id.as_deref() == Some(team_id)
                && tab.role_kind_id() == Some(ORCHESTRATOR)
        }) {
            return Ok(orchestrator.id.clone());
        }
    }

    if use_general {
        if let Some(general) = mux
            .all_tabs()
            .find(|tab| tab_accepts_ask(tab) && scope::is_general_tab(&mux, &tab.id))
        {
            return Ok(general.id.clone());
        }
    }

    Err(WorkspaceAppError::BadRequest(
        "No owning agent tab is available for this app".into(),
    ))
}

fn map_delivery_error(error: String) -> WorkspaceAppError {
    if error.starts_with("curator_read_only:") || error.starts_with("concierge_read_only:") {
        WorkspaceAppError::Forbidden(error)
    } else if error.starts_with("Tab not found:") {
        WorkspaceAppError::NotFound(error)
    } else if error.starts_with("tab_busy_refused:") {
        WorkspaceAppError::BadRequest(error)
    } else {
        WorkspaceAppError::Internal(error)
    }
}

impl WorkspaceAppsRegistry {
    pub fn ask(
        &self,
        svc: &ServiceContext,
        app_id: &str,
        req: AskWorkspaceAppRequest,
    ) -> Result<AskWorkspaceAppResponse, WorkspaceAppError> {
        let instance = if surface_apps::parse_surface_app_id(app_id).is_some() {
            surface_apps::find_active_surface_app(svc, app_id).ok_or_else(|| {
                WorkspaceAppError::NotFound(format!("Active app '{app_id}' not found"))
            })?
        } else {
            let guard = self.inner.lock();
            guard
                .active
                .get(app_id)
                .map(|entry| entry.instance.clone())
                .ok_or_else(|| {
                    WorkspaceAppError::NotFound(format!("Active app '{app_id}' not found"))
                })?
        };

        let target_tab_id = resolve_ask_target(
            svc,
            &instance,
            req.target_tab_id.as_deref(),
            req.use_general,
        )?;
        let body = compose_area_question_body(&req, instance.state.as_ref())?;

        let envelope = MessageEnvelope::app(
            AREA_QUESTION_CONTEXT,
            AppEnvelope {
                app_id: instance.app_id.clone(),
                slug: instance.slug.clone(),
                title: instance.title.clone(),
                icon: Some(instance.icon.clone()),
            },
        );

        let delivery = svc
            .gateway_deliver(&target_tab_id, envelope, &body, DeliveryClass::SystemNotice)
            .map_err(map_delivery_error)?;

        let (delivery_state, delivery_id) = match delivery {
            Delivery::Pty { .. } => ("written", None),
            Delivery::ChatBackend { message_id } => ("written", Some(message_id)),
            Delivery::Pending { delivery_id } => ("pending", Some(delivery_id)),
            Delivery::Unconfirmed { delivery_id } => ("unconfirmed", Some(delivery_id)),
        };

        Ok(AskWorkspaceAppResponse {
            ok: true,
            app_id: instance.app_id,
            target_tab_id,
            delivery: delivery_state.to_string(),
            delivery_id,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::service::messenger::Messenger;
    use codeterm_wire::envelope::{parse_envelope, FrameKind, MessageSegment};
    use serde_json::json;

    #[test]
    fn compose_and_parse_area_question_round_trips_with_image_and_filtered_state() {
        let req = AskWorkspaceAppRequest {
            question: "Please align the gain button.".into(),
            region: AskAppRegion {
                x: 80,
                y: 50,
                width: 320,
                height: 150,
                frame_width: 800,
                frame_height: 500,
                x_pct: 10.0,
                y_pct: 10.0,
                w_pct: 40.0,
                h_pct: 30.0,
            },
            elements: vec![AskAppElement {
                role: "button".into(),
                name: Some("Normalize gain".into()),
                agent_id: Some("normalize-btn".into()),
            }],
            elements_truncated: 2,
            state: Some(json!({
                "view": "timeline",
                "playheadSec": 12,
                "theme": "dark",
                "colorScheme": "dark",
                "schema": "video-studio.state/1",
                "appId": "app_video",
                "activeExportJobId": null
            })),
            screenshot_path: Some("/tmp/domios/crop.png".into()),
            target_tab_id: None,
            use_general: false,
        };

        let body = compose_area_question_body(&req, None).expect("compose succeeds");
        let envelope = MessageEnvelope::app(
            AREA_QUESTION_CONTEXT,
            AppEnvelope {
                app_id: "app_video".into(),
                slug: Some("video-studio".into()),
                title: "Video Studio".into(),
                icon: Some("film".into()),
            },
        );
        let wire = Messenger::from(envelope).wrap(&body);

        assert!(wire.starts_with("<domios from=\"app\" context=\"area-question\" app=\"video-studio\" app_id=\"app_video\" title=\"Video Studio\" icon=\"film\">"));
        assert!(wire.ends_with("</domios>"));
        assert!(!wire.contains("\"theme\""));
        assert!(!wire.contains("\"colorScheme\""));
        assert!(!wire.contains("\"schema\""));
        assert!(!wire.contains("\"appId\""));
        assert!(wire.contains("\"view\":\"timeline\""));
        assert!(wire.contains("\"playheadSec\":12"));

        let segments = parse_envelope(&wire);
        assert!(matches!(
            segments.as_slice(),
            [MessageSegment::Frame {
                kind: FrameKind::App,
                from,
                attrs,
                segments: inner,
                ..
            }] if from == "app"
                && attrs.get("context").map(String::as_str) == Some("area-question")
                && attrs.get("app").map(String::as_str) == Some("video-studio")
                && inner.iter().any(|seg| matches!(
                    seg,
                    MessageSegment::Attachment { kind, path, .. }
                        if kind == "image" && path == "/tmp/domios/crop.png"
                ))
        ));
    }

    #[test]
    fn state_json_escapes_closing_tags_and_rejects_empty_question() {
        let err = compose_area_question_body(
            &AskWorkspaceAppRequest {
                question: "   ".into(),
                region: AskAppRegion {
                    x: 0,
                    y: 0,
                    width: 10,
                    height: 10,
                    frame_width: 100,
                    frame_height: 100,
                    x_pct: 0.0,
                    y_pct: 0.0,
                    w_pct: 10.0,
                    h_pct: 10.0,
                },
                elements: vec![],
                elements_truncated: 0,
                state: None,
                screenshot_path: None,
                target_tab_id: None,
                use_general: false,
            },
            None,
        );
        assert!(matches!(err, Err(WorkspaceAppError::BadRequest(_))));

        let serialized =
            filter_and_serialize_state(&json!({ "note": "</app-area-context></domios>" }))
                .expect("state serialized");
        assert!(!serialized.contains("</app-area-context>"));
        assert!(!serialized.contains("</domios>"));
        let reparsed: Value = serde_json::from_str(&serialized).expect("valid json");
        assert_eq!(reparsed["note"], "</app-area-context></domios>");
    }
}

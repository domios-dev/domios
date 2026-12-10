use std::collections::{HashMap, HashSet};
use std::time::Duration;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::oneshot;

use super::registry::{now_epoch_ms, WorkspaceAppsRegistry};
use super::scope;
use super::types::{ActiveAppInstance, WorkspaceAppError};
use crate::service::ServiceContext;

pub const DEFAULT_INSPECT_DEPTH: usize = 6;
pub const MAX_INSPECT_DEPTH: usize = 20;
pub const DEFAULT_INSPECT_MAX_LINES: usize = 120;
pub const MAX_INSPECT_MAX_LINES: usize = 500;
pub const MAX_INSPECT_RESULT_BODY_BYTES: usize = 256 * 1024;
pub const DEFAULT_INSPECT_TIMEOUT_MS: u64 = 2_000;

const MAX_FRAMES_PER_APP: usize = 64;
const MAX_FRAME_ID_LEN: usize = 128;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InspectClientKind {
    Desktop,
    #[default]
    Web,
}

impl InspectClientKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Desktop => "desktop",
            Self::Web => "web",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InspectFrameAction {
    Upsert,
    Remove,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct InspectFrameRegistration {
    pub frame_id: String,
    pub client_kind: InspectClientKind,
    pub focused: bool,
    pub last_active_at: u64,
}

#[derive(Clone, Debug, Deserialize)]
pub struct UpdateInspectFrameRequest {
    pub frame_id: String,
    pub action: InspectFrameAction,
    #[serde(default)]
    pub client_kind: InspectClientKind,
    #[serde(default)]
    pub focused: bool,
    #[serde(default)]
    pub last_active_at: u64,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct InspectAppQuery {
    #[serde(default)]
    pub within: Option<String>,
    #[serde(default)]
    pub depth: Option<usize>,
    #[serde(default)]
    pub max_lines: Option<usize>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct SubmitInspectResultRequest {
    pub request_id: String,
    pub frame_id: String,
    pub ok: bool,
    #[serde(default)]
    pub snapshot: Option<Value>,
    #[serde(default)]
    pub error: Option<String>,
}

struct PendingInspect {
    app_id: String,
    frame_id: String,
    tx: oneshot::Sender<SubmitInspectResultRequest>,
}

#[derive(Default)]
struct InspectHubInner {
    frames: HashMap<String, HashMap<String, InspectFrameRegistration>>,
    /// Frames that missed an inspect deadline, per app; cleared when the frame registers again.
    stale: HashMap<String, HashSet<String>>,
    pending: HashMap<String, PendingInspect>,
}

impl InspectHubInner {
    fn clear_stale(&mut self, app_id: &str, frame_id: &str) {
        if let Some(stale) = self.stale.get_mut(app_id) {
            stale.remove(frame_id);
            if stale.is_empty() {
                self.stale.remove(app_id);
            }
        }
    }
}

#[derive(Default)]
pub struct InspectRelayHub {
    inner: Mutex<InspectHubInner>,
}

/// Picks the single live frame that should answer an inspect request:
/// focused local desktop frame first, otherwise most recently active frame.
pub fn select_target_frame(
    frames: &[InspectFrameRegistration],
) -> Option<&InspectFrameRegistration> {
    frames.iter().max_by_key(|frame| {
        (
            frame.client_kind == InspectClientKind::Desktop && frame.focused,
            frame.last_active_at,
            frame.client_kind == InspectClientKind::Desktop,
            frame.frame_id.as_str(),
        )
    })
}

impl InspectRelayHub {
    pub fn upsert_frame(
        &self,
        app_id: &str,
        mut reg: InspectFrameRegistration,
    ) -> Result<(), WorkspaceAppError> {
        let frame_id = reg.frame_id.trim();
        if frame_id.is_empty() || frame_id.len() > MAX_FRAME_ID_LEN {
            return Err(WorkspaceAppError::BadRequest(
                "frame_id must be 1..=128 non-empty characters".into(),
            ));
        }
        reg.frame_id = frame_id.to_owned();
        let mut guard = self.inner.lock();
        let app_frames = guard.frames.entry(app_id.to_owned()).or_default();
        if !app_frames.contains_key(&reg.frame_id) && app_frames.len() >= MAX_FRAMES_PER_APP {
            if let Some(oldest_id) = app_frames
                .values()
                .min_by_key(|item| (item.last_active_at, item.frame_id.as_str()))
                .map(|item| item.frame_id.clone())
            {
                app_frames.remove(&oldest_id);
                guard.clear_stale(app_id, &oldest_id);
            }
        }
        let frame_id = reg.frame_id.clone();
        guard
            .frames
            .entry(app_id.to_owned())
            .or_default()
            .insert(frame_id.clone(), reg);
        guard.clear_stale(app_id, &frame_id);
        Ok(())
    }

    /// A frame that missed an inspect deadline stays registered: a slow page answers the next
    /// request, but any frame that did not miss one is asked first.
    pub fn mark_stale(&self, app_id: &str, frame_id: &str) {
        let mut guard = self.inner.lock();
        let registered = guard
            .frames
            .get(app_id)
            .is_some_and(|frames| frames.contains_key(frame_id));
        if registered {
            guard
                .stale
                .entry(app_id.to_owned())
                .or_default()
                .insert(frame_id.to_owned());
        }
    }

    pub fn remove_frame(&self, app_id: &str, frame_id: &str) {
        let trimmed = frame_id.trim();
        if trimmed.is_empty() {
            return;
        }
        let mut guard = self.inner.lock();
        if let Some(app_frames) = guard.frames.get_mut(app_id) {
            app_frames.remove(trimmed);
            if app_frames.is_empty() {
                guard.frames.remove(app_id);
            }
        }
        guard.clear_stale(app_id, trimmed);
    }

    pub fn clear_app(&self, app_id: &str) {
        let mut guard = self.inner.lock();
        guard.frames.remove(app_id);
        guard.stale.remove(app_id);
        guard.pending.retain(|_, entry| entry.app_id != app_id);
    }

    pub fn select_frame(&self, app_id: &str) -> Option<InspectFrameRegistration> {
        let guard = self.inner.lock();
        let app_frames = guard.frames.get(app_id)?;
        let stale = guard.stale.get(app_id);
        let fresh: Vec<InspectFrameRegistration> = app_frames
            .values()
            .filter(|frame| stale.is_none_or(|stale| !stale.contains(&frame.frame_id)))
            .cloned()
            .collect();
        if let Some(frame) = select_target_frame(&fresh) {
            return Some(frame.clone());
        }
        let all: Vec<InspectFrameRegistration> = app_frames.values().cloned().collect();
        select_target_frame(&all).cloned()
    }

    pub fn begin_request(
        &self,
        app_id: &str,
        frame_id: &str,
    ) -> (String, oneshot::Receiver<SubmitInspectResultRequest>) {
        let hex = uuid::Uuid::new_v4().simple().to_string();
        let request_id = format!("ins_{}", &hex[..12]);
        let (tx, rx) = oneshot::channel();
        let mut guard = self.inner.lock();
        guard.pending.insert(
            request_id.clone(),
            PendingInspect {
                app_id: app_id.to_owned(),
                frame_id: frame_id.to_owned(),
                tx,
            },
        );
        (request_id, rx)
    }

    pub fn complete_request(&self, app_id: &str, result: SubmitInspectResultRequest) -> bool {
        let sender = {
            let mut guard = self.inner.lock();
            let matches = guard
                .pending
                .get(&result.request_id)
                .is_some_and(|p| p.app_id == app_id && p.frame_id == result.frame_id);
            if !matches {
                return false;
            }
            guard.pending.remove(&result.request_id).map(|p| p.tx)
        };
        match sender {
            Some(tx) => tx.send(result).is_ok(),
            None => false,
        }
    }

    pub fn cancel_request(&self, request_id: &str) {
        self.inner.lock().pending.remove(request_id);
    }
}

fn no_live_frame_response(instance: &ActiveAppInstance, reason: &str, message: String) -> Value {
    json!({
        "live": false,
        "app_id": instance.app_id,
        "slug": instance.slug,
        "title": instance.title,
        "reason": reason,
        "message": message,
    })
}

fn format_bounds(bounds: Option<&Value>) -> Option<String> {
    let obj = bounds?.as_object()?;
    let x = obj.get("x").and_then(Value::as_i64)?;
    let y = obj.get("y").and_then(Value::as_i64)?;
    let w = obj.get("w").and_then(Value::as_i64)?;
    let h = obj.get("h").and_then(Value::as_i64)?;
    Some(format!("[{x}%,{y}% {w}%x{h}%]"))
}

fn format_node_line(node: &Value, indent: usize) -> String {
    let mut parts: Vec<String> = Vec::new();
    let role = node
        .get("role")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("generic");
    parts.push(role.to_owned());

    if let Some(name) = node
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        if let Ok(quoted) = serde_json::to_string(name) {
            parts.push(quoted);
        }
    }

    if let Some(value) = node.get("value").and_then(Value::as_str) {
        if value == "[redacted]" {
            parts.push("value=[redacted]".to_owned());
        } else if let Ok(quoted) = serde_json::to_string(value) {
            parts.push(format!("value={quoted}"));
        }
    }

    if let Some(agent_id) = node
        .get("agent_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        parts.push(format!("#{agent_id}"));
    }

    let mut attrs: Vec<String> = Vec::new();
    if let Some(level) = node.get("level").and_then(Value::as_u64).filter(|l| *l > 0) {
        attrs.push(format!("level={level}"));
    }
    if let Some(states) = node.get("states").and_then(Value::as_array) {
        for st in states {
            if let Some(text) = st.as_str().filter(|s| !s.is_empty()) {
                attrs.push(text.to_owned());
            }
        }
    }
    if !attrs.is_empty() {
        parts.push(format!("[{}]", attrs.join(", ")));
    }

    if let Some(bounds) = format_bounds(node.get("bounds")) {
        parts.push(bounds);
    }

    format!("{}{}", "  ".repeat(indent), parts.join(" "))
}

fn append_outline_nodes(nodes: &[Value], indent: usize, out: &mut Vec<String>) {
    for node in nodes {
        out.push(format_node_line(node, indent));
        if let Some(children) = node.get("children").and_then(Value::as_array) {
            if !children.is_empty() {
                append_outline_nodes(children, indent + 1, out);
            }
        }
        if let Some(folded) = node.get("folded").and_then(Value::as_object) {
            let count = folded.get("count").and_then(Value::as_u64).unwrap_or(0);
            if count > 0 {
                let expand = folded
                    .get("expand")
                    .and_then(Value::as_str)
                    .unwrap_or("domios app inspect");
                let noun = if count == 1 { "node" } else { "nodes" };
                out.push(format!(
                    "{}... (+{count} {noun}; run: {expand})",
                    "  ".repeat(indent + 1)
                ));
            }
        }
    }
}

pub fn format_inspect_outline(response: &Value) -> Vec<String> {
    if response.get("live").and_then(Value::as_bool) != Some(true) {
        let msg = response
            .get("message")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("No live frame is currently showing this app.");
        return vec![msg.to_owned()];
    }

    let app_id = response
        .get("app_id")
        .and_then(Value::as_str)
        .unwrap_or("-");
    let title = response
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| response.get("slug").and_then(Value::as_str))
        .unwrap_or(app_id);
    let client_kind = response
        .pointer("/client/kind")
        .and_then(Value::as_str)
        .unwrap_or("web");
    let focused = response
        .pointer("/client/focused")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let focus_label = if focused { "focused" } else { "unfocused" };
    let vp_w = response
        .pointer("/viewport/width")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let vp_h = response
        .pointer("/viewport/height")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let within = response
        .get("within")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let scope_suffix = match within {
        Some(sel) => format!(" [within: {sel}]"),
        None => String::new(),
    };

    let mut lines = vec![format!(
        "# {title} ({app_id}) — {client_kind}, {focus_label}, {vp_w}x{vp_h}{scope_suffix}"
    )];

    if response.get("matched").and_then(Value::as_bool) == Some(false) {
        let quoted = serde_json::to_string(within.unwrap_or("")).unwrap_or_else(|_| "\"\"".into());
        lines.push(format!("No node matched --within {quoted}."));
        return lines;
    }

    let tree = response
        .get("tree")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    if tree.is_empty() {
        lines.push("(empty accessibility tree)".to_owned());
    } else {
        append_outline_nodes(tree, 0, &mut lines);
    }

    if let Some(folded) = response.get("folded").and_then(Value::as_object) {
        let count = folded.get("count").and_then(Value::as_u64).unwrap_or(0);
        if count > 0 {
            let expand = folded
                .get("expand")
                .and_then(Value::as_str)
                .unwrap_or("domios app inspect");
            let noun = if count == 1 { "node" } else { "nodes" };
            lines.push(format!("... (+{count} {noun}; run: {expand})"));
        }
    }

    if let Some(warnings) = response.get("warnings").and_then(Value::as_array) {
        if !warnings.is_empty() {
            lines.push(String::new());
            lines.push(format!("Warnings ({}):", warnings.len()));
            for warning in warnings {
                if let Some(msg) = warning.get("message").and_then(Value::as_str) {
                    lines.push(format!("- {msg}"));
                }
            }
        }
    }

    lines
}

impl WorkspaceAppsRegistry {
    pub fn update_inspect_frame(
        &self,
        app_id: &str,
        req: UpdateInspectFrameRequest,
    ) -> Result<(), WorkspaceAppError> {
        match req.action {
            InspectFrameAction::Remove => {
                self.inspect.remove_frame(app_id, &req.frame_id);
                Ok(())
            }
            InspectFrameAction::Upsert => {
                let exists = self.inner.lock().active.contains_key(app_id);
                if !exists {
                    return Err(WorkspaceAppError::NotFound(format!(
                        "App '{app_id}' not found"
                    )));
                }
                let last_active_at = if req.last_active_at > 0 {
                    req.last_active_at
                } else {
                    now_epoch_ms()
                };
                self.inspect.upsert_frame(
                    app_id,
                    InspectFrameRegistration {
                        frame_id: req.frame_id,
                        client_kind: req.client_kind,
                        focused: req.focused,
                        last_active_at,
                    },
                )
            }
        }
    }

    pub fn submit_inspect_result(
        &self,
        app_id: &str,
        req: SubmitInspectResultRequest,
    ) -> Result<bool, WorkspaceAppError> {
        if req.request_id.trim().is_empty() || req.frame_id.trim().is_empty() {
            return Err(WorkspaceAppError::BadRequest(
                "request_id and frame_id are required".into(),
            ));
        }
        Ok(self.inspect.complete_request(app_id, req))
    }

    pub fn resolve_inspect_target(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_ref: &str,
    ) -> Result<ActiveAppInstance, WorkspaceAppError> {
        let needle = app_ref.trim();
        if needle.is_empty() {
            return Err(WorkspaceAppError::BadRequest(
                "App ID or slug is required".into(),
            ));
        }
        let instance = {
            let guard = self.inner.lock();
            if let Some(entry) = guard.active.get(needle) {
                entry.instance.clone()
            } else {
                let matches: Vec<&ActiveAppInstance> = guard
                    .order
                    .iter()
                    .filter_map(|id| guard.active.get(id))
                    .map(|entry| &entry.instance)
                    .filter(|inst| inst.slug.as_deref() == Some(needle))
                    .collect();
                match matches.as_slice() {
                    [only] => (*only).clone(),
                    [] => {
                        return Err(WorkspaceAppError::NotFound(format!(
                            "App '{needle}' not found"
                        )));
                    }
                    many => {
                        let ids: Vec<&str> = many.iter().map(|i| i.app_id.as_str()).collect();
                        return Err(WorkspaceAppError::BadRequest(format!(
                            "Multiple running instances match slug '{needle}'; specify an app_id: {}",
                            ids.join(", ")
                        )));
                    }
                }
            }
        };

        if !scope::has_full_control(svc, caller_tab_id, &instance) {
            if let Some(tab_id) = caller_tab_id {
                let tab_ws = svc.mux.read().find_workspace_for_tab(tab_id);
                if instance.workspace_id.is_empty()
                    || tab_ws.as_deref() != Some(instance.workspace_id.as_str())
                {
                    return Err(WorkspaceAppError::Forbidden(
                        "Agent tabs cannot inspect apps in another workspace".into(),
                    ));
                }
            }
        }
        Ok(instance)
    }

    pub async fn inspect(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_ref: &str,
        query: InspectAppQuery,
    ) -> Result<Value, WorkspaceAppError> {
        let result = self
            .inspect_with_timeout(
                svc,
                caller_tab_id,
                app_ref,
                query,
                Duration::from_millis(DEFAULT_INSPECT_TIMEOUT_MS),
            )
            .await;
        if result.is_ok() {
            svc.note_workspace_app_caller_activity(app_ref, caller_tab_id, "inspect");
        }
        result
    }

    pub async fn inspect_with_timeout(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_ref: &str,
        query: InspectAppQuery,
        timeout: Duration,
    ) -> Result<Value, WorkspaceAppError> {
        let instance = self.resolve_inspect_target(svc, caller_tab_id, app_ref)?;
        let Some(target) = self.inspect.select_frame(&instance.app_id) else {
            return Ok(no_live_frame_response(
                &instance,
                "no_live_frame",
                format!(
                    "No live frame is currently open for '{}' ({}). Open the app in Domios to inspect it.",
                    instance.title, instance.app_id
                ),
            ));
        };

        let depth = query
            .depth
            .unwrap_or(DEFAULT_INSPECT_DEPTH)
            .clamp(1, MAX_INSPECT_DEPTH);
        let max_lines = query
            .max_lines
            .unwrap_or(DEFAULT_INSPECT_MAX_LINES)
            .clamp(1, MAX_INSPECT_MAX_LINES);
        let within = query
            .within
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);

        let (request_id, rx) = self
            .inspect
            .begin_request(&instance.app_id, &target.frame_id);

        log::debug!(
            "[mux-timing] emit type=workspace-app-inspect-request app={} request={request_id} at_us={}",
            instance.app_id,
            crate::startup::boot_timing::timestamp_us()
        );
        svc.ui.emit(
            "workspace-app-inspect-request",
            json!({
                "request_id": request_id,
                "app_id": instance.app_id,
                "target_frame_id": target.frame_id,
                "within": within,
                "depth": depth,
                "max_lines": max_lines,
                "app_target": instance.app_id,
            }),
        );

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(reply)) if reply.ok => {
                let Some(Value::Object(mut snap)) = reply.snapshot else {
                    return Ok(no_live_frame_response(
                        &instance,
                        "inspect_failed",
                        format!(
                            "Live frame for '{}' ({}) returned an empty snapshot.",
                            instance.title, instance.app_id
                        ),
                    ));
                };
                snap.insert("live".into(), Value::Bool(true));
                snap.insert("app_id".into(), Value::String(instance.app_id.clone()));
                snap.insert("slug".into(), json!(instance.slug));
                let has_title = snap
                    .get("title")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty());
                if !has_title {
                    snap.insert("title".into(), Value::String(instance.title.clone()));
                }
                snap.insert(
                    "client".into(),
                    json!({
                        "frame_id": target.frame_id,
                        "kind": target.client_kind.as_str(),
                        "focused": target.focused,
                        "last_active_at": target.last_active_at,
                    }),
                );
                let mut payload = Value::Object(snap);
                let outline = format_inspect_outline(&payload);
                if let Value::Object(ref mut map) = payload {
                    map.insert("outline".into(), json!(outline));
                }
                Ok(payload)
            }
            Ok(Ok(reply)) => Ok(no_live_frame_response(
                &instance,
                "inspect_failed",
                reply.error.unwrap_or_else(|| {
                    format!(
                        "Live frame for '{}' ({}) could not build an accessibility snapshot.",
                        instance.title, instance.app_id
                    )
                }),
            )),
            Ok(Err(_)) | Err(_) => {
                self.inspect.cancel_request(&request_id);
                self.inspect.mark_stale(&instance.app_id, &target.frame_id);
                Ok(no_live_frame_response(
                    &instance,
                    "timeout",
                    format!(
                        "Live frame for '{}' ({}) did not answer before timeout.",
                        instance.title, instance.app_id
                    ),
                ))
            }
        }
    }
}

#[cfg(test)]
mod tests;

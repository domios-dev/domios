use crate::routes::AppState;
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use codeterm_service_core::service::tab_chat::chatbackend_history::{self, CaptureFailure};
use codeterm_service_core::service::{MuxEmitCause, ServiceContext};
use codeterm_service_core::session::store::{SessionSnapshot, SplitNodeSnapshot};
use codeterm_types::agent::chat_types::ChatMsg;
use serde_json::{json, Value};

mod import_stream;
mod sanitize;

type Failure = (StatusCode, String);

fn import_target_allowed(dev: bool, port: u16, suffix: &str) -> bool {
    dev && port != 7685 && suffix.starts_with("-upgrade-restore-")
}

fn failure(error: impl ToString) -> Failure {
    (StatusCode::BAD_REQUEST, error.to_string())
}

fn leaves<'a>(node: &'a SplitNodeSnapshot, result: &mut Vec<&'a SplitNodeSnapshot>) {
    match node {
        SplitNodeSnapshot::Leaf { .. } => result.push(node),
        SplitNodeSnapshot::Split { children, .. } => {
            for child in children {
                leaves(child, result);
            }
        }
    }
}

fn replay_cwd(node: &mut SplitNodeSnapshot, directory: &str) {
    match node {
        SplitNodeSnapshot::Leaf {
            cwd,
            agent_identity,
            ..
        } => {
            *cwd = Some(directory.into());
            if let Some(identity) = agent_identity {
                identity.provisioned_cwd = None;
                if let Some(options) = identity.restorable_launch.runtime_launch_options.as_mut() {
                    for additional in &mut options.additional_directories {
                        *additional = directory.into();
                    }
                }
            }
        }
        SplitNodeSnapshot::Split { children, .. } => {
            for child in children {
                replay_cwd(child, directory);
            }
        }
    }
}

const FORMAT: &str = "upgrade-restore-v2";
const PAGE_SIZE: usize = 100;

struct ByteCount(usize);

impl std::io::Write for ByteCount {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0 += bytes.len();
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

struct HistoryShape {
    rows: Vec<Value>,
    groups: usize,
    image_items: usize,
    image_bytes: usize,
}

#[derive(serde::Serialize)]
struct FailedLaunchEvidence {
    boot_stage: codeterm_types::pty::BootStage,
    #[serde(skip_serializing_if = "Option::is_none")]
    boot_failure_reason: Option<String>,
}

fn failed_launch_evidence(node: &SplitNodeSnapshot) -> Option<FailedLaunchEvidence> {
    let SplitNodeSnapshot::Leaf {
        agent_identity,
        agent_type,
        role,
        chatbackend_plugin_id,
        surface,
        ..
    } = node
    else {
        return None;
    };
    let identity = agent_identity.as_ref()?;
    (identity.boot_stage == Some(codeterm_types::pty::BootStage::SpawnFailed)
        && identity.agent_runtime_state.is_none()
        && identity.reported_session_binding_nonce.is_none()
        && chatbackend_plugin_id.is_none()
        && surface.is_none()
        && (role.is_some()
            || agent_type.is_some()
            || identity.restorable_launch.failed_provider.is_some()))
    .then(|| FailedLaunchEvidence {
        boot_stage: codeterm_types::pty::BootStage::SpawnFailed,
        boot_failure_reason: identity.boot_failure_reason.clone(),
    })
}

fn validate_failed_launch_snapshot(snapshot: &SessionSnapshot) -> Result<(), String> {
    let mut nodes = Vec::new();
    for workspace in &snapshot.workspaces {
        for tab in &workspace.tabs {
            leaves(&tab.split_tree, &mut nodes);
        }
    }
    for node in nodes {
        if let SplitNodeSnapshot::Leaf {
            agent_identity: Some(identity),
            ..
        } = node
        {
            if identity.boot_stage == Some(codeterm_types::pty::BootStage::SpawnFailed)
                && identity.reported_session_binding_nonce.is_some()
            {
                return Err("Failed launch contradicts reported session binding; passive import/export refused".into());
            }
        }
    }
    Ok(())
}

/// Replay synthesizes text from these sizes, so the export grows with message count, not history bytes.
fn history_shape(messages: &[codeterm_types::agent::chat_types::ChatMsg]) -> HistoryShape {
    let mut groups = std::collections::HashMap::new();
    let mut image_items = 0;
    let mut image_bytes = 0;
    let rows = messages
        .iter()
        .map(|message| {
            let next = groups.len();
            let group = *groups
                .entry(message.tool_flow_id.as_deref())
                .or_insert(next);
            let mut row = json!({"kind":message.kind,"group":group,"bytes":message.content.len()});
            if let Some(result) = &message.tool_result {
                row["result_bytes"] = json!(result.len());
            }
            if let Some(input) = &message.tool_input {
                row["input_bytes"] = json!(input.to_string().len());
            }
            let images: Vec<usize> = message
                .attachments
                .iter()
                .flatten()
                .map(|image| image.data.as_ref().map_or(0, String::len))
                .collect();
            image_items += images.len();
            image_bytes += images.iter().sum::<usize>();
            if !images.is_empty() {
                row["image_bytes"] = json!(images);
            }
            if let Some(data) = &message.image_data {
                image_items += 1;
                image_bytes += data.len();
                row["image_data_bytes"] = json!(data.len());
            }
            row
        })
        .collect();
    HistoryShape {
        rows,
        groups: groups.len(),
        image_items,
        image_bytes,
    }
}

struct CapturedHistory {
    messages: Vec<ChatMsg>,
    host_session: Option<String>,
}

impl From<Vec<ChatMsg>> for CapturedHistory {
    fn from(messages: Vec<ChatMsg>) -> Self {
        Self {
            messages,
            host_session: None,
        }
    }
}

enum HistoryFailure {
    Other(String),
    Host(CaptureFailure),
}

impl From<CaptureFailure> for HistoryFailure {
    fn from(error: CaptureFailure) -> Self {
        Self::Host(error)
    }
}

impl From<String> for HistoryFailure {
    fn from(error: String) -> Self {
        Self::Other(error)
    }
}

impl From<&str> for HistoryFailure {
    fn from(error: &str) -> Self {
        error.to_owned().into()
    }
}

impl HistoryFailure {
    fn reason_and_code(self) -> (Option<String>, Option<&'static str>) {
        let code = match self {
            Self::Other(error) => return (Some(sanitize::filler(&error)), None),
            Self::Host(CaptureFailure::InvalidBinding) => "invalid_binding",
            Self::Host(CaptureFailure::Missing) => "missing",
            Self::Host(CaptureFailure::Unreadable) => "unreadable",
            Self::Host(CaptureFailure::Incomplete) => "incomplete",
        };
        (None, Some(code))
    }
}

fn chatbackend_binding(node: &SplitNodeSnapshot) -> Result<Option<(&str, &str)>, HistoryFailure> {
    let SplitNodeSnapshot::Leaf {
        chatbackend_plugin_id,
        chatbackend_session_id,
        surface,
        audience,
        ..
    } = node
    else {
        return Err(CaptureFailure::InvalidBinding.into());
    };
    match (
        chatbackend_plugin_id.as_deref(),
        chatbackend_session_id.as_deref(),
    ) {
        (None, None) => Ok(None),
        (Some(plugin), Some(session))
            if surface.is_none()
                && *audience
                    != codeterm_service_core::multiplexer::types::TabAudience::TranscriptRouter
                && !plugin.is_empty()
                && !session.is_empty()
                && node.agent_session() == Some((plugin, session)) =>
        {
            Ok(Some((plugin, session)))
        }
        _ => Err(CaptureFailure::InvalidBinding.into()),
    }
}

fn capture_leaf(
    svc: &ServiceContext,
    node: &SplitNodeSnapshot,
    shared_bindings: &std::collections::HashMap<(String, String), usize>,
) -> Result<CapturedHistory, HistoryFailure> {
    use codeterm_service_core::service::{agent_runtime, tab_chat};
    let SplitNodeSnapshot::Leaf {
        cwd,
        agent_identity,
        ..
    } = node
    else {
        return Err(CaptureFailure::InvalidBinding.into());
    };
    if let Some((plugin, session)) = chatbackend_binding(node)? {
        if shared_bindings.get(&(plugin.to_ascii_lowercase(), session.to_ascii_lowercase()))
            != Some(&1)
        {
            return Err(CaptureFailure::InvalidBinding.into());
        }
        let native_runtime = agent_runtime::engine::requested(svc, plugin)
            && agent_identity
                .as_ref()
                .is_none_or(|identity| identity.restorable_launch.execution_mode.is_none());
        if !native_runtime {
            let messages = chatbackend_history::capture_bound(svc, plugin, session)?;
            if messages.iter().any(|message| {
                !matches!(
                    message.kind.as_str(),
                    "user"
                        | "assistant"
                        | "tool_call"
                        | "tool_result"
                        | "thinking"
                        | "status"
                        | "system"
                        | "local_command"
                        | "image"
                        | "shell_command"
                        | "context_request"
                        | "watcher_verdict"
                        | "tool_flow"
                        | "custom"
                )
            }) {
                return Err(CaptureFailure::Unreadable.into());
            }
            return Ok(CapturedHistory {
                messages,
                host_session: Some(session.to_owned()),
            });
        }
    }
    let (provider, session) = node.agent_session().ok_or("Session identity unavailable")?;
    let (messages, _) = tab_chat::session_chat_snapshot(
        svc,
        provider,
        cwd.as_deref().unwrap_or_default(),
        session,
        0,
    )?;
    Ok(messages.into())
}

fn capture_snapshot(
    snapshot: &SessionSnapshot,
    mut capture: impl FnMut(&SplitNodeSnapshot) -> Result<CapturedHistory, HistoryFailure>,
) -> Result<(Value, Value, Vec<Value>), String> {
    validate_failed_launch_snapshot(snapshot)?;
    let mut measurements = Vec::new();
    let mut histories = Vec::new();
    let mut all = Vec::new();
    for workspace in &snapshot.workspaces {
        for tab in &workspace.tabs {
            leaves(&tab.split_tree, &mut all);
        }
    }
    for node in all {
        let SplitNodeSnapshot::Leaf {
            tab_id,
            agent_type,
            chatbackend_plugin_id,
            chatbackend_session_id,
            surface,
            ..
        } = node
        else {
            continue;
        };
        let leaf = serde_json::to_value(node).map_err(|e| e.to_string())?;
        let prompt = leaf
            .pointer("/agent_identity/agent_runtime_config/systemPrompt")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let identity = leaf
            .pointer("/agent_identity/restorable_launch/identity_instructions")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let backing = if chatbackend_plugin_id.is_some() {
            "chat_backend"
        } else if surface.is_some() {
            "surface"
        } else {
            "pty"
        };
        let provider = chatbackend_plugin_id.as_deref().or(agent_type.as_deref());
        let failed_launch = failed_launch_evidence(node);
        let mut host_session = None;
        let mut failure_code = None;
        let (messages, status, reason) = if failed_launch.is_some() {
            (Vec::new(), "failed_launch", None)
        } else if node.agent_session().is_some()
            || chatbackend_plugin_id.is_some()
            || chatbackend_session_id.is_some()
        {
            match capture(node) {
                Ok(history) => {
                    host_session = history.host_session;
                    (history.messages, "captured", None)
                }
                Err(error) => {
                    let (reason, code) = error.reason_and_code();
                    failure_code = code;
                    (Vec::new(), "unavailable", reason)
                }
            }
        } else if agent_type.is_some() {
            (
                Vec::new(),
                "unavailable",
                Some("Session identity unavailable".into()),
            )
        } else {
            (Vec::new(), "not_applicable", None)
        };
        let shape = history_shape(&messages);
        let mut history_bytes = ByteCount(0);
        serde_json::to_writer(&mut history_bytes, &messages).map_err(|e| e.to_string())?;
        measurements.push(json!({"tab_id":tab_id,"leaf_bytes":serde_json::to_vec(&leaf).map_err(|e| e.to_string())?.len(),
            "prompt_bytes":prompt.len(),"identity_bytes":identity.len(),"history_bytes":history_bytes.0,
            "history_pages":messages.len().div_ceil(PAGE_SIZE),"history_items":messages.len(),
            "normalized_turn_groups":shape.groups,"image_items":shape.image_items,"image_bytes":shape.image_bytes}));
        let mut transcript =
            json!({"status":status,"backing_kind":backing,"provider":provider,"reason":reason});
        if let Some(session) = host_session {
            transcript["source"] = json!("host_chatbackend_log");
            transcript["session_id"] = json!(session);
        }
        if let Some(code) = failure_code {
            transcript["failure_code"] = json!(code);
        }
        if let Some(evidence) = failed_launch {
            transcript["failed_launch"] =
                serde_json::to_value(evidence).map_err(|error| error.to_string())?;
        }
        histories.push(
            json!({"tab_id":tab_id,"page_size":PAGE_SIZE,"shape":shape.rows,
            "transcript":transcript}),
        );
    }
    let safe_snapshot = sanitize::sanitize_desk(snapshot)?;
    let safe_histories = sanitize::sanitize_histories(&json!(histories))?;
    Ok((safe_snapshot, safe_histories, measurements))
}

/// Complete export encodes validated SQL records without constructing a Plan.
fn exported_plans(
    store: &codeterm_service_core::service::plan::PlanStore,
) -> Result<Value, String> {
    let plans = store
        .export_all_plan_documents_with(&sanitize::SanitizedPlanRows)
        .map_err(|error| error.to_string())?;
    Ok(Value::Array(plans))
}

pub async fn export(
    State(state): State<AppState>,
    _headers: HeaderMap,
    Path(name): Path<String>,
) -> Result<Json<Value>, Failure> {
    let svc = state.svc.clone();
    let value = tokio::task::spawn_blocking(move || {
        let snapshot = if name == "latest" {
            svc.mux.read().to_session_snapshot()
        } else {
            svc.export_session_backup(&name)?
        };
        let mut nodes = Vec::new();
        for workspace in &snapshot.workspaces {
            for tab in &workspace.tabs {
                leaves(&tab.split_tree, &mut nodes);
            }
        }
        let mut shared_bindings = std::collections::HashMap::new();
        let mut captured_tab_ids = std::collections::HashSet::new();
        for node in nodes {
            if let SplitNodeSnapshot::Leaf { tab_id, .. } = node {
                captured_tab_ids.insert(tab_id.as_str());
            }
            if let SplitNodeSnapshot::Leaf {
                chatbackend_plugin_id: Some(plugin),
                chatbackend_session_id: Some(session),
                ..
            } = node
            {
                *shared_bindings
                    .entry((plugin.to_ascii_lowercase(), session.to_ascii_lowercase()))
                    .or_insert(0) += 1;
            }
        }
        let (safe_snapshot, safe_histories, measurements) =
            capture_snapshot(&snapshot, |node| capture_leaf(&svc, node, &shared_bindings))?;
        let plans = exported_plans(&svc.plan_store)?;
        serde_json::from_value::<Vec<codeterm_types::plan::Plan>>(plans.clone())
            .map_err(|error| format!("Sanitized plan schema refused: {error}"))?;
        let live = svc.mux.read().snapshot();
        let mut live_tab_metadata = Vec::new();
        for tab in live.tabs.values() {
            if name != "latest" && !captured_tab_ids.contains(tab.id.as_str()) {
                continue;
            }
            let mut metadata =
                json!({"tab_id":tab.id,"hidden":tab.hidden,"show_in_tabbar":tab.show_in_tabbar});
            if tab.hidden {
                metadata["tab"] = sanitize::sanitize_plans(
                    &serde_json::to_value(tab).map_err(|e| e.to_string())?,
                )?;
            }
            live_tab_metadata.push(metadata);
        }
        Ok::<_, String>(json!({"format":FORMAT,"sanitized":true,
            "snapshot":safe_snapshot,"histories":safe_histories,"measurements":measurements,
            "plans":plans,"live_tab_metadata":live_tab_metadata}))
    })
    .await
    .map_err(failure)?
    .map_err(failure)?;
    Ok(Json(value))
}

pub async fn import(
    State(state): State<AppState>,
    _headers: HeaderMap,
    body: axum::body::Body,
) -> Result<Json<Value>, Failure> {
    if !import_target_allowed(
        codeterm_paths::is_dev_instance(),
        state.api_port,
        &codeterm_paths::instance_suffix(),
    ) {
        return Err((
            StatusCode::FORBIDDEN,
            "Fixture import requires a named upgrade-restore-* DEV instance".into(),
        ));
    }
    let (mut snapshot, mut plans) = import_stream::receive(body).await.map_err(failure)?;
    validate_failed_launch_snapshot(&snapshot).map_err(failure)?;
    let svc = state.svc.clone();
    let result = tokio::task::spawn_blocking(move || {
        let fixture_cwd = codeterm_paths::data_dir().join("upgrade-restore-project");
        let directory = fixture_cwd.to_string_lossy().into_owned();
        for workspace in &mut snapshot.workspaces {
            workspace.cwd = Some(directory.clone());
            workspace.provisioned_cwd = None;
            for tab in &mut workspace.tabs {
                replay_cwd(&mut tab.split_tree, &directory);
            }
        }
        for plan in &mut plans {
            plan.project_path = directory.clone();
            plan.canonical_project_path = plan.project_path.clone();
            for task in &mut plan.tasks {
                if task.lane.worktree_path.is_some() {
                    task.lane.worktree_path = Some(directory.clone());
                }
                for attempt in &mut task.execution_attempts {
                    if attempt.worktree_path.is_some() {
                        attempt.worktree_path = Some(directory.clone());
                    }
                }
            }
        }
        let count = codeterm_service_core::service::session_persist::import_fixture(
            &svc,
            snapshot,
            plans,
            move || std::fs::create_dir_all(&fixture_cwd).map_err(|error| error.to_string()),
        )?;
        svc.emit_state_changed(MuxEmitCause::SessionRestore);
        Ok::<_, String>(
            json!({"imported_tabs":count,"restart_required":true,"boot_id":svc.events.boot_id()}),
        )
    })
    .await
    .map_err(failure)?
    .map_err(failure)?;
    Ok(Json(result))
}

#[cfg(test)]
fn fixture_document(
    document: &Value,
) -> Result<(SessionSnapshot, Vec<codeterm_types::plan::Plan>), String> {
    let decoded = import_stream::decode(std::io::Cursor::new(
        serde_json::to_vec(document).map_err(|error| error.to_string())?,
    ))?;
    validate_failed_launch_snapshot(&decoded.0)?;
    Ok(decoded)
}

#[cfg(test)]
mod tests;

use codeterm_types::agent::chat_types::ChatMsg;
use serde::{Deserialize, Serialize};
mod item_cache;
#[cfg(test)]
pub(in crate::service::agent_runtime) use item_cache::LOADED_ROWS_START;
pub(in crate::service::agent_runtime) use item_cache::{
    encode_items_cursor, kept_counting_epoch, offset_to_seq, seq_to_offset, SOURCE_END,
};
pub use item_cache::{ItemCache, REREADABLE_CACHE_BYTES, REREADABLE_CACHE_ROWS};
pub(crate) use item_cache::publication::PublicationLog as HostChangeLog;

pub(super) fn omit_user_image_data(item: &mut ChatMsg) {
    if item.kind != "user" {
        return;
    }
    for attachment in item.attachments.iter_mut().flatten() {
        if attachment.path.is_some() {
            attachment.data = None;
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum RuntimeMode {
    ApprovalRequired,
    #[default]
    AutoAcceptEdits,
    Auto,
    Plan,
    FullAccess,
}

pub struct ModelSwitchOptions {
    pub service_tier: Option<codeterm_plugin::agent_runtime::RuntimeServiceTierSelection>,
    pub force: bool,
    pub restart_resume: bool,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeStoreRootRole {
    #[default]
    Data,
    Config,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStoreMismatch {
    pub variable: String,
    #[serde(default)]
    pub role: RuntimeStoreRootRole,
    pub expected: String,
    pub actual: String,
    pub reason: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RuntimeRestoreState {
    #[serde(rename_all = "camelCase")]
    Recovering {
        attempt: u32,
        limit: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        trigger: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    StoreMismatch {
        mismatches: Vec<RuntimeStoreMismatch>,
        variable: String,
        expected: String,
        actual: String,
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        missing_model: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Gone { reason: String },
    #[serde(rename_all = "camelCase")]
    BudgetExhausted {
        attempts: u32,
        limit: u32,
        reason: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", content = "detail", rename_all = "camelCase")]
pub enum RuntimeFailure {
    SpawnFailed {
        reason: String,
    },
    ProcessExited {
        code: Option<i32>,
        signal: Option<i32>,
        stderr: String,
        requested: bool,
    },
    PipeEof,
    PipeFailure {
        stream: String,
        reason: String,
    },
    #[serde(rename_all = "camelCase")]
    SseEventTooLarge {
        event_type: String,
        limit_bytes: usize,
    },
    InvalidFrame(String),
    ProtocolError {
        code: i64,
        message: String,
    },
    Deadline,
    OwnedCleanupPending(String),
    HookFailed(String),
    Refused(String),
    ReplyRefused {
        status: u16,
    },
    SignInRequired,
    ConversationMissing,
    ModelUnavailable {
        model: String,
        message: String,
    },
    SessionLoadRefused(String),
    #[serde(rename_all = "camelCase")]
    SessionStoreUnavailable {
        variable: String,
        #[serde(default)]
        role: RuntimeStoreRootRole,
        expected: String,
        actual: String,
        reason: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        mismatches: Vec<RuntimeStoreMismatch>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        missing_model: Option<String>,
    },
    PrewriteRefused(String),
    WrittenAwaitingEvidence,
    StoppedByPerson,
    Superseded,
}

pub(crate) const REFUSED_PREFIX: &str = "Provider refused: ";

impl RuntimeFailure {
    /// A retained refusal stores its displayed text, so restoring it must not prefix it again.
    pub(crate) fn retained_refusal(reason: &str) -> Self {
        Self::Refused(reason.trim_start_matches(REFUSED_PREFIX).to_owned())
    }

    /// An exit Domios asked for (sleep, stop, shutdown, respawn) is never a failure.
    pub(crate) fn is_requested_stop(&self) -> bool {
        matches!(
            self,
            Self::ProcessExited {
                requested: true,
                ..
            } | Self::StoppedByPerson
        )
    }
}

impl std::fmt::Display for RuntimeFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SpawnFailed { reason } => write!(formatter, "Runtime could not start: {reason}"),
            Self::ProcessExited {
                code,
                signal,
                stderr,
                requested,
            } => {
                formatter.write_str(if *requested {
                    // Domios ended it, so the exit code is its own termination, not a provider crash.
                    "Runtime stopped by Domios"
                } else {
                    "Runtime exited"
                })?;
                if let Some(code) = code {
                    write!(formatter, " (code {code})")?;
                } else if let Some(signal) = signal {
                    write!(formatter, " (signal {signal})")?;
                }
                if !stderr.trim().is_empty() {
                    write!(formatter, ": {}", stderr.trim())?;
                }
                Ok(())
            }
            Self::PipeEof => formatter.write_str("Runtime connection closed"),
            Self::PipeFailure { stream, reason } => {
                write!(formatter, "Runtime {stream} connection failed: {reason}")
            }
            Self::SseEventTooLarge { event_type, limit_bytes } => {
                write!(formatter, "Runtime SSE event '{event_type}' exceeded the {limit_bytes}-byte limit")
            }
            Self::InvalidFrame(reason) => {
                write!(formatter, "Runtime sent an invalid response: {reason}")
            }
            Self::ProtocolError { code, message } => write!(formatter, "Agent protocol error {code}: {message}"),
            Self::Deadline => formatter.write_str("Runtime did not respond in time"),
            Self::OwnedCleanupPending(reason) => {
                write!(formatter, "Owned runtime process cleanup: {reason}")
            }
            Self::HookFailed(reason) => write!(formatter, "Provider operation failed: {reason}"),
            Self::Refused(reason) => write!(formatter, "{REFUSED_PREFIX}{reason}"),
            Self::ReplyRefused { status } => write!(formatter, "{REFUSED_PREFIX}HTTP prompt reply ({status})"),
            Self::SignInRequired => formatter.write_str("Sign-in required"),
            Self::ConversationMissing => formatter.write_str("ConversationMissing: The provider's saved conversation rollout is unavailable. Start a new conversation to continue."),
            Self::ModelUnavailable { model, message } => write!(formatter, "Model '{model}' is unavailable for this account: {message}"),
            Self::SessionLoadRefused(reason) => formatter.write_str(reason),
            Self::SessionStoreUnavailable {
                variable,
                expected,
                actual,
                reason,
                mismatches,
                missing_model,
                ..
            } => {
                if let Some(model) = missing_model {
                    write!(
                        formatter,
                        "Model '{model}' is unavailable because the recorded provider store changed: "
                    )?;
                } else {
                    formatter.write_str("Session store unavailable: ")?;
                }
                if mismatches.len() > 1 {
                    for (idx, item) in mismatches.iter().enumerate() {
                        if idx > 0 {
                            formatter.write_str("; ")?;
                        }
                        write!(
                            formatter,
                            "{} ({:?}): expected '{}', current '{}' ({})",
                            item.variable, item.role, item.expected, item.actual, item.reason
                        )?;
                    }
                    Ok(())
                } else {
                    write!(
                        formatter,
                        "({variable}): expected '{expected}', current environment points to '{actual}' ({reason})"
                    )
                }
            }
            Self::PrewriteRefused(reason) => write!(formatter, "Input was not sent: {reason}"),
            Self::WrittenAwaitingEvidence => formatter.write_str("Input was written; awaiting own-session delivery evidence"),
            Self::StoppedByPerson => formatter.write_str("Runtime stopped by Domios"),
            Self::Superseded => {
                formatter.write_str("Runtime session changed; this operation was cancelled")
            }
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum RuntimePhase {
    Unloaded { reason: Option<String> },
    Loading,
    LoginPending,
    Ready,
    Degraded { reason: String },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeState {
    #[serde(skip)]
    pending_degradation: Option<RuntimeDegradation>,
    #[serde(
        default,
        rename = "failureCode",
        skip_serializing_if = "Option::is_none"
    )]
    pub failure_code: Option<codeterm_plugin::agent_runtime::RuntimeFailureCode>,
    #[serde(
        default,
        rename = "storeMismatch",
        skip_serializing_if = "Option::is_none"
    )]
    pub store_mismatch: Option<RuntimeStoreMismatch>,
    #[serde(
        default,
        rename = "restoreState",
        skip_serializing_if = "Option::is_none"
    )]
    pub restore_state: Option<RuntimeRestoreState>,
    pub epoch: u64,
    #[serde(
        default,
        rename = "binaryVersion",
        skip_serializing_if = "Option::is_none"
    )]
    pub binary_version: Option<String>,
    #[serde(default, rename = "agentName", skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
    #[serde(default, rename = "iconSvg", skip_serializing_if = "Option::is_none")]
    pub icon_svg: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_failure: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unavailable_models: Vec<String>,
    #[serde(skip)]
    pub pending_load_notice: Option<String>,
    /// Declared by this process at initialize: input may join its running turn.
    #[serde(skip)]
    pub mid_turn_input: bool,
    /// What the reply to such joined input proves.
    #[serde(skip)]
    pub mid_turn_reply: codeterm_plugin::agent_runtime::RuntimeMidTurnReply,
    #[serde(skip)]
    pub(in crate::service::agent_runtime) tool_boundary:
        super::turn_requests::boundary::ToolBoundaryState,
    #[serde(
        default,
        rename = "sessionCapabilities",
        skip_serializing_if = "Option::is_none"
    )]
    pub session_capabilities: Option<codeterm_plugin::agent_runtime::RuntimeSessionCapabilities>,
    #[serde(skip)]
    pub pending_prompt_detail: Option<serde_json::Value>,
    pub thread_id: Option<String>,
    pub phase: RuntimePhase,
    pub active_turn_started_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_turn_flow_id: Option<String>,
    #[serde(skip)]
    pub(in crate::service::agent_runtime) restored_active_turn_started_at_ms: Option<u64>,
    pub last_turn_duration_ms: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct RuntimeSnapshot {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unavailable_models: Vec<String>,
    #[serde(
        default,
        rename = "failureCode",
        skip_serializing_if = "Option::is_none"
    )]
    pub failure_code: Option<codeterm_plugin::agent_runtime::RuntimeFailureCode>,
    #[serde(
        default,
        rename = "storeMismatch",
        skip_serializing_if = "Option::is_none"
    )]
    pub store_mismatch: Option<RuntimeStoreMismatch>,
    #[serde(
        default,
        rename = "restoreState",
        skip_serializing_if = "Option::is_none"
    )]
    pub restore_state: Option<RuntimeRestoreState>,
    /// The agent is loading a chat big enough to take minutes.
    #[serde(
        default,
        rename = "openingLarge",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub opening_large: bool,
    pub state: String,
    pub epoch: u64,
    #[serde(
        default,
        rename = "binaryVersion",
        skip_serializing_if = "Option::is_none"
    )]
    pub binary_version: Option<String>,
    #[serde(default, rename = "agentName", skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
    #[serde(default, rename = "iconSvg", skip_serializing_if = "Option::is_none")]
    pub icon_svg: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
    #[serde(
        default,
        rename = "accessFailure",
        skip_serializing_if = "Option::is_none"
    )]
    pub access_failure: Option<String>,
    #[serde(
        default,
        rename = "sessionCapabilities",
        skip_serializing_if = "Option::is_none"
    )]
    pub session_capabilities: Option<codeterm_plugin::agent_runtime::RuntimeSessionCapabilities>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_turn_started_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_turn_flow_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_turn_duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history: Option<HistoryBackfill>,
    #[serde(rename = "historyPages", skip_serializing_if = "Option::is_none")]
    pub history_pages: Option<u32>,
    #[serde(rename = "historyError", skip_serializing_if = "Option::is_none")]
    pub history_error: Option<String>,
}

pub fn runtime_failure_pending(
    code: Option<codeterm_plugin::agent_runtime::RuntimeFailureCode>,
) -> bool {
    code == Some(codeterm_plugin::agent_runtime::RuntimeFailureCode::Deadline)
}

impl RuntimeFailure {
    fn diagnostic_reason(&self) -> String {
        match self {
            Self::ProcessExited { code, signal, .. } => {
                return format!("process_exited exit_code={code:?} signal={signal:?}");
            }
            Self::ProtocolError { code, .. } => return format!("protocol_error code={code}"),
            Self::ReplyRefused { status } => return format!("reply_refused status={status}"),
            Self::SpawnFailed { .. } => "spawn_failed",
            Self::PipeEof => "pipe_eof",
            Self::PipeFailure { .. } => "pipe_failure",
            Self::SseEventTooLarge { .. } => "sse_event_too_large",
            Self::InvalidFrame(_) => "invalid_frame",
            Self::Deadline => "deadline",
            Self::OwnedCleanupPending(_) => "owned_cleanup_pending",
            Self::HookFailed(_) => "hook_failed",
            Self::Refused(_) => "provider_refused",
            Self::SignInRequired => "sign_in_required",
            Self::ConversationMissing => "conversation_missing",
            Self::ModelUnavailable { .. } => "model_unavailable",
            Self::SessionLoadRefused(_) => "session_load_refused",
            Self::SessionStoreUnavailable { .. } => "session_store_unavailable",
            Self::PrewriteRefused(_) => "prewrite_refused",
            Self::WrittenAwaitingEvidence => "written_awaiting_evidence",
            Self::StoppedByPerson => "stopped_by_person",
            Self::Superseded => "superseded",
        }
        .into()
    }

    fn code(&self) -> Option<codeterm_plugin::agent_runtime::RuntimeFailureCode> {
        use codeterm_plugin::agent_runtime::RuntimeFailureCode as Code;
        Some(match self {
            Self::Deadline => Code::Deadline,
            Self::SpawnFailed { .. }
            | Self::OwnedCleanupPending(_)
            | Self::ProcessExited {
                requested: false, ..
            }
            | Self::PipeEof
            | Self::PipeFailure { .. }
            | Self::SseEventTooLarge { .. }
            | Self::WrittenAwaitingEvidence => Code::ProcessUnavailable,
            Self::InvalidFrame(_) | Self::ProtocolError { .. } => Code::ProtocolError,
            Self::HookFailed(_) => Code::HookFailed,
            Self::Refused(_) | Self::ReplyRefused { .. } | Self::PrewriteRefused(_) => {
                Code::ProviderRefused
            }
            Self::SignInRequired => Code::AuthenticationRequired,
            Self::ConversationMissing => Code::ThreadNotFound,
            Self::ModelUnavailable { .. } => Code::ModelUnavailable,
            Self::SessionLoadRefused(_) => Code::SessionLoadRefused,
            Self::SessionStoreUnavailable { .. } => Code::SessionStoreUnavailable,
            Self::ProcessExited {
                requested: true, ..
            }
            | Self::StoppedByPerson => return None,
            Self::Superseded => Code::BindingMismatch,
        })
    }
}

fn store_mismatch_from(reason: &RuntimeFailure) -> Option<RuntimeStoreMismatch> {
    match reason {
        RuntimeFailure::SessionStoreUnavailable {
            variable,
            role,
            expected,
            actual,
            reason,
            mismatches,
            ..
        } => mismatches.first().cloned().or_else(|| {
            Some(RuntimeStoreMismatch {
                variable: variable.clone(),
                role: *role,
                expected: expected.clone(),
                actual: actual.clone(),
                reason: reason.clone(),
            })
        }),
        _ => None,
    }
}

fn restore_state_from(reason: &RuntimeFailure) -> Option<RuntimeRestoreState> {
    match reason {
        RuntimeFailure::SessionStoreUnavailable {
            variable,
            role,
            expected,
            actual,
            reason,
            mismatches,
            missing_model,
        } => {
            let list = if mismatches.is_empty() {
                vec![RuntimeStoreMismatch {
                    variable: variable.clone(),
                    role: *role,
                    expected: expected.clone(),
                    actual: actual.clone(),
                    reason: reason.clone(),
                }]
            } else {
                mismatches.clone()
            };
            let primary = &list[0];
            Some(RuntimeRestoreState::StoreMismatch {
                variable: primary.variable.clone(),
                expected: primary.expected.clone(),
                actual: primary.actual.clone(),
                reason: primary.reason.clone(),
                mismatches: list,
                missing_model: missing_model.clone(),
            })
        }
        RuntimeFailure::ConversationMissing | RuntimeFailure::SessionLoadRefused(_) => {
            Some(RuntimeRestoreState::Gone {
                reason: reason.to_string(),
            })
        }
        _ => None,
    }
}

impl RuntimeState {
    pub fn snapshot(&self) -> RuntimeSnapshot {
        let (state, reason) = match &self.phase {
            RuntimePhase::Unloaded { reason } => ("unloaded", reason.clone()),
            RuntimePhase::Loading => ("loading", None),
            RuntimePhase::LoginPending => ("loginPending", None),
            RuntimePhase::Ready => ("loaded", None),
            RuntimePhase::Degraded { reason } => ("degraded", Some(reason.clone())),
        };
        RuntimeSnapshot {
            unavailable_models: self.unavailable_models.clone(),
            failure_code: if matches!(
                self.phase,
                RuntimePhase::Degraded { .. } | RuntimePhase::Unloaded { .. }
            ) {
                self.failure_code
            } else {
                None
            },
            store_mismatch: if matches!(
                self.phase,
                RuntimePhase::Degraded { .. } | RuntimePhase::Unloaded { .. }
            ) {
                self.store_mismatch.clone()
            } else {
                None
            },
            restore_state: if matches!(self.phase, RuntimePhase::Ready) {
                None
            } else {
                self.restore_state.clone()
            },
            opening_large: false,
            binary_version: self.binary_version.clone(),
            agent_name: self.agent_name.clone(),
            icon_svg: self.icon_svg.clone(),
            notice: self.notice.clone(),
            access_failure: self.access_failure.clone(),
            session_capabilities: self.session_capabilities.clone(),
            history: None,
            history_pages: None,
            history_error: None,
            state: state.into(),
            epoch: self.epoch,
            reason,
            active_turn_started_at_ms: self.active_turn_started_at_ms,
            active_turn_flow_id: self.active_turn_flow_id.clone(),
            last_turn_duration_ms: self.last_turn_duration_ms,
        }
    }

    pub fn unloaded(thread_id: Option<String>) -> Self {
        Self {
            pending_degradation: None,
            failure_code: None,
            store_mismatch: None,
            restore_state: None,
            unavailable_models: Vec::new(),
            epoch: 0,
            binary_version: None,
            agent_name: None,
            icon_svg: None,
            notice: None,
            access_failure: None,
            pending_load_notice: None,
            mid_turn_input: false,
            mid_turn_reply: Default::default(),
            tool_boundary: Default::default(),
            session_capabilities: None,
            pending_prompt_detail: None,
            thread_id,
            phase: RuntimePhase::Unloaded { reason: None },
            active_turn_started_at_ms: None,
            active_turn_flow_id: None,
            restored_active_turn_started_at_ms: None,
            last_turn_duration_ms: None,
        }
    }
    pub(super) fn record_initialized(
        &mut self,
        result: codeterm_plugin::agent_runtime::RuntimeResult,
    ) -> Result<(), RuntimeFailure> {
        let codeterm_plugin::agent_runtime::RuntimeResult::Initialized {
            binary_version,
            agent_name,
            mid_turn_input,
            mid_turn_reply,
            session_capabilities,
        } = result
        else {
            return Err(RuntimeFailure::HookFailed(
                "Initialize result is invalid".into(),
            ));
        };
        self.binary_version = binary_version;
        self.agent_name = agent_name;
        self.mid_turn_input = mid_turn_input;
        self.mid_turn_reply = mid_turn_reply;
        self.session_capabilities = session_capabilities.filter(|caps| !caps.is_empty());
        Ok(())
    }

    pub fn finish_load_notice(&mut self, host_notice: Option<String>) {
        let messages = [self.pending_load_notice.take(), host_notice]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>();
        self.notice = (!messages.is_empty()).then(|| {
            let mut message = messages.join("\n");
            let mut end = message.len().min(4096);
            while !message.is_char_boundary(end) {
                end -= 1;
            }
            message.truncate(end);
            message
        });
    }

    pub fn restore_timing(&mut self, snapshot: Option<&serde_json::Value>) {
        let Some(snapshot) = snapshot else {
            return;
        };
        let safe = |field: &str| {
            snapshot[field]
                .as_u64()
                .filter(|value| *value <= 9_007_199_254_740_991)
        };
        self.epoch = safe("epoch").unwrap_or_default();
        self.active_turn_started_at_ms = safe("active_turn_started_at_ms");
        self.active_turn_flow_id = self
            .active_turn_started_at_ms
            .and_then(|_| snapshot["active_turn_flow_id"].as_str().map(str::to_owned));
        self.restored_active_turn_started_at_ms = self.active_turn_started_at_ms;
        self.last_turn_duration_ms = safe("last_turn_duration_ms");
    }
    pub fn working(&mut self, same_turn: bool, at: u64, started_at: Option<u64>) {
        if !same_turn || self.active_turn_started_at_ms.is_none() {
            self.active_turn_started_at_ms = Some(started_at.unwrap_or(at));
            self.active_turn_flow_id = None;
        }
        self.restored_active_turn_started_at_ms = None;
    }
    pub fn completed(&mut self, at: u64, completed_at: Option<u64>) -> bool {
        self.active_turn_flow_id = None;
        self.restored_active_turn_started_at_ms = None;
        if let Some(start) = self.active_turn_started_at_ms.take() {
            let ms = completed_at.unwrap_or(at).saturating_sub(start);
            if ms > 0 {
                self.last_turn_duration_ms = Some(ms);
            }
            return true;
        }
        false
    }
    pub(in crate::service::agent_runtime) fn clear_active_turn(&mut self) {
        self.active_turn_flow_id = None;
        self.active_turn_started_at_ms = None;
        self.restored_active_turn_started_at_ms = None;
    }
    pub(in crate::service::agent_runtime) fn clear_unchanged_restored_turn_start(
        &mut self,
    ) -> bool {
        let Some(restored) = self.restored_active_turn_started_at_ms else {
            return false;
        };
        if self.active_turn_started_at_ms == Some(restored) {
            self.active_turn_flow_id = None;
            self.active_turn_started_at_ms = None;
            self.restored_active_turn_started_at_ms = None;
            return true;
        }
        false
    }

    pub fn begin(&mut self) -> u64 {
        self.epoch = self.epoch.wrapping_add(1);
        self.pending_degradation = None;
        self.failure_code = None;
        self.store_mismatch = None;
        self.restore_state = None;
        self.phase = RuntimePhase::Loading;
        self.notice = None;
        self.access_failure = None;
        self.pending_load_notice = None;
        self.tool_boundary.clear();
        self.epoch
    }
    pub fn set_recovering(
        &mut self,
        epoch: u64,
        attempt: u32,
        limit: u32,
        trigger: impl Into<String>,
    ) -> bool {
        if self.epoch != epoch {
            return false;
        }
        self.tool_boundary.clear();
        self.failure_code = None;
        self.store_mismatch = None;
        self.restore_state = Some(RuntimeRestoreState::Recovering {
            attempt,
            limit,
            trigger: Some(trigger.into()),
        });
        self.phase = RuntimePhase::Loading;
        true
    }
    pub fn load(&mut self, epoch: u64, thread: &str) -> bool {
        if self.epoch != epoch
            || self
                .thread_id
                .as_deref()
                .is_some_and(|bound| bound != thread)
        {
            return false;
        }
        self.thread_id = Some(thread.into());
        self.failure_code = None;
        self.store_mismatch = None;
        self.restore_state = None;
        if self.access_failure.as_deref() == Some("neighbor_restore_grant_required") {
            self.access_failure = None;
        }
        self.phase = RuntimePhase::Ready;
        true
    }
    pub fn unload(&mut self, epoch: u64, reason: &RuntimeFailure) -> bool {
        if self.epoch != epoch || matches!(self.phase, RuntimePhase::Unloaded { .. }) {
            return false;
        }
        if reason.is_requested_stop() {
            self.failure_code = None;
            self.store_mismatch = None;
            self.restore_state = None;
            self.phase = RuntimePhase::Unloaded { reason: None };
            return true;
        }
        self.failure_code = reason.code();
        self.store_mismatch = store_mismatch_from(reason);
        self.restore_state = restore_state_from(reason);
        self.phase = RuntimePhase::Unloaded {
            reason: Some(reason.to_string()),
        };
        true
    }
    pub fn degrade(&mut self, epoch: u64, reason: &RuntimeFailure) -> bool {
        self.degrade_with_budget(epoch, reason, None)
    }

    fn degrade_with_budget(
        &mut self,
        epoch: u64,
        reason: &RuntimeFailure,
        exhausted: Option<(u32, u32)>,
    ) -> bool {
        if self.epoch != epoch {
            return false;
        }
        self.tool_boundary.clear();
        let previous_budget = match &self.restore_state {
            Some(RuntimeRestoreState::BudgetExhausted {
                attempts, limit, ..
            }) => Some((*attempts, *limit)),
            _ => None,
        };
        let previous_attempt = match &self.restore_state {
            Some(RuntimeRestoreState::Recovering { attempt, .. }) => *attempt,
            _ => 0,
        };
        if matches!(reason, RuntimeFailure::Refused(message) if message.starts_with("neighbor_restore_grant_required:"))
        {
            self.access_failure = Some("neighbor_restore_grant_required".into());
        } else if self.access_failure.as_deref() == Some("neighbor_restore_grant_required") {
            self.access_failure = None;
        }
        self.failure_code = match reason.code() {
            Some(codeterm_plugin::agent_runtime::RuntimeFailureCode::ProviderRefused)
                if self.thread_id.as_deref().is_none_or(str::is_empty) =>
            {
                Some(codeterm_plugin::agent_runtime::RuntimeFailureCode::RuntimeStartUnbound)
            }
            code => code,
        };
        self.store_mismatch = store_mismatch_from(reason);
        self.restore_state = restore_state_from(reason);
        let phase = match reason {
            RuntimeFailure::SignInRequired => RuntimePhase::LoginPending,
            _ => {
                self.clear_active_turn();
                RuntimePhase::Degraded {
                    reason: reason.to_string(),
                }
            }
        };
        if self.restore_state.is_none() {
            if let Some((attempts, limit)) = exhausted {
                self.restore_state = Some(RuntimeRestoreState::BudgetExhausted {
                    attempts,
                    limit,
                    reason: reason.to_string(),
                });
            }
        }
        if !matches!(phase, RuntimePhase::Degraded { .. }) || reason.is_requested_stop() {
            self.pending_degradation = None;
        } else if self.phase != phase || (exhausted.is_some() && previous_budget != exhausted) {
            self.pending_degradation = Some(RuntimeDegradation {
                attempts: exhausted.map_or(previous_attempt, |(attempts, _)| attempts),
                exhausted: exhausted.is_some(),
                reason: reason.diagnostic_reason(),
            });
        }
        self.phase = phase;
        true
    }
    pub fn degrade_budget_exhausted(
        &mut self,
        epoch: u64,
        attempts: u32,
        limit: u32,
        reason: &RuntimeFailure,
    ) -> bool {
        self.degrade_with_budget(epoch, reason, Some((attempts, limit)))
    }

    pub(super) fn take_degradation(&mut self, epoch: u64) -> Option<RuntimeDegradation> {
        if self.epoch == epoch && matches!(self.phase, RuntimePhase::Degraded { .. }) {
            self.pending_degradation.take()
        } else {
            None
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct RuntimeDegradation {
    pub reason: String,
    pub attempts: u32,
    pub exhausted: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HistoryBackfill {
    Loading,
    #[default]
    Complete,
    Failed,
}

pub fn validate_operation_thread(
    context: &codeterm_plugin::agent_runtime::RuntimeContext,
    operation: &codeterm_plugin::agent_runtime::RuntimeOperation,
) -> Result<(), RuntimeFailure> {
    use codeterm_plugin::agent_runtime::RuntimeOperation;
    let target = match operation {
        RuntimeOperation::BackgroundProcesses { thread_id, .. } => {
            if !codeterm_plugin::agent_runtime::owns_runtime_thread(context, thread_id) {
                return Err(RuntimeFailure::Superseded);
            }
            None
        }
        RuntimeOperation::ResumeThread { thread_id, .. }
        | RuntimeOperation::AnswerQuestion { thread_id, .. }
        | RuntimeOperation::ReadHistory { thread_id, .. }
        | RuntimeOperation::SubmitTurn { thread_id, .. }
        | RuntimeOperation::Interrupt { thread_id, .. } => Some(thread_id.as_str()),
        RuntimeOperation::Control { thread_id, .. } => thread_id.as_deref(),
        RuntimeOperation::ForkThread { .. } => {
            if context.thread_id.is_some()
                || context.active_turn_id.is_some()
                || !context.active_turns.is_empty()
            {
                return Err(RuntimeFailure::Superseded);
            }
            None
        }
        RuntimeOperation::Initialize
        | RuntimeOperation::OpenThread { .. }
        | RuntimeOperation::Answer { .. } => None,
    };
    if target.is_some()
        && target != context.thread_id.as_deref()
        && !(matches!(operation, RuntimeOperation::ReadHistory { .. })
            && target.is_some_and(|thread| {
                codeterm_plugin::agent_runtime::runtime_descendant(context, thread)
            }))
    {
        return Err(RuntimeFailure::Superseded);
    }
    let active = match operation {
        RuntimeOperation::SubmitTurn { active_turn_id, .. }
        | RuntimeOperation::Interrupt { active_turn_id, .. } => active_turn_id.as_deref(),
        _ => None,
    };
    if active.is_some() && active != context.active_turn_id.as_deref() {
        return Err(RuntimeFailure::Superseded);
    }
    Ok(())
}

pub fn permits(
    capability: &codeterm_plugin::agent_runtime::AgentRuntimeCapability,
    operation: &codeterm_plugin::agent_runtime::RuntimeOperation,
    method: &str,
) -> bool {
    capability
        .request_methods
        .get(operation.kind())
        .is_some_and(|methods| methods.iter().any(|allowed| allowed == method))
}

pub fn settings_from_config(
    config: &serde_json::Value,
) -> codeterm_plugin::agent_runtime::RuntimeSettings {
    codeterm_plugin::agent_runtime::RuntimeSettings {
        service_tier: serde_json::from_value(config["serviceTier"].clone()).ok(),
        service_tier_availability: None,
        model_info: None,
        commands: None,
        config_options: None,
        modes: None,
        models: None,
        model: config["model"].as_str().map(str::to_string),
        effort: config["effort"].as_str().map(str::to_string),
        chosen_model: None,
        chosen_effort: None,
        mode: config["mode"].as_str().map(str::to_string),
        plan_return_mode: config["planReturnMode"].as_str().map(str::to_string),
        additional_directories: config["additionalDirectories"]
            .as_array()
            .map(|paths| {
                paths
                    .iter()
                    .map(|path| path.as_str().unwrap_or_default().to_string())
                    .collect()
            })
            .unwrap_or_default(),
        network_access: config["networkAccess"].as_bool(),
    }
}

pub fn public_provider_settings(config: &serde_json::Value) -> serde_json::Value {
    match config {
        serde_json::Value::Object(object) => serde_json::Value::Object(
            object
                .iter()
                .filter_map(|(key, value)| {
                    let normalized = key.to_ascii_lowercase().replace(['_', '-'], "");
                    if ["token", "password", "secret", "credential", "apikey"]
                        .iter()
                        .any(|part| normalized.contains(part))
                    {
                        None
                    } else {
                        Some((key.clone(), public_provider_settings(value)))
                    }
                })
                .collect(),
        ),
        serde_json::Value::Array(values) => {
            serde_json::Value::Array(values.iter().map(public_provider_settings).collect())
        }
        value => value.clone(),
    }
}

pub fn validate_state_size(state: &serde_json::Value) -> Result<(), RuntimeFailure> {
    validated_state_bytes(state).map(|_| ())
}

pub(super) fn validated_state_bytes(state: &serde_json::Value) -> Result<usize, RuntimeFailure> {
    codeterm_plugin::agent_runtime::measured_runtime_size(
        state,
        codeterm_plugin::agent_runtime::MAX_RUNTIME_STATE_BYTES,
    )
    .map_err(|_| RuntimeFailure::Refused("Runtime hook state size limit".into()))
}
pub fn validate_prompt_answer(
    prompt: &codeterm_types::pty::PendingPrompt,
    answer: &codeterm_plugin::agent_runtime::PromptAnswer,
) -> Result<(), RuntimeFailure> {
    use codeterm_plugin::agent_runtime::PromptAnswer;
    if let PromptAnswer::Choice { values } = answer {
        let unique = values.iter().collect::<std::collections::HashSet<_>>();
        if values.is_empty()
            || unique.len() != values.len()
            || (!prompt.multi_select.unwrap_or(false) && values.len() > 1)
            || values
                .iter()
                .any(|value| !prompt.options.iter().any(|option| &option.value == value))
        {
            return Err(RuntimeFailure::Refused(
                "Answer is outside the own prompt options".into(),
            ));
        }
    }
    Ok(())
}

pub fn validated_evidence(
    claims: &[codeterm_plugin::agent_runtime::ClaimedSend],
    events: &[codeterm_plugin::agent_runtime::AgentRuntimeEvent],
) -> std::collections::HashSet<(String, Option<String>)> {
    use codeterm_plugin::agent_runtime::AgentRuntimeEvent;
    events.iter().filter_map(|event| {
        let AgentRuntimeEvent::SendEvidence { thread_id, send_id, turn_id, item_id } = event else { return None };
        if turn_id.is_empty() || item_id.as_ref().is_some_and(|id| id.is_empty()) { return None; }
        let claim = claims.iter().find(|claim| claim.send_id == *send_id && claim.thread_id == *thread_id)?;
        let exact = item_id.is_none() || events.iter().any(|item| matches!(item,
            AgentRuntimeEvent::ChatItem { thread_id: own, item }
                if own == thread_id && item_id.as_ref().is_none_or(|id| item.id == *id) && item.kind == "user" && item.content == claim.input.text
                    && attachment_inputs_match(item.attachments.as_deref().unwrap_or_default(), &claim.input.attachments)));
        exact.then(|| (send_id.clone(), item_id.clone()))
    }).collect()
}

fn attachment_inputs_match(
    observed: &[codeterm_types::agent::chat_types::ChatAttachment],
    expected: &[codeterm_types::agent::chat_types::ChatAttachment],
) -> bool {
    observed.len() == expected.len()
        && observed.iter().zip(expected).all(|(observed, expected)| {
            // Path-only wire attachments (e.g. localImage) carry no MIME field on the wire,
            // so the exact file path and absent inline/URL payloads are the wire identity.
            let path_only =
                expected.path.is_some() && expected.data.is_none() && expected.url.is_none();
            let mime_matches = if path_only {
                !observed.mime_type.is_empty()
            } else {
                observed.mime_type == expected.mime_type
            };
            mime_matches
                && observed.path == expected.path
                && observed.data == expected.data
                && observed.url == expected.url
        })
}

pub fn accepts_turn_transition(
    current: Option<&str>,
    incoming: Option<&str>,
    state: &codeterm_plugin::agent_runtime::RuntimeTurnState,
) -> bool {
    !matches!(
        state,
        codeterm_plugin::agent_runtime::RuntimeTurnState::Idle
    ) || current.is_none()
        || incoming.is_none()
        || current == incoming
}

pub fn accepts_response_event(
    before: &codeterm_plugin::agent_runtime::RuntimeContext,
    current: &codeterm_plugin::agent_runtime::RuntimeContext,
    event: &codeterm_plugin::agent_runtime::AgentRuntimeEvent,
) -> bool {
    !matches!(
        event,
        codeterm_plugin::agent_runtime::AgentRuntimeEvent::TurnState { turn_id: None, .. }
    ) || current.active_turn_id == before.active_turn_id
}

/// Turn state follows prompt evidence, so a settings reply can end a turn but never start one.
pub fn reply_may_report_turn(
    operation: &codeterm_plugin::agent_runtime::RuntimeOperation,
    event: &codeterm_plugin::agent_runtime::AgentRuntimeEvent,
) -> bool {
    use codeterm_plugin::agent_runtime::{AgentRuntimeEvent, RuntimeOperation, RuntimeTurnState};
    !matches!(operation, RuntimeOperation::Control { action, .. }
        if !matches!(action.as_str(), "restoreContext" | "compact" | "review"))
        || !matches!(
            event,
            AgentRuntimeEvent::TurnState {
                state: RuntimeTurnState::Working | RuntimeTurnState::NeedsInput,
                ..
            }
        )
}

#[cfg(test)]
mod tests;

pub(crate) mod responsiveness;

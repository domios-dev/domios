pub mod filter;
pub mod local_fallback;
pub mod runtime_sample;
pub mod store;

use crate::agent::chat_types::ChatMsg;
use crate::multiplexer::types::{Tab, TabBacking};
use crate::service::agent_runtime::engine::Session;
use crate::service::ServiceContext;
use codeterm_types::agent::AgentRole;
use codeterm_types::pty::TimelineState;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

pub const PROMPT_SUGGESTION_CHANGED_EVENT: &str = "prompt-suggestion-changed";

const SUPPRESSED_ROLE_PROFILES: &[&str] = &["worker", "qa", "release_manager"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PromptSuggestionPayload {
    pub tab_id: String,
    pub turn_key: Option<String>,
    pub text: Option<String>,
}

impl PromptSuggestionPayload {
    pub fn empty(tab_id: impl Into<String>) -> Self {
        Self {
            tab_id: tab_id.into(),
            turn_key: None,
            text: None,
        }
    }

    pub fn active(tab_id: impl Into<String>, turn_key: String, text: String) -> Self {
        Self {
            tab_id: tab_id.into(),
            turn_key: Some(turn_key),
            text: Some(text),
        }
    }
}

fn has_pending_questions(tab: &Tab) -> bool {
    tab.agent_runtime_questions.as_ref().is_some_and(|value| {
        if value.is_null() {
            return false;
        }
        if let Some(items) = value.as_array() {
            return !items.is_empty();
        }
        if let Some(obj) = value.as_object() {
            return !obj.is_empty();
        }
        true
    })
}

pub(crate) fn is_tab_record_eligible(tab: &Tab) -> bool {
    if tab.hidden || matches!(tab.backing, TabBacking::Surface(_)) {
        return false;
    }
    if tab.agent_type.is_none() && !tab.is_chat_backend() {
        return false;
    }
    if tab.task_binding.is_some() || tab.parent_tab_id.is_some() {
        return false;
    }
    if tab.role == Some(AgentRole::Worker) {
        return false;
    }
    if tab.role_profile.as_deref().is_some_and(|profile| {
        SUPPRESSED_ROLE_PROFILES
            .iter()
            .any(|suppressed| profile.eq_ignore_ascii_case(suppressed))
    }) {
        return false;
    }
    if tab.pending_prompt.is_some() || has_pending_questions(tab) {
        return false;
    }
    if tab
        .agent_state
        .as_ref()
        .is_some_and(|live| live.state == TimelineState::Question)
    {
        return false;
    }
    true
}

pub(crate) fn is_tab_eligible(svc: &ServiceContext, tab_id: &str) -> bool {
    if !svc.configuration().prompt_suggestions_enabled {
        return false;
    }
    let eligible = {
        let mux = svc.mux.read();
        mux.get_tab(tab_id).is_some_and(is_tab_record_eligible)
    };
    if !eligible {
        return false;
    }
    if let Some(session) = crate::service::agent_runtime::engine::for_tab(tab_id) {
        if !session.prompts.lock().is_empty() {
            return false;
        }
    }
    true
}

pub(crate) fn provider_supports_native_prompt_suggestions(session: &Session) -> bool {
    session
        .adapter
        .lock()
        .as_ref()
        .and_then(|provider| provider.agent_runtime())
        .and_then(|cap| cap.sdk_runtime)
        .is_some_and(|sdk| sdk.native_prompt_suggestions)
}

fn tab_provider_supports_native_prompt_suggestions(svc: &ServiceContext, tab_id: &str) -> bool {
    let provider_id = {
        let mux = svc.mux.read();
        mux.get_tab(tab_id).and_then(|tab| tab.agent_type.clone())
    };
    let Some(provider_id) = provider_id else {
        return false;
    };
    svc.agent_registry
        .with_provider(&provider_id, |provider| {
            provider
                .agent_runtime()
                .and_then(|cap| cap.sdk_runtime)
                .is_some_and(|sdk| sdk.native_prompt_suggestions)
        })
        .unwrap_or(false)
}

pub(crate) fn is_native_sdk_turn_eligible(svc: &ServiceContext, tab_id: &str) -> bool {
    let cfg = svc.configuration();
    if !cfg.prompt_suggestions_enabled || !cfg.agent.native_prompt_suggestions {
        return false;
    }
    is_tab_eligible(svc, tab_id)
}

fn is_error_message(msg: &ChatMsg) -> bool {
    if msg.kind == "error" || msg.tool_error == Some(true) {
        return true;
    }
    if msg.kind == "system" && matches!(msg.system_subtype.as_deref(), Some("error" | "api_error"))
    {
        return true;
    }
    let lower = msg.content.trim().to_lowercase();
    lower.starts_with("api error:")
        || lower.starts_with("prompt is too long")
        || lower.starts_with("request timed out")
        || lower.starts_with("invalid api key")
}

pub(crate) struct RecentExchange {
    pub(crate) turn_key: String,
    pub(crate) context: String,
}

pub(crate) fn extract_recent_exchange(messages: &[ChatMsg]) -> Option<RecentExchange> {
    let last_substantive = messages.iter().rev().find(|msg| {
        matches!(msg.kind.as_str(), "user" | "assistant" | "error")
            || (msg.kind == "system"
                && matches!(msg.system_subtype.as_deref(), Some("error" | "api_error")))
    })?;
    if last_substantive.kind != "assistant"
        || last_substantive.content.trim().is_empty()
        || is_error_message(last_substantive)
    {
        return None;
    }
    let dialogue: Vec<&ChatMsg> = messages
        .iter()
        .filter(|msg| {
            matches!(msg.kind.as_str(), "user" | "assistant") && !msg.content.trim().is_empty()
        })
        .collect();
    let has_user_before_last = dialogue
        .iter()
        .take(dialogue.len().saturating_sub(1))
        .any(|msg| msg.kind == "user");
    if !has_user_before_last {
        return None;
    }
    let turn_key = if !last_substantive.id.is_empty() {
        last_substantive.id.clone()
    } else if let Some(ts) = last_substantive.timestamp.as_ref() {
        format!("ts:{ts}:{}", last_substantive.seq)
    } else {
        format!("seq:{}", last_substantive.seq)
    };
    let context = local_fallback::format_recent_messages(&dialogue);
    if context.is_empty() {
        return None;
    }
    Some(RecentExchange { turn_key, context })
}

fn read_tab_messages(svc: &ServiceContext, tab_id: &str) -> Vec<ChatMsg> {
    if let Some(session) = crate::service::agent_runtime::engine::for_tab(tab_id) {
        let rows = session.cache.lock().snapshot();
        if !rows.is_empty() {
            return rows;
        }
    }
    crate::service::tab_chat::tab_chat_snapshot(svc, tab_id, 0)
        .map(|(messages, _)| messages)
        .unwrap_or_default()
}

fn emit_changed(svc: &ServiceContext, payload: &PromptSuggestionPayload) {
    svc.notify_event(
        PROMPT_SUGGESTION_CHANGED_EVENT,
        serde_json::to_value(payload).unwrap_or_default(),
    );
}

fn commit_and_emit(
    svc: &ServiceContext,
    tab_id: &str,
    generation: u64,
    turn_key: String,
    text: String,
) {
    if !is_tab_eligible(svc, tab_id) {
        return;
    }
    if svc.prompt_suggestion_store().commit_if_current(
        tab_id,
        generation,
        turn_key.clone(),
        text.clone(),
    ) {
        emit_changed(
            svc,
            &PromptSuggestionPayload::active(tab_id, turn_key, text),
        );
    }
}

pub(crate) fn on_runtime_turn_working(
    svc: &ServiceContext,
    tab_id: &str,
    binding_nonce: &str,
    epoch: u64,
    turn_id: Option<&str>,
) {
    if svc
        .prompt_suggestion_store()
        .observe_native_working(tab_id, binding_nonce, epoch, turn_id)
    {
        emit_changed(svc, &PromptSuggestionPayload::empty(tab_id));
    }
}

#[cfg(debug_assertions)]
pub(crate) fn record_native_submit_diag(
    svc: &ServiceContext,
    tab_id: &str,
    direct_local_owner: bool,
    global_enabled: bool,
    native_enabled: bool,
    effective_request: bool,
) {
    svc.prompt_suggestion_store().record_diag_submit(
        tab_id,
        direct_local_owner,
        global_enabled,
        native_enabled,
        effective_request,
    );
    log::debug!(
        "[prompt-suggestion-diag] stage=submit_gate owner={direct_local_owner} global={global_enabled} native={native_enabled} req={effective_request}"
    );
}

#[cfg(debug_assertions)]
fn bounded_u16(params: &serde_json::Value, key: &str) -> u16 {
    params
        .get(key)
        .and_then(serde_json::Value::as_u64)
        .map(|n| n.min(u16::MAX as u64) as u16)
        .unwrap_or(0)
}

#[cfg(debug_assertions)]
fn parse_reuse_reject(raw: Option<&str>) -> &'static str {
    match raw {
        Some("none") => "none",
        Some("disabled") => "disabled",
        Some("deferred_fork") => "deferred_fork",
        Some("no_query") => "no_query",
        Some("dead") => "dead",
        Some("closed") => "closed",
        Some("busy") => "busy",
        Some("channel_closed") => "channel_closed",
        Some("aborted") => "aborted",
        Some("session_ref") => "session_ref",
        Some("session_id") => "session_id",
        Some("cwd") => "cwd",
        Some("model") => "model",
        Some("effort") => "effort",
        Some("mode") => "mode",
        Some("system_prompt") => "system_prompt",
        Some("tools") => "tools",
        Some("prompt_suggestions") => "prompt_suggestions",
        Some("executable") => "executable",
        Some("auth") => "auth",
        Some("scope") => "scope",
        Some("env") => "env",
        _ => "unknown",
    }
}

#[cfg(debug_assertions)]
fn parse_init_ack(raw: Option<&str>) -> &'static str {
    match raw {
        Some("ok") => "ok",
        Some("pending") => "pending",
        Some("error") => "error",
        Some("unsupported") => "unsupported",
        _ => "none",
    }
}

#[cfg(debug_assertions)]
fn parse_idle_kind(raw: Option<&str>) -> &'static str {
    match raw {
        Some("none") => "none",
        Some("sys_state") => "sys_state",
        Some("sys_other") => "sys_other",
        Some("rate_limit") => "rate_limit",
        Some("user") => "user",
        Some("assistant") => "assistant",
        Some("stream_event") => "stream_event",
        Some("result") => "result",
        Some("other") => "other",
        _ => "none",
    }
}

#[cfg(debug_assertions)]
pub(crate) fn record_native_sdk_diagnostic(
    svc: &ServiceContext,
    tab_id: &str,
    params: &serde_json::Value,
) {
    match params.get("stage").and_then(serde_json::Value::as_str) {
        Some("sdk_query") => {
            let option_passed = params
                .get("optionPassed")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false);
            let resumed_history = params
                .get("resumedHistory")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false);
            let query_reused = params
                .get("queryReused")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false);
            let reuse_reject = parse_reuse_reject(
                params
                    .get("reuseReject")
                    .and_then(serde_json::Value::as_str),
            );
            let init_ack =
                parse_init_ack(params.get("initAck").and_then(serde_json::Value::as_str));
            let query_sends = bounded_u16(params, "querySends");
            svc.prompt_suggestion_store().record_diag_sdk_query(
                tab_id,
                store::SdkQueryDiag {
                    option_passed,
                    resumed_history,
                    query_reused,
                    reuse_reject,
                    init_ack,
                    query_sends,
                },
            );
            log::debug!(
                "[prompt-suggestion-diag] stage=sdk_query sdk_opt={option_passed} resumed={resumed_history} reused={query_reused} reuse_reject={reuse_reject} init_ack={init_ack} q_sends={query_sends}"
            );
        }
        Some("sdk_tail") => {
            let outcome = match params.get("outcome").and_then(serde_json::Value::as_str) {
                Some("received") => "received",
                Some("rejected_foreign") => "rejected_foreign",
                Some("rejected_empty") => "rejected_empty",
                Some("rejected_late") => "rejected_late",
                Some("eof_without_frame") => "eof_without_frame",
                Some("timeout") => "timeout",
                Some("cancelled") => "cancelled",
                Some("error") => "error",
                Some("not_started_eof") => "not_started_eof",
                Some("not_started_status") => "not_started_status",
                _ => "unknown",
            };
            let mismatch_count = bounded_u16(params, "mismatchCount");
            let pre_result_suggestions = bounded_u16(params, "preResultSuggestions");
            let idle_sys_state = bounded_u16(params, "idleSysState");
            let idle_other = bounded_u16(params, "idleOther");
            let last_idle_kind = parse_idle_kind(
                params
                    .get("lastIdleKind")
                    .and_then(serde_json::Value::as_str),
            );
            let init_ack =
                parse_init_ack(params.get("initAck").and_then(serde_json::Value::as_str));
            let sdk_stage = match params.get("stageAtEnd").and_then(serde_json::Value::as_str) {
                Some("post_result_tail") => "post_result_tail",
                Some("idle_late") => "idle_late",
                Some("drain_ended") => "drain_ended",
                _ => "none",
            };
            svc.prompt_suggestion_store().record_diag_sdk_outcome(
                tab_id,
                store::SdkTailDiag {
                    outcome,
                    mismatch_count,
                    sdk_stage,
                    pre_result_suggestions,
                    idle_sys_state,
                    idle_other,
                    last_idle_kind,
                    init_ack,
                },
            );
            log::debug!(
                "[prompt-suggestion-diag] stage=sdk_tail outcome={outcome} mismatch={mismatch_count} pre_sugg={pre_result_suggestions} idle_state={idle_sys_state} idle_other={idle_other} idle_kind={last_idle_kind} init_ack={init_ack} sdk_stage={sdk_stage}"
            );
        }
        _ => {}
    }
}

#[cfg(debug_assertions)]
fn record_native_host_diag(svc: &ServiceContext, tab_id: &str, outcome: &'static str) {
    svc.prompt_suggestion_store()
        .record_diag_host_outcome(tab_id, outcome);
    log::debug!("[prompt-suggestion-diag] stage=host_delivery outcome={outcome}");
}

pub(crate) fn prepare_native_turn_completed(
    svc: &ServiceContext,
    tab_id: &str,
    session: &Arc<Session>,
    binding_nonce: &str,
    epoch: u64,
    thread_id: &str,
    turn_id: &str,
) {
    if !provider_supports_native_prompt_suggestions(session) {
        return;
    }
    if !is_native_sdk_turn_eligible(svc, tab_id) {
        #[cfg(debug_assertions)]
        record_native_host_diag(svc, tab_id, "dropped_ineligible");
        svc.clear_prompt_suggestion(tab_id);
        return;
    }
    let has_error_tail = {
        let messages = session.cache.lock().snapshot();
        messages
            .iter()
            .rev()
            .find(|msg| {
                matches!(msg.kind.as_str(), "user" | "assistant" | "error")
                    || (msg.kind == "system"
                        && matches!(msg.system_subtype.as_deref(), Some("error" | "api_error")))
            })
            .is_some_and(is_error_message)
    };
    if has_error_tail {
        #[cfg(debug_assertions)]
        record_native_host_diag(svc, tab_id, "cleared_error_tail");
        svc.clear_prompt_suggestion(tab_id);
        return;
    }
    let turn_key = format!("{thread_id}:{turn_id}");
    if svc.prompt_suggestion_store().begin_native_turn(
        tab_id,
        binding_nonce,
        epoch,
        turn_id,
        turn_key,
    ) {
        emit_changed(svc, &PromptSuggestionPayload::empty(tab_id));
    }
}

pub(crate) fn on_native_runtime_suggestion(
    svc: &ServiceContext,
    tab_id: &str,
    session: &Arc<Session>,
    binding_nonce: &str,
    epoch: u64,
    thread_id: &str,
    turn_id: &str,
    raw_suggestion: &str,
    live: bool,
) {
    if !provider_supports_native_prompt_suggestions(session) {
        return;
    }
    if !live {
        #[cfg(debug_assertions)]
        record_native_host_diag(svc, tab_id, "dropped_non_live");
        return;
    }
    if !is_native_sdk_turn_eligible(svc, tab_id) {
        #[cfg(debug_assertions)]
        record_native_host_diag(svc, tab_id, "dropped_ineligible");
        return;
    }
    if session.context.lock().active_turn_id.is_some() {
        #[cfg(debug_assertions)]
        record_native_host_diag(svc, tab_id, "dropped_active_turn");
        return;
    }
    if !session.has_completed_turn(thread_id, turn_id) {
        #[cfg(debug_assertions)]
        record_native_host_diag(svc, tab_id, "dropped_uncompleted");
        return;
    }
    let Some(filtered) = filter::accept_suggestion(raw_suggestion) else {
        #[cfg(debug_assertions)]
        record_native_host_diag(svc, tab_id, "rejected_filter");
        return;
    };
    let turn_key = format!("{thread_id}:{turn_id}");
    if svc.prompt_suggestion_store().commit_native_turn(
        tab_id,
        binding_nonce,
        epoch,
        &turn_key,
        filtered.clone(),
    ) {
        #[cfg(debug_assertions)]
        record_native_host_diag(svc, tab_id, "delivered");
        emit_changed(
            svc,
            &PromptSuggestionPayload::active(tab_id, turn_key, filtered),
        );
    } else {
        #[cfg(debug_assertions)]
        record_native_host_diag(svc, tab_id, "dropped_stale_or_duplicate");
    }
}

pub(crate) fn on_runtime_turn_completed(
    svc: &ServiceContext,
    tab_id: &str,
    session: &Arc<Session>,
    thread_id: &str,
    turn_id: &str,
) {
    if provider_supports_native_prompt_suggestions(session) {
        return;
    }
    if !is_tab_eligible(svc, tab_id) {
        return;
    }
    let generation = svc.prompt_suggestion_store().begin_generation(tab_id);
    let svc = svc.clone();
    let tab_id = tab_id.to_string();
    let session = Arc::clone(session);
    let thread_id = thread_id.to_string();
    let turn_id = turn_id.to_string();
    crate::async_runtime::spawn(async move {
        let messages = {
            let owner = svc.clone();
            let tab = tab_id.clone();
            tokio::task::spawn_blocking(move || read_tab_messages(&owner, &tab))
                .await
                .unwrap_or_default()
        };
        if !svc
            .prompt_suggestion_store()
            .is_current(&tab_id, generation)
        {
            return;
        }
        let Some(exchange) = extract_recent_exchange(&messages) else {
            return;
        };
        let turn_key = format!("{thread_id}:{turn_id}");
        if let Some(suggestion) = runtime_sample::sample_turn(&session, &thread_id, &turn_id).await
        {
            commit_and_emit(&svc, &tab_id, generation, turn_key, suggestion);
            return;
        }
        if !svc
            .prompt_suggestion_store()
            .is_current(&tab_id, generation)
        {
            return;
        }
        let Some(endpoint) = local_fallback::warm_local_endpoint(&svc) else {
            return;
        };
        if let Some(suggestion) =
            local_fallback::request_suggestion(&endpoint, &exchange.context).await
        {
            commit_and_emit(&svc, &tab_id, generation, turn_key, suggestion);
        }
    });
}

pub(crate) fn on_pty_turn_completed(svc: &ServiceContext, tab_id: &str) {
    if !is_tab_eligible(svc, tab_id) {
        return;
    }
    let generation = svc.prompt_suggestion_store().begin_generation(tab_id);
    let svc = svc.clone();
    let tab_id = tab_id.to_string();
    crate::async_runtime::spawn(async move {
        let Some(endpoint) = local_fallback::warm_local_endpoint(&svc) else {
            return;
        };
        let messages = {
            let owner = svc.clone();
            let tab = tab_id.clone();
            tokio::task::spawn_blocking(move || read_tab_messages(&owner, &tab))
                .await
                .unwrap_or_default()
        };
        if !svc
            .prompt_suggestion_store()
            .is_current(&tab_id, generation)
        {
            return;
        }
        let Some(exchange) = extract_recent_exchange(&messages) else {
            return;
        };
        if let Some(suggestion) =
            local_fallback::request_suggestion(&endpoint, &exchange.context).await
        {
            commit_and_emit(&svc, &tab_id, generation, exchange.turn_key, suggestion);
        }
    });
}

impl ServiceContext {
    pub fn prompt_suggestion_store(&self) -> &store::PromptSuggestionStore {
        self.ext_or_init(store::PromptSuggestionStore::default)
    }

    pub fn get_prompt_suggestion(&self, tab_id: &str) -> PromptSuggestionPayload {
        match self.prompt_suggestion_store().get(tab_id) {
            Some(stored) => PromptSuggestionPayload::active(tab_id, stored.turn_key, stored.text),
            None => PromptSuggestionPayload::empty(tab_id),
        }
    }

    pub fn dismiss_prompt_suggestion(&self, tab_id: &str) {
        let _ = self.prompt_suggestion_store().clear(tab_id);
        emit_changed(self, &PromptSuggestionPayload::empty(tab_id));
    }

    pub fn dismiss_prompt_suggestion_for_turn(&self, tab_id: &str, turn_key: Option<&str>) {
        match turn_key {
            Some(expected) => {
                if self
                    .prompt_suggestion_store()
                    .clear_if_turn(tab_id, expected)
                {
                    emit_changed(self, &PromptSuggestionPayload::empty(tab_id));
                }
            }
            None => self.dismiss_prompt_suggestion(tab_id),
        }
    }

    pub fn arm_native_prompt_suggestion_turn(&self, tab_id: &str, claim: store::NativeTurnClaim) {
        if self
            .prompt_suggestion_store()
            .arm_native_turn(tab_id, claim)
        {
            emit_changed(self, &PromptSuggestionPayload::empty(tab_id));
        }
    }

    pub fn disarm_native_prompt_suggestion_claim(
        &self,
        tab_id: &str,
        claim: &store::NativeTurnClaim,
    ) {
        self.prompt_suggestion_store()
            .disarm_native_claim(tab_id, claim);
    }

    pub fn clear_displayed_prompt_suggestion(&self, tab_id: &str) {
        if self.prompt_suggestion_store().clear_displayed(tab_id) {
            emit_changed(self, &PromptSuggestionPayload::empty(tab_id));
        }
    }

    #[cfg(debug_assertions)]
    pub fn native_prompt_suggestion_diag_header(&self, tab_id: &str) -> Option<String> {
        self.prompt_suggestion_store()
            .get_diag(tab_id)
            .map(|diag| diag.format_header_value())
    }

    pub fn clear_prompt_suggestion(&self, tab_id: &str) {
        if self.prompt_suggestion_store().clear(tab_id) {
            emit_changed(self, &PromptSuggestionPayload::empty(tab_id));
        }
    }

    pub fn clear_all_prompt_suggestions(&self) {
        for tab_id in self.prompt_suggestion_store().clear_all() {
            emit_changed(self, &PromptSuggestionPayload::empty(tab_id));
        }
    }

    pub fn clear_native_prompt_suggestions(&self) {
        let tabs = self.prompt_suggestion_store().tab_ids();
        for tab_id in tabs {
            if tab_provider_supports_native_prompt_suggestions(self, &tab_id) {
                self.clear_prompt_suggestion(&tab_id);
            }
        }
    }

    pub fn remove_prompt_suggestion(&self, tab_id: &str) {
        if self.prompt_suggestion_store().remove(tab_id) {
            emit_changed(self, &PromptSuggestionPayload::empty(tab_id));
        }
    }
}

#[cfg(test)]
mod tests;

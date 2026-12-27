use super::engine;
use crate::multiplexer::types::TabBacking;
use crate::service::{messenger::WorkOrigin, ServiceContext};
use codeterm_plugin::agent_runtime::{RuntimeOperation, RuntimeResult, RuntimeTurnDetail};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub action: Action,
    pub thread_id: String,
    pub binding_nonce: String,
    pub epoch: Option<u64>,
    pub operation_id: String,
    #[serde(default)]
    pub typed: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Compact,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompactRefusal {
    pub code: Option<&'static str>,
    pub message: String,
}

impl CompactRefusal {
    fn coded(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code: Some(code),
            message: message.into(),
        }
    }

    fn plain(message: impl Into<String>) -> Self {
        Self {
            code: None,
            message: message.into(),
        }
    }

    pub fn to_http_json(&self) -> String {
        match self.code {
            Some(code) => json!({
                "ok": false,
                "error": {
                    "code": code,
                    "message": self.message,
                }
            })
            .to_string(),
            None => self.message.clone(),
        }
    }
}

impl std::fmt::Display for CompactRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl From<String> for CompactRefusal {
    fn from(message: String) -> Self {
        Self::plain(message)
    }
}

impl From<&str> for CompactRefusal {
    fn from(message: &str) -> Self {
        Self::plain(message)
    }
}

fn normalize_slash_command(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(if trimmed.starts_with('/') {
        trimmed.to_owned()
    } else {
        format!("/{trimmed}")
    })
}

/// Declared slash command that triggers native compaction for a chat-backend
/// or agent-runtime tab, if any. PTY tabs keep sending their compact command
/// as PTY input.
pub fn declared_command(svc: &ServiceContext, tab: &str) -> Option<String> {
    let (plugin_id, _) = svc.tab_chat_backing(tab)?;
    if !super::requested_for_tab(svc, tab) {
        return svc
            .chatbackend_registry
            .get(&plugin_id)
            .filter(|provider| provider.supports_compact())
            .map(|_| "/compact".to_owned());
    }
    let provider = svc
        .mux
        .read()
        .get_tab(tab)
        .and_then(|target| target.agent_type.clone());
    if let Some(command) = provider
        .as_deref()
        .and_then(|id| {
            svc.agent_registry
                .with_provider(id, |p| p.compact_command().map(str::to_owned))
        })
        .flatten()
        .and_then(|raw| normalize_slash_command(&raw))
    {
        return Some(command);
    }
    let session = engine::for_tab(tab)?;
    let caps = session.state.lock().session_capabilities.clone()?;
    if let Some(command) = caps
        .compact_command
        .as_deref()
        .and_then(normalize_slash_command)
    {
        return Some(command);
    }
    caps.compact.then(|| "/compact".into())
}

/// True when `text` is the exact standalone compact command for a native runtime tab.
pub fn matches_command(svc: &ServiceContext, tab: &str, text: &str) -> bool {
    let trimmed = text.trim();
    !trimmed.is_empty()
        && declared_command(svc, tab).is_some_and(|command| trimmed.eq_ignore_ascii_case(&command))
}

/// Execute native runtime compaction against the tab's currently authenticated session binding.
pub async fn operate_current_runtime(
    svc: &ServiceContext,
    tab: &str,
    source_tab: Option<&str>,
) -> Result<Value, String> {
    operate_current_runtime_typed(svc, tab, source_tab, false)
        .await
        .map_err(|error| error.message)
}

pub async fn operate_current_runtime_typed(
    svc: &ServiceContext,
    tab: &str,
    source_tab: Option<&str>,
    typed: bool,
) -> Result<Value, CompactRefusal> {
    svc.require_managed_send_allowed(tab, source_tab)?;
    let (thread_id, binding_nonce) = {
        let mux = svc.mux.read();
        let target = mux.get_tab(tab).ok_or("Tab unavailable")?;
        if matches!(target.backing, TabBacking::Pty) || !target.launch_session_authenticated() {
            return Err(CompactRefusal::coded(
                "compact_not_ready",
                "Runtime session is not ready for compaction",
            ));
        }
        let thread_id = target
            .agent_session_id
            .clone()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| {
                CompactRefusal::coded(
                    "compact_not_ready",
                    "Runtime session is not ready for compaction",
                )
            })?;
        let binding_nonce = target
            .session_binding_nonce
            .clone()
            .filter(|nonce| !nonce.is_empty())
            .ok_or_else(|| {
                CompactRefusal::coded(
                    "compact_not_ready",
                    "Runtime session is not ready for compaction",
                )
            })?;
        (thread_id, binding_nonce)
    };
    let epoch = if super::requested_for_tab(svc, tab) {
        Some(
            engine::for_tab(tab)
                .map(|session| session.context.lock().epoch)
                .ok_or_else(|| CompactRefusal::coded("compact_not_ready", "Runtime unavailable"))?,
        )
    } else {
        None
    };
    operate_with_source(
        svc,
        tab,
        source_tab,
        Request {
            action: Action::Compact,
            thread_id,
            binding_nonce,
            epoch,
            operation_id: uuid::Uuid::new_v4().to_string(),
            typed,
        },
    )
    .await
}

pub async fn operate(svc: &ServiceContext, tab: &str, request: Request) -> Result<Value, String> {
    operate_typed(svc, tab, request)
        .await
        .map_err(|error| error.message)
}

pub async fn operate_typed(
    svc: &ServiceContext,
    tab: &str,
    request: Request,
) -> Result<Value, CompactRefusal> {
    let result = operate_with_source(svc, tab, None, request).await;
    if let Err(refusal) = &result {
        log::warn!(
            "[runtime-compact] tab={tab} request_rejected={}",
            refusal.code.unwrap_or("control_refused"),
        );
    }
    result
}

fn compaction_origin(svc: &ServiceContext, source_tab: Option<&str>) -> WorkOrigin {
    let mux = svc.mux.read();
    let from_neighbor = source_tab
        .and_then(|id| mux.get_tab(id))
        .is_some_and(|tab| tab.neighbor_authority.is_some());
    if from_neighbor {
        WorkOrigin::Foreign
    } else {
        WorkOrigin::Owner
    }
}

struct SyncCompactionGuard {
    svc: ServiceContext,
    session: Arc<engine::Session>,
    tab: String,
    epoch: u64,
    generation: Option<u64>,
    operation_id: String,
    armed: bool,
}

impl SyncCompactionGuard {
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for SyncCompactionGuard {
    fn drop(&mut self) {
        if self.armed {
            super::subscriber::compaction::request_failed(
                &self.svc,
                &self.session,
                self.epoch,
                &self.operation_id,
                false,
            );
        }
        if self.armed
            && super::subscriber::compaction::finish_compacting_generation(
                &self.svc,
                &self.session,
                self.epoch,
                self.generation,
                Some(RuntimeTurnDetail::Failed),
            )
        {
            self.svc.wake_user_owner_on_state_change(&self.tab);
        }
    }
}

async fn operate_with_source(
    svc: &ServiceContext,
    tab: &str,
    source_tab: Option<&str>,
    request: Request,
) -> Result<Value, CompactRefusal> {
    svc.require_managed_send_allowed(tab, source_tab)?;
    uuid::Uuid::parse_str(&request.operation_id)
        .map_err(|_| CompactRefusal::plain("Compaction requires an operation UUID"))?;
    let backing = {
        let mux = svc.mux.read();
        let target = mux.get_tab(tab).ok_or("Tab unavailable")?;
        if !target.launch_session_authenticated()
            || target.agent_session_id.as_deref() != Some(&request.thread_id)
            || target.session_binding_nonce.as_deref() != Some(&request.binding_nonce)
        {
            return Err(CompactRefusal::coded(
                "compact_conversation_moved",
                "Compaction belongs to a different session binding",
            ));
        }
        target.backing.clone()
    };
    if matches!(backing, TabBacking::Pty) {
        let svc = svc.clone();
        let tab = tab.to_owned();
        return tokio::task::spawn_blocking(move || compact_pty(&svc, &tab, request))
            .await
            .map_err(|error| CompactRefusal::plain(error.to_string()))?;
    }
    if let TabBacking::ChatBackend {
        plugin_id,
        session_id,
    } = backing
    {
        if !super::requested_for_tab(svc, tab) {
            let svc = svc.clone();
            let tab = tab.to_owned();
            return crate::service::blocking::run(move || {
                Ok(compact_chatbackend(
                    &svc,
                    &tab,
                    &plugin_id,
                    &session_id,
                    request,
                ))
            })
            .await
            .map_err(CompactRefusal::plain)?;
        }
    }
    let session = engine::for_tab(tab)
        .ok_or_else(|| CompactRefusal::coded("compact_not_ready", "Runtime unavailable"))?;
    if !session.prompts.lock().is_empty() {
        return Err(CompactRefusal::coded(
            "compact_waiting_for_answer",
            "Answer the question first, then compact.",
        ));
    }
    let permit = session.gate.try_acquire().map_err(|_| {
        CompactRefusal::coded(
            "compact_agent_working",
            "The agent is working. Stop it or wait, then compact.",
        )
    })?;
    engine::validate_binding(svc, &session)
        .map_err(|error| CompactRefusal::plain(error.to_string()))?;
    let context = session.context.lock().clone();
    if !session
        .thread_loaded
        .load(std::sync::atomic::Ordering::Acquire)
        || !matches!(
            session.state.lock().phase,
            super::model::RuntimePhase::Ready
        )
    {
        return Err(CompactRefusal::coded(
            "compact_not_ready",
            "Runtime session is not ready for compaction",
        ));
    }
    if context.thread_id.as_deref() != Some(&request.thread_id)
        || context.binding_nonce != request.binding_nonce
        || Some(context.epoch) != request.epoch
    {
        return Err(CompactRefusal::coded(
            "compact_conversation_moved",
            "Compaction belongs to a different runtime session",
        ));
    }
    if context.active_turn_id.is_some() {
        return Err(CompactRefusal::coded(
            "compact_agent_working",
            "The agent is working. Stop it or wait, then compact.",
        ));
    }
    let supported = session
        .state
        .lock()
        .session_capabilities
        .as_ref()
        .is_some_and(|caps| {
            caps.compact
                || caps.compact_command.as_ref().is_some_and(|name| {
                    context.settings.commands.as_ref().is_some_and(|commands| {
                        commands.iter().any(|command| &command.name == name)
                    })
                })
        });
    if !supported {
        return Err(CompactRefusal::coded(
            "compact_unsupported",
            "Native context compaction is unsupported by this runtime",
        ));
    }
    let process = session
        .process
        .lock()
        .clone()
        .ok_or_else(|| CompactRefusal::coded("compact_not_ready", "Runtime unavailable"))?;
    let async_compaction = session
        .adapter
        .lock()
        .as_ref()
        .and_then(|adapter| adapter.agent_runtime())
        .is_some_and(|capability| capability.async_compaction);
    {
        let mut compaction = session.compaction.lock();
        if compaction.is_compacting(context.epoch) {
            return Err(CompactRefusal::coded(
                "compact_already_running",
                "Context compaction is already in progress",
            ));
        }
        compaction
            .claim_request(context.epoch, &request.operation_id)
            .map_err(|reason| CompactRefusal::coded("compact_already_running", reason))?;
        compaction.note_request_typed(context.epoch, request.typed);
    }
    let generation = super::subscriber::compaction::begin_requested_compacting_live(
        svc,
        &session,
        context.epoch,
        context.active_turn_id.clone(),
        // Sync compaction is bounded by its own request deadline (`opening_limit`), never the shorter async hold.
        async_compaction.then_some(super::subscriber::compaction::COMPACTION_HOLD_DEADLINE),
        &request.operation_id,
    );
    let mut sync_guard = SyncCompactionGuard {
        svc: svc.clone(),
        session: Arc::clone(&session),
        tab: tab.to_owned(),
        epoch: context.epoch,
        generation,
        operation_id: request.operation_id.clone(),
        armed: !async_compaction,
    };
    // Admission and compacting state are committed; release gate so Stop can interrupt compaction.
    drop(permit);
    log::debug!("[runtime-compact] tab={tab} request_admitted=true");
    let (result, _) = engine::run_submit_with_origin(
        svc,
        &session,
        &process,
        RuntimeOperation::Control {
            thread_id: Some(request.thread_id),
            action: "compact".into(),
            value: json!({ "typed": request.typed }),
        },
        compaction_origin(svc, source_tab),
    )
    .await;
    sync_guard.disarm();
    let result = result.map_err(|error| {
        super::subscriber::compaction::request_failed(
            svc,
            &session,
            context.epoch,
            &request.operation_id,
            matches!(
                &error,
                super::model::RuntimeFailure::Refused(_)
                    | super::model::RuntimeFailure::PrewriteRefused(_)
            ),
        );
        if super::subscriber::compaction::finish_compacting_generation(
            svc,
            &session,
            context.epoch,
            generation,
            Some(RuntimeTurnDetail::Failed),
        ) {
            svc.wake_user_owner_on_state_change(tab);
        }
        match error {
            super::model::RuntimeFailure::Refused(reason)
            | super::model::RuntimeFailure::PrewriteRefused(reason)
            | super::model::RuntimeFailure::ProtocolError {
                message: reason, ..
            } => CompactRefusal::coded("compact_refused", reason),
            other => CompactRefusal::coded(
                "compact_unconfirmed",
                format!("Compaction request was not confirmed: {other}; do not replay"),
            ),
        }
    })?;
    if !matches!(result, RuntimeResult::Done) {
        super::subscriber::compaction::request_failed(
            svc,
            &session,
            context.epoch,
            &request.operation_id,
            false,
        );
        if super::subscriber::compaction::finish_compacting_generation(
            svc,
            &session,
            context.epoch,
            generation,
            Some(RuntimeTurnDetail::Failed),
        ) {
            svc.wake_user_owner_on_state_change(tab);
        }
        return Err(CompactRefusal::coded(
            "compact_unconfirmed",
            "Runtime did not acknowledge the compaction request; do not replay",
        ));
    }
    if !async_compaction {
        super::subscriber::compaction::request_completed(
            svc,
            &session,
            context.epoch,
            &request.operation_id,
        );
    }
    if !async_compaction
        && super::subscriber::compaction::finish_compacting_generation(
            svc,
            &session,
            context.epoch,
            generation,
            None,
        )
    {
        svc.wake_user_owner_on_state_change(tab);
    }
    Ok(json!({"ok":true,"status":"requested"}))
}

fn compact_chatbackend(
    svc: &ServiceContext,
    tab: &str,
    plugin_id: &str,
    session_id: &str,
    request: Request,
) -> Result<Value, CompactRefusal> {
    if request.epoch.is_some() {
        return Err(CompactRefusal::plain(
            "Runtime compaction cannot target a chatBackend session",
        ));
    }
    let current = svc.mux.read().get_tab(tab).is_some_and(|target| {
        target.launch_session_authenticated()
            && target.agent_session_id.as_deref() == Some(&request.thread_id)
            && target.session_binding_nonce.as_deref() == Some(&request.binding_nonce)
            && matches!(
                &target.backing,
                TabBacking::ChatBackend {
                    plugin_id: current_plugin,
                    session_id: current_session,
                } if current_plugin == plugin_id && current_session == session_id
            )
    });
    if !current {
        return Err(CompactRefusal::coded(
            "compact_conversation_moved",
            "Compaction belongs to a different session binding",
        ));
    }
    let bound = svc.chatbackend_bound_session(plugin_id, session_id)?;
    if bound.tab_id != tab || bound.binding_nonce != request.binding_nonce {
        return Err(CompactRefusal::coded(
            "compact_conversation_moved",
            "Compaction belongs to a different session binding",
        ));
    }
    if !bound.provider.supports_compact() {
        return Err(CompactRefusal::coded(
            "compact_unsupported",
            "Context compaction is unsupported by this chat backend",
        ));
    }
    let _send = bound.enter_send()?;
    let _compact = bound.enter_compact()?;
    bound.current()?;
    let receipt = bound
        .provider
        .compact_session(session_id, None)
        .map_err(|error| CompactRefusal::plain(error.to_string()))?;
    let mut response = json!({
        "ok": true,
        "status": "completed",
        "sessionId": receipt.session_id,
        "compacted": receipt.compacted,
    });
    if let Some(tokens) = receipt.summary_tokens {
        response["summaryTokens"] = json!(tokens);
    }
    Ok(response)
}

fn compact_pty(svc: &ServiceContext, tab: &str, request: Request) -> Result<Value, CompactRefusal> {
    use crate::service::messenger::{AgentInput, HumanInput};
    use crate::service::pty_io::submit_transaction;
    if request.epoch.is_some() {
        return Err(CompactRefusal::plain(
            "Runtime compaction cannot target a PTY",
        ));
    }
    let _owner = svc.pty_ownership.acquire(tab)?;
    let delivery =
        svc.authenticated_pty_delivery(tab, None, &request.thread_id, &request.binding_nonce)?;
    let (command, strategy) = svc
        .agent_registry
        .with_provider(&delivery.provider_id, |provider| {
            (
                provider.compact_command().map(str::to_owned),
                provider.verify_submit_strategy(),
            )
        })
        .ok_or("Provider unavailable")?;
    let command = command
        .filter(|command| !command.trim().is_empty())
        .ok_or_else(|| {
            CompactRefusal::coded(
                "compact_unsupported",
                "Context compaction is unsupported by this provider",
            )
        })?;
    let check_svc = svc.clone();
    let check_tab = tab.to_owned();
    let expected = request.clone();
    let check_pty = delivery.pty_id.clone();
    let check_provider = delivery.provider_id.clone();
    let guard = Arc::new(move || {
        let mux = check_svc.mux.read();
        mux.get_tab(&check_tab).is_some_and(|target| {
            target.launch_session_authenticated()
                && target.agent_type.as_deref() == Some(&check_provider)
                && target.pty_id.as_deref() == Some(&check_pty)
                && target.agent_session_id.as_deref() == Some(&expected.thread_id)
                && target.session_binding_nonce.as_deref() == Some(&expected.binding_nonce)
                && matches!(target.backing, TabBacking::Pty)
        })
    });

    let claim = submit_transaction::claim_submit_cycle(&delivery.pty_id);
    submit_transaction::submit_text_with_key_claimed_revalidated(
        svc,
        &delivery.pty_id,
        &AgentInput::Human(HumanInput::composer(command)),
        false,
        None,
        true,
        b"\r",
        strategy,
        crate::service::inject_verify::VerifyOpts {
            require_prompt_first: false,
            verify_echo: false,
            verify_submit: false,
            ..Default::default()
        },
        Some(delivery.permit),
        false,
        claim,
        Some(guard),
        false,
        None,
    )
    .map_err(|error| {
        crate::service::delivery_error::DeliveryError::from_injection(&delivery.pty_id, error)
            .ledger_message()
    })?;
    Ok(json!({"ok":true,"status":"requested"}))
}

#[cfg(test)]
mod tests;

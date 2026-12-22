use super::{
    engine::{
        self,
        backfill::older::{self, OlderPage},
    },
    model::ItemCache,
};
use crate::agent::chat_types::ChatMsg;
use crate::multiplexer::types::TabBacking;
use crate::service::{ServiceContext, SpawnAgentParams};
use codeterm_plugin::agent_runtime::{RuntimeOperation, RuntimeResult, RuntimeThreadHistoryAction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThreadHistoryBinding {
    pub thread_id: String,
    pub binding_nonce: String,
    pub epoch: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch_profile: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installation_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LiveForkScope {
    pub provider: String,
    pub account_id: String,
    pub tab_account_id: Option<String>,
    pub launch_profile: Option<String>,
    pub installation_id: Option<String>,
    pub store_provider: Option<String>,
    pub store_profile: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThreadHistoryRequest {
    pub action: RuntimeThreadHistoryAction,
    pub turn_id: String,
    #[serde(default)]
    pub confirmed: bool,
    pub binding: Option<ThreadHistoryBinding>,
}

fn binding(
    context: &codeterm_plugin::agent_runtime::RuntimeContext,
) -> Result<ThreadHistoryBinding, String> {
    Ok(ThreadHistoryBinding {
        thread_id: context
            .thread_id
            .clone()
            .ok_or("Runtime thread unavailable")?,
        binding_nonce: context.binding_nonce.clone(),
        epoch: context.epoch,
        account_id: None,
        launch_profile: None,
        installation_id: None,
    })
}

fn binding_identity_matches(
    requested: &ThreadHistoryBinding,
    current: &ThreadHistoryBinding,
) -> bool {
    requested.thread_id == current.thread_id
        && requested.binding_nonce == current.binding_nonce
        && requested.epoch == current.epoch
}

pub(crate) fn verify_fork_scope(
    requested: &ThreadHistoryBinding,
    current: &ThreadHistoryBinding,
    live: &LiveForkScope,
    require_explicit_scope: bool,
) -> Result<(), String> {
    if !binding_identity_matches(requested, current) {
        return Err("Thread history binding changed; refresh and try again".into());
    }
    let live_account = if live.account_id.is_empty() {
        "default"
    } else {
        live.account_id.as_str()
    };
    if let Some(tab_account) = live
        .tab_account_id
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        if tab_account != live_account {
            return Err("account_mismatch: live runtime account differs from tab account".into());
        }
    }
    if let Some(store_provider) = live.store_provider.as_deref() {
        if store_provider != live.provider {
            return Err(
                "profile_mismatch: session store provider differs from live runtime provider"
                    .into(),
            );
        }
    }
    if let Some(store_profile) = live
        .store_profile
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        if live.launch_profile.as_deref() != Some(store_profile) {
            return Err(
                "profile_mismatch: session store profile differs from live launch profile".into(),
            );
        }
    }
    match requested
        .account_id
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        Some(expected) if expected != live_account => {
            return Err(format!(
                "account_mismatch: expected account '{expected}', live runtime belongs to '{live_account}'"
            ));
        }
        None if require_explicit_scope => {
            return Err(
                "account_mismatch: verified cursor branch requires exact account binding".into(),
            );
        }
        _ => {}
    }
    match requested
        .launch_profile
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        Some(expected) if live.launch_profile.as_deref() != Some(expected) => {
            return Err(format!(
                "profile_mismatch: expected launch profile '{expected}', live profile differs"
            ));
        }
        None if require_explicit_scope && live.launch_profile.is_some() => {
            return Err(
                "profile_mismatch: verified cursor branch requires exact launch profile binding"
                    .into(),
            );
        }
        _ => {}
    }
    match requested
        .installation_id
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        Some(expected) if live.installation_id.as_deref() != Some(expected) => {
            return Err(format!(
                "installation_mismatch: expected installation '{expected}', host installation differs"
            ));
        }
        None if require_explicit_scope && live.installation_id.is_some() => {
            return Err(
                "installation_mismatch: verified cursor branch requires exact installation binding"
                    .into(),
            );
        }
        _ => {}
    }
    Ok(())
}

pub(crate) fn has_unique_complete_assistant_cursor<'a>(
    items: impl IntoIterator<Item = &'a ChatMsg>,
    cursor: &str,
) -> bool {
    if !crate::service::tab_chat::fork_history::is_valid_opaque_cursor(cursor) {
        return false;
    }
    let mut all_matches = 0usize;
    let mut eligible_matches = 0usize;
    for row in items {
        if row.fork_cursor.as_deref() == Some(cursor) {
            all_matches += 1;
            if crate::service::tab_chat::fork_history::is_complete_own_assistant_row(row) {
                eligible_matches += 1;
            }
        }
    }
    all_matches == 1 && eligible_matches == 1
}

fn authorize(
    request: &ThreadHistoryRequest,
    capability: &codeterm_plugin::agent_runtime::RuntimeThreadHistoryCapability,
    current: &ThreadHistoryBinding,
) -> Result<(), String> {
    if !capability.actions.contains(&request.action) {
        return Err("Thread history action unsupported by provider".into());
    }
    if request.turn_id.trim().is_empty() || request.turn_id.len() > 4096 {
        return Err("Invalid turn boundary".into());
    }
    if !request
        .binding
        .as_ref()
        .is_some_and(|req| binding_identity_matches(req, current))
    {
        return Err("Thread history binding changed; refresh and try again".into());
    }
    if request.action == RuntimeThreadHistoryAction::Revert && !request.confirmed {
        return Err("Revert requires owner confirmation".into());
    }
    Ok(())
}

fn fork_binding_valid(
    source: &ThreadHistoryBinding,
    source_after: &ThreadHistoryBinding,
    forked_thread: &str,
    forked_tab: &str,
    source_tab: &str,
    source_cwd: &str,
    forked_cwd: Option<&str>,
    forked_nonce: Option<&str>,
) -> bool {
    source == source_after
        && !forked_tab.is_empty()
        && forked_tab != source_tab
        && forked_cwd == Some(source_cwd)
        && forked_thread != source.thread_id
        && forked_nonce.is_some_and(|nonce| !nonce.is_empty() && nonce != source.binding_nonce)
}

fn truncate_after_evidence(
    cache: &mut ItemCache,
    turn_id: &str,
    thread_id: &str,
    evidence_thread_id: Option<&str>,
) -> Result<(), String> {
    if evidence_thread_id != Some(thread_id) {
        return Err("Provider did not confirm thread/reverted".into());
    }
    if !cache.truncate_after_turn(turn_id) {
        return Err("Revert evidence arrived but the selected transcript boundary changed".into());
    }
    Ok(())
}

fn fork_history_ends_at<'a>(
    items: impl DoubleEndedIterator<Item = &'a ChatMsg>,
    turn_id: &str,
) -> bool {
    items.rev().find_map(|item| item.tool_flow_id.as_deref()) == Some(turn_id)
}

pub async fn operate(
    svc: &ServiceContext,
    tab_id: &str,
    request: ThreadHistoryRequest,
) -> Result<Value, String> {
    operate_with_policy(svc, tab_id, request, false).await
}

async fn operate_with_policy(
    svc: &ServiceContext,
    tab_id: &str,
    request: ThreadHistoryRequest,
    allow_whole_session_latest: bool,
) -> Result<Value, String> {
    let session = engine::ensure_addressed(svc, tab_id)
        .await
        .map_err(|error| error.to_string())?;
    let _permit = session
        .gate
        .try_acquire()
        .map_err(|_| "Runtime operation already in progress")?;
    engine::validate_binding(svc, &session).map_err(|error| error.to_string())?;
    let context = session.context.lock().clone();
    let current = binding(&context)?;
    if request.action == RuntimeThreadHistoryAction::Fork
        && (context.active_turn_id.is_some()
            || !context.active_turns.is_empty()
            || session.compaction.lock().is_compacting(context.epoch))
    {
        return Err("An active source thread cannot be forked".into());
    }
    let capability = session
        .adapter
        .lock()
        .as_ref()
        .and_then(|provider| provider.agent_runtime())
        .and_then(|cap| cap.thread_history);
    let (session_fork_advertised, assistant_cursor_fork_advertised) = {
        let state = session.state.lock();
        let caps = state.session_capabilities.as_ref();
        (
            request.action == RuntimeThreadHistoryAction::Fork
                && caps.is_some_and(|caps| caps.fork),
            request.action == RuntimeThreadHistoryAction::Fork
                && caps.is_some_and(|caps| caps.fork && caps.assistant_cursor_fork),
        )
    };
    let effective_capability = match capability.clone() {
        Some(cap) => cap,
        None if session_fork_advertised => {
            codeterm_plugin::agent_runtime::RuntimeThreadHistoryCapability {
                actions: vec![RuntimeThreadHistoryAction::Fork],
            }
        }
        None => return Err("Thread history actions unsupported by provider".into()),
    };
    authorize(&request, &effective_capability, &current)?;
    let source = {
        let mux = svc.mux.read();
        let tab = mux.get_tab(tab_id).cloned().ok_or("Source tab not found")?;
        if !matches!(&tab.backing, TabBacking::ChatBackend { .. }) {
            return Err("Thread history requires a chat runtime tab".into());
        }
        if tab.agent_type.as_deref() != Some(session.provider.as_str())
            || tab.agent_session_id.as_deref() != Some(current.thread_id.as_str())
            || tab.session_binding_nonce.as_deref() != Some(current.binding_nonce.as_str())
        {
            return Err("Thread history binding changed; refresh and try again".into());
        }
        let workspace = mux
            .snapshot()
            .workspaces
            .into_iter()
            .find(|workspace| workspace.tabs.contains(&tab.id))
            .map(|workspace| workspace.id)
            .ok_or("Source workspace unavailable")?;
        (tab, workspace)
    };
    let assistant_cursor_mode = capability.is_none() && assistant_cursor_fork_advertised;
    if request.action == RuntimeThreadHistoryAction::Fork {
        let live_scope = LiveForkScope {
            provider: session.provider.clone(),
            account_id: session.account.lock().clone(),
            tab_account_id: source.0.restorable_launch.account_id.clone(),
            launch_profile: super::launch_profile::of_tab(&source.0),
            installation_id: super::login::local_installation_id(svc),
            store_provider: source
                .0
                .restorable_launch
                .session_store
                .as_ref()
                .map(|store| store.provider.clone()),
            store_profile: source
                .0
                .restorable_launch
                .session_store
                .as_ref()
                .and_then(|store| store.profile.clone()),
        };
        let requested_binding = request
            .binding
            .as_ref()
            .ok_or("Thread history binding changed; refresh and try again")?;
        let require_explicit_scope = assistant_cursor_mode && !allow_whole_session_latest;
        verify_fork_scope(
            requested_binding,
            &current,
            &live_scope,
            require_explicit_scope,
        )?;
    }
    let shows_turn = |rows: &mut dyn Iterator<Item = &ChatMsg>| {
        let turn = request.turn_id.as_str();
        let of_turn = |row: &ChatMsg| row.tool_flow_id.as_deref() == Some(turn);
        if capability.is_some() {
            rows.map(of_turn).any(|shown| shown)
        } else if (assistant_cursor_mode || session_fork_advertised)
            && allow_whole_session_latest
            && turn == "latest"
        {
            true
        } else if assistant_cursor_mode {
            // Assistant-cursor mode requires exact verified assistant fork_cursor proof, never "latest" or row.id prefix.
            has_unique_complete_assistant_cursor(rows, turn)
        } else {
            session_fork_advertised
                && rows
                    .map(|row| {
                        of_turn(row)
                            || row
                                .id
                                .strip_prefix(turn)
                                .is_some_and(|rest| rest.is_empty() || rest.starts_with(':'))
                    })
                    .any(|shown| shown)
        }
    };
    let in_memory = shows_turn(&mut session.cache.lock().rows());
    // The window also shows rows that only the agent still holds.
    let older = if in_memory {
        None
    } else {
        older::find(svc, tab_id, &session, |rows| shows_turn(&mut rows.iter())).await?
    };
    if !in_memory && older.is_none() {
        return Err(if assistant_cursor_mode {
            "Selected assistant message cursor is unavailable or unverified".into()
        } else {
            "Selected turn is no longer in the visible transcript".into()
        });
    }
    match request.action {
        RuntimeThreadHistoryAction::Fork => {
            fork(
                svc,
                &session,
                current,
                request,
                source,
                capability.is_some(),
                assistant_cursor_mode,
            )
            .await
        }
        RuntimeThreadHistoryAction::Revert => {
            revert(svc, tab_id, &session, current, request, older).await
        }
    }
}

pub(super) fn stamp_sdk_fork_scope(
    svc: &ServiceContext,
    session: &engine::Session,
    context: &codeterm_plugin::agent_runtime::RuntimeContext,
    source_thread_id: &str,
    turn_id: &str,
    params: &mut serde_json::Map<String, Value>,
) -> Result<(), super::model::RuntimeFailure> {
    let account = {
        let raw = session.account.lock().clone();
        if raw.is_empty() {
            "default".to_owned()
        } else {
            raw
        }
    };
    let pending_store = session.pending_store_binding.lock().clone();
    let (profile, store, fork_source, fork_cursor) = {
        let mux = svc.mux.read();
        let tab = mux
            .get_tab(&context.tab_id)
            .ok_or(super::model::RuntimeFailure::Superseded)?;
        if tab.agent_type.as_deref() != Some(session.provider.as_str())
            || tab.session_binding_nonce.as_deref() != Some(context.binding_nonce.as_str())
            || tab
                .restorable_launch
                .account_id
                .as_deref()
                .filter(|id| !id.is_empty())
                .is_some_and(|id| id != account)
        {
            return Err(super::model::RuntimeFailure::Superseded);
        }
        (
            super::launch_profile::of_tab(tab),
            pending_store.or_else(|| tab.restorable_launch.session_store.clone()),
            tab.fork_source_session_id.clone(),
            tab.agent_runtime_config
                .as_ref()
                .and_then(|cfg| cfg.get("forkCursor"))
                .and_then(Value::as_str)
                .map(str::to_owned),
        )
    };
    if let Some(store) = store.as_ref() {
        if store.provider != session.provider
            || (store.profile.is_some() && store.profile != profile)
        {
            return Err(super::model::RuntimeFailure::Refused(
                "Fork session store disagrees with provider or launch profile".into(),
            ));
        }
    }
    let expected_config_dir = store.as_ref().and_then(|binding| {
        binding
            .entries
            .iter()
            .find(|entry| {
                matches!(
                    entry.role,
                    crate::multiplexer::types::SessionStoreRootRole::Config
                )
            })
            .and_then(|entry| entry.value.clone())
            .filter(|value| !value.trim().is_empty())
    });
    let is_cursor_fork = !turn_id.trim().is_empty() && turn_id != "latest";
    if is_cursor_fork {
        let cap_ok = session
            .state
            .lock()
            .session_capabilities
            .as_ref()
            .is_some_and(|caps| caps.fork && caps.assistant_cursor_fork);
        if !cap_ok {
            return Err(super::model::RuntimeFailure::Refused(
                "Assistant cursor fork is unsupported by this SDK session".into(),
            ));
        }
        if fork_source.as_deref() != Some(source_thread_id)
            || fork_cursor.as_deref() != Some(turn_id)
        {
            return Err(super::model::RuntimeFailure::Refused(
                "Fork child lacks matching durable source and cursor authority".into(),
            ));
        }
        if account != "default" && expected_config_dir.is_none() {
            return Err(super::model::RuntimeFailure::Refused(
                "Isolated-account cursor fork lacks verified config directory binding".into(),
            ));
        }
    }
    let installation_id = super::login::local_installation_id(svc);
    params.insert("expectedAccountId".into(), Value::String(account));
    params.insert(
        "expectedInstallationId".into(),
        installation_id.map(Value::String).unwrap_or(Value::Null),
    );
    params.insert(
        "expectedLaunchProfile".into(),
        profile.map(Value::String).unwrap_or(Value::Null),
    );
    params.insert(
        "expectedConfigDir".into(),
        expected_config_dir
            .map(Value::String)
            .unwrap_or(Value::Null),
    );
    Ok(())
}

pub fn supports_session_fork(tab_id: &str) -> bool {
    engine::for_tab(tab_id).is_some_and(|session| {
        session
            .state
            .lock()
            .session_capabilities
            .as_ref()
            .is_some_and(|caps| caps.fork)
    })
}

pub fn fork_live_session_blocking(
    svc: &ServiceContext,
    tab_id: &str,
) -> Result<crate::service::agent_fork::ForkResult, String> {
    let session = engine::for_tab(tab_id).ok_or("Runtime session unavailable")?;
    let current = binding(&session.context.lock())?;
    let source_thread_id = current.thread_id.clone();
    let owner = svc.clone();
    let tab = tab_id.to_string();
    let value = super::blocking::task(async move {
        operate_with_policy(
            &owner,
            &tab,
            ThreadHistoryRequest {
                action: RuntimeThreadHistoryAction::Fork,
                turn_id: "latest".into(),
                confirmed: false,
                binding: Some(current),
            },
            true,
        )
        .await
    })??;
    let forked_tab_id = value["tabId"]
        .as_str()
        .ok_or("Fork did not return a tab id")?
        .to_string();
    let forked_thread_id = value["threadId"].as_str().map(str::to_string);
    Ok(crate::service::agent_fork::ForkResult {
        tab_id: forked_tab_id,
        source_tab_id: tab_id.to_string(),
        source_session_id: source_thread_id,
        binding_pending: forked_thread_id.is_none(),
        session_id: forked_thread_id,
    })
}

async fn fork(
    svc: &ServiceContext,
    source_session: &std::sync::Arc<engine::Session>,
    source_binding: ThreadHistoryBinding,
    request: ThreadHistoryRequest,
    source: (crate::multiplexer::types::Tab, String),
    verify_cutoff: bool,
    assistant_cursor_mode: bool,
) -> Result<Value, String> {
    let (source_tab, workspace_id) = source;
    let cwd = source_tab.cwd.clone().ok_or("Source cwd unavailable")?;
    let source_account_id = {
        let raw = source_session.account.lock().clone();
        if raw.is_empty() {
            "default".to_owned()
        } else {
            raw
        }
    };
    let source_account_namespace = source_tab.restorable_launch.account_namespace.clone();
    let source_launch_profile = super::launch_profile::of_tab(&source_tab);
    let source_session_store = source_tab.restorable_launch.session_store.clone();
    let source_installation_id = super::login::local_installation_id(svc);
    let params = SpawnAgentParams {
        agent: Some(source_session.provider.clone()),
        account_id: Some(source_account_id.clone()),
        account_namespace: source_account_namespace.clone(),
        launch_profile: source_launch_profile.clone(),
        cwd: Some(cwd.clone()),
        workspace_id: Some(workspace_id.clone()),
        force_tab: Some(true),
        title: Some("Fork".into()),
        description: Some(format!("Fork of tab {}", source_tab.id)),
        model: source_tab
            .restorable_launch
            .model
            .clone()
            .or(source_tab.agent_provider_resolved_model.clone()),
        reasoning_effort: source_tab
            .restorable_launch
            .resolved_reasoning_effort
            .clone(),
        activate: Some(false),
        user_created: true,
        sandbox: source_tab
            .restorable_launch
            .execution_sandbox
            .as_ref()
            .map(|policy| {
                crate::service::execution_sandbox::requested_label(&policy.intent).into()
            }),
        spawned_by_tab_id: Some(source_tab.id.clone()),
        ..Default::default()
    };
    let owner = svc.clone();
    let runtime_fork = crate::service::spawn_chatbackend::runtime_launch::RuntimeForkScope {
        source_thread_id: source_binding.thread_id.clone(),
        turn_id: request.turn_id.clone(),
        assistant_cursor: assistant_cursor_mode,
        source_account_id: source_account_id.clone(),
        source_account_namespace: source_account_namespace.clone(),
        source_launch_profile: source_launch_profile.clone(),
        source_session_store: source_session_store.clone(),
        source_installation_id: source_installation_id.clone(),
        source_conversation_account: source_tab.restorable_launch.conversation_account.clone(),
    };
    let spawned = tokio::task::spawn_blocking(move || {
        owner.spawn_agent_sync_for_runtime_fork(params, runtime_fork)
    })
    .await
    .map_err(|error| error.to_string())??;
    let fork_session = match engine::for_tab(&spawned.tab_id) {
        Some(session) => session,
        None => {
            close_fork_tab(svc, &spawned.tab_id).await;
            return Err("Fork child runtime did not bind its provider thread".into());
        }
    };
    if let Err(error) = engine::validate_binding(svc, source_session) {
        close_fork_tab(svc, &spawned.tab_id).await;
        return Err(error.to_string());
    }
    if let Err(error) = engine::validate_binding(svc, &fork_session) {
        close_fork_tab(svc, &spawned.tab_id).await;
        return Err(error.to_string());
    }
    let cutoff_verified =
        !verify_cutoff || fork_history_ends_at(fork_session.cache.lock().rows(), &request.turn_id);
    if !cutoff_verified {
        log::debug!(
            "[thread-history] fork={} rejected cutoff={}",
            spawned.tab_id,
            request.turn_id
        );
        close_fork_tab(svc, &spawned.tab_id).await;
        return Err("Fork child history does not end at the selected turn".into());
    }
    let forked_binding_result = {
        let context = fork_session.context.lock();
        binding(&context)
    };
    let forked_binding = match forked_binding_result {
        Ok(binding) => binding,
        Err(error) => {
            close_fork_tab(svc, &spawned.tab_id).await;
            return Err(error);
        }
    };
    let target = svc.mux.read().get_tab(&spawned.tab_id).cloned();
    let source_after = binding(&source_session.context.lock())?;
    let target_cwd = target.as_ref().and_then(|tab| tab.cwd.as_deref());
    let child_account = {
        let raw = fork_session.account.lock().clone();
        if raw.is_empty() {
            "default".to_owned()
        } else {
            raw
        }
    };
    let child_scope_valid = target.as_ref().is_some_and(|child| {
        let store_ok = match source_session_store.as_ref() {
            Some(expected) => child.restorable_launch.session_store.as_ref() == Some(expected),
            None => child
                .restorable_launch
                .session_store
                .as_ref()
                .is_none_or(|store| {
                    store.provider == source_session.provider
                        && store.profile == source_launch_profile
                }),
        };
        let cursor_ok = !assistant_cursor_mode
            || (fork_session
                .state
                .lock()
                .session_capabilities
                .as_ref()
                .is_some_and(|caps| caps.fork && caps.assistant_cursor_fork)
                && child
                    .agent_runtime_config
                    .as_ref()
                    .and_then(|cfg| cfg.get("forkCursor"))
                    .and_then(Value::as_str)
                    == Some(request.turn_id.as_str()));
        child.agent_type.as_deref() == Some(source_session.provider.as_str())
            && child_account == source_account_id
            && child
                .restorable_launch
                .account_id
                .as_deref()
                .filter(|id| !id.is_empty())
                .is_none_or(|id| id == source_account_id)
            && child.restorable_launch.account_namespace == source_account_namespace
            && super::launch_profile::of_tab(child) == source_launch_profile
            && super::login::local_installation_id(svc) == source_installation_id
            && child.fork_source_session_id.as_deref() == Some(source_binding.thread_id.as_str())
            && store_ok
            && cursor_ok
    });
    if !child_scope_valid
        || !fork_binding_valid(
            &source_binding,
            &source_after,
            &forked_binding.thread_id,
            &spawned.tab_id,
            &source_tab.id,
            &cwd,
            target_cwd,
            Some(forked_binding.binding_nonce.as_str()),
        )
    {
        close_fork_tab(svc, &spawned.tab_id).await;
        return Err("Fork tab did not acquire a verified distinct runtime binding".into());
    }
    if let Err(error) = svc
        .name_fork_tab(&spawned.tab_id, &source_tab.title)
        .and_then(|()| svc.set_active_tab(&workspace_id, &spawned.tab_id))
    {
        close_fork_tab(svc, &spawned.tab_id).await;
        return Err(error);
    }
    Ok(json!({
        "tabId":spawned.tab_id,
        "threadId":forked_binding.thread_id,
        "turnId":request.turn_id
    }))
}

async fn revert(
    svc: &ServiceContext,
    tab_id: &str,
    session: &std::sync::Arc<engine::Session>,
    current: ThreadHistoryBinding,
    request: ThreadHistoryRequest,
    older: Option<OlderPage>,
) -> Result<Value, String> {
    let process = session
        .process
        .lock()
        .clone()
        .ok_or("Runtime process unavailable")?;
    let mut changes = session.control_changes.subscribe();
    *session.reverted_thread.lock() = None;
    let result = engine::run(
        svc,
        &session.provider,
        session,
        &process,
        RuntimeOperation::Control {
            thread_id: Some(current.thread_id.clone()),
            action: "threadHistory".into(),
            value: json!({"action":"revert","turnId":request.turn_id}),
        },
    )
    .await
    .map_err(|error| error.to_string())?;
    engine::validate_binding(svc, session).map_err(|error| error.to_string())?;
    if session.context.lock().epoch != current.epoch {
        return Err("Thread history binding superseded".into());
    }
    if !matches!(result, RuntimeResult::Done) {
        return Err("Provider did not complete the revert".into());
    }
    tokio::time::timeout(std::time::Duration::from_secs(30), async {
        loop {
            engine::validate_binding(svc, session).map_err(|error| error.to_string())?;
            let reverted = {
                let evidence = session.reverted_thread.lock();
                evidence.as_deref() == Some(current.thread_id.as_str())
            };
            if reverted {
                return Ok::<(), String>(());
            }
            changes
                .changed()
                .await
                .map_err(|_| "Runtime event stream closed".to_string())?;
        }
    })
    .await
    .map_err(|_| "Provider did not confirm thread/reverted".to_string())??;
    engine::validate_binding(svc, session).map_err(|error| error.to_string())?;
    if session.context.lock().epoch != current.epoch {
        return Err("Thread history binding superseded".into());
    }
    let evidence_thread_id = session.reverted_thread.lock().clone();
    if let Some(page) = older {
        session.older_history.become_newest(session, page);
    }
    truncate_after_evidence(
        &mut session.cache.lock(),
        &request.turn_id,
        &current.thread_id,
        evidence_thread_id.as_deref(),
    )?;
    engine::publish(svc, tab_id, session);
    svc.emit_state_changed(crate::service::MuxEmitCause::RuntimeSignal);
    Ok(json!({
        "threadId":current.thread_id,
        "turnId":request.turn_id,
        "reverted":true
    }))
}

async fn close_fork_tab(svc: &ServiceContext, tab_id: &str) {
    let owner = svc.clone();
    let cleanup_tab = tab_id.to_string();
    let _ = tokio::task::spawn_blocking(move || owner.close_tab(&cleanup_tab)).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Arc;

    #[test]
    fn fork_cut_requires_the_selected_turn_as_the_child_history_tail() {
        let row = |turn: &str| ChatMsg {
            tool_flow_id: Some(turn.into()),
            ..Default::default()
        };
        let ends_at_two = |rows: &[ChatMsg]| fork_history_ends_at(rows.iter(), "two");
        assert!(ends_at_two(&[row("one"), row("two"), ChatMsg::default()]));
        assert!(!ends_at_two(&[row("one"), row("two"), row("three")]));
        assert!(!ends_at_two(&[row("one")]));
        assert!(!ends_at_two(&[]));
    }

    fn binding() -> ThreadHistoryBinding {
        ThreadHistoryBinding {
            thread_id: "source-thread".into(),
            binding_nonce: "source-nonce".into(),
            epoch: 4,
            account_id: None,
            launch_profile: None,
            installation_id: None,
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn fork_thread_is_created_and_bound_by_one_child_runtime_writer() {
        const PROVIDER: &str = "thread-fork-writer-fixture";
        let (mut mux, source_tab_id) = crate::multiplexer::state::MultiplexerState::new();
        let cwd = crate::test_support::fixture_manifest_dir()
            .to_string_lossy()
            .into_owned();
        {
            let source = mux.get_tab_mut(&source_tab_id).unwrap();
            source.agent_type = Some(PROVIDER.into());
            source.agent_session_id = Some("source-thread".into());
            source.session_binding_nonce = Some("source-nonce".into());
            source.reported_session_binding_nonce = Some("source-nonce".into());
            source.cwd = Some(cwd.clone());
            source.backing = TabBacking::ChatBackend {
                plugin_id: PROVIDER.into(),
                session_id: "source-thread".into(),
            };
        }
        let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
        fixture.set_agent_full_access(false);
        let _storage = fixture.install_seeded_storage_desk();
        let mut cleanup = RuntimeCleanup {
            service: fixture.service.clone(),
            tabs: vec![source_tab_id.clone()],
        };
        fixture.service.chatbackend_registry.register(
            PROVIDER,
            Arc::new(
                crate::service::spawn_capability::test_backend::SpawnableTestBackend {
                    id: PROVIDER,
                },
            ),
        );
        let methods = json!({
            "initialize":["initialize"],
            "resumeThread":["thread/resume"],
            "readHistory":["thread/turns/list"],
            "forkThread":["thread/turns/list","thread/fork"]
        });
        let manifest = codeterm_plugin::js_runtime::PluginManifest::from_json_str(
            &json!({
                "id":PROVIDER,
                "version":"1.0.0",
                "displayName":"Fork fixture",
                "capabilities":{
                    "agentProvider":true,
                    "chatBackend":{"spawnable":true,"sessionConfig":true,"agentTasks":true},
                    "agentRuntime":{
                        "runtime":"stdio-jsonrpc",
                        "command":{"binary":"node","args":[format!("{}/../../../tests/fixtures/agent-runtime/fake-peer.mjs",crate::test_support::fixture_manifest_dir().display())]},
                        "requestMethods":methods,
                        "notificationMethods":[],
                        "threadHistory":{"actions":["fork","revert"]}
                    }
                },
                "permissions":{"subprocess":{"allow":["node"]}}
            })
            .to_string(),
        )
        .unwrap();
        let source = r#"
module.exports = {
  runtimePlan(ctx, op) {
    if (op.kind === 'forkThread') {
      if (ctx.threadId || ctx.activeTurnId || ctx.activeTurns.length) throw Object.assign(new Error('Fork requires child runtime'),{code:'binding_mismatch'});
      return {action:{kind:'request',call:{method:'thread/turns/list',params:{threadId:op.sourceThreadId,itemsView:'notLoaded',sortDirection:'asc',limit:8}}},state:{stage:'turns'}};
    }
    const methods={initialize:'initialize',resumeThread:'thread/resume',readHistory:'thread/turns/list'};
    return {action:{kind:'request',call:{method:methods[op.kind],params:op}},state:null};
  },
  runtimeResponse(ctx, op, state, reply) {
    if (op.kind === 'initialize') return {kind:'complete',result:{kind:'initialized'}};
    if (op.kind === 'resumeThread') return {kind:'complete',result:{kind:'threadLoaded',threadId:op.threadId,settings:op.settings}};
    if (op.kind === 'readHistory') return {kind:'complete',result:{kind:'historyPage',threadId:op.threadId,items:op.threadId === 'fork-thread' ? [{id:'fork-row',seq:0,type:'assistant',content:'answer',toolFlowId:'turn-two'}] : [],openItems:[]}};
    if (op.kind === 'forkThread' && state.stage === 'turns') {
      if (!reply.value.data.some(turn=>turn.id === op.turnId && turn.status !== 'inProgress')) return {kind:'refused',reason:{code:'provider_refused',message:'Selected turn unavailable'},beforeAcceptance:true};
      return {kind:'continue',plan:{action:{kind:'request',call:{method:'thread/fork',params:{threadId:op.sourceThreadId,lastTurnId:op.turnId}}},state:{stage:'fork'}},beforeAcceptance:false};
    }
    if (op.kind === 'forkThread' && state.stage === 'fork' && reply.value.thread.id === 'fork-thread') return {kind:'complete',result:{kind:'threadForked',sourceThreadId:op.sourceThreadId,threadId:'fork-thread',turnId:op.turnId}};
    return {kind:'refused',reason:{code:'provider_refused',message:'Unexpected fork fixture operation'}};
  },
  runtimeReduce(ctx, state, frames) { return {state:null,events:[]}; }
};
"#;
        fixture.service.agent_registry.register_provider(Box::new(
            codeterm_plugin::js_runtime::JsProvider::new(
                manifest,
                Arc::new(
                    codeterm_plugin::js_runtime::PluginVm::from_source(PROVIDER, source.into())
                        .unwrap(),
                ),
            ),
        ));
        let launch_service = fixture.service.clone();
        let launch_tab = source_tab_id.clone();
        tokio::task::spawn_blocking(move || {
            crate::service::agent_runtime::transport::launch(
                &launch_service,
                PROVIDER,
                &launch_tab,
                json!({}),
            )
        })
        .await
        .unwrap()
        .unwrap();
        let source_session = engine::for_tab(&source_tab_id).unwrap();
        source_session.cache.lock().reconcile(ChatMsg {
            id: "turn-two-row".into(),
            tool_flow_id: Some("turn-two".into()),
            ..Default::default()
        });
        let source_context = source_session.context.lock().clone();
        let source_history = source_session.cache.lock().snapshot();
        let result = operate(
            &fixture.service,
            &source_tab_id,
            ThreadHistoryRequest {
                action: RuntimeThreadHistoryAction::Fork,
                turn_id: "turn-two".into(),
                confirmed: false,
                binding: Some(ThreadHistoryBinding {
                    thread_id: source_context.thread_id.clone().unwrap(),
                    binding_nonce: source_context.binding_nonce.clone(),
                    epoch: source_context.epoch,
                    account_id: None,
                    launch_profile: None,
                    installation_id: None,
                }),
            },
        )
        .await
        .unwrap();
        let forked_tab_id = result["tabId"].as_str().unwrap().to_string();
        cleanup.tabs.push(forked_tab_id.clone());
        let child_session = engine::for_tab(&forked_tab_id).unwrap();
        let child_context = child_session.context.lock().clone();
        let source_process = source_session.process.lock().clone().unwrap();
        let child_process = child_session.process.lock().clone().unwrap();
        let mux = fixture.service.mux.read();
        let fork_thread_bindings = mux
            .snapshot()
            .tabs
            .values()
            .filter(|tab| tab.agent_session_id.as_deref() == Some("fork-thread"))
            .count();

        assert_eq!(child_context.thread_id.as_deref(), Some("fork-thread"));
        assert_eq!(child_context.tab_id, forked_tab_id);
        assert_ne!(child_context.binding_nonce, source_context.binding_nonce);
        assert_ne!(Arc::as_ptr(&source_process), Arc::as_ptr(&child_process));
        assert_eq!(fork_thread_bindings, 1);
        assert_eq!(
            source_session.context.lock().thread_id,
            source_context.thread_id
        );
        assert_eq!(
            source_session.context.lock().binding_nonce,
            source_context.binding_nonce
        );
        assert_eq!(source_session.cache.lock().snapshot(), source_history);
        drop(mux);
        drop(cleanup);
    }

    struct RuntimeCleanup {
        service: crate::service::ServiceContext,
        tabs: Vec<String>,
    }

    impl Drop for RuntimeCleanup {
        fn drop(&mut self) {
            for tab in &self.tabs {
                let _ = engine::stop_blocking(&self.service, tab);
            }
            crate::service::session_persist::stop_worker(&self.service)
                .expect("stop fork runtime persistence worker");
        }
    }

    #[test]
    fn fork_binding_is_new_and_source_binding_is_unchanged() {
        let source = binding();
        assert!(fork_binding_valid(
            &source,
            &source,
            "fork-thread",
            "fork-tab",
            "source-tab",
            "/work/project",
            Some("/work/project"),
            Some("fork-nonce")
        ));
        assert!(!fork_binding_valid(
            &source,
            &source,
            "source-thread",
            "fork-tab",
            "source-tab",
            "/work/project",
            Some("/work/project"),
            Some("fork-nonce")
        ));
        let mut stale = source.clone();
        stale.epoch += 1;
        assert!(!fork_binding_valid(
            &source,
            &stale,
            "fork-thread",
            "fork-tab",
            "source-tab",
            "/work/project",
            Some("/work/project"),
            Some("fork-nonce")
        ));
        assert!(!fork_binding_valid(
            &source,
            &source,
            "fork-thread",
            "fork-tab",
            "source-tab",
            "/work/project",
            Some("/work/other"),
            Some("fork-nonce")
        ));
    }

    #[test]
    fn revert_requires_owner_confirmation_and_exact_current_binding() {
        let capability = codeterm_plugin::agent_runtime::RuntimeThreadHistoryCapability {
            actions: vec![RuntimeThreadHistoryAction::Revert],
        };
        let mut request = ThreadHistoryRequest {
            action: RuntimeThreadHistoryAction::Revert,
            turn_id: "turn-two".into(),
            confirmed: false,
            binding: Some(binding()),
        };
        assert!(authorize(&request, &capability, &binding()).is_err());
        request.confirmed = true;
        assert!(authorize(&request, &capability, &binding()).is_ok());
        let mut foreign = binding();
        foreign.thread_id = "foreign-thread".into();
        request.binding = Some(foreign);
        assert!(authorize(&request, &capability, &binding()).is_err());
        let mut stale = binding();
        stale.epoch += 1;
        request.binding = Some(stale);
        assert!(authorize(&request, &capability, &binding()).is_err());
    }

    #[test]
    fn revert_history_changes_only_after_matching_provider_evidence() {
        let mut cache = ItemCache::default();
        for (id, turn_id) in [
            ("turn-one", "turn-one"),
            ("turn-two", "turn-two"),
            ("turn-three", "turn-three"),
        ] {
            cache.reconcile(ChatMsg {
                id: id.into(),
                tool_flow_id: Some(turn_id.into()),
                ..Default::default()
            });
        }
        let before = cache.snapshot();
        assert!(truncate_after_evidence(&mut cache, "turn-two", "source-thread", None).is_err());
        assert_eq!(cache.snapshot(), before);
        assert!(truncate_after_evidence(
            &mut cache,
            "turn-two",
            "source-thread",
            Some("foreign-thread")
        )
        .is_err());
        assert_eq!(cache.snapshot(), before);
        assert!(truncate_after_evidence(
            &mut cache,
            "turn-two",
            "source-thread",
            Some("source-thread")
        )
        .is_ok());
        assert_eq!(
            cache
                .snapshot()
                .iter()
                .map(|row| row.id.as_str())
                .collect::<Vec<_>>(),
            vec!["turn-one", "turn-two"]
        );
    }
}

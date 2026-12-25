pub(crate) use super::transcript::closed_rows as closed_transcript_rows;
pub(crate) use super::transcript::persisted as persisted_transcript;
pub(crate) use super::transcript::retained as retained_transcript;
#[cfg(test)]
pub(crate) use super::transcript::{persist as persist_transcript, restore as restore_transcript};
use super::{
    model::{self, ItemCache, RuntimeFailure, RuntimePhase, RuntimeState},
    process::Process,
    process_slot::ProcessSlot,
};
use crate::lock_hold::TimedMutex;
use crate::service::MuxEmitCause;
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::*;
use parking_lot::Mutex;
#[cfg(test)]
pub(crate) use resume::load as resume_for_test;
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock},
    time::Duration,
};

mod account_check;
#[cfg(any(test, feature = "test-support"))]
pub use recovery::ensure_locked;
mod accounts;
mod credential_stamp;
pub(super) use credential_stamp::changed as credentials_changed;
pub(super) use credential_stamp::CredentialStamp;
#[cfg(test)]
pub(crate) use recovery::TestProcessFactory;
pub(super) mod recovery;
mod retirement;
pub(crate) use retirement::stop_removed_provider;
use retirement::stop_session;
pub use retirement::{stop_switch_source_blocking, SwitchRetirementOutcome};
mod session;
pub use session::{OutstandingRequest, Session};

static SESSIONS: LazyLock<Mutex<HashMap<String, Arc<Session>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub fn requested(svc: &ServiceContext, provider: &str) -> bool {
    svc.agent_registry
        .with_provider(provider, |provider| provider.agent_runtime().is_some())
        .unwrap_or(false)
}
pub fn for_tab(tab: &str) -> Option<Arc<Session>> {
    SESSIONS.lock().get(tab).cloned()
}
pub(crate) fn recovering(tab: &str) -> bool {
    for_tab(tab).is_some_and(|session| session.recovery.active())
}
pub(crate) fn cancel_recovery_for_stop(tab: &str) -> bool {
    for_tab(tab).is_some_and(|session| session.recovery.cancel_for_stop_session(&session))
}
pub(crate) use recovery::{clear_person_stop, is_person_stop, note_send_admission, person_stopped};
pub(super) fn all_sessions() -> Vec<(String, Arc<Session>)> {
    SESSIONS
        .lock()
        .iter()
        .map(|(tab, session)| (tab.clone(), session.clone()))
        .collect()
}

#[cfg(test)]
pub(crate) use accounts::ensure_expected;
pub(crate) use accounts::{account_boundary_ready, account_trial_idle, ExpectedEnsureOutcome};
pub use accounts::{ensure_with_invocation, launch_switch_target, reserve_switch_launch};
#[cfg(any(test, feature = "test-support"))]
pub(crate) use accounts::{expected_launch_commit, ExpectedLaunchCommit};

pub(super) fn login_pending_session(
    svc: &ServiceContext,
    tab: &str,
    error: RuntimeFailure,
) -> Result<Arc<Session>, RuntimeFailure> {
    if matches!(error, RuntimeFailure::SignInRequired) {
        if let Some(session) = for_tab(tab) {
            validate_binding(svc, &session)?;
            return Ok(session);
        }
    }
    Err(error)
}

#[path = "engine/backfill.rs"]
pub(super) mod backfill;

mod icons;
pub use icons::refresh_provider_profile_icons;
#[path = "engine/launch.rs"]
mod launch;
mod resume;
pub(super) use launch::{is_unused_thread, verify_restarted_thread};
use launch::{require_launch_authority, validate_loaded_settings, validate_restored_arguments};

#[cfg(any(test, feature = "test-support"))]
#[path = "engine/test_support.rs"]
pub mod test_support;

pub fn stop_blocking(svc: &ServiceContext, tab: &str) -> Result<(), String> {
    stop_blocking_with(svc, tab, None)
}

pub(crate) fn stop_confirmed_blocking(
    svc: &ServiceContext,
    tab: &str,
    session: Arc<Session>,
) -> Result<(), String> {
    stop_blocking_with(svc, tab, Some(session))
}

fn stop_blocking_with(
    svc: &ServiceContext,
    tab: &str,
    expected: Option<Arc<Session>>,
) -> Result<(), String> {
    if let Some(expected) = expected.as_ref() {
        if !for_tab(tab)
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, expected))
        {
            return Err(RuntimeFailure::Superseded.to_string());
        }
    }
    super::login::close_cli(tab);
    if expected.is_none() && for_tab(tab).is_none() {
        return Ok(());
    }
    let finish = || {
        crate::async_runtime::block_on(async {
            match expected {
                Some(session) => stop_session(svc, tab, session).await,
                None => stop(svc, tab).await,
            }
        })
    };
    match tokio::runtime::Handle::try_current() {
        Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(finish)
        }
        Ok(_) => Err("Runtime stop requires async stop on a current-thread executor".into()),
        Err(_) => finish(),
    }
}

pub fn shutdown_blocking(svc: &ServiceContext) -> Result<(), String> {
    let sessions: Vec<_> = SESSIONS
        .lock()
        .iter()
        .map(|(tab, session)| (tab.clone(), session.clone()))
        .collect();
    let owned: Vec<_> = sessions
        .into_iter()
        .filter(|(id, session)| {
            let context = session.context.lock().clone();
            svc.mux.read().get_tab(id).is_some_and(|tab| {
                tab.agent_type.as_deref() == Some(session.provider.as_str())
                    && tab.session_binding_nonce.as_deref() == Some(context.binding_nonce.as_str())
            })
        })
        .collect();
    #[cfg(debug_assertions)]
    log::debug!(
        "[runtime-policy] phase=runtime_shutdown owned_sessions={}",
        owned.len()
    );
    let finish = || {
        crate::async_runtime::block_on(async {
            let mut stops = tokio::task::JoinSet::new();
            for (tab, session) in owned {
                let svc = svc.clone();
                stops.spawn(async move { stop_session(&svc, &tab, session).await });
            }
            let mut errors = Vec::new();
            let result = tokio::time::timeout(Duration::from_secs(30), async {
                while let Some(result) = stops.join_next().await {
                    match result {
                        Ok(Ok(())) => {}
                        Ok(Err(error)) => errors.push(error),
                        Err(error) => errors.push(error.to_string()),
                    }
                }
            })
            .await;
            if result.is_err() {
                errors.push("Runtime shutdown deadline exceeded".into());
            }
            #[cfg(debug_assertions)]
            log::debug!(
                "[runtime-policy] phase=runtime_shutdown_complete success={}",
                errors.is_empty()
            );
            if errors.is_empty() {
                Ok(())
            } else {
                Err(errors.join("; "))
            }
        })
    };
    match tokio::runtime::Handle::try_current() {
        Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(finish)
        }
        Ok(_) => Err("Runtime shutdown requires a multithread or blocking executor".into()),
        Err(_) => finish(),
    }
}

pub async fn stop(svc: &ServiceContext, tab: &str) -> Result<(), String> {
    let Some(session) = for_tab(tab) else {
        cancel_stop_retry(svc, tab);
        return Ok(());
    };
    stop_session(svc, tab, session).await
}

fn cancel_stop_retry(svc: &ServiceContext, tab: &str) {
    if let Err(error) = super::capacity_retry::cancel(svc, tab) {
        log::warn!("[runtime-retry] queued retry cleanup failed for {tab}: {error}");
    }
}

pub(in crate::service::agent_runtime) use accounts::{ensure_addressed, ensure_for_stop};

pub async fn ensure(svc: &ServiceContext, tab: &str) -> Result<Arc<Session>, RuntimeFailure> {
    accounts::ensure(svc, tab, None).await
}

pub(crate) async fn ensure_if_not_stopped(
    svc: &ServiceContext,
    tab: &str,
) -> Result<Arc<Session>, RuntimeFailure> {
    accounts::ensure_if_not_stopped(svc, tab).await
}

pub(crate) async fn ensure_expected_observed(
    svc: &ServiceContext,
    tab: &str,
    expected_nonce: &str,
    fork: Option<(&str, &str)>,
) -> ExpectedEnsureOutcome {
    accounts::ensure_expected_observed(svc, tab, expected_nonce, fork).await
}

pub(super) async fn ensure_fork(
    svc: &ServiceContext,
    tab: &str,
    source_thread_id: &str,
    turn_id: &str,
) -> Result<Arc<Session>, RuntimeFailure> {
    accounts::ensure(
        svc,
        tab,
        Some((source_thread_id.to_string(), turn_id.to_string())),
    )
    .await
}

async fn ensure_scoped(
    svc: &ServiceContext,
    tab: &str,
    fork: Option<(String, String)>,
    expected_nonce: Option<String>,
    original: Option<crate::multiplexer::types::Tab>,
    acquisition: Option<Arc<accounts::ExpectedAcquisition>>,
    mode: accounts::EnsureMode,
) -> Result<Arc<Session>, RuntimeFailure> {
    check_expected_nonce(svc, tab, expected_nonce.as_deref())?;
    let switch_launch = crate::service::messenger::switch_handoff::launch_authority(svc, tab);
    if let Some(authority) = &switch_launch {
        authority
            .validate(svc)
            .map_err(|_| RuntimeFailure::Superseded)?;
    }
    if svc
        .mux
        .read()
        .get_tab(tab)
        .is_some_and(|target| target.frozen)
    {
        return Err(RuntimeFailure::Refused(
            "Tab is sleeping; open or address it to wake".into(),
        ));
    }
    let restored = super::restore::tab_expected(svc, tab, expected_nonce.as_deref());
    check_expected_nonce(svc, tab, expected_nonce.as_deref())?;
    restored.map_err(RuntimeFailure::Refused)?;
    require_launch_authority(svc, tab)?;
    let (provider, account, thread, nonce, config, cwd, saved_state) = {
        let mux = svc.mux.read();
        let target = mux.get_tab(tab).ok_or(RuntimeFailure::Superseded)?;
        if expected_nonce
            .as_deref()
            .is_some_and(|nonce| target.session_binding_nonce.as_deref() != Some(nonce))
        {
            return Err(RuntimeFailure::Superseded);
        }
        if original
            .as_ref()
            .is_some_and(|expected| !accounts::account_authority_matches(expected, target))
        {
            return Err(RuntimeFailure::Superseded);
        }
        (
            target
                .agent_type
                .clone()
                .ok_or(RuntimeFailure::Superseded)?,
            crate::service::provider_accounts::selected_account(target).to_owned(),
            target.agent_session_id.clone(),
            target
                .session_binding_nonce
                .clone()
                .ok_or(RuntimeFailure::Superseded)?,
            target.agent_runtime_config.clone().unwrap_or(Value::Null),
            target.cwd.clone().filter(|cwd| !cwd.is_empty()).ok_or_else(|| {
                RuntimeFailure::Refused(
                    "The agent needs a working folder: start it in a workspace that has a folder, or pass --cwd".into(),
                )
            })?,
            target.agent_runtime_state.clone(),
        )
    };
    let invocation = codeterm_plugin::provider_account::current();
    if !super::super::provider_accounts::invocation_matches(
        invocation.as_deref(),
        &provider,
        &account,
    ) {
        return Err(RuntimeFailure::Superseded);
    }
    let prompt_service = svc.clone();
    let prompt_tab = tab.to_string();
    let prompt_nonce = expected_nonce.clone();
    let prompt = codeterm_plugin::js_runtime::spawn_blocking(move || {
        prompt_service.ensure_runtime_prompt_expected(&prompt_tab, prompt_nonce.as_deref())
    })
    .await
    .map_err(|error| RuntimeFailure::HookFailed(error.to_string()))?;
    check_expected_nonce(svc, tab, expected_nonce.as_deref())?;
    prompt.map_err(RuntimeFailure::Refused)?;
    if !super::requested_for_tab(svc, tab) {
        return Err(RuntimeFailure::Refused("Runtime capability absent".into()));
    }
    let mut retired_cli = false;
    let mut retired_session = None;
    let (session, config) = {
        let mux = svc.mux.read();
        mux.ensure_tab_membership_mutable(tab)
            .map_err(RuntimeFailure::Refused)?;
        let target = mux.get_tab(tab).ok_or(RuntimeFailure::Superseded)?;
        if expected_nonce
            .as_deref()
            .is_some_and(|nonce| target.session_binding_nonce.as_deref() != Some(nonce))
        {
            return Err(RuntimeFailure::Superseded);
        }
        if original
            .as_ref()
            .is_some_and(|expected| !accounts::account_authority_matches(expected, target))
        {
            return Err(RuntimeFailure::Superseded);
        }
        if !binding::matches_launch(target, &provider, &account, &nonce) {
            return Err(RuntimeFailure::Superseded);
        }
        if switch_launch
            .as_ref()
            .is_some_and(|authority| !authority.matches(target))
        {
            return Err(RuntimeFailure::Superseded);
        }
        let mut sessions = SESSIONS.lock();
        super::authority::mark_acquisition(svc, target);
        if let Some(acquisition) = &acquisition {
            acquisition.mark_acquired();
        }
        if sessions.get(tab).is_some_and(|session| {
            session.context.lock().binding_nonce != nonce
                || session.provider != provider
                || *session.account.lock() != account
                || session
                    .invocation
                    .lock()
                    .as_ref()
                    .map(|context| context.cache_key())
                    != invocation.as_ref().map(|context| context.cache_key())
        }) {
            if let Some(old) = sessions.remove(tab) {
                retired_cli = true;
                retired_session = Some(old);
            }
        }
        let config = if config["systemPrompt"].as_str().is_none() {
            target.agent_runtime_config.clone().unwrap_or(Value::Null)
        } else {
            config
        };
        let session = sessions
            .entry(tab.into())
            .or_insert_with(|| {
                let state =
                    retirement::initial_state(tab, &nonce, thread.clone(), saved_state.as_ref());
                Arc::new(Session {
                    capacity_retry: Mutex::new(Default::default()),
                    recovery: Default::default(),
                    update_generation: std::sync::atomic::AtomicU64::new(0),
                    update_recovery_available: std::sync::atomic::AtomicBool::new(false),
                    provider: provider.clone(),
                    account: TimedMutex::new("session.account", account.clone()),
                    invocation: Mutex::new(invocation.clone()),
                    adapter: Mutex::new(None),
                    controls_confirmation: Mutex::new(None),
                    control_changes: tokio::sync::watch::channel(()).0,
                    reverted_thread: Mutex::new(None),
                    completions: Mutex::new(Default::default()),
                    context: TimedMutex::new(
                        "session.context",
                        RuntimeContext {
                            restored_row_ordinal: None,
                            stream_window: None,
                            host_mcp: None,
                            client_bridges: None,
                            restricted_cli: None,
                            epoch: 0,
                            tab_id: tab.into(),
                            binding_nonce: nonce.clone(),
                            host_owned: crate::agent::DOMIOS_HOST_OWNED_CAPABILITIES,
                            thread_id: thread.clone(),
                            active_turn_id: None,
                            settings: super::model::settings_from_config(&config),
                            provider_settings: super::model::public_provider_settings(&config),
                            cwd: cwd.clone(),
                            host_version: codeterm_build_info::version().into(),
                            claimed_sends: Vec::new(),
                            active_turns: Vec::new(),
                            thread_parents: Vec::new(),
                            pending_request: None,
                        },
                    ),
                    state: TimedMutex::new("session.state", state),
                    cache: Mutex::new(ItemCache::default()),
                    auth: Mutex::new(RuntimeAuthState::Unknown),
                    login: TimedMutex::new("session.login", Default::default()),
                    credential_stamp: Mutex::new(None),
                    thread_loaded: std::sync::atomic::AtomicBool::new(false),
                    stream_progress: tokio::sync::watch::channel(0).0,
                    turn_requests: Mutex::new(HashMap::new()),
                    hook_state: Mutex::new(Value::Null),
                    maps: Mutex::new(super::events::RuntimeMaps::default()),
                    bookkeeping: Default::default(),
                    transcript_io: Default::default(),
                    prompts: Mutex::new(HashMap::new()),
                    prompts_cancelled: std::sync::atomic::AtomicBool::new(false),
                    process: ProcessSlot::new(None),
                    gate: tokio::sync::Semaphore::new(1),
                    initialization: super::initialize::Initialization::default(),
                    compaction: Mutex::new(Default::default()),
                    abort_note: Mutex::new(None),
                    history_retry: Mutex::new(None),
                    older_history: Default::default(),
                    pending_store_binding: Mutex::new(None),
                })
            })
            .clone();
        (session, config)
    };
    if let Some(old) = retired_session {
        let process = old.process.lock().clone();
        if let Some(process) = process {
            let cancelled = super::client_bridge::cancel_all(svc, &old, &process, true).await;
            process.finish().await?;
            cancelled?;
        }
        old.process.close();
    }
    if retired_cli {
        let cli_tab = tab.to_string();
        codeterm_plugin::js_runtime::spawn_blocking(move || super::cli_exception::revoke(&cli_tab))
            .await
            .map_err(|_| RuntimeFailure::Superseded)?
            .map_err(RuntimeFailure::Refused)?;
    }
    let (start_gen, cancellation, waiting_start) = session.recovery.begin_start(
        !account_check::running(&session),
        mode.respect_person_stop(),
    )?;
    // Before the shared account check, so a download never keeps other tabs waiting for it.
    let prepared = super::host_runtime::prepare(svc, tab, &session).await;
    let (permit, check) = if prepared.is_ok() {
        account_check::admit(svc, &session, cancellation.clone(), start_gen).await?
    } else {
        (account_check::gate(&session).await?, None)
    };
    check_expected_nonce(svc, tab, Some(&nonce))?;
    let result = match prepared {
        Ok(()) => {
            recovery::ensure(
                svc,
                tab,
                &config,
                &session,
                fork.as_ref(),
                cancellation,
                None,
                check,
                start_gen,
            )
            .await
        }
        Err(reason) => Err(reason),
    }
    .map_err(|reason| super::restore::refusal(svc, &session, saved_state.as_ref(), reason));
    if let Err(reason) = result {
        recovery::handle_ensure_failure(svc, tab, &session, &reason).await;
        return Err(reason);
    }
    drop((permit, waiting_start));
    mode.finish_ensure(svc, tab);
    Ok(session)
}

fn check_expected_nonce(
    svc: &ServiceContext,
    tab: &str,
    expected: Option<&str>,
) -> Result<(), RuntimeFailure> {
    if expected.is_some_and(|nonce| {
        !svc.mux
            .read()
            .get_tab(tab)
            .is_some_and(|current| current.session_binding_nonce.as_deref() == Some(nonce))
    }) {
        Err(RuntimeFailure::Superseded)
    } else {
        Ok(())
    }
}

#[allow(clippy::too_many_arguments)]
async fn start_locked(
    svc: &ServiceContext,
    tab: &str,
    provider: &str,
    config: &Value,
    session: &Arc<Session>,
    fork: Option<&(String, String)>,
    exact_resume: bool,
    check: &mut Option<account_check::Entry>,
) -> Result<(), RuntimeFailure> {
    let thread = session.context.lock().thread_id.clone();
    if exact_resume && thread.as_deref().is_none_or(str::is_empty) {
        return Err(RuntimeFailure::Superseded);
    }
    let saved = serde_json::to_value(session.state.lock().snapshot()).ok();
    launch::refused_start(tab, thread.as_deref(), saved.as_ref())?;
    if fork.is_some() && session.context.lock().thread_id.is_some() {
        return Err(RuntimeFailure::Refused(
            "Fork startup requires an unbound child runtime".into(),
        ));
    }
    let nonce = session.context.lock().binding_nonce.clone();
    {
        let mux = svc.mux.read();
        let target = mux.get_tab(tab).ok_or(RuntimeFailure::Superseded)?;
        if target.agent_type.as_deref() != Some(provider)
            || target.session_binding_nonce.as_deref() != Some(nonce.as_str())
        {
            return Err(RuntimeFailure::Superseded);
        }
        validate_restored_arguments(provider, Some(&target.restorable_launch))?;
    }
    let epoch = session.context.lock().epoch;
    if session.compaction.lock().held(epoch) {
        return Err(RuntimeFailure::Refused(
            "Context restoration pending or failed; sends held".into(),
        ));
    }
    let old = session.process.lock().clone();
    let live = session.adapter.lock().is_some()
        && old.as_ref().is_some_and(|process| {
            process.ended.borrow().is_none() && process.client.ended().borrow().is_none()
        });
    let mut force_respawn = live && super::login::billing_choice_changed(svc, session);
    if live && !force_respawn && matches!(session.state.lock().phase, RuntimePhase::Ready) {
        return validate_binding(svc, session);
    }
    let started = std::time::Instant::now();
    let mut spawned_ms = None;
    let owner = svc.clone();
    let target = tab.to_string();
    let settings = codeterm_plugin::js_runtime::spawn_blocking(move || {
        super::launch_options::restore_ctx(&owner, &target)
    })
    .await
    .map_err(|reason| RuntimeFailure::HookFailed(reason.to_string()))?
    .map_err(RuntimeFailure::Refused)?;
    let resolved_cwd = svc.mux.read().get_tab(tab).and_then(|tab| tab.cwd.clone());
    {
        let mut context = session.context.lock();
        (context.settings, context.provider_settings) = settings;
        if let Some(cwd) = resolved_cwd {
            context.cwd = cwd;
        }
    }
    crate::startup::boot_timing::mark(tab, None, "runtime_options_ready");
    let launch_context = session.context.lock().clone();
    let neighbor_reply = super::host_mcp::neighbor_reply(svc, provider, &launch_context)
        .await
        .map_err(RuntimeFailure::Refused)?;
    let (process, initialized_ms) = loop {
        let mut account_check = None;
        let old = session.process.lock().clone();
        let live = !force_respawn
            && session.adapter.lock().is_some()
            && old.as_ref().is_some_and(|process| {
                process.ended.borrow().is_none() && process.client.ended().borrow().is_none()
            });
        let process = if live {
            old.ok_or(RuntimeFailure::Superseded)?
        } else {
            if let Some(old) = old {
                let cancelled = super::client_bridge::cancel_all(svc, session, &old, true).await;
                old.finish().await?;
                cancelled?;
            }
            super::turn_requests::end_for_lifecycle(
                svc,
                session,
                "Runtime epoch replaced before the turn completion reply",
            )
            .await;
            let epoch = {
                let mut state = session.state.lock();
                state.binary_version = None;
                state.agent_name = None;
                state.icon_svg = None;
                state.begin()
            };
            *session.bookkeeping.lock() = Default::default();
            {
                let mut context = session.context.lock();
                context.epoch = epoch;
                context.client_bridges = None;
                context.host_mcp = None;
                context.claimed_sends.clear();
                context.pending_request = None;
                context.active_turn_id = None;
                context.active_turns.clear();
                context.thread_parents.clear();
            }
            session.stream_progress.send_replace(0);
            super::declared_controls::reset(session, epoch);
            session
                .thread_loaded
                .store(false, std::sync::atomic::Ordering::Release);
            *session.completions.lock() = Default::default();
            session.initialization.reset();
            super::login::forget(session);
            let before_restart = super::login::account_before_restart(svc, tab);
            {
                let mut login = session.login.lock();
                let loss = login.lost_subscription_scope.take();
                let authority = login.initial_auth_authority.take().or(before_restart);
                let chosen = login.chosen_billing.take();
                *login = Default::default();
                login.chosen_billing = chosen;
                login.lost_subscription_scope = loss;
                login.initial_auth_authority = authority;
            }
            *session.auth.lock() = RuntimeAuthState::Unknown;
            *session.credential_stamp.lock() = None;
            publish(svc, tab, session);
            let adapter = svc
                .agent_registry
                .provider_arc(provider)
                .ok_or(RuntimeFailure::Superseded)?;
            let capability = adapter.agent_runtime().ok_or(RuntimeFailure::Superseded)?;
            *session.adapter.lock() = Some(adapter.clone());
            let owner = svc.clone();
            let provider_id = provider.to_string();
            let cli_context = session.context.lock().clone();
            let restricted_cli = if neighbor_reply.is_some() {
                None
            } else {
                codeterm_plugin::js_runtime::spawn_blocking(move || {
                    super::cli_exception::prepare(&owner, &provider_id, &cli_context)
                })
                .await
                .map_err(|_| RuntimeFailure::Superseded)?
                .map_err(RuntimeFailure::Refused)?
            };
            session.context.lock().restricted_cli = restricted_cli;
            let context = session.context.lock().clone();
            let restricted_cli = context.restricted_cli.is_some();
            plan(session, &context, &RuntimeOperation::Initialize).await?;
            let owner = svc.clone();
            let target = tab.to_string();
            let provider_id = provider.to_string();
            let launch_nonce = context.binding_nonce.clone();
            let spawn_invocation = session.invocation.lock().clone();
            let scoped_reply = neighbor_reply.clone();
            let switch_launch =
                crate::service::messenger::switch_handoff::launch_authority(svc, tab);
            let (shared_check, lead) = account_check::begin(session, check.take());
            account_check = lead;
            let (process, host_mcp, declared_bridges, stamp, pending_store) =
                codeterm_plugin::js_runtime::spawn_blocking(move || {
                    #[cfg(test)]
                    if let Some(factory) = owner.try_ext::<recovery::TestProcessFactory>() {
                        return (factory.0)().map(|process| (process, None, None, None, None));
                    }
                    let nonce = launch_nonce;
                    let authority = LaunchAuthority::verify(
                        &owner,
                        RuntimeLaunchBinding {
                            tab_id: target.clone(),
                            provider_id: provider_id.clone(),
                            binding_nonce: nonce.clone(),
                        },
                    )
                    .map_err(|reason| RuntimeFailure::Refused(reason.to_string()))?;
                    let launch = super::launch_profile::resolve(
                        &owner,
                        &target,
                        &authority,
                        adapter.as_ref(),
                        &capability,
                    )?;
                    let cwd = owner
                        .mux
                        .read()
                        .get_tab(&target)
                        .and_then(|tab| tab.cwd.clone())
                        .ok_or_else(|| RuntimeFailure::SpawnFailed {
                            reason: "Runtime cwd missing".into(),
                        })?;
                    resume::prepare_startup_credential(&owner, &context);
                    let mut store = super::session_store::prepare_launch(
                        &owner,
                        &target,
                        &provider_id,
                        &nonce,
                        &launch,
                        spawn_invocation.as_deref(),
                    )?;
                    let mut env =
                        super::environment::compose(&owner, &target, &provider_id, &nonce)
                            .map_err(|reason| RuntimeFailure::SpawnFailed { reason })?;
                    env.extend(
                        store
                            .scope_sync(|| owner.model_provider_launch_env(&provider_id))
                            .map_err(|error| RuntimeFailure::SpawnFailed {
                                reason: error.to_string(),
                            })?,
                    );
                    super::environment::prepare_spawn(
                        &owner,
                        &target,
                        &launch,
                        &mut env,
                        restricted_cli,
                    )
                    .map_err(|reason| RuntimeFailure::SpawnFailed { reason })?;
                    store.apply_to_env(&mut env);
                    if let Some(answer) = shared_check {
                        env.insert("DOMIOS_RUNTIME_ACCOUNT_CHECK".into(), answer.to_string());
                    }
                    if !super::authority::verifies(&owner, &target, &provider_id, &nonce)
                        || !launch.verifies(&owner, &target)
                    {
                        return Err(RuntimeFailure::Superseded);
                    }
                    let host_mcp = super::host_mcp::prepare(
                        &owner,
                        capability.host_mcp.as_ref(),
                        scoped_reply.as_ref(),
                        &target,
                        &nonce,
                        &env,
                    )
                    .map_err(RuntimeFailure::Refused)?;
                    if let Some(authority) = &switch_launch {
                        authority
                            .validate(&owner)
                            .map_err(|_| RuntimeFailure::Superseded)?;
                    }
                    let stamp = credential_stamp::capture(
                        &owner,
                        &provider_id,
                        spawn_invocation.as_deref(),
                        Some(&cwd),
                    );
                    let pending_store = store.take_pending_binding();
                    super::process::spawn_with_env_removals(
                        &launch,
                        &cwd,
                        env,
                        store.removals(),
                        &target,
                        owner.configuration().agent.lower_agent_child_priority,
                    )
                    .map(|process| {
                        (
                            Arc::new(process),
                            host_mcp,
                            launch.capability.client_bridges.clone(),
                            stamp,
                            pending_store,
                        )
                    })
                })
                .await
                .map_err(|error| RuntimeFailure::SpawnFailed {
                    reason: error.to_string(),
                })??;
            if !session
                .process
                .install(process.clone(), |process| process.stop())
            {
                process.finish().await?;
                return Err(RuntimeFailure::Superseded);
            }
            *session.credential_stamp.lock() = stamp;
            *session.pending_store_binding.lock() = pending_store;
            session.context.lock().host_mcp = host_mcp;
            let bridge_context = session.context.lock().clone();
            let installed = codeterm_plugin::js_runtime::spawn_blocking(move || {
                super::client_bridge::install(&bridge_context, declared_bridges)
            })
            .await
            .map_err(|error| RuntimeFailure::HookFailed(error.to_string()))
            .and_then(|result| result.map_err(RuntimeFailure::Refused));
            match installed {
                Ok(installed) => session.context.lock().client_bridges = installed,
                Err(error) => {
                    process.finish().await?;
                    return Err(error);
                }
            }
            crate::startup::boot_timing::mark(tab, None, "runtime_spawned");
            spawned_ms = Some(started.elapsed().as_millis());
            *session.hook_state.lock() = Value::Null;
            session.prompts.lock().clear();
            super::subscriber::start(
                svc.clone(),
                provider.into(),
                session.clone(),
                process.clone(),
            );
            process
        };
        session
            .initialization
            .ensure(|| async {
                super::transcript::restore(session).await?;
                let result = run(
                    svc,
                    provider,
                    session,
                    &process,
                    RuntimeOperation::Initialize,
                )
                .await?;
                session.state.lock().record_initialized(result)?;
                icons::start(svc, session);
                Ok(())
            })
            .await?;
        if let Some(lead) = account_check {
            lead.finish(session);
        }
        crate::startup::boot_timing::mark(tab, None, "runtime_initialized");
        let initialized_ms = started.elapsed().as_millis();
        super::login::account::settle_lost(&mut session.login.lock());
        if matches!(*session.auth.lock(), RuntimeAuthState::SignedOut) {
            let thread_id = session.context.lock().thread_id.clone();
            run(
                svc,
                provider,
                session,
                &process,
                RuntimeOperation::Control {
                    thread_id,
                    action: "auth".into(),
                    value: Value::Null,
                },
            )
            .await?;
            if matches!(*session.auth.lock(), RuntimeAuthState::SignedOut) {
                if live
                    && !force_respawn
                    && !super::login::has_live_pending(session)
                    && credential_stamp::changed(svc, session).await
                {
                    force_respawn = true;
                    continue;
                }
                return Err(RuntimeFailure::SignInRequired);
            }
        }
        break (process, initialized_ms);
    };
    let context = session.context.lock().clone();
    if context.thread_id.is_none()
        && svc
            .mux
            .read()
            .get_tab(tab)
            .is_some_and(|tab| tab.restored_from_snapshot)
    {
        return Err(RuntimeFailure::Refused(
            "Restored runtime thread identity missing".into(),
        ));
    }
    let implicit = fork.is_none()
        && context.thread_id.is_none()
        && svc.mux.read().get_tab(tab).is_some_and(|tab| {
            tab.agent_requested_model.is_none()
                && tab.restorable_launch.requested_model.is_none()
                && tab.agent_planned_model.is_none()
                && !tab.restored_from_snapshot
        })
        && crate::config::provider_config_from(&svc.configuration(), provider)
            .default_model
            .is_none_or(|model| model.trim().is_empty());
    super::model_unavailable::apply_remembered(svc, session, implicit).await?;
    let context = session.context.lock().clone();
    let requested_settings = context.settings.clone();
    let operation = resume::load_operation(&context, &config, neighbor_reply, fork)?;
    let fallback = super::model_unavailable::Fallback::new(implicit);
    session.state.lock().pending_load_notice = None;
    let result = super::model_unavailable::FALLBACK
        .scope(
            fallback.clone(),
            resume::load(svc, provider, session, &process, operation, exact_resume),
        )
        .await?;
    let context = session.context.lock().clone();
    let requested_settings = fallback.requested_settings(requested_settings, &context.settings);
    let (thread_id, settings, load_notice) = match (fork, result) {
        (
            Some((expected_source, expected_turn)),
            RuntimeResult::ThreadForked {
                source_thread_id,
                thread_id,
                turn_id,
            },
        ) if source_thread_id == *expected_source
            && turn_id == *expected_turn
            && thread_id != *expected_source =>
        {
            (thread_id, context.settings.clone(), None)
        }
        (
            None,
            RuntimeResult::ThreadLoaded {
                thread_id,
                settings,
            },
        ) => {
            #[cfg(debug_assertions)]
            if let Some(policy) = svc
                .mux
                .read()
                .get_tab(tab)
                .and_then(|tab| tab.restorable_launch.execution_sandbox.clone())
            {
                log::debug!(
                    "[runtime-policy] phase=thread_loaded tab={} epoch={} requested=({}) returned=({})",
                    context.tab_id,
                    context.epoch,
                    crate::service::execution_sandbox::runtime_policy_comparison(
                        &policy, &context.settings, &context.cwd
                    ),
                    crate::service::execution_sandbox::runtime_policy_comparison(
                        &policy, &settings, &context.cwd
                    )
                );
            }
            let notice =
                validate_loaded_settings(&requested_settings, &settings, |requested, reported| {
                    crate::service::session_model::session_model_matches(
                        &svc.agent_registry,
                        provider,
                        requested,
                        reported,
                    )
                })?;
            (thread_id, settings, notice)
        }
        _ => {
            return Err(RuntimeFailure::HookFailed(
                "Thread load result is invalid".into(),
            ));
        }
    };
    crate::startup::boot_timing::mark(tab, None, "thread_resumed");
    let resumed_ms = started.elapsed().as_millis();
    if context
        .thread_id
        .as_deref()
        .is_some_and(|bound| bound != thread_id)
    {
        return Err(RuntimeFailure::Superseded);
    }
    {
        let mut context = session.context.lock();
        context.thread_id = Some(thread_id.clone());
        context.settings = settings;
    }
    bind(
        svc,
        session,
        &thread_id,
        context.thread_id.is_none() && fork.is_none(),
    )?;
    let mut settings = session.context.lock().settings.clone();
    super::projections::controls(svc, session, settings.clone());
    settings.models = None;
    super::selections::persist_loaded(svc, session, &requested_settings, &settings)?;
    super::full_access::finish_load(svc, session, load_notice);
    publish_controls(svc, tab, session);
    if let Err(reason) = super::controls::refresh_service_tiers(svc, session).await {
        log::debug!("Runtime service tier catalogue unavailable: {reason}");
    }
    super::provider_commands::refresh(svc, session);
    let owner = svc.clone();
    let target = tab.to_string();
    let thread = thread_id.clone();
    let nonce = session.context.lock().binding_nonce.clone();
    let pending_store = session.pending_store_binding.lock().take();
    codeterm_plugin::js_runtime::spawn_blocking(move || {
        super::session_store::finalize_bound_tab(&owner, &target, &nonce, pending_store);
        owner.finalize_runtime_worker_session(&target, &thread, &nonce)?;
        crate::service::hook_session_binding::propagate_runtime_session(
            &owner, &target, &thread, &nonce,
        );
        crate::service::general_agent::persist_switched_tab_session(&owner.mux, &target, &thread);
        Ok::<(), String>(())
    })
    .await
    .map_err(|reason| RuntimeFailure::HookFailed(reason.to_string()))?
    .map_err(RuntimeFailure::HookFailed)?;
    let owner = svc.clone();
    let target = tab.to_string();
    let thread = thread_id.clone();
    let questions = codeterm_plugin::js_runtime::spawn_blocking(move || {
        owner
            .pending_delivery_payloads
            .user_sends
            .runtime_questions(&target, &thread)
    })
    .await
    .map_err(|reason| RuntimeFailure::HookFailed(reason.to_string()))?
    .map_err(RuntimeFailure::HookFailed)?;
    super::question_delivery::publish(svc, tab, session, questions)
        .map_err(RuntimeFailure::HookFailed)?;
    let remote_history = session
        .adapter
        .lock()
        .as_ref()
        .and_then(|adapter| adapter.agent_runtime())
        .is_some_and(|capability| {
            capability
                .request_methods
                .get("readHistory")
                .is_some_and(|methods| !methods.is_empty())
        });
    session.older_history.clear();
    let generation = {
        let mut checkpoint = session.history_retry.lock();
        *checkpoint = None;
        if remote_history {
            session.cache.lock().begin_backfill()
        } else {
            session.cache.lock().begin_cached_backfill()
        }
    };
    let mut port = backfill::RpcPort::new(svc, session, &process, tab, &thread_id);
    let mut replay = backfill::Replay::new(context.epoch, generation, &thread_id);
    let history_adapter = session.adapter.lock().clone();
    let history_cwd = context.cwd.clone();
    let history_thread = thread_id.clone();
    let (history_svc, history_tab) = (svc.clone(), tab.to_owned());
    let stored_history = codeterm_plugin::js_runtime::spawn_blocking(move || {
        history_adapter.is_some_and(|adapter| {
            crate::service::tab_chat::runtime_stored::readable(
                &history_svc,
                &history_tab,
                adapter.as_ref(),
                &history_cwd,
                &history_thread,
            )
        })
    })
    .await
    .map_err(|reason| RuntimeFailure::HookFailed(reason.to_string()))?;
    log::debug!("[chat_backfill] tab={tab} thread={thread_id} stored_history={stored_history}");
    if stored_history {
        session.cache.lock().bound_rereadable();
        replay.bound_startup();
    }
    let first = if remote_history {
        replay.first(session, &mut port).await
    } else {
        replay.done = true;
        Ok(())
    };
    if let Err(reason) = first {
        session
            .cache
            .lock()
            .finish_backfill(generation, model::HistoryBackfill::Failed);
        return Err(reason);
    }
    let first_page_ms = started.elapsed().as_millis();
    session
        .thread_loaded
        .store(true, std::sync::atomic::Ordering::Release);
    super::model_unavailable::FALLBACK
        .scope(
            fallback,
            super::bootstrap::finish_launch(svc, session, &process, exact_resume),
        )
        .await?;
    if !exact_resume {
        super::owned_context::inject_abort_note(svc, session, &process, &thread_id).await;
    }
    if !session.state.lock().load(context.epoch, &thread_id) {
        return Err(RuntimeFailure::Superseded);
    }
    binding::clear_restored(svc, tab, &context.binding_nonce, &thread_id);
    crate::startup::boot_timing::mark(tab, None, "runtime_ready");
    let reopen = backfill::Reopen {
        started,
        spawned_ms,
        initialized_ms,
        resumed_ms,
        first_page_ms,
        ready_ms: started.elapsed().as_millis(),
    };
    if replay.done {
        backfill::finish(&port, &replay, Ok(()), &reopen);
    } else {
        publish(svc, tab, session);
        backfill::continue_in_background(port, replay, reopen);
    }
    svc.emit_state_changed(MuxEmitCause::TabLifecycle);
    svc.on_turn_resume_binding_changed(tab);
    let _ = process.capture_session_baseline().await;
    process.background_changed.notify_one();
    Ok(())
}

mod operation;
pub(super) use operation::plan;
pub use operation::run;
pub(super) use operation::run_auth_probe;
#[cfg(test)]
pub(crate) use operation::run_submit;
pub(super) use operation::run_submit_with_guard;
pub(crate) use operation::run_submit_with_origin;

pub(crate) fn record_completed_turn(session: &Session, thread: &str, turn: Option<&str>) {
    if let Some(turn) = turn {
        session.completions.lock().record(thread, turn);
        session.control_changes.send_replace(());
    }
}

mod binding;
use binding::bind;
#[cfg(test)]
use binding::commit_runtime_binding;
pub(in crate::service) use binding::validate_restart_binding;
pub use binding::{conversation_unavailable, session_load_refused, validate_binding};

mod status;
pub use status::has_live_bound_session;
pub(super) use status::snapshot;

mod publication;
pub use publication::publish;
pub(super) use publication::{publish_controls, publish_degraded};

#[cfg(test)]
#[path = "engine/tests.rs"]
pub mod tests;

#[cfg(any(test, feature = "test-support"))]
pub mod sync_fixture;

#[cfg(any(test, feature = "test-support"))]
pub use publication::hold_publication_for_test;

use super::*;
use crate::service::general_agent::session_contract::{LaunchOwnership, TabLaunch};
use crate::service::spawn::{AgentSpawnSpec, ChatBackendLaunchMetadata};
use crate::service::tab_chat::runtime_stored::bootstrap_origin;
use crate::service::MuxEmitCause;

fn is_same_runtime_target(
    tab_provider: Option<&str>,
    tab_profile: Option<&str>,
    target_provider: &str,
    configured_profile: Option<&str>,
) -> bool {
    let same_provider = tab_provider == Some(target_provider);
    let same_profile = tab_profile == configured_profile
        || (configured_profile.is_none() && tab_profile.is_some());
    same_provider && same_profile
}

pub(super) fn start_main(
    svc: &crate::ServiceState,
    mux: &crate::MuxState,
    config: &crate::config::ConfigState,
    general_config: &crate::config::schema::GeneralAgentConfig,
    provider: &str,
    permission_bypass: bool,
    resume_enabled: bool,
    allow_bootstrap: bool,
) {
    let target = {
        let m = mux.read();
        m.resolve_tab_id(GENERAL_ALIAS)
            .and_then(|id| m.get_tab(&id).cloned())
    };
    let Some(tab) = target else {
        log::error!("[general-agent] Runtime launch requires the General tab");
        return;
    };
    let _claim = match AutomaticLaunchClaim::acquire(mux, &tab.id) {
        Ok(claim) => claim,
        Err(error) => {
            fail_general_agent_start(svc, mux, &tab.id, &error);
            return;
        }
    };
    // A General on the person's own access settings keeps them; that is no change to restart for.
    let own_access = crate::service::agent_runtime::own_access::applies(&tab, provider);
    let permission_bypass = if own_access {
        tab.auto_approve
    } else {
        permission_bypass
    };
    let configured_profile = general_config
        .launch_profile
        .as_deref()
        .map(str::trim)
        .filter(|profile| !profile.is_empty());
    let tab_profile = crate::service::agent_runtime::launch_profile::of_tab(&tab);
    let same_target = is_same_runtime_target(
        tab.agent_type.as_deref(),
        tab_profile.as_deref(),
        provider,
        configured_profile,
    );
    let effective_profile = if same_target {
        configured_profile.or(tab_profile.as_deref())
    } else {
        configured_profile
    };
    if same_target && tab.auto_approve != permission_bypass {
        if let Err(reason) = crate::service::agent_runtime::engine::stop_blocking(svc, &tab.id) {
            fail_general_agent_start(svc, mux, &tab.id, &reason);
            return;
        }
    }
    let force_fresh = state::take_fresh_session_requirement();
    if same_target && !force_fresh && tab.auto_approve == permission_bypass {
        let loaded =
            crate::service::agent_runtime::engine::for_tab(&tab.id).is_some_and(|session| {
                crate::service::agent_runtime::engine::validate_binding(svc, &session).is_ok()
                    && matches!(
                        session.state.lock().phase,
                        crate::service::agent_runtime::model::RuntimePhase::Ready
                    )
            });
        if loaded {
            svc.emit_boot_stage(&tab.id, BootStage::AgentReady, None);
            return;
        }
    }
    if !same_target {
        if let (Some(prev_provider), Some(prev_session)) =
            (tab.agent_type.as_deref(), tab.agent_session_id.as_deref())
        {
            if !prev_session.is_empty() {
                state::persist_session_id_for_profile(
                    prev_provider,
                    tab_profile.as_deref(),
                    prev_session,
                );
            }
        }
        if let Err(reason) = crate::service::agent_runtime::engine::stop_blocking(svc, &tab.id) {
            fail_general_agent_start(svc, mux, &tab.id, &reason);
            return;
        }
    }
    if let Some(pty_id) = tab.pty_id.as_deref() {
        if let Err(reason) = terminate_pty_before_relaunch(&svc.pty, &svc.screen_state, pty_id) {
            fail_general_agent_start(svc, mux, &tab.id, &reason);
            return;
        }
        svc.pty_ownership.release_pty(pty_id);
    }
    let plan = general_agent_session_plan(
        resume_enabled,
        force_fresh,
        tab.agent_session_id.filter(|_| same_target),
    );
    let session_id = match plan {
        GeneralAgentSessionPlan::Restore(id) => Some(id),
        GeneralAgentSessionPlan::Discover => {
            let exclude = mux.read().other_session_ids(&tab.id);
            state::load_session_record_for_profile(
                &svc.agent_registry,
                provider,
                effective_profile,
                &general_dir().to_string_lossy(),
                &exclude,
            )
            .map(|stored| stored.session_id)
        }
        GeneralAgentSessionPlan::FirstRunFresh | GeneralAgentSessionPlan::ConfiguredFresh => {
            if let Err(reason) = crate::service::agent_runtime::engine::stop_blocking(svc, &tab.id)
            {
                fail_general_agent_start(svc, mux, &tab.id, &reason);
                return;
            }
            svc.rotate_session_binding_nonce(&tab.id);
            state::clear_session_id_for_profile(provider, effective_profile);
            None
        }
    };
    if same_target
        && tab.restored_from_snapshot
        && session_id.is_none()
        && !force_fresh
        && resume_enabled
    {
        fail_general_agent_start(
            svc,
            mux,
            &tab.id,
            "Restored General runtime thread identity missing",
        );
        return;
    }
    start(
        svc,
        mux,
        config,
        TabLaunch {
            tab_id: tab.id,
            session_id,
            provider,
            permission_bypass,
            ownership: LaunchOwnership::Main,
            allow_bootstrap,
            selection: super::super::session_contract::default_selection(general_config),
        },
    );
}

pub(super) fn start(
    svc: &crate::ServiceState,
    mux: &crate::MuxState,
    config: &crate::config::ConfigState,
    target: TabLaunch<'_>,
) {
    let tab_id = target.tab_id.clone();
    if let Err(error) = launch(svc, mux, config, target) {
        fail_general_agent_start(svc, mux, &tab_id, &error);
    }
}

fn launch(
    svc: &crate::ServiceState,
    mux: &crate::MuxState,
    config: &crate::config::ConfigState,
    target: TabLaunch<'_>,
) -> Result<(), String> {
    let TabLaunch {
        tab_id,
        session_id,
        provider,
        permission_bypass,
        ownership,
        allow_bootstrap,
        mut selection,
    } = target;
    let session_id = ownership.select_session(session_id);
    if session_id.is_none() {
        crate::service::execution_sandbox::enforce_delegation_ceiling(
            svc,
            &crate::service::SpawnAgentParams::default(),
            None,
        )?;
    }
    let permission_bypass = if session_id.is_some() {
        crate::service::permission_policy::permission_bypass_for_tab(svc, provider, &tab_id)?
            .is_some()
    } else {
        permission_bypass
    };
    if !selection.preset_args.is_empty() {
        return Err("Runtime General launch does not support preset CLI arguments".into());
    }
    let resuming = session_id.is_some();
    let cwd = general_dir().to_string_lossy().to_string();
    if ownership == LaunchOwnership::Main {
        let m = mux.read();
        let tab = m
            .get_tab(&tab_id)
            .ok_or("General runtime tab disappeared")?;
        selection =
            super::super::session_contract::main_launch_selection(provider, Some(tab), selection);
    }
    super::super::validate_general_agent_provider(
        &svc.agent_registry,
        provider,
        selection.launch_profile.as_deref(),
    )?;
    let resolution = crate::service::spawn::resolve_personal_chat_model_with_notice(
        &svc.configuration(),
        &svc.agent_registry,
        provider,
        selection.model.clone(),
        session_id.as_deref(),
    );
    crate::service::spawn::validate_agent_reasoning_effort(
        &svc.agent_registry,
        provider,
        resolution.model.as_deref(),
        selection.reasoning_effort.as_deref(),
    )?;
    let current_prompt = session_id.as_ref().and_then(|_| {
        mux.read()
            .get_tab(&tab_id)?
            .agent_runtime_config
            .as_ref()?
            .get("systemPrompt")?
            .as_str()
            .map(str::to_owned)
    });
    let prompt = instructions::render_resumed_system_prompt(
        current_prompt.as_deref(),
        svc.configuration().general_agent.capability_hints,
        provider,
        Some(&svc.mem),
    );
    let unused_thread = mux.read().get_tab(&tab_id).and_then(|tab| {
        retained_unused_thread(
            tab,
            provider,
            selection.launch_profile.as_deref(),
            session_id.as_deref(),
            &cwd,
        )
    });
    let opens_own_access = session_id.is_none()
        && unused_thread.is_none()
        && crate::service::agent_runtime::own_access::offered(svc, provider);
    svc.set_agent_session_id(&tab_id, session_id.clone());
    let nonce = svc.ensure_session_binding_nonce(&tab_id);
    let pad = svc.ensure_agent_pad(&tab_id)?;
    let credential = svc.mint_tab_credential(&tab_id, &nonce);
    let mut env = general_agent_env_vars(&tab_id, pad.env_value(), nonce, config, credential);
    env.extend(
        svc.model_provider_launch_env(provider)
            .map_err(|error| error.to_string())?,
    );
    let (account_id, account_namespace) = {
        let mut m = mux.write();
        let tab = m
            .get_tab_mut(&tab_id)
            .ok_or("General runtime tab disappeared")?;
        super::super::identity::apply_general_agent_kind(tab);
        tab.pty_id = None;
        tab.cwd = Some(cwd.clone());
        tab.provisioned_cwd = Some(cwd.clone());
        tab.auto_approve = permission_bypass;
        if opens_own_access {
            crate::service::agent_runtime::own_access::begin(tab, provider);
        }
        if let Some(profile) = selection
            .launch_profile
            .as_deref()
            .map(str::trim)
            .filter(|profile| !profile.is_empty())
        {
            tab.agent_runtime_config
                .get_or_insert_with(|| serde_json::json!({}))["launchProfile"] =
                serde_json::json!(profile);
        } else if let Some(runtime_cfg) = tab
            .agent_runtime_config
            .as_mut()
            .and_then(serde_json::Value::as_object_mut)
        {
            runtime_cfg.remove("launchProfile");
        }
        crate::service::spawn::persist_model_launch_identity(tab, None, &resolution);
        ownership.runtime_accounts(Some(tab))
    };
    let params = crate::service::SpawnAgentParams {
        agent: Some(provider.into()),
        account_id: account_id.clone(),
        account_namespace: account_namespace.clone(),
        existing_tab_id: Some(tab_id.clone()),
        role: Some("Manager".into()),
        role_profile: Some(super::super::GENERAL_AGENT_KIND.into()),
        cwd: Some(cwd.clone()),
        provisioned_cwd: Some(cwd.clone()),
        launch_profile: selection.launch_profile.clone(),
        model: resolution.requested_model.clone(),
        reasoning_effort: selection.reasoning_effort.clone(),
        system_prompt: Some(prompt.clone()),
        resume_session_id: session_id.clone(),
        skip_permissions: Some(permission_bypass),
        permission_bypass_authorization:
            crate::service::permission_policy::authorize_permission_bypass(
                &svc.agent_registry,
                provider,
                permission_bypass,
            ),
        ..Default::default()
    };
    let metadata = ChatBackendLaunchMetadata {
        owner_linkage: None,
        runtime_fork: None,
        agent: AgentSpawnSpec {
            provider: provider.into(),
            account_id,
            account_namespace,
            existing_tab_id: Some(tab_id.clone()),
            provisioned_cwd: Some(cwd),
            role: params.role.clone(),
            role_profile: params.role_profile.clone(),
            model: resolution.requested_model.clone(),
            reasoning_effort: selection.reasoning_effort.clone(),
            extra_env: env,
            resume_session_id: session_id,
            ..Default::default()
        },
        params,
    };
    let mut launch_config = runtime_config(
        prompt,
        resolution.model,
        selection.reasoning_effort,
        selection.launch_profile.clone(),
        permission_bypass,
    );
    if let Some(thread) = unused_thread {
        launch_config["unusedThreadId"] = serde_json::Value::String(thread);
    }
    svc.clear_tab_restored_flag(&tab_id);
    let bootstrap = if ownership.bootstrap() && allow_bootstrap && !resuming {
        let bootstrap = compose_startup_message(&svc.mem, &general_dir());
        prepare_bootstrap(svc, &tab_id, bootstrap.as_deref())?
    } else {
        None
    };
    svc.launch_chatbackend_runtime_existing(&tab_id, &metadata, launch_config)?;
    if crate::service::agent_runtime::engine::for_tab(&tab_id).is_some_and(|session| {
        matches!(
            session.state.lock().phase,
            crate::service::agent_runtime::model::RuntimePhase::LoginPending
        )
    }) {
        return Ok(());
    }
    if bootstrap.is_some_and(|send_id| svc.chat_send_ledger.status(&send_id).is_some()) {
        state::mark_bootstrap_dispatched();
    }
    let bound_session = mux
        .read()
        .get_tab(&tab_id)
        .and_then(|tab| tab.agent_session_id.clone())
        .ok_or("General runtime did not bind its thread")?;
    ownership.persist_session_id(
        provider,
        selection.launch_profile.as_deref(),
        &bound_session,
    );
    svc.emit_state_changed(MuxEmitCause::GeneralAgent);
    Ok(())
}

fn retained_unused_thread(
    tab: &crate::multiplexer::types::Tab,
    provider: &str,
    profile: Option<&str>,
    thread: Option<&str>,
    cwd: &str,
) -> Option<String> {
    let thread = thread?;
    let config = tab.agent_runtime_config.as_ref()?;
    (tab.protected
        && tab.restored_from_snapshot
        && tab.agent_type.as_deref() == Some(provider)
        && tab.agent_session_id.as_deref() == Some(thread)
        && matches!(
            &tab.backing,
            crate::multiplexer::types::TabBacking::ChatBackend { plugin_id, session_id }
                if plugin_id == provider && session_id == thread
        )
        && tab.session_binding_nonce.is_some()
        && tab.reported_session_binding_nonce == tab.session_binding_nonce
        && tab.cwd.as_deref() == Some(cwd)
        && tab.restorable_launch.account_id.is_none()
        && tab.restorable_launch.account_namespace.is_none()
        && config["launchProfile"].as_str() == profile
        && config["unusedThreadId"].as_str() == Some(thread)
        && config.get("switchExactResume").is_none()
        && config.get("usedThreadId").is_none())
    .then(|| thread.to_owned())
}

fn prepare_bootstrap(
    svc: &crate::service::ServiceContext,
    tab_id: &str,
    bootstrap: Option<&str>,
) -> Result<Option<String>, String> {
    if let Some(bootstrap) = bootstrap {
        if svc
            .mux
            .read()
            .get_tab(tab_id)
            .is_some_and(|tab| tab.pending_delivery.is_some())
        {
            return Ok(None);
        }
        let send_id = uuid::Uuid::new_v4().to_string();
        svc.create_pending_delivery_with_send_id(
            tab_id,
            crate::multiplexer::types::PendingDeliveryChannel::InteractiveInput,
            bootstrap,
            Some(&send_id),
        )
        .map_err(|error| error.to_string())?;
        bootstrap_origin::register(tab_id, &send_id, bootstrap);
        return Ok(Some(send_id));
    }
    Ok(None)
}

fn runtime_config(
    prompt: String,
    model: Option<String>,
    effort: Option<String>,
    launch_profile: Option<String>,
    permission_bypass: bool,
) -> serde_json::Value {
    let mut config = serde_json::json!({
        "systemPrompt": prompt,
        "model": model,
        "effort": effort,
        "mode": if permission_bypass { "full-access" } else { "auto-accept-edits" },
    });
    if let Some(profile) = launch_profile
        .as_deref()
        .map(str::trim)
        .filter(|profile| !profile.is_empty())
    {
        config["launchProfile"] = serde_json::json!(profile);
    }
    config
}

#[cfg(test)]
mod tests;

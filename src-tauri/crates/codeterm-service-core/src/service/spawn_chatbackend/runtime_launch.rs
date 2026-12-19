use super::super::ServiceContext;
use super::*;
use crate::agent::provider::SystemPromptDelivery;
use crate::agent::run_watcher::runtime_runs::CronRunAuthority;
use crate::service::MuxEmitCause;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RuntimeForkScope {
    pub(crate) source_thread_id: String,
    pub(crate) turn_id: String,
    pub(crate) assistant_cursor: bool,
    pub(crate) source_account_id: String,
    pub(crate) source_account_namespace: Option<String>,
    pub(crate) source_launch_profile: Option<String>,
    pub(crate) source_session_store: Option<crate::multiplexer::types::SessionStoreBinding>,
    pub(crate) source_installation_id: Option<String>,
    pub(crate) source_conversation_account: Option<serde_json::Value>,
}

thread_local! {
    static ACTIVE_RUNTIME_FORK_SCOPE: std::cell::RefCell<Option<RuntimeForkScope>> =
        const { std::cell::RefCell::new(None) };
}

pub(crate) fn with_runtime_fork_scope<R>(
    scope: Option<RuntimeForkScope>,
    f: impl FnOnce() -> R,
) -> R {
    struct Restore(Option<RuntimeForkScope>);
    impl Drop for Restore {
        fn drop(&mut self) {
            ACTIVE_RUNTIME_FORK_SCOPE.with(|slot| {
                *slot.borrow_mut() = self.0.take();
            });
        }
    }
    let prev =
        ACTIVE_RUNTIME_FORK_SCOPE.with(|slot| std::mem::replace(&mut *slot.borrow_mut(), scope));
    let _restore = Restore(prev);
    f()
}

pub(crate) fn current_runtime_fork_scope() -> Option<RuntimeForkScope> {
    ACTIVE_RUNTIME_FORK_SCOPE.with(|slot| slot.borrow().clone())
}

pub(super) fn apply_runtime_fork_config(
    config: &mut serde_json::Value,
    fork: Option<&crate::service::spawn::RuntimeForkLaunch>,
) -> Result<(), String> {
    let Some(fork) = fork else {
        return Ok(());
    };
    let cursor_mode = current_runtime_fork_scope().is_some_and(|scope| {
        scope.assistant_cursor
            && scope.source_thread_id == fork.source_thread_id
            && scope.turn_id == fork.turn_id
    });
    if cursor_mode {
        config
            .as_object_mut()
            .ok_or("Runtime fork config must be an object")?
            .insert("forkCursor".into(), serde_json::json!(fork.turn_id));
    }
    Ok(())
}

pub(super) fn apply_runtime_fork_tab_state(
    tab: &mut crate::multiplexer::types::Tab,
    fork: Option<&crate::service::spawn::RuntimeForkLaunch>,
    config: &serde_json::Value,
) {
    let Some(fork) = fork else {
        return;
    };
    let fork_scope = current_runtime_fork_scope().filter(|scope| {
        scope.source_thread_id == fork.source_thread_id && scope.turn_id == fork.turn_id
    });
    tab.fork_source_session_id = Some(fork.source_thread_id.clone());
    if let Some(scope) = fork_scope {
        tab.restorable_launch.conversation_account = scope.source_conversation_account;
        if let Some(store) = scope.source_session_store {
            tab.restorable_launch.session_store = Some(store);
        }
    }
    tab.agent_runtime_config = Some(config.clone());
}

/// What the first runtime turn carries: a system-prompt-capable provider already
/// holds the brief in its instructions, so it only receives the assigned-task starter.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum RuntimeFirstTurn {
    Starter(String),
    Task(String),
}

pub(super) fn stamp_chatbackend_launch_identity(
    tab: &mut crate::multiplexer::types::Tab,
    metadata: &crate::service::spawn::ChatBackendLaunchMetadata,
) {
    crate::service::spawn::stamp_launch_authority(tab, &metadata.params);
    let agent = &metadata.agent;
    tab.restorable_launch.account_id = agent.account_id.clone();
    tab.restorable_launch.account_namespace = agent.account_namespace.clone();
    tab.worker_id = agent.worker_id.clone();
    tab.provisioned_cwd = agent.provisioned_cwd.clone();
    tab.report_target_tab_id = agent.report_target_tab_id.clone();
    tab.spawned_by_tab_id = agent.spawned_by_tab_id.clone();
    tab.agent_type = Some(agent.provider.clone());
    tab.agent_planned_model = agent.planned_model.clone();
    tab.agent_requested_model = agent.model.clone();
    tab.agent_provider_resolved_model = agent.model.clone();
    crate::service::reasoning_effort::persist_launch_identity(
        tab,
        agent.planned_reasoning_effort.as_deref(),
        agent.reasoning_effort.as_deref(),
    );
}

pub(super) fn runtime_resume_thread(
    existing: Option<&str>,
    requested: Option<&str>,
) -> Result<Option<String>, String> {
    match (existing, requested) {
        (Some(existing), Some(requested)) if existing != requested => {
            Err("Runtime launch cannot replace the exact bound thread".into())
        }
        (Some(thread), _) | (None, Some(thread)) => Ok(Some(thread.into())),
        (None, None) => Ok(None),
    }
}

pub(super) fn runtime_pending_payload(
    existing: Option<&crate::multiplexer::types::PendingDeliveryRecord>,
    agent: &crate::service::spawn::AgentSpawnSpec,
    provider: Option<&dyn crate::agent::provider::AgentProvider>,
    system_prompt_delivery: Option<&SystemPromptDelivery>,
) -> Option<RuntimeFirstTurn> {
    if existing.is_some() {
        None
    } else {
        runtime_initial_payload(agent, provider, system_prompt_delivery)
    }
}

pub(super) fn runtime_initial_payload(
    agent: &crate::service::spawn::AgentSpawnSpec,
    provider: Option<&dyn crate::agent::provider::AgentProvider>,
    system_prompt_delivery: Option<&SystemPromptDelivery>,
) -> Option<RuntimeFirstTurn> {
    let task = agent
        .task
        .as_deref()
        .filter(|task| !task.trim().is_empty())?;
    let delivery = system_prompt_delivery
        .cloned()
        .or_else(|| provider.map(|provider| provider.system_prompt_delivery()));
    let instructions_capable = delivery.as_ref().is_some_and(|delivery| {
        matches!(
            crate::service::launch_delivery::mode_for_descriptor(delivery),
            crate::service::launch_delivery::LaunchDeliveryMode::SystemPrompt
        )
    });
    if instructions_capable {
        return Some(RuntimeFirstTurn::Starter(assigned_task_starter_turn(
            provider,
        )));
    }
    Some(RuntimeFirstTurn::Task(
        match agent.task_preamble.as_deref() {
            Some(preamble) => format!("{preamble}{task}"),
            None => task.into(),
        },
    ))
}

fn assigned_task_starter_turn(
    provider: Option<&dyn crate::agent::provider::AgentProvider>,
) -> String {
    let prompt = crate::agent::provider::StarterPrompt::AssignedTask;
    let text = crate::service::launch_delivery::assigned_task_starter(
        provider
            .and_then(|provider| provider.starter_prompt_text(prompt))
            .as_deref(),
    );
    crate::service::launch_delivery::mark_starter_prompt(prompt, text)
}

/// A session-only chatBackend already holds the brief in its openSession prompt
/// (`move_chatbackend_task_to_system_prompt`), so its first turn is the starter alone.
pub(super) fn chatbackend_session_first_turn(
    launch: &crate::service::spawn::ChatBackendLaunchMetadata,
    provider: Option<&dyn crate::agent::provider::AgentProvider>,
) -> Option<String> {
    if launch.owner_linkage.is_some() {
        return None;
    }
    let has_task = launch
        .agent
        .task
        .as_deref()
        .is_some_and(|task| !task.trim().is_empty());
    if !has_task && !launch.params.chatbackend_moved_task {
        return None;
    }
    Some(assigned_task_starter_turn(provider))
}

pub(super) fn bind_launch_prompt_layers(
    svc: &ServiceContext,
    tab: &str,
    config: &mut serde_json::Value,
    launch: Option<&crate::service::spawn::ChatBackendLaunchMetadata>,
    native: bool,
    session_config: bool,
) -> Result<Option<String>, String> {
    let mut system = launch
        .filter(|_| native)
        .and_then(|launch| launch.params.system_prompt.clone())
        .or_else(|| {
            native
                .then(|| {
                    config
                        .get("customPrompt")
                        .or_else(|| config.get("hostSystemPrompt"))
                        .and_then(|value| value.as_str())
                        .map(str::to_owned)
                })
                .flatten()
        });
    if let Some(launch) = launch.filter(|launch| launch.params.manager_bootstrap.is_some()) {
        let mut params = launch.params.clone();
        params.chatbackend_prompt_layers.get_or_insert_with(|| {
            crate::service::orchestrator::ChatBackendPromptLayers {
                host_system_prompt: config
                    .get("hostSystemPrompt")
                    .and_then(|value| value.as_str())
                    .map(str::to_owned),
                custom_prompt: config
                    .get("customPrompt")
                    .and_then(|value| value.as_str())
                    .map(str::to_owned),
            }
        });
        crate::service::orchestrator::bind_manager_launch_identity(svc, tab, &mut params)?;
        if let Some(host) = params
            .chatbackend_prompt_layers
            .as_ref()
            .and_then(|layers| layers.host_system_prompt.as_ref())
        {
            config["hostSystemPrompt"] = serde_json::json!(host);
        }
        if native {
            system = params.system_prompt;
        }
    }
    if !native {
        *config = crate::service::tab_transport_chat::chatbackend_context_config(
            config.take(),
            session_config,
        );
    }
    Ok(system)
}

/// The provider runtime start of a staged chatBackend tab, which a dispatch may run off its RPC thread.
pub(crate) struct ChatBackendRuntimeLaunch {
    pub(super) svc: ServiceContext,
    pub(super) plugin_id: String,
    pub(super) tab_id: String,
    pub(super) workspace_id: String,
    pub(super) config: serde_json::Value,
    pub(super) history_meta: serde_json::Value,
    pub(super) regenerable_runtime_prompt: bool,
    pub(super) native_system_prompt: Option<String>,
    pub(super) runtime_fork: Option<crate::service::spawn::RuntimeForkLaunch>,
    pub(super) emit_state_change: bool,
    pub(super) cron_owned: bool,
    pub(super) cron_owner: Option<CronRunAuthority>,
    /// Set only by a fresh session-only spawn; restore and reopen never carry one.
    pub(super) first_turn: Option<String>,
}

impl ChatBackendRuntimeLaunch {
    pub(crate) fn can_defer(&self) -> bool {
        self.runtime_fork.is_none()
    }

    pub(crate) fn run(self) -> Result<(), String> {
        self.run_with_auth(false)
    }

    pub(super) fn run_with_auth(self, require_signed_in: bool) -> Result<(), String> {
        let svc = self.svc;
        let runtime_boundary = std::sync::atomic::AtomicBool::new(false);
        if let Err(error) = svc.chatbackend_launch_with_context(
            self.plugin_id,
            self.tab_id.clone(),
            self.config,
            self.history_meta,
            LaunchContext {
                fork: self
                    .runtime_fork
                    .as_ref()
                    .map(|fork| (fork.source_thread_id.as_str(), fork.turn_id.as_str())),
                boundary: Some(&runtime_boundary),
                cron_owner: self.cron_owner.as_ref(),
                require_signed_in,
                regenerable_runtime_prompt: self.regenerable_runtime_prompt,
                native_system_prompt: self.native_system_prompt.as_deref(),
            },
        ) {
            if let Some(owner) = &self.cron_owner {
                if self.cron_owned && !runtime_boundary.load(std::sync::atomic::Ordering::Acquire) {
                    let _ = svc.run_watcher.fail_sealed_cron_launch(&svc, owner, &error);
                }
            }
            if self.cron_owner.is_none()
                && !self.cron_owned
                && (self.runtime_fork.is_some()
                    || !crate::service::agent_runtime::requested_for_tab(&svc, &self.tab_id))
            {
                svc.rollback_provisional_tab(&self.workspace_id, &self.tab_id);
                let _ = svc.revoke_agent_pad(&self.tab_id);
            }
            if self.emit_state_change {
                svc.emit_state_changed(MuxEmitCause::TabLifecycle);
            }
            return Err(error);
        }
        svc.record_kpi_tab_created(
            &self.tab_id,
            crate::agent::kpi_ledger::TabCreatedKind::Agent,
        );
        if let Some(turn) = self.first_turn.as_deref() {
            svc.deliver_chatbackend_first_turn(&self.tab_id, turn);
        }
        Ok(())
    }
}

impl ServiceContext {
    /// Binds the plan attempt before openSession freezes the session's host.exec
    /// environment, and returns the starter a fresh session-only launch delivers.
    pub(super) fn prepare_chatbackend_session_launch(
        &self,
        ws_id: &str,
        tab_id: &str,
        plugin_id: &str,
        launch: Option<&crate::service::spawn::ChatBackendLaunchMetadata>,
        watcher: bool,
        rollback: bool,
    ) -> Result<Option<String>, String> {
        let Some(launch) = launch else {
            return Ok(None);
        };
        if launch.params.task_launch_authority.is_some() {
            if let Err(error) = self.prepare_runtime_worker_binding(&launch.params, tab_id) {
                if rollback {
                    self.rollback_provisional_tab(ws_id, tab_id);
                    let _ = self.revoke_agent_pad(tab_id);
                }
                return Err(error);
            }
        }
        if watcher {
            return Ok(None);
        }
        let provider = self.agent_registry.provider_arc(plugin_id);
        Ok(chatbackend_session_first_turn(launch, provider.as_deref()))
    }

    /// Exactly one write through the bound session's send path; a refusal or an
    /// unconfirmed write is logged, never replayed, and leaves the open session intact.
    pub(super) fn deliver_chatbackend_first_turn(&self, tab_id: &str, turn: &str) {
        let Some((plugin_id, session_id)) = self.tab_chat_backing(tab_id) else {
            log::warn!("[spawn.chatbackend] first turn skipped tab={tab_id}: backing lost");
            return;
        };
        let input = crate::service::messenger::AgentInput::Launch(
            crate::service::messenger::LaunchBootstrap::new(turn),
        );
        if let Err(error) = self.chatbackend_send(&plugin_id, &session_id, &input) {
            log::warn!("[spawn.chatbackend] first turn not confirmed tab={tab_id}: {error}");
        }
    }
}

impl ServiceContext {
    pub(super) fn runtime_system_prompt_delivery(
        &self,
        provider_id: &str,
        provider: Option<&dyn crate::agent::provider::AgentProvider>,
    ) -> Option<SystemPromptDelivery> {
        provider
            .map(|provider| provider.system_prompt_delivery())
            .filter(|delivery| !matches!(delivery, SystemPromptDelivery::External))
            .or_else(|| {
                self.chatbackend_registry
                    .descriptor(provider_id)
                    .map(|descriptor| descriptor.system_prompt_delivery)
            })
    }

    pub(crate) fn prepare_chatbackend_runtime_launch(
        &self,
        tab: &str,
        metadata: &crate::service::spawn::ChatBackendLaunchMetadata,
    ) -> Result<(), String> {
        let provisional = if let Some(
            linkage @ crate::service::spawn::RuntimeOwnerLinkage::CronRun { job_id, run_id },
        ) = metadata.owner_linkage.as_ref()
        {
            let cron = self
                .try_ext::<crate::CronState>()
                .ok_or("Cron state unavailable before runtime allocation")?;
            self.run_watcher
                .reserve_cron_slot(self, cron, job_id, run_id)?;
            let allocation =
                crate::service::spawn::cron_launch::CronAllocation::claim(self, job_id, run_id)?;
            let expected = self
                .mux
                .read()
                .get_tab(tab)
                .cloned()
                .ok_or("Runtime provisional tab absent")?;
            let owner = self.capture_allocated_cron_generation(&expected, linkage)?;
            Some(allocation.captured(owner))
        } else {
            None
        };
        if let Some(provisional) = &provisional {
            provisional.prepare()?;
        }
        self.prepare_runtime_with_original(
            tab,
            metadata,
            provisional.as_ref().map(|owner| owner.owner()),
        )?;
        if let Some(provisional) = provisional {
            provisional.transfer();
        }
        Ok(())
    }

    pub(super) fn prepare_runtime_with_original(
        &self,
        tab_id: &str,
        metadata: &crate::service::spawn::ChatBackendLaunchMetadata,
        original_cron: Option<&CronRunAuthority>,
    ) -> Result<(), String> {
        if original_cron.is_some_and(|owner| !owner.matches(&self.mux.read())) {
            return Err("Original runtime generation changed before preparation".into());
        }
        crate::service::spawn_capability::validate_runtime_launch_arguments(
            &metadata.agent.provider,
            &metadata.agent.extra_args,
        )?;
        let params =
            launch_options::authorize(self, &metadata.agent.provider, Some(&metadata.params))?;
        log::debug!(
            "[spawn.runtime] prepared tab={tab_id} plan={:?} task={:?} intent={:?} manifest_entries={}",
            params.plan_id,
            params.task_id,
            params.execution_intent,
            params.plan_skill_manifest.as_ref().map_or(0, Vec::len)
        );
        if let Some(owner) = original_cron {
            if self.run_watcher.cron_pad_lease(owner).is_none() {
                self.capture_cron_pad(owner)?;
            }
        }
        self.ensure_agent_pad(tab_id)?;
        self.ensure_session_binding_nonce(tab_id);
        {
            let mut mux = self.mux.write();
            if original_cron.is_some_and(|owner| !owner.matches(&mux)) {
                return Err("Runtime cron launch changed during preparation".into());
            }
            let tab = mux.get_tab_mut(tab_id).ok_or("Runtime launch tab absent")?;
            if tab.pty_id.is_some() {
                return Err("Existing runtime launch requires released PTY ownership".into());
            }
            if metadata.agent.fork_session {
                return Err("Runtime spawn cannot replace a bound thread with a fork".into());
            }
            tab.agent_session_id = runtime_resume_thread(
                tab.agent_session_id.as_deref(),
                metadata.agent.resume_session_id.as_deref(),
            )?;
            if let Some(cwd) = metadata.params.cwd.as_deref() {
                tab.cwd = Some(Self::normalize_resolved_agent_cwd(cwd));
            }
            tab.backing = TabBacking::ChatBackend {
                plugin_id: metadata.agent.provider.clone(),
                session_id: tab.agent_session_id.clone().unwrap_or_default(),
            };
            tab.chat_view = true;
            stamp_chatbackend_launch_identity(tab, metadata);
        }
        if let Some(worker_id) = metadata.agent.worker_id.as_deref() {
            self.workers.set_tab_id(worker_id, tab_id.into());
        }
        if let Some(crate::service::spawn::RuntimeOwnerLinkage::CronRun { job_id, run_id }) =
            &metadata.owner_linkage
        {
            if let Some(owner) = original_cron {
                let cron = self
                    .try_ext::<crate::CronState>()
                    .ok_or("Cron state unavailable before runtime admission")?;
                self.reserve_captured_cron_launch(cron, owner)?;
                self.bind_cron_spawn(
                    cron,
                    tab_id,
                    job_id,
                    run_id,
                    owner.nonce().map(str::to_string),
                    None,
                )?;
            } else {
                return Err("Runtime cron launch has no original generation".into());
            }
        }
        self.prepare_runtime_run_watcher(tab_id, metadata)?;
        self.prepare_runtime_worker_binding(&params, tab_id)?;
        self.prepare_agent_runtime_launch_options(tab_id, &params)?;
        self.prepare_agent_runtime_launch_env(tab_id, &metadata.agent.extra_env)?;
        let provider = self.agent_registry.provider_arc(&metadata.agent.provider);
        let delivery =
            self.runtime_system_prompt_delivery(&metadata.agent.provider, provider.as_deref());
        let payload = {
            let mux = self.mux.read();
            let tab = mux.get_tab(tab_id).ok_or("Runtime launch tab absent")?;
            runtime_pending_payload(
                tab.pending_delivery.as_ref(),
                &metadata.agent,
                provider.as_deref(),
                delivery.as_ref(),
            )
        };
        if let Some(payload) = payload {
            let payload = match payload {
                RuntimeFirstTurn::Starter(starter) => starter,
                RuntimeFirstTurn::Task(task) => {
                    self.spawn_task_message(tab_id, &task).unwrap_or(task)
                }
            };
            let send = uuid::Uuid::new_v4().to_string();
            if let Some(owner) = original_cron {
                use sha2::Digest;
                let digest = format!("{:x}", sha2::Sha256::digest(payload.as_bytes()));
                let record = crate::multiplexer::types::PendingDeliveryRecord::new(
                    digest,
                    crate::multiplexer::types::PendingDeliveryChannel::InteractiveInput,
                )
                .with_send_id(send);
                self.pending_delivery_payloads
                    .write(&record, &payload)
                    .map_err(|error| error.to_string())?;
                if let Err(error) =
                    self.run_watcher
                        .seal_prepared_cron_input(self, owner, Some(record.clone()))
                {
                    let live = crate::service::pending_delivery_payloads::live_payload_keys(
                        &self.mux.read().snapshot(),
                    );
                    if let Err(cleanup) = self.pending_delivery_payloads.delete(&record, &live) {
                        return Err(format!(
                            "{error}; original candidate payload cleanup refused: {cleanup}"
                        ));
                    }
                    return Err(error);
                }
                crate::service::session_persist::persist_session_after_mutation(
                    self,
                    crate::service::session_persist::SessionPersistUrgency::Prompt,
                )?;
            } else {
                self.create_pending_delivery_with_send_id(
                    tab_id,
                    crate::multiplexer::types::PendingDeliveryChannel::InteractiveInput,
                    &payload,
                    Some(&send),
                )
                .map_err(|error| error.to_string())?;
            }
        } else if metadata
            .agent
            .task
            .as_deref()
            .is_none_or(|task| task.trim().is_empty())
        {
            if let Some(owner) = original_cron {
                if self
                    .mux
                    .read()
                    .get_tab(tab_id)
                    .is_some_and(|tab| tab.pending_delivery.is_none())
                {
                    self.run_watcher
                        .seal_prepared_cron_input(self, owner, None)?;
                }
            }
        }
        Ok(())
    }
}

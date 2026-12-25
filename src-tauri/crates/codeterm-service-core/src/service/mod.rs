//! Unified service layer for CodeTerm multiplexer operations.
//!
//! Both REST API routes, Tauri IPC commands, and the Socket server
//! delegate to this module. This ensures consistent behavior (PTY cleanup,
//! event emission, hierarchy validation) regardless of the entry point.
//!
//! Sub-modules group operations by domain:
//! - `workspace` — workspace & tab CRUD
//! - `tab` — tab lifecycle, split, rename, focus, browser
//! - `pty_io` — send text, batch send, PTY helpers
//! - `hierarchy` — agent roles, reports, status queries
//! - `orchestrator` — agent spawn, batch commands
//! - `notification` — create notification with OS toast

pub mod cli_local_admission;
mod construct;
pub mod dictation;
mod provider_refresh;
pub use construct::build_service_context;
pub mod activity;
pub mod agent_delivery_outbox;
pub(crate) mod agent_fork;
pub mod agent_lifecycle;
pub mod agent_pad;
pub mod agent_runtime;
pub mod agent_transition;
pub(crate) mod ai_helper_spawn;
pub mod chat_wallpaper;
mod image_attachments;
pub mod lazy_restore;
pub mod live_transcript;
mod lost_turn;
pub mod provider_accounts;
pub mod recovery_fault;
pub mod tab_mutation_authority;
mod tab_processes;
pub mod tab_todos;
pub use ai_helper_spawn::AiHelperRequest;
pub mod analytics;
mod analytics_host;
pub mod background_work;
pub(crate) mod background_work_watch;
pub mod billing;
pub(crate) mod boot_owner_prompt;
pub mod boot_stage;
pub mod boot_wait;
pub(crate) mod bridge_threads;
pub use codeterm_browser as browser;
pub(crate) mod capability_probe;
pub use capability_probe::refresh as capability_probe_refresh;
pub mod cartographer;
pub mod chat_send_evidence;
pub mod chat_send_transaction;
mod client_selection;
pub mod close_authority;
mod close_history;
pub mod cloud_machines;
pub use close_history::close_inventory_error_data;
mod command_port_impl;
pub mod context_feed;
pub mod cron;

pub mod data_dir_writes;
pub mod delivery_error;
pub mod diagnostics;
pub mod general_agent;
pub mod health;

pub mod hook_session_binding;
pub mod inject_verify;
pub mod input_parser;
pub mod input_transport;
pub mod instance_env;
pub mod integration_silence;
pub mod kpi_hooks;
mod kpi_usage_bindings;
mod kpi_usage_follow;
pub mod lane_git_queue;
pub mod lane_removal;
pub mod lane_settle;
pub mod lane_stats;
pub mod launch_artifacts;
pub(crate) mod launch_authority;
pub mod launch_delivery;
pub mod message_limit;
pub mod plugin_schedule;
mod pty_memory;
mod shared_history;
pub mod unit_hint;
pub use launch_delivery::prepare_spawn_input as launch_delivery_prepare_spawn_input;
pub mod launch_diagnostics;
pub(crate) mod launch_input_attach;
pub(crate) mod launch_input_gate;
pub mod launch_input_mark;
pub mod launch_readiness;
#[cfg(any(test, feature = "test-support"))]
pub use orchestrator::launch_test_support;
pub mod launch_session_detection;
pub mod local_preview;
pub mod mesh_artifacts;
pub use mesh_artifacts::transfer_via as mesh_artifacts_transfer_via;
pub mod mesh_attachment;
pub mod message_gateway;
pub mod messenger;
pub mod model_decision;
pub(crate) mod model_defaults;
pub mod model_providers;
pub mod notification;
mod notification_desktop;
pub(crate) mod notification_push;
mod paired_planner;
mod plan_projects;
pub mod role_policy;
mod tab_input_policy;
pub use paired_planner::{bind_pending_paired_planner, tab_has_pending_paired_planner};
pub mod orchestrator;
pub mod ordered_actions;
pub mod package_container;
pub mod parked_user_delivery;
pub mod plugin_packages;
pub mod plugin_tray;
pub mod post_update;
pub mod process_tree;
pub(crate) mod prompt_answer;
pub mod prompt_resolution;
pub mod prompt_suggestions;
#[cfg(any(test, feature = "test-support"))]
pub use prompt_resolution::tests as prompt_resolution_tests;
pub(crate) mod protocol_recorder;
pub use protocol_recorder::ProtocolRecorder;
mod mux_emit_stats;
mod mux_emitter;
pub use mux_emit_stats::{MuxEmitCause, MuxEmitCauseStats};
pub mod provider_cli;
mod published_mux_state;
pub use provider_cli::provider_cli_status as provider_cli_provider_cli_status;
pub(crate) use published_mux_state::PublishedMuxState;
pub mod provider_cli_actions;
pub mod provider_hooks;
pub mod provider_signals;
pub use provider_signals::apply_structured as provider_signals_apply_structured;
pub mod provider_runtime_update;
pub mod provider_signals_probe;
pub(crate) mod provider_update;
pub(crate) mod pty_resize;
pub use pty_resize::resize as pty_resize_resize;
pub(crate) mod public_send_readiness;
pub(crate) mod skill_mirror;
pub mod startup_turn;
pub mod task_files;
pub use orchestrator::build_agent_command_for_service;
pub(crate) use orchestrator::provider_launch_task;
#[cfg(test)]
pub(crate) use orchestrator::role_onboarding_task;
pub use orchestrator::tab_relink_signal::{await_relink, await_relink_async};
pub mod directory_pre_trust;
pub(crate) mod directory_trust;
pub mod execution_sandbox;
pub use execution_sandbox::{
    enforce_delegation_ceiling as execution_sandbox_enforce_delegation_ceiling,
    refuse_confined_install as execution_sandbox_refuse_confined_install,
    refuse_confined_mesh_delegation as execution_sandbox_refuse_confined_mesh_delegation,
};
pub use spawn::inherit_remote_origin_agent_spawn;
mod folder_trust_carryover;

mod output;
mod output_feed;
pub mod output_stream_activity;
pub mod pending_delivery_payloads;
pub(crate) mod permission_auto_confirm;
pub mod permission_decision;
pub mod permission_policy;
pub use permission_policy::configured_permission_bypass_for as permission_policy_configured_permission_bypass_for;
pub mod persona;
pub mod phone_pairing;
pub mod plan;
pub mod plan_authority;
pub mod plan_batch_authority;
mod plan_pause;
pub mod plan_reconcile;
mod prompt_chain;
pub mod provider_handoff;
pub use codeterm_util::pty_frame_timing;
mod pty_output_pipeline;
pub use plan_reconcile::tab_has_live_agent;
pub(crate) mod local_recording;
pub mod managed_tabs;
pub mod plugin_host;
pub mod plugin_prompt;
pub mod plugin_skills;
mod plugin_step_host;
pub mod provider_identity;
pub(crate) mod pty_activation;
pub mod pty_io;
pub mod pty_lifecycle;
pub(crate) mod pty_ownership;
pub mod push;
pub mod reasoning_effort;
pub mod receiver_target;
pub use receiver_target::ReceiverTargetError;
pub mod remote_tabs;
pub mod remote_team;
pub mod remote_worker_transfer;
pub mod remote_workers;
pub mod reply_relay;
pub mod restore_admission;
pub mod restored_binding;
pub mod role_identity;
pub mod role_preset;
pub mod role_profile;
pub mod role_target;
pub mod secure_input;
mod session_backup;
pub mod session_binding_deferral;
mod session_binding_state;
pub mod session_model;
pub mod session_persist;
mod session_resume;
pub(crate) mod shell_exec;
pub use shell_exec::{ExecCompletion, ExecWaiter, ShellExecError, ShellExecSubmission};
mod shell_restart;
pub use shell_restart::{ShellCommandSubmission, ShellRestartOutcome};
pub mod smart_add;
pub mod spawn;
pub mod spawn_capability;
mod spawn_chatbackend;
pub mod spawn_cli;
pub mod spawn_cwd;
pub mod spawn_speed;
pub mod step_agent_run;
pub use spawn_cwd::CwdRefusal;
mod remote_execution;
pub mod spawn_factory;
pub mod spawn_failure;
mod spawn_hidden_launch;
pub mod spawn_launch_verdict;
pub mod spawn_params;
pub mod spawn_plan_task;
pub mod task_assignment;
pub mod unattended_launch;
pub use spawn_plan_task::planned_task_title;
mod spawn_rollback;
mod spawn_shell;
pub use spawn_shell::UTILITY_TEAM_REFUSAL;
pub(crate) mod spawn_title;
pub use spawn_title::validate_agent_tab_title as spawn_title_validate_agent_tab_title;
pub mod startup_lease;
pub mod startup_nudge;
pub mod status_reconciliation;
pub mod stop_execution;
pub use stop_execution::{
    stop_agent_turn as stop_execution_stop_agent_turn,
    stop_agent_turn_typed as stop_execution_stop_agent_turn_typed, StopTabError,
};
mod tab_status_events;
pub(crate) mod tab_stop;
pub mod turn_resume;
pub mod update_holders;
pub(crate) mod utility_deadline;
pub(crate) mod utility_deadline_model;
pub use utility_deadline_model::parse_timeout as utility_deadline_model_parse_timeout;
mod utility_tabs;
pub use status_reconciliation::SNAPSHOT_BUSY_ERROR;
pub mod blocking;
pub use blocking::run as blocking_run;
pub mod browser_runtime;
pub mod launch_credentials;
mod machine_identity;
pub mod prompt_authority;
pub mod restored_launch;
pub mod role_sync;
pub mod store;
pub(crate) mod structured_endpoint;
pub mod structured_prompt;
pub mod supporter;
pub(crate) mod supporter_notify;
pub mod supporter_tab_state;
pub mod surface;
pub mod sync_watcher;
pub mod tab;
pub mod tab_adopt;
pub mod tab_budget;
pub mod tab_chat;
pub(crate) mod tab_conditions;
pub use tab_conditions::is_owner_chat;
pub mod tab_credentials;
pub mod tab_lifecycle;
pub mod tab_repair;
pub(crate) mod tab_session_binding;
pub mod tab_sleep;
pub use tab_sleep::{TabSleepBusy, TabSleepBusyReason, TabSleepError, TabSleepOutcome};
pub mod tab_transport;
pub mod tab_transport_chat;
pub mod task_lane_guard;
pub mod team_catalog;
pub mod team_channels;
pub mod team_core;
pub mod team_exchange;
pub mod team_lifecycle_admission;
pub mod team_manager_spawn;
pub mod team_membership;
pub mod team_roles;
pub use codeterm_prompts::builtin_roles;
pub mod team_template_payload;
pub mod team_template_recall;
pub mod team_template_remote;
pub mod team_template_start;
pub use task_lane_guard::{
    canonical_path_of, classify_mutating_lane, live_canonical_writer, recorded_lane_matches,
    UnsafeMutatingLane,
};
// The value-only verdict has no production caller; the routes go through the
// ServiceContext wrapper instead.
#[cfg(any(test, feature = "test-support"))]
pub use task_lane_guard::refuse_unsafe_task_bound_mutating_lane;
#[cfg(any(test, feature = "test-support"))]
pub mod consumer_load_fixture;
#[cfg(test)]
mod consumer_load_tests;
#[cfg(test)]
mod persistence_roundtrip_tests;
#[cfg(any(test, feature = "test-support"))]
pub mod test_fixture;
#[cfg(test)]
pub mod tests;
pub mod tokens;
pub mod transport;
pub mod watcher;
pub mod web_access;
#[cfg(windows)]
pub use codeterm_util::windows_job;
pub mod worker_ack;
pub mod worker_identity;
pub mod worker_lane;
pub mod worker_loss;
#[cfg(any(test, feature = "test-support"))]
pub use worker_lane::provision_lane_for_test;
pub use worker_lane::{
    is_linked_worktree, provision_isolated_lane, same_path, verify_worker_lane, LaneProtection,
    ProvisionedWorkerLane, WorkerLaneProvenance,
};
pub use worker_loss::BUSY_WORKER_CLOSE_REFUSAL_PREFIX;
pub mod durable_delivery;
mod worker_persona;
mod workspace;
pub mod workspace_apps;
pub mod workspace_cwd;
mod workspace_provision;

pub const AGENT_TAB_CLOSE_REFUSAL_PREFIX: &str = "workspace close refused";
pub const TEAM_CLOSE_REFUSAL_PREFIX: &str = "[TEAM CLOSE REFUSED]";
pub const TEAM_CLOSE_BUSY_REFUSAL_PREFIX: &str = "[TEAM CLOSE REFUSED] busy";
pub const WORKSPACE_CLOSE_CLEANUP_FAILURE_PREFIX: &str = "[WORKSPACE CLOSE CLEANUP FAILED]";

use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use serde::Serialize;

use crate::agent::registry::AgentRegistry;
use crate::multiplexer::commands::MuxState;
use crate::multiplexer::types::AgentRole;
use crate::{
    AgentTrackerState, NotifState, OutputBufferState, PromptDetectorState, PtyState,
    ReportStoreState, ScreenStateHandle,
};
use codeterm_events::EventBroadcaster;

// Re-export public types used by callers.
pub use agent_transition::AgentPlacement;
pub use agent_transition::AgentTransitionRequest;
#[cfg(any(test, feature = "test-support"))]
pub use agent_transition::{execute_transition_at, TransitionFailurePoint};
pub use inject_verify::{
    screen_contains_echo, snapshot_prompt_line, wait_for_submit_shell, InjectionError,
    InjectionResult, VerifyOpts,
};
pub use orchestration_data::TabStatusInfo;
pub use orchestration_data::{TeamPlanCaller, TeamPlanCreationError};
#[cfg(any(test, feature = "test-support"))]
pub use orchestrator::arm_provider_session_for_test;
#[cfg(any(test, feature = "test-support"))]
pub use orchestrator::launch_waits_for_first_turn_binding;
#[cfg(any(test, feature = "test-support"))]
pub use orchestrator::spawn_onboarding_task;
pub use orchestrator::{
    move_chatbackend_task_to_system_prompt, record_provider_session, LaunchGeneration,
    ProviderSessionBinding, RemoteTaskBinding, TaskLaunchAuthority,
};
pub use orchestrator::{BatchOp, SpawnAgentParams, SpawnIdentityProvenance, SpawnResult};
pub use plan_authority::{
    ensure_planner_task_fields_are_structural, launch_binding_is_pending,
    planner_forbidden_task_field, AuthenticatedPlanCaller, OrchestratorLearningError,
    PlanAuthorityError, PlanOperationError,
};
pub use session_binding_state::SessionBindingState;
pub use spawn_params::starter_prompt_for_role;
pub use tab::{
    normalize_tab_description, sanitize_auto_tab_description, task_tab_description,
    MAX_TAB_DESCRIPTION_CHARS,
};
pub use tab_budget::{evaluate_tab_budget, TabBudgetLevel, TabBudgetNotice};
pub use team_core::TeamMutationCaller;
pub use team_core::TeamPlanError;
pub use worker_identity::{
    persist_attempt_executor_identity, persist_attempt_executor_identity_for_mux,
    respawn_title_provenance, restore_attempt_binding_for_caller, restore_review_attempt_binding,
    AttemptBindingRestoreResult, AttemptBindingRestoreTarget,
};
#[cfg(test)]
pub use worker_identity::{
    restore_attempt_binding_for_mux, restore_review_attempt_binding_for_mux,
};
pub(crate) use worker_persona::{WorkerIdentityAllocator, WorkerPersonaReservations};

mod configuration;
pub(crate) mod extensions;
mod host_extensions;
pub use extensions::Extensions;
pub use extensions::ExtensionsBuilder;

/// Shared service context — all state needed for multiplexer operations.
/// Both API routes, Tauri commands, and Socket server hold a clone of this.
#[derive(Clone)]
pub struct ServiceContext {
    pub(crate) tab_credentials: Arc<tab_credentials::TabCredentials>,
    pub lifecycle_journal: Arc<crate::session::lifecycle::TabLifecycleJournal>,
    #[cfg(any(test, feature = "test-support"))]
    pub(crate) ready_user_send_tasks: Arc<test_fixture::TestReadySendTasks>,
    pub(crate) agent_pad_data_dir: std::path::PathBuf,
    pad_shares: Arc<local_preview::pad_shares::Store>,
    pub mux: MuxState,
    pub pty: PtyState,
    pub output_buf: OutputBufferState,
    pub screen_state: ScreenStateHandle,
    pub notif: NotifState,
    pub events: Arc<EventBroadcaster>,
    pub ui: Arc<dyn crate::ports::host::UiEvents>,
    pub shell: Arc<dyn crate::ports::host::Shell>,
    pub rt: tokio::runtime::Handle,
    pub agent_tracker: AgentTrackerState,
    pub report_store: ReportStoreState,
    /// Orchestration-economics event writer. Disabled (and file-less) unless `kpi.enabled`.
    pub kpi: crate::agent::kpi::KpiRecorder,
    pub agent_registry: Arc<AgentRegistry>,
    pub mem: Arc<crate::mem::MemManager>,
    pub activity: Arc<crate::mem::activity::ActivityRing>,
    pub workers: Arc<crate::mem::workers::GraphWorkerRegistry>,
    pub prompt_detector: PromptDetectorState,
    pub pty_ownership: pty_ownership::PtyOwnership,
    // Stable tab→pty map for hidden agent runs; survives close_tab so the unified AgentRun log endpoints can read closed-worker output.
    pub agent_run_pty_map: Arc<parking_lot::Mutex<std::collections::HashMap<String, String>>>,
    // domios cron complete / mem worker report itself.
    pub run_watcher: Arc<crate::agent::run_watcher::RunWatcherRegistry>,
    /// Orchestrator-side view of remote (cross-mesh) workers, populated from
    /// inbound mesh reports. Drives the "remote Tab" ghost nodes in the UI.
    pub remote_workers: crate::service::remote_workers::RemoteWorkerRegistryHandle,
    pub remote_teams: Arc<remote_team::RemoteTeamStore>,
    /// Channel for outbound Telegram messages (CLI bridge.send command).
    pub bridge_outbound: crate::bridge::manager::OutboundSender,
    /// Per-tab JSONL chat tailers — populated when a tab enters UI mode.
    pub chat_registry: Arc<crate::service::tab_chat::ChatRegistry>,
    /// Active secret-store backend. Built-ins via factory; plugin backends
    /// (e.g. Bitwarden) come from `secret_registry`.
    pub secrets: crate::secrets::SecretStoreState,
    /// Decision adapters for the stage-2 recall re-rank, resolved by configured id.
    pub supporter_models: Arc<crate::service::supporter::registry::SupporterRegistry>,
    /// Registry of chatBackend providers (plugins with `chatBackend`). Non-PTY
    /// tabs route their I/O here via the `TabTransport` seam.
    pub chatbackend_registry: crate::chatbackend::ChatBackendRegistryHandle,
    /// Unified facade over the agent + chat-backend stores. Listing and
    /// spawn-classify go through this so call-sites stop touching two registries.
    pub provider_registry: Arc<crate::provider::ProviderRegistry>,
    pub local_recordings: Arc<local_recording::RecordingLeases>,
    pub services_store: Arc<crate::service::store::ServicesStore>,
    pub tokens: Arc<crate::service::tokens::TokenStore>,
    pub phone_pairing: Arc<crate::service::phone_pairing::PhonePairingStore>,
    pub usage_store: crate::usage::UsageStoreHandle,
    /// Global plan store with project-scoped queries. Sole writer.
    pub plan_store: Arc<crate::service::plan::PlanStore>,
    pub plan_turn_counter: Arc<crate::service::plan::reminders::TurnCounter>,
    pub pending_delivery_payloads: Arc<pending_delivery_payloads::PendingDeliveryPayloadStore>,
    pub chat_send_ledger: Arc<chat_send_transaction::ChatSendLedger>,
    pub deferred_session_bindings: Arc<session_binding_deferral::DeferredSessionBindingRegistry>,
    pub worker_ack: Arc<worker_ack::WorkerAckRegistry>,
    /// The single optimistic outbound-delivery seam with idempotency.
    /// Callers migrate onto `gateway.submit(...)` incrementally (task_1iiwnc).
    pub gateway: Arc<crate::service::message_gateway::MessageGateway>,
    pub extensions: Arc<Extensions>,
    host_extensions: Arc<host_extensions::HostExtensions>,
}

pub type ServiceState = Arc<ServiceContext>;

impl ServiceContext {
    pub fn data_dir(&self) -> &std::path::Path {
        &self.agent_pad_data_dir
    }

    pub fn weak_self(&self) -> std::sync::Weak<Self> {
        self.try_ext::<std::sync::Weak<Self>>()
            .cloned()
            .unwrap_or_default()
    }

    pub fn ext<T: std::any::Any + Send + Sync>(&self) -> &T {
        self.extensions.get::<T>()
    }

    pub fn try_ext<T: std::any::Any + Send + Sync>(&self) -> Option<&T> {
        self.extensions.try_get::<T>()
    }

    pub fn ext_or_init<T: std::any::Any + Send + Sync>(&self, init: impl FnOnce() -> T) -> &T {
        self.extensions.get_or_init(init)
    }

    pub fn set_ext<T: std::any::Any + Send + Sync>(&self, value: T) -> Result<(), T> {
        self.extensions.set(value)
    }
}

/// Coalesces `mux-state-changed` emits — see `emit_state_changed`.
pub struct MuxEmitPending(pub Arc<AtomicBool>);

pub(crate) struct PublishedTabStatuses(
    pub(crate) Arc<parking_lot::Mutex<HashMap<String, crate::agent::status::TabStatus>>>,
);

pub struct LoadedPlanProjects(
    pub Arc<parking_lot::Mutex<std::collections::HashSet<std::path::PathBuf>>>,
);

pub struct PlanStartupLoaded(pub Arc<AtomicBool>);

/// Receiver half — taken when bridge starts. Replaced on restart with a new channel.
pub struct BridgeOutboundRx(
    pub Arc<parking_lot::Mutex<Option<crate::bridge::manager::OutboundReceiver>>>,
);

/// Instrumentation for the desktop `mux-state-changed` emit path. `requests` =
/// `emit_state_changed` calls; `fires` = actual `app.emit` calls; `suppressed`
/// = coalesced early-returns; `pending_since_ms` = epoch ms of the last
/// false→true `mux_emit_pending` transition (0 once reset). A latched emit
/// shows requests climbing, fires flat, pending stuck true with a growing age.
#[derive(Default)]
pub struct MuxEmitStats {
    pub causes: MuxEmitCauseStats,
    pub requests: AtomicU64,
    pub fires: AtomicU64,
    pub suppressed: AtomicU64,
    /// Snapshots whose content matched the published one, so nothing was sent.
    pub unchanged: AtomicU64,
    pub pending_since_ms: AtomicU64,
    /// Debug-only deterministic freeze (fault injection): when set, every
    /// `emit_state_changed` early-returns, reproducing the latched-emit symptom
    /// without a race against draining coalesce threads.
    pub frozen: AtomicBool,
}

fn wall_now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn start_plan_reminder_scheduler(svc: ServiceState) {
    svc.orchestration().start_plan_reminder_scheduler();
}

impl ServiceContext {
    pub fn create_pending_delivery(
        &self,
        tab_id: &str,
        channel: crate::multiplexer::types::PendingDeliveryChannel,
        payload: &str,
    ) -> Result<String, pending_delivery_payloads::PayloadStoreError> {
        self.create_pending_delivery_with_send_id(tab_id, channel, payload, None)
    }

    pub(crate) fn create_pending_delivery_with_send_id(
        &self,
        tab_id: &str,
        channel: crate::multiplexer::types::PendingDeliveryChannel,
        payload: &str,
        send_id: Option<&str>,
    ) -> Result<String, pending_delivery_payloads::PayloadStoreError> {
        use sha2::Digest;
        let digest = format!("{:x}", sha2::Sha256::digest(payload.as_bytes()));
        let record = crate::multiplexer::types::PendingDeliveryRecord::new(digest.clone(), channel);
        self.pending_delivery_payloads.write(&record, payload)?;
        let mut mux = self.mux.write();
        let tab = mux.get_tab_mut(tab_id).ok_or_else(|| {
            pending_delivery_payloads::PayloadStoreError::Io {
                digest: digest.clone(),
                message: format!("tab {tab_id} vanished while creating pending delivery"),
            }
        })?;
        let previous = tab.pending_delivery.replace(match send_id {
            Some(send_id) => record.clone().with_send_id(send_id.to_string()),
            None => record.clone(),
        });
        drop(mux);
        let persistence = if previous.is_some() {
            crate::service::session_persist::write_session_snapshot(self, &self.mux).and_then(
                |outcome| match outcome {
                    crate::session::store::SaveOutcome::Saved => Ok(()),
                    crate::session::store::SaveOutcome::RefusedReduction(_) => {
                        Err("pending delivery replacement snapshot was refused".into())
                    }
                },
            )
        } else {
            crate::service::session_persist::persist_session_after_mutation(
                self,
                crate::service::session_persist::SessionPersistUrgency::Prompt,
            )
        };
        persistence.map_err(|message| pending_delivery_payloads::PayloadStoreError::Io {
            digest: digest.clone(),
            message,
        })?;
        let live_keys = pending_delivery_payloads::live_payload_keys(&self.mux.read().snapshot());
        self.pending_delivery_payloads
            .retire_replaced(previous.as_ref(), &record, &live_keys)?;
        Ok(digest)
    }

    pub(crate) fn reconcile_pending_delivery(
        &self,
        tab_id: &str,
        evidence: Result<bool, delivery_error::DeliveryError>,
    ) -> Result<(), delivery_error::DeliveryError> {
        use crate::multiplexer::types::PendingDeliveryChannel;
        let has_pending_delivery = self
            .mux
            .read()
            .get_tab(tab_id)
            .and_then(|tab| tab.pending_delivery.as_ref())
            .filter(|record| record.channel == PendingDeliveryChannel::InteractiveInput)
            .is_some();
        if !has_pending_delivery {
            return evidence.and_then(|observed| {
                if observed {
                    Ok(())
                } else {
                    Err(delivery_error::DeliveryError::SubmitUnconfirmed {
                        tab: tab_id.to_string(),
                        detail: "delivery acknowledgement not observed".into(),
                    })
                }
            });
        }
        let mut mux = self.mux.write();
        let tab = mux.get_tab_mut(tab_id).ok_or_else(|| {
            delivery_error::DeliveryError::SubmitUnconfirmed {
                tab: tab_id.to_string(),
                detail: "tab vanished while reconciling pending delivery".into(),
            }
        })?;
        let reconciliation = tab.pending_delivery.as_mut().map_or(Ok(()), |record| {
            crate::service::launch_delivery::reconcile_pending_delivery(tab_id, record, evidence)
        });
        drop(mux);
        crate::service::session_persist::persist_session_after_mutation(
            self,
            crate::service::session_persist::SessionPersistUrgency::Prompt,
        )
        .map_err(|message| delivery_error::DeliveryError::SubmitUnconfirmed {
            tab: tab_id.to_string(),
            detail: format!("pending delivery persistence failed: {message}"),
        })?;
        reconciliation?;
        self.cleanup_confirmed_pending_delivery(tab_id)
            .map_err(|error| delivery_error::DeliveryError::SubmitUnconfirmed {
                tab: tab_id.to_string(),
                detail: format!("confirmed payload cleanup failed: {error}"),
            })?;
        Ok(())
    }

    pub(crate) fn confirm_pending_delivery(
        &self,
        tab_id: &str,
        attempt_id: &str,
    ) -> Result<(), pending_delivery_payloads::PayloadStoreError> {
        self.cleanup_pending_delivery(tab_id, true, "confirmed", Some(attempt_id))
    }

    pub(crate) fn cleanup_confirmed_pending_delivery(
        &self,
        tab_id: &str,
    ) -> Result<(), pending_delivery_payloads::PayloadStoreError> {
        self.cleanup_pending_delivery(tab_id, true, "confirmed", None)
    }

    pub fn discard_pending_delivery(
        &self,
        tab_id: &str,
    ) -> Result<(), pending_delivery_payloads::PayloadStoreError> {
        self.cleanup_pending_delivery(tab_id, false, "explicit_discard", None)
    }

    fn cleanup_pending_delivery(
        &self,
        tab_id: &str,
        accepted_only: bool,
        decision: &str,
        expected_attempt_id: Option<&str>,
    ) -> Result<(), pending_delivery_payloads::PayloadStoreError> {
        let record = {
            let mut mux = self.mux.write();
            let Some(tab) = mux.get_tab_mut(tab_id) else {
                return Ok(());
            };
            if accepted_only
                && !tab
                    .pending_delivery
                    .as_ref()
                    .is_some_and(|record| record.state().is_accepted())
            {
                return Ok(());
            }
            if expected_attempt_id.is_some_and(|expected| {
                !tab.pending_delivery.as_ref().is_some_and(|record| {
                    record
                        .attempt_provenance()
                        .is_some_and(|attempt| attempt.attempt_id == expected)
                })
            }) {
                return Ok(());
            }
            tab.pending_delivery.take()
        };
        let Some(record) = record else { return Ok(()) };
        let digest = record.content_digest.clone();
        let mut retired = Some(record);
        if let Err(message) = crate::service::session_persist::persist_session_after_mutation(
            self,
            crate::service::session_persist::SessionPersistUrgency::Prompt,
        ) {
            if let Some(tab) = self.mux.write().get_tab_mut(tab_id) {
                tab.pending_delivery = retired.take();
            }
            return Err(pending_delivery_payloads::PayloadStoreError::Io { digest, message });
        }
        let live_keys = pending_delivery_payloads::live_payload_keys(&self.mux.read().snapshot());
        if let Err(error) =
            self.pending_delivery_payloads
                .free_terminal_pair(&mut retired, decision, &live_keys)
        {
            if let Some(tab) = self.mux.write().get_tab_mut(tab_id) {
                tab.pending_delivery = retired.take();
            }
            let rollback = crate::service::session_persist::persist_session_after_mutation(
                self,
                crate::service::session_persist::SessionPersistUrgency::Prompt,
            );
            return Err(pending_delivery_payloads::PayloadStoreError::Io {
                digest,
                message: match rollback {
                    Ok(()) => error.to_string(),
                    Err(message) => format!("{error}; record rollback failed: {message}"),
                },
            });
        }
        Ok(())
    }
    // ── Event helpers (used by all sub-modules) ─────────────────────

    /// Notify the UI that an orchestrator's remote (cross-mesh) workers changed.
    /// One payload shape for every mutation site (spawn registration, UI relay
    /// hook, inbound report) so the sidebar refreshes consistently.
    pub fn emit_remote_workers_changed(&self, orchestrator_tab: &str) {
        // SSE bus, so the web mirror updates live too — not only on next remount.
        self.ui.emit(
            "remote-workers-changed",
            serde_json::json!({
                "orchestrator_tab_id": orchestrator_tab,
                "workers": self.remote_workers.snapshot(),
            }),
        );
    }

    /// The bus hears `mux-state-changed` only after a changed snapshot is published.
    pub fn emit_state_changed(&self, cause: MuxEmitCause) {
        self.emit_state_changed_after_bus_publish(cause);
    }

    pub fn emit_state_changed_after_bus_publish(&self, cause: MuxEmitCause) {
        self.ext::<Arc<MuxEmitStats>>().causes.request(cause);
        self.publish_authoritative_tab_statuses();
        self.output_stream_mux_changed();
        self.ext::<Arc<crate::service::MuxEmitStats>>()
            .requests
            .fetch_add(1, Ordering::Relaxed);
        #[cfg(debug_assertions)]
        if self
            .ext::<Arc<crate::service::MuxEmitStats>>()
            .frozen
            .load(Ordering::Acquire)
        {
            self.schedule_session_persist_debounced();
            self.ext::<Arc<crate::service::MuxEmitStats>>()
                .suppressed
                .fetch_add(1, Ordering::Relaxed);
            return;
        }
        if self.ext::<MuxEmitPending>().0.swap(true, Ordering::AcqRel) {
            self.ext::<Arc<MuxEmitStats>>()
                .suppressed
                .fetch_add(1, Ordering::Relaxed);
        } else {
            self.ext::<Arc<MuxEmitStats>>()
                .pending_since_ms
                .store(wall_now_ms(), Ordering::Relaxed);
        }
        self.ext::<mux_emitter::MuxEmitter>()
            .request(self, None, Some(cause));
    }

    /// Socket mutations use the same published view and coalescing as local mutations.
    pub fn emit_mux_state_changed_empty(&self) {
        self.emit_state_changed(MuxEmitCause::AgentIdentity);
    }

    pub(crate) fn emit_tab_title_pinned(&self, tab_id: &str, title: &str) {
        self.events
            .publish(codeterm_events::SystemEvent::TabTitlePinned {
                tab_id: tab_id.to_string(),
                title: title.to_string(),
            });
        let ui = self.ui.clone();
        let payload = serde_json::json!({"tab_id": tab_id, "title": title});
        std::thread::spawn(move || {
            ui.emit_native("tab-title-pinned", payload);
        });
    }

    pub(crate) fn emit_tab_focus_changed(&self, tab_id: &str) {
        restore_admission::notify_changed();
        self.events
            .publish(codeterm_events::SystemEvent::TabFocused {
                tab_id: tab_id.to_string(),
            });
        self.ext::<mux_emitter::MuxEmitter>()
            .request(self, Some(tab_id.to_string()), None);
    }

    pub fn kill_ptys(&self, pty_ids: &[String]) {
        self.pty_ownership.release_ptys(pty_ids);
        let generations: Vec<_> = pty_ids
            .iter()
            .map(|id| (id.clone(), self.screen_state.pty_generation(id)))
            .collect();
        let mut manager = self.pty.lock();
        for id in pty_ids {
            let _ = manager.kill(id);
        }
        drop(manager);
        for id in pty_ids {
            self.chat_send_ledger.mark_pty_process_ended(id, None, None);
        }
        self.retire_pty_memory(&generations);
    }

    pub fn plans_startup_loaded(&self) -> bool {
        self.ext::<crate::service::PlanStartupLoaded>()
            .0
            .load(Ordering::Acquire)
    }

    pub fn mark_plans_startup_loaded(&self) {
        self.ext::<crate::service::PlanStartupLoaded>()
            .0
            .store(true, Ordering::Release);
        self.notify_event("plans-loaded", serde_json::json!({}));
    }

    /// Unified event dispatch — sends to Tauri frontend and external webhooks.
    /// OS notifications are NOT sent here — use in-app toasts only.
    pub fn notify_event(&self, event_type: &str, payload: serde_json::Value) {
        // 1. Native webview + SSE bus (web mirror) through the single seam.
        self.ui.emit(event_type, payload.clone());
        // 2. External webhooks + websockets (Telegram, Discord, etc.)
        self.events.broadcast(event_type, payload);
    }

    pub fn parse_role(role_str: &str) -> Result<AgentRole, String> {
        AgentRole::from_str_compat(role_str)
            .ok_or_else(|| format!("Invalid role: {role_str}. Use: Orchestrator, Manager, Worker"))
    }

    /// The one place wire role sugar resolves: legacy `Orchestrator`/`Conductor`
    /// literals name the orchestrator kind. Core code branches on the kind.
    pub fn parse_role_kind(
        role_str: &str,
        role_profile: Option<&str>,
    ) -> Result<(AgentRole, Option<String>), String> {
        let role = Self::parse_role(role_str)?;
        let profile = match role_str {
            "Orchestrator" | "Conductor" => {
                Some(codeterm_types::agent::role_kind::builtins::ORCHESTRATOR.to_string())
            }
            _ => role_profile
                .map(str::trim)
                .filter(|profile| !profile.is_empty())
                .map(str::to_string),
        };
        if role == AgentRole::Manager && profile.is_none() {
            return Err("Manager requires a named role_profile".into());
        }
        Ok((role, profile))
    }
}

pub fn publish_mux_state_changed(events: &codeterm_events::EventBroadcaster) {
    events.publish(codeterm_events::SystemEvent::MuxStateChanged);
}

// ── Shared data types ───────────────────────────────────────────────

#[derive(Debug)]
pub struct ReportSubmissionError {
    pub code: i32,
    pub message: String,
    pub data: Option<serde_json::Value>,
}

#[cfg(any(test, feature = "test-support"))]
impl ReportSubmissionError {
    pub fn contains(&self, needle: &str) -> bool {
        self.message.contains(needle)
    }
}

impl fmt::Display for ReportSubmissionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.message.fmt(f)
    }
}

impl std::error::Error for ReportSubmissionError {}

impl From<String> for ReportSubmissionError {
    fn from(message: String) -> Self {
        Self {
            code: crate::service::plan::RPC_INTERNAL_ERROR,
            message,
            data: None,
        }
    }
}

impl From<crate::service::plan::PlanError> for ReportSubmissionError {
    fn from(error: crate::service::plan::PlanError) -> Self {
        Self {
            code: error.rpc_code(),
            message: error.to_string(),
            data: Some(error.to_json()),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ReportResult {
    pub report_id: String,
    pub orchestrator_tab_id: String,
    /// Non-fatal notices from plan/task resolution (stale env ids, auto-resolution).
    pub notices: Vec<String>,
    pub persisted_task: Option<(String, String)>,
    pub persisted_plan_evidence: Option<(String, String)>,
    pub rejected_task_transition: Option<RejectedTaskTransition>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub report_outcome: Option<codeterm_types::agent::ReportOutcomeClass>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RejectedTaskTransition {
    pub plan_id: Option<String>,
    pub task_id: Option<String>,
    pub cause: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub report_outcome: Option<codeterm_types::agent::ReportOutcomeClass>,
}

/// Helper: extract optional string from JSON value.
pub fn json_str(v: &serde_json::Value, key: &str) -> Option<String> {
    v.get(key).and_then(|v| v.as_str()).map(|s| s.to_string())
}

/// Replace "$ref" strings in params with actual tab_ids from previous results.
pub fn resolve_refs(
    params: &serde_json::Value,
    refs: &std::collections::HashMap<String, String>,
) -> serde_json::Value {
    match params {
        serde_json::Value::String(s) if s.starts_with('$') => {
            let key = &s[1..];
            refs.get(key)
                .map(|v| serde_json::Value::String(v.clone()))
                .unwrap_or_else(|| params.clone())
        }
        serde_json::Value::Object(map) => {
            let mut new_map = serde_json::Map::new();
            for (k, v) in map {
                new_map.insert(k.clone(), resolve_refs(v, refs));
            }
            serde_json::Value::Object(new_map)
        }
        serde_json::Value::Array(arr) => {
            serde_json::Value::Array(arr.iter().map(|v| resolve_refs(v, refs)).collect())
        }
        other => other.clone(),
    }
}

pub mod context_bundle;
pub mod tool_less_instructions;

#[cfg(any(test, feature = "test-support"))]
pub use plan_authority::test_fixture::fixture as plan_authority_fixture;

#[cfg(any(test, feature = "test-support"))]
pub use workspace::test_fixture::workspace_with_agent_tab as workspace_agent_fixture;

#[cfg(any(test, feature = "test-support"))]
pub use spawn::prepare_tab_identity_for_test;

#[cfg(any(test, feature = "test-support"))]
pub use plan_pause::{PlanPausePorts, ServicePlanPausePorts};

pub use worker_ack::STARTUP_BINDING_DEADLINE;

pub use background_work::incomplete_snapshot;
pub use local_recording::{CaptureClipDescriptor, LocalRecordingCommitOutcome, RecordingLeases};
pub use orchestrator::mark_tab_agent_launch_started;
pub use pty_ownership::{LinkOutcome, PtyOwnership, PtySelection, TabPtyClaim};

pub use background_work::apply as background_work_apply;
pub use launch_diagnostics::AgentLaunchOrigin;
#[cfg(any(test, feature = "test-support"))]
pub use launch_session_detection::registered_launch_marker;
pub use orchestrator::launch_agent_in_background_with_env;
pub use provider_signals::apply as provider_signals_apply;
pub use restored_launch::{
    persist_restored_launch_identity, restore_permission_bypass_authorization,
    restored_fresh_launch_input, restored_resume_session_id, restored_session_resumable,
    RestoredFreshLaunchInput,
};
#[cfg(any(test, feature = "test-support"))]
pub use skill_mirror::extract_revision;
#[cfg(any(test, feature = "test-support"))]
pub use structured_endpoint::remove as structured_endpoint_remove;
pub use structured_endpoint::sse as structured_endpoint_sse;

#[cfg(any(test, feature = "test-support"))]
pub use pty_ownership::OwnershipEvent;

pub use model_defaults::start as start_model_defaults;
pub use provider_update::check_available as check_provider_update_available;
pub use skill_mirror::{
    mirror_skills_for_registry, mirror_skills_to_providers, seed_bundled_skills,
};
pub use utility_deadline::restore as restore_utility_deadlines;

pub use supporter_notify::record_launch as supporter_record_launch;

pub mod orchestration_data;

pub mod curator_runtime;

pub mod curator_reconciliations;

pub mod curator_policy;

pub mod heartbeat_gate;

pub mod planner_replay;

pub mod planner_binding;

pub mod report_target;

pub mod report_plan_ctx;

pub mod report_delivery;

pub mod plan_reminder_model;

pub mod plan_reminder_projection;

#[cfg(any(test, feature = "test-support"))]
pub mod plan_reminder_fixture;

pub mod tab_status_info;

pub mod curator_save;
pub mod neighbor_account;
pub mod neighbor_state;

impl ServiceContext {
    pub fn neighbors(&self) -> &Arc<dyn crate::ports::neighbors::NeighborsPort> {
        crate::ports::neighbors::installed(&self.extensions)
    }
}

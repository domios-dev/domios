//! Immutable, type-keyed store for the long-tail services `ServiceContext` carries.

use std::any::{Any, TypeId};
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

type Slot = Box<dyn Any + Send + Sync>;

pub struct Extensions {
    map: HashMap<TypeId, Slot>,
    // Late slots a caller forgot to pre-register; leaked once per type so references stay valid.
    lazy: parking_lot::Mutex<HashMap<TypeId, &'static (dyn Any + Send + Sync)>>,
}

impl Extensions {
    pub fn get<T: Any + Send + Sync>(&self) -> &T {
        self.try_get::<T>()
            .unwrap_or_else(|| panic!("extension {} is not registered", std::any::type_name::<T>()))
    }

    pub fn try_get<T: Any + Send + Sync>(&self) -> Option<&T> {
        self.map
            .get(&TypeId::of::<T>())
            .and_then(|slot| {
                slot.downcast_ref::<T>()
                    .or_else(|| slot.downcast_ref::<OnceLock<T>>().and_then(OnceLock::get))
            })
            .or_else(|| self.lazy_slot::<T>(false).and_then(OnceLock::get))
    }

    fn lazy_slot<T: Any + Send + Sync>(&self, create: bool) -> Option<&'static OnceLock<T>> {
        let mut lazy = self.lazy.lock();
        if let Some(&slot) = lazy.get(&TypeId::of::<T>()) {
            return slot.downcast_ref::<OnceLock<T>>();
        }
        if !create {
            return None;
        }
        log::debug!(
            "late extension {} created on first use",
            std::any::type_name::<T>()
        );
        let slot: &'static OnceLock<T> = Box::leak(Box::new(OnceLock::new()));
        lazy.insert(TypeId::of::<T>(), slot);
        Some(slot)
    }

    pub fn get_or_init<T: Any + Send + Sync>(&self, init: impl FnOnce() -> T) -> &T {
        self.map
            .get(&TypeId::of::<T>())
            .and_then(|slot| slot.downcast_ref::<OnceLock<T>>())
            .or_else(|| self.lazy_slot::<T>(true))
            .expect("a lazily created late slot always exists")
            .get_or_init(init)
    }

    pub fn set<T: Any + Send + Sync>(&self, value: T) -> Result<(), T> {
        let result = match self
            .map
            .get(&TypeId::of::<T>())
            .and_then(|slot| slot.downcast_ref::<OnceLock<T>>())
        {
            Some(slot) => slot.set(value),
            None => Err(value),
        };
        if result.is_err() {
            log::error!("extension {} could not be set", std::any::type_name::<T>());
        }
        result
    }
}

#[derive(Default)]
pub struct ExtensionsBuilder {
    map: HashMap<TypeId, Slot>,
}

impl ExtensionsBuilder {
    pub fn insert<T: Any + Send + Sync>(&mut self, value: T) {
        if self
            .map
            .insert(TypeId::of::<T>(), Box::new(value))
            .is_some()
        {
            panic!(
                "extension {} is registered twice",
                std::any::type_name::<T>()
            );
        }
    }

    pub fn insert_late<T: Any + Send + Sync>(&mut self) {
        if self
            .map
            .insert(TypeId::of::<T>(), Box::new(OnceLock::<T>::new()))
            .is_some()
        {
            panic!(
                "extension {} is registered twice",
                std::any::type_name::<T>()
            );
        }
    }

    pub(crate) fn insert_service_slots(&mut self) {
        self.insert::<crate::service::status_reconciliation::SnapshotReleaseWake>(
            Default::default(),
        );
        self.insert::<crate::service::dictation::DictationSessions>(Default::default());
        self.insert::<Arc<crate::service::local_recording::hotplug::LocalRecordingHotplug>>(
            Default::default(),
        );
        self.insert_late::<crate::service::provider_accounts::State>();
        self.insert_late::<crate::service::neighbor_account::StartupAccount>();
        self.insert_late::<crate::service::neighbor_account::AccountDataRoot>();
        self.insert::<crate::service::neighbor_state::State>(Default::default());
        self.insert::<Arc<crate::service::neighbor_state::LaunchState>>(Default::default());
        self.insert_late::<crate::CronState>();
        self.insert_late::<crate::CronWake>();
        self.insert_late::<crate::service::curator_runtime::CuratorTabs>();
        self.insert_late::<crate::service::curator_runtime::CuratorEventShutdown>();
        self.insert_late::<crate::service::curator_reconciliations::CuratorReconciliations>();
        self.insert_late::<crate::ports::sentinel::SentinelPorts>();
        self.insert_late::<crate::ports::rest::LocalApiRouter>();
        self.insert_late::<crate::startup::RestApiControlState>();
        self.insert_late::<crate::session::SessionState>();
        self.insert_late::<crate::startup::StorageAuthority>();
        self.insert_late::<std::sync::Weak<crate::service::ServiceContext>>();
        self.insert_late::<crate::service::cron::OwnerPromptRequests>();
        self.insert_late::<crate::service::session_persist::SessionPersistenceWorker>();
        self.insert_late::<Arc<crate::service::turn_resume::Wave>>();
        self.insert_late::<crate::service::launch_input_attach::SessionStartHooks>();
        self.insert_late::<crate::agent::live_state::RestoreReportWorker>();
        self.insert_late::<crate::service::lane_git_queue::LaneGitQueue>();
        self.insert_late::<crate::service::durable_delivery::DurableDeliveryRuntime>();
        self.insert_late::<crate::service::model_providers::ModelProviderClientState>();
        self.insert_late::<crate::service::cloud_machines::CloudMachinesHandle>();
        self.insert_late::<crate::service::workspace_apps::app_server::AppHostOrigins>();
        // A lazy slot is leaked, so the follow worker's Drop would never stop its thread.
        self.insert_late::<std::sync::Mutex<crate::service::kpi_usage_follow::UsageFollows>>();
        #[cfg(test)]
        self.insert_late::<crate::service::provider_accounts::provisioning::QueueLimit>();
    }

    pub fn finish(self) -> Extensions {
        for (type_id, name) in required() {
            if !self.map.contains_key(&type_id) {
                panic!("required extension {name} is missing");
            }
        }
        Extensions {
            map: self.map,
            lazy: Default::default(),
        }
    }
}

fn key<T: Any>() -> (TypeId, &'static str) {
    (TypeId::of::<T>(), std::any::type_name::<T>())
}

/// The single key list both the daemon and `ServiceFixture` must satisfy.
fn required() -> Vec<(TypeId, &'static str)> {
    use crate::service::{
        analytics::AnalyticsCell, billing::BillingCell, neighbor_account::AccountCell,
        receiver_target::LocalRecordingTargets, receiver_target::ReceiverTargets,
        task_files::LaunchTaskFiles, workspace_cwd::WorkspaceRelocationLock, BridgeOutboundRx,
        LoadedPlanProjects, MuxEmitPending, PlanStartupLoaded, PublishedTabStatuses,
        WorkerIdentityAllocator,
    };
    vec![
        key::<crate::config::ConfigState>(),
        key::<crate::MeshStateHandle>(),
        key::<LaunchTaskFiles>(),
        key::<WorkspaceRelocationLock>(),
        key::<AccountCell>(),
        key::<BillingCell>(),
        key::<AnalyticsCell>(),
        key::<crate::ports::orchestration::InstalledOrchestration>(),
        key::<crate::ports::lifecycle::InstalledLifecycle>(),
        key::<crate::ShellCapabilityState>(),
        key::<Arc<crate::service::protocol_recorder::ProtocolRecorder>>(),
        key::<Arc<crate::mem::supervisor::Supervisor>>(),
        key::<Arc<crate::plugin::activity::PluginActivityRegistry>>(),
        key::<Arc<crate::mem::worker_pool::WorkerPool>>(),
        key::<Arc<crate::service::process_tree::ProviderTreeWitnesses>>(),
        key::<BridgeOutboundRx>(),
        key::<Arc<crate::bridge::supervisor::BridgeSupervisor>>(),
        key::<Arc<codeterm_bridge::bridge::threads::ThreadService>>(),
        key::<crate::service::agent_lifecycle::RestartTracker>(),
        key::<crate::delayed_send::DelayedSendQueue>(),
        key::<Arc<crate::secrets::SecretRegistry>>(),
        key::<Arc<crate::transcribe::TranscribeRegistry>>(),
        key::<Arc<codeterm_plugin::converter::ConverterRegistry>>(),
        key::<Arc<codeterm_plugin::graph_nodes::GraphNodeRegistry>>(),
        key::<Arc<codeterm_plugin::event_source::EventSourceRegistry>>(),
        key::<codeterm_plugin::graph_events::SubscriptionTable>(),
        key::<crate::glance::GlanceRegistryHandle>(),
        key::<crate::bubble::BubbleRegistryHandle>(),
        key::<codeterm_plugin::titlebar_tray::TitlebarTrayRegistryHandle>(),
        key::<crate::repowatch::RepoWatchRegistryHandle>(),
        key::<crate::view_host::ViewRegistryHandle>(),
        key::<Arc<crate::service::tab_transport_chat::TabReopenGuards>>(),
        key::<crate::chatpreprocessor::ChatPreprocessorRegistryHandle>(),
        key::<crate::agent_commands::AgentCommandRegistryHandle>(),
        key::<codeterm_plugin::WebhookRegistryHandle>(),
        key::<codeterm_plugin::local_recording::LocalRecordingRegistryHandle>(),
        key::<codeterm_plugin::tab_menu::TabMenuRegistryHandle>(),
        key::<codeterm_plugin::surfaces::SurfaceRegistryHandle>(),
        key::<codeterm_plugin::bundled_apps::BundledAppRegistryHandle>(),
        key::<codeterm_plugin::specializations::SpecializationRegistryHandle>(),
        key::<codeterm_plugin::plugin_input::PluginInputRegistryHandle>(),
        key::<Arc<crate::service::surface::SurfaceRuntimeRegistry>>(),
        key::<Arc<crate::service::surface::SurfaceActivityGate>>(),
        key::<ReceiverTargets>(),
        key::<Arc<crate::service::local_recording::RecordingSelectionStore>>(),
        key::<LocalRecordingTargets>(),
        key::<MuxEmitPending>(),
        key::<crate::service::mux_emitter::MuxEmitter>(),
        key::<PublishedTabStatuses>(),
        key::<Arc<crate::service::PublishedMuxState>>(),
        key::<Arc<crate::service::MuxEmitStats>>(),
        key::<crate::service::output_stream_activity::OutputStreamActivityTx>(),
        key::<crate::pasteboard::PasteboardState>(),
        key::<Arc<crate::service::input_parser::InputParser>>(),
        key::<crate::usage::TabActivity>(),
        key::<Arc<crate::user_last_activity::UserLastActivity>>(),
        key::<crate::usage::poller::UsagePollerSlot>(),
        key::<LoadedPlanProjects>(),
        key::<PlanStartupLoaded>(),
        key::<Arc<crate::service::heartbeat_gate::Gate>>(),
        key::<Arc<crate::service::reply_relay::ReplyRelayRegistry>>(),
        key::<WorkerIdentityAllocator>(),
    ]
}

#[cfg(test)]
pub mod tests;

mod agent_commands;
mod bin_resolve;
mod blueprint_step;
mod bubble;
pub(crate) mod call_deadline;
#[cfg(test)]
mod call_gate;
mod chatbackend;
mod chatpreprocessor;
mod converter;
mod decision_model;
mod event_source;
mod glance;
pub mod grants;
mod host_agent_run;
mod host_api;
#[cfg(test)]
mod host_compute;
mod host_credentials;
mod host_exec;
mod host_net;
mod host_surface;
mod host_transfer;
pub mod hot_reload;
pub mod loader;
pub mod manifest;
mod model_providers;
pub mod plugin_config;
mod plugin_input;
mod plugin_lifecycle;
mod provider;
mod provider_observation;
mod titlebar_tray;
pub(crate) mod toolcall_parse;
mod transcriber;
mod view;
mod vm;
mod webhook;

pub use agent_commands::{catalog_from_manifest, JsAgentCommandHandler};
pub use bin_resolve::{
    cli_binary_candidates, expand_install_dir, expand_install_dirs, forget_resolved_bin,
    forget_resolved_bins, merged_search_path, merged_search_path_with_extra_dirs,
    probe_bin_candidates_with_extra_dirs, probe_bin_from, probe_bin_in, probe_bin_with_environment,
    probe_bin_with_extra_dirs, refresh_user_path, resolved_bin_path, well_known_bin_dirs, BinProbe,
    BinResolution, BinSearchEnvironment, EnvironmentValue, PathSource, SystemPathSource,
};
pub use blueprint_step::JsBlueprintStep;
pub use bubble::JsBubbleProvider;
pub use chatbackend::JsChatBackend;
pub use chatpreprocessor::JsChatPreprocessor;
pub use converter::JsConverter;
pub use decision_model::JsDecisionModel;
pub use event_source::JsEventSource;
pub use glance::JsGlanceProvider;
pub use host_api::sqlite::{lease_plugin_sqlite, PluginSqliteLease};
pub use host_exec::{
    close_plugin_execs, disabled_plugin_ids, shutdown_all as shutdown_plugin_execs,
};
pub use plugin_input::JsPluginInputHandler;
pub use titlebar_tray::JsTitlebarTrayProvider;
pub use transcriber::JsTranscriber;
pub use view::JsViewProvider;
pub use webhook::JsWebhookReceiver;

/// Serializes the tests that mutate process-wide env or the shared resolver
/// memo, which now live in more than one module.
#[cfg(test)]
pub(crate) static PROCESS_TEST_LOCK: std::sync::LazyLock<parking_lot::Mutex<()>> =
    std::sync::LazyLock::new(|| parking_lot::Mutex::new(()));

#[cfg(test)]
mod parity_test;

#[cfg(test)]
pub(crate) use parity_test::native_provider_fixture;

#[cfg(test)]
mod parity_converter_test;

#[cfg(test)]
mod fetch_async;

#[cfg(any(test, feature = "test-support"))]
pub use host_net::fetch_test_port;
pub use hot_reload::{
    pending_reload_ids, plugin_load_errors, set_watcher_service, CapabilityRegistries,
    HotReloadRegistry, PluginLoadError,
};
pub use loader::{default_roots, load_one, scan_roots, LoadOutcome};
pub use provider::JsProvider;

pub use manifest::{
    manifest_settings_sections, resolve_hook_event_roster, substitute_template,
    unknown_template_placeholder, CommandsConfig, CredentialConfig, CwdEncoding, IntegrationConfig,
    IntegrationKind, PermissionsConfig, PluginBundledAppBackendSpec, PluginBundledAppDescriptor,
    PluginBundledAppManifest, PluginManifest, PluginSpecializationDescriptor,
    PluginSpecializationManifest, RuleConfig, ScheduleDecl, SerdeHookEventBinding, SerdeModelInfo,
    SerdeProviderReadinessStrategy, SerdeReadinessStrategy, SerdeSessionIdInjection,
    SerdeTaskDelivery, SerdeVerifySubmit, SessionsConfig, SignalHintDecl, SkillsConfig,
    SpawnConfig, TabMenuAction, TabMenuItem, TitlebarTrayCap, TitlebarTrayConfig, TrustGrantConfig,
    UsageConfig, VerifiedPluginVerb, ViewHostAction, ViewInputs, WebhookReceiverCap,
    WebhookReceiverKind, LAUNCH_TEMPLATE_PLACEHOLDERS, MAX_PLUGIN_SPECIALIZATIONS,
    RESUME_TEMPLATE_PLACEHOLDERS,
};
use vm::call_json_strict;
pub use vm::{call_json, has_method, spawn_blocking, PluginVm, VmError, ASYNC_JOB_TIMEOUT_ERROR};

pub fn export_protocol_contracts(config: &ts_rs::Config) -> Result<(), Box<dyn std::error::Error>> {
    manifest::export_protocol_contracts(config)?;
    decision_model::export_protocol_contracts(config)?;
    blueprint_step::export_protocol_contracts(config)?;
    provider::export_protocol_contracts(config)?;
    agent_commands::export_protocol_contracts(config)?;
    chatpreprocessor::export_protocol_contracts(config)?;
    chatbackend::export_protocol_contracts(config)?;
    host_api::export_protocol_contracts(config)?;
    host_exec::export_protocol_contracts(config)?;
    host_net::export_protocol_contracts(config)?;
    converter::export_protocol_contracts(config)?;
    titlebar_tray::export_protocol_contracts(config)?;
    transcriber::export_protocol_contracts(config)?;
    Ok(())
}

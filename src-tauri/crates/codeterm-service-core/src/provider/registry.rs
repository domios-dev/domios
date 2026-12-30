//! `ProviderRegistry` — the single facade fronting both provider stores (PTY
//! agents + JS chat backends) so call-sites stop touching two registries.
//! Routing keys off transport, never an id literal.

use std::sync::Arc;

use super::catalogue_cache::RevisionCache;
use crate::agent::provider::{
    observe_launch_binary_candidates_in, ProviderDescriptor, ProviderTransport,
};
use crate::agent::registry::{AgentRegistry, ProviderStartupStatus};
use crate::chatbackend::ChatBackendRegistryHandle;

type CliRevision = (u64, u64, u64);
pub(super) type CatalogueRevision = (
    Vec<crate::agent::model_catalog::ModelCatalogueChanged>,
    u64,
    u64,
    Vec<(String, u64)>,
);

pub struct ProviderRegistry {
    agents: Arc<AgentRegistry>,
    chat_backends: ChatBackendRegistryHandle,
    profile_readiness_cache: parking_lot::Mutex<super::profile_readiness::ProfileCache>,
    cli_status_cache: parking_lot::Mutex<
        RevisionCache<CliRevision, codeterm_plugin::provider_cli::ProviderCliStatus>,
    >,
    pub(super) catalogue_values_cache:
        parking_lot::Mutex<RevisionCache<CatalogueRevision, Vec<serde_json::Value>>>,
}

impl ProviderRegistry {
    pub fn new(agents: Arc<AgentRegistry>, chat_backends: ChatBackendRegistryHandle) -> Self {
        Self {
            agents,
            chat_backends,
            profile_readiness_cache: Default::default(),
            cli_status_cache: Default::default(),
            catalogue_values_cache: Default::default(),
        }
    }

    /// Every provider as a transport-tagged descriptor. Chat backends are
    /// filtered to user-spawnable ones (bare `chatBackend: true` is hidden).
    /// Chat backend descriptors are lifecycle snapshots; this path never calls
    /// into a plugin VM.
    pub fn describe_all(&self) -> Vec<ProviderDescriptor> {
        self.describe(false)
    }

    pub fn describe_metadata(&self) -> Vec<ProviderDescriptor> {
        self.describe(true)
    }

    fn describe(&self, metadata_only: bool) -> Vec<ProviderDescriptor> {
        let mut out: Vec<_> = self
            .agents
            .all_provider_arcs()
            .iter()
            .map(|provider| {
                let mut descriptor = provider.describe();
                descriptor.availability = if metadata_only {
                    crate::agent::provider::ProviderAvailability::Unknown
                } else if let Some(status) =
                    descriptor.agent_runtime.as_ref().and_then(|capability| {
                        super::profile_readiness::observe(
                            &descriptor.id,
                            capability,
                            &provider.cli_search_dirs(),
                            &self.profile_readiness_cache,
                        )
                    })
                {
                    status.availability
                } else {
                    let binary = descriptor
                        .agent_runtime
                        .as_ref()
                        .map(|runtime| runtime.command.binary.as_str())
                        .unwrap_or_else(|| provider.binary_name());
                    let install_dirs =
                        provider.cli_install_dirs(crate::agent::provider::current_platform_tag());
                    let candidates = provider.cli_binary_candidates(binary);
                    observe_launch_binary_candidates_in(&candidates, &install_dirs).availability
                };
                descriptor
            })
            .collect();
        for descriptor in &mut out {
            if descriptor.remote_task.is_some() {
                if let Some(remote) = self.chat_backends.descriptor(&descriptor.id) {
                    descriptor.remote_task = remote.remote_task;
                    descriptor.catalogue_version =
                        descriptor.catalogue_version.max(remote.catalogue_version);
                }
            }
        }
        let mut ids = self.chat_backends.ids();
        ids.sort();
        for id in ids {
            if out.iter().any(|agent| agent.id == id) {
                continue;
            }
            let Some(backend) = self.chat_backends.get(&id) else {
                continue;
            };
            if !backend.spawnable() {
                continue;
            }
            if let Some(mut descriptor) = self.chat_backends.descriptor(&id) {
                if metadata_only {
                    descriptor.availability = crate::agent::provider::ProviderAvailability::Unknown;
                }
                out.push(descriptor);
            }
        }
        out
    }

    pub(super) fn profile_status(
        &self,
        id: &str,
    ) -> Option<codeterm_plugin::provider_cli::ProviderCliStatus> {
        let provider = self.agents.provider_arc(id)?;
        let capability = provider.agent_runtime()?;
        let mut status = super::profile_readiness::observe(
            id,
            &capability,
            &provider.cli_search_dirs(),
            &self.profile_readiness_cache,
        )?;
        status.display_name = Some(provider.display_name().to_owned());
        Some(status)
    }

    pub(crate) fn recheck_profiles(&self, id: &str) {
        if self
            .agents
            .provider_arc(id)
            .and_then(|provider| provider.agent_runtime())
            .is_some_and(|runtime| runtime.launch_profiles.is_some())
        {
            if let Ok(root) =
                crate::service::agent_runtime::launch_profile_install::profile_root(id)
            {
                super::profile_readiness::invalidate(&root);
            }
        }
    }

    pub(super) fn provider_install_dirs(
        &self,
        id: &str,
        platform: &str,
    ) -> Vec<std::path::PathBuf> {
        self.agents
            .provider_arc(id)
            .map(|provider| provider.cli_install_dirs(platform))
            .unwrap_or_default()
    }

    pub(crate) fn refresh_cli_status(
        &self,
        id: &str,
        platform: &str,
    ) -> Result<codeterm_plugin::provider_cli::ProviderCliStatus, String> {
        self.recheck_profiles(id);
        let key = format!(
            "{}:{platform}",
            codeterm_plugin::provider_account::cache_key(id)
        );
        self.cli_status_cache.lock().remove(&key);
        self.catalogue_values_cache.lock().clear();
        if self.profile_status(id).is_some() {
            return self.cli_status(id, platform);
        }
        codeterm_plugin::js_runtime::refresh_user_path();
        if let Some(provider) = self.agents.provider_arc(id) {
            if let Some(cli) = provider.cli_binary() {
                codeterm_plugin::js_runtime::forget_resolved_bin(cli);
            }
            for alias in provider.cli_binary_aliases() {
                codeterm_plugin::js_runtime::forget_resolved_bin(alias);
            }
            if let Some(runtime) = provider.agent_runtime() {
                codeterm_plugin::js_runtime::forget_resolved_bin(&runtime.command.binary);
            }
            codeterm_plugin::js_runtime::forget_resolved_bin(provider.binary_name());
            self.observe_installation(id);
            if let Some(path) = provider.resolved_cli_path() {
                codeterm_plugin::provider_version::refresh(&path);
            }
        }
        self.cli_status(id, platform)
    }

    pub fn check_cli_updates(
        &self,
        id: &str,
        platform: &str,
    ) -> Result<codeterm_plugin::provider_cli::ProviderCliStatus, String> {
        let mut status = self.refresh_cli_status(id, platform)?;
        let Some(provider) = self.agents.provider_arc(id) else {
            return Ok(status);
        };
        if let Some(profiles) = status.launch_profiles.as_mut() {
            if let Some(capability) = provider.agent_runtime() {
                super::profile_updates::check_profiles(id, &capability, profiles);
            }
        } else if status.installed == Some(true) {
            let answer = provider
                .supports_update_check()
                .then(|| provider.check_for_update())
                .flatten()
                .filter(|answer| {
                    status.detected_version.as_deref() == Some(answer.current_version.as_str())
                });
            status.update_check_answered = Some(answer.is_some());
            status.latest_version = crate::service::provider_update::newer_target_for_detected(
                answer,
                status.detected_version.as_deref(),
            )
            .map(|version| version.latest_version);
            let compatibility = provider.cli_compatibility();
            let self_update = provider.provider_self_update_capability().is_some();
            status.update_action_supported = status.required
                && status.update_refusal.is_none()
                && match (status.updater.as_deref(), status.latest_version.as_deref()) {
                    (Some(updater), Some(target)) => {
                        crate::service::provider_update::compatible_command_for_target(
                            updater,
                            target,
                            compatibility.as_ref(),
                        )
                        .is_ok()
                    }
                    (Some(updater), None) => {
                        !self_update
                            && !updater.contains("{version}")
                            && compatibility.as_ref().is_none_or(|manifest| {
                                manifest.validate().is_ok() && manifest.breaking.is_empty()
                            })
                    }
                    (None, _) => false,
                };
        }
        if !self
            .agents
            .provider_arc(id)
            .is_some_and(|current| Arc::ptr_eq(&current, &provider))
        {
            return Err("Provider changed during update discovery".into());
        }
        Ok(status)
    }

    pub(crate) fn cli_status(
        &self,
        id: &str,
        platform: &str,
    ) -> Result<codeterm_plugin::provider_cli::ProviderCliStatus, String> {
        if let Some(status) = self.profile_status(id) {
            return Ok(status);
        }
        let started = std::time::Instant::now();
        let revision = self.cli_revision(id);
        let key = format!(
            "{}:{platform}",
            codeterm_plugin::provider_account::cache_key(id)
        );
        let provider = self.agents.provider_arc(id);
        let install_dirs = provider
            .as_ref()
            .map(|provider| provider.cli_install_dirs(platform))
            .unwrap_or_default();
        let cached = self.cli_status_cache.lock().get(&key, &revision);
        if let Some(status) = cached.filter(|status| {
            super::catalogue_cache::misses_still_hold(
                super::catalogue_cache::unresolved_cli(status),
                |binary| {
                    let found = |candidate: &str| {
                        super::catalogue_cache::binary_found_in(candidate, &install_dirs)
                    };
                    match provider.as_ref() {
                        Some(provider) => provider
                            .cli_binary_candidates(binary)
                            .into_iter()
                            .any(found),
                        None => found(binary),
                    }
                },
            )
        }) {
            log::debug!(
                "[providers.cli_cache] provider={} hit=true elapsed_us={}",
                id,
                started.elapsed().as_micros()
            );
            return Ok(status);
        }
        log::debug!(
            "[providers.cli_cache] provider={} hit=false elapsed_us={}",
            id,
            started.elapsed().as_micros()
        );
        let status = self.compute_cli_status(id, platform)?;
        if self.cli_revision(id) == revision {
            self.cli_status_cache
                .lock()
                .insert(key, revision, status.clone());
        }
        Ok(status)
    }

    fn cli_revision(&self, id: &str) -> CliRevision {
        self.observe_installation(id);
        (
            crate::agent::model_catalog::current_version(id),
            codeterm_plugin::provider_version::revision(),
            crate::service::provider_update::revision()
                .wrapping_add(crate::service::provider_cli_actions::update_revision()),
        )
    }

    pub(super) fn catalogue_revision(&self) -> CatalogueRevision {
        for id in self.agents.provider_ids() {
            self.observe_installation(&id);
        }
        (
            crate::agent::model_catalog::version_snapshot(),
            codeterm_plugin::provider_version::revision(),
            crate::service::provider_update::revision(),
            super::profile_readiness::provider_revisions(self.agents.provider_ids()),
        )
    }

    pub(crate) fn observe_installation(&self, id: &str) {
        let Some(provider) = self.agents.provider_arc(id) else {
            return;
        };
        let Some(package) = provider.cli_npm_package() else {
            return;
        };
        let Some(path) = provider.resolved_cli_path() else {
            return;
        };
        if let Some(metadata) = codeterm_plugin::provider_self_update::volta::package_metadata(
            &path,
            &package,
            crate::agent::provider::current_platform_tag(),
        ) {
            codeterm_plugin::provider_version::observe_installation(&path, &metadata);
        }
    }

    pub(crate) fn compute_cli_status(
        &self,
        id: &str,
        platform: &str,
    ) -> Result<codeterm_plugin::provider_cli::ProviderCliStatus, String> {
        match self.transport_of(id) {
            Some(ProviderTransport::ChatBackend)
                if self
                    .agents
                    .provider_arc(id)
                    .map(|p| p.agent_runtime().is_some())
                    != Some(true) =>
            {
                Ok(codeterm_plugin::provider_cli::no_cli())
            }
            Some(ProviderTransport::Pty | ProviderTransport::ChatBackend) => {
                let metadata_started = std::time::Instant::now();
                let provider = self
                    .agents
                    .provider_arc(id)
                    .ok_or_else(|| format!("Unknown provider: {id}"))?;
                let binary = provider
                    .cli_binary()
                    .map(str::to_owned)
                    .or_else(|| {
                        provider
                            .agent_runtime()
                            .map(|runtime| runtime.command.binary)
                    })
                    .unwrap_or_else(|| provider.binary_name().to_owned());
                let installer = provider.install_command(platform);
                let install_dirs = provider.cli_install_dirs(platform);
                let updater = provider.update_command(platform);
                let compatibility = provider.cli_compatibility();
                let metadata_us = metadata_started.elapsed().as_micros();
                let observe_started = std::time::Instant::now();
                let mut status =
                    codeterm_plugin::provider_cli::observe_cli_with_compatibility_candidates_in(
                        binary,
                        provider.cli_binary_aliases(),
                        &install_dirs,
                        installer,
                        updater,
                        compatibility.as_ref(),
                    );
                let observe_us = observe_started.elapsed().as_micros();
                let update_started = std::time::Instant::now();
                status.update_summary = crate::service::provider_update::status_summary(
                    id,
                    status.detected_version.as_deref(),
                );
                status.display_name = Some(provider.display_name().to_owned());
                status.latest_version = crate::service::provider_update::newer_target_for_detected(
                    crate::service::provider_update::available_version(id),
                    status.detected_version.as_deref(),
                )
                .map(|version| version.latest_version);
                status.update_job = crate::service::provider_cli_actions::update_job_for_detected(
                    id,
                    status.detected_version.as_deref(),
                    status.latest_version.as_deref(),
                );
                if let Some(capability) = provider.provider_self_update_capability() {
                    status.apply_self_update(&capability, platform);
                }
                status.apply_install_owner(provider.cli_npm_package().as_deref(), platform);
                if status.update_job.is_none() {
                    if let Some(summary) = status
                        .update_summary
                        .as_ref()
                        .filter(|summary| summary.starts_with("CLI update failed:"))
                    {
                        status.update_job =
                            Some(codeterm_plugin::provider_cli::ProviderCliUpdateJob {
                                tab_id: String::new(),
                                state: "failed".into(),
                                summary: summary.clone(),
                            });
                    }
                }
                log::debug!(
                    "[providers.cli_observe] provider={} metadata_us={} observe_us={} update_us={}",
                    id,
                    metadata_us,
                    observe_us,
                    update_started.elapsed().as_micros()
                );
                Ok(status)
            }
            None => Err(format!("Unknown provider: {id}")),
        }
    }

    /// Transport routing for a spawn target. `None` ⇒ id is neither a known
    /// agent nor a registered chat backend.
    pub fn transport_of(&self, id: &str) -> Option<ProviderTransport> {
        if let Some(provider) = self
            .agents
            .provider_arc(id)
            .filter(|provider| provider.remote_task_capability().is_some())
        {
            return Some(if provider.agent_runtime().is_some() {
                ProviderTransport::ChatBackend
            } else {
                ProviderTransport::Pty
            });
        }
        if self.chat_backends.get(id).is_some() {
            return Some(ProviderTransport::ChatBackend);
        }
        self.agents.provider_arc(id).map(|provider| {
            if provider.agent_runtime().is_some() {
                ProviderTransport::ChatBackend
            } else {
                ProviderTransport::Pty
            }
        })
    }

    /// True when `id` names a registered chat backend that is user-spawnable.
    pub fn is_spawnable_chat_backend(&self, id: &str) -> bool {
        if self
            .agents
            .with_provider(id, |p| p.agent_runtime().is_some())
            == Some(true)
        {
            return true;
        }
        self.chat_backends
            .get(id)
            .map(|b| b.spawnable())
            .unwrap_or(false)
    }

    /// Ids offered to spawn callers: all agents plus user-spawnable backends.
    pub fn spawnable_ids(&self) -> Vec<String> {
        let mut ids = self.agents.provider_ids();
        let mut chat_ids = self.chat_backends.ids();
        chat_ids.retain(|id| self.is_spawnable_chat_backend(id));
        ids.extend(chat_ids);
        ids.sort();
        ids.dedup();
        ids
    }

    /// Startup-readiness gate (T2) for a PTY agent provider.
    pub fn wait_for_agent_startup(&self, id: &str) -> ProviderStartupStatus {
        self.agents.wait_for_provider_startup(id)
    }
}

#[cfg(test)]
mod tests;

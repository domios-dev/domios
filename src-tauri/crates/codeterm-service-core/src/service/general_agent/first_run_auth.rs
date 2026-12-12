use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
};

use crate::service::{agent_runtime, provider_accounts, ServiceContext};
use codeterm_plugin::provider::{AgentProvider, AuthStatusProbe};
use codeterm_types::config::provider_accounts::IMPLICIT_ACCOUNT;
use serde::Serialize;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FirstRunAuthStatus {
    pub signed_in: bool,
}

#[derive(PartialEq)]
struct PendingScope {
    picker: String,
    nonce: Option<String>,
    installation: Option<String>,
    generation: u64,
    configuration: serde_json::Value,
    environment: Arc<BTreeMap<String, Option<String>>>,
    store: PathBuf,
    store_identity: codeterm_util::fs_links::FileIdentity,
    cwd: PathBuf,
    removals: Vec<String>,
}

impl PendingScope {
    fn capture(
        svc: &ServiceContext,
        config: &crate::config::ConfigState,
        provider: &dyn AgentProvider,
        cwd: &Path,
    ) -> Option<Self> {
        let configuration = {
            let cfg = config.lock();
            if !super::needs_first_run_picker(
                cfg.general_agent.enabled,
                cfg.general_agent.first_run_complete,
            ) {
                return None;
            }
            let settings = cfg.agents.get(provider.id())?;
            if !["structured_signals", "capability_probe_enabled"]
                .iter()
                .any(|key| settings.extra.get(*key).and_then(toml::Value::as_bool) == Some(true))
            {
                return None;
            }
            serde_json::to_value((&cfg.general_agent, settings, cfg.plugins.get(provider.id())))
                .ok()?
        };
        let (picker, nonce) = {
            let mux = svc.mux.read();
            if mux.resolve_tab_id(super::GENERAL_ALIAS).is_some() {
                return None;
            }
            let mut pickers = mux
                .all_tabs()
                .filter(|tab| tab.description.as_deref() == Some(super::FIRST_RUN_TAB_MARKER));
            let tab = pickers.next()?;
            if pickers.next().is_some()
                || tab.id.starts_with("mesh:")
                || tab.tab_type != crate::multiplexer::types::TabType::Choice
                || !tab.skip_snapshot
                || tab.ownership.is_some()
                || tab.parent_tab_id.is_some()
                || tab.team_id.is_some()
                || tab.agent_session_id.is_some()
                || tab.pty_id.is_some()
                || tab.agent_type.is_some()
                || tab.restorable_launch.account_id.is_some()
                || tab.restorable_launch.account_namespace.is_some()
                || tab.agent_runtime_config.is_some()
                || agent_runtime::engine::for_tab(&tab.id).is_some()
                || mux.all_tabs().any(|other| {
                    other.id != tab.id && (other.protected || super::is_general_agent(other))
                })
            {
                return None;
            }
            (tab.id.clone(), tab.session_binding_nonce.clone())
        };
        let selection = super::session_contract::main_launch_selection(
            provider.id(),
            None,
            super::session_contract::FreshLaunchSelection::default(),
        );
        let accounts = super::session_contract::LaunchOwnership::Main.runtime_accounts(None);
        if selection.launch_profile.is_some() || accounts != (None, None) {
            return None;
        }
        let runtime = provider.agent_runtime()?;
        if runtime.profile_command(None).is_err() || provider.model_provider_config().is_some() {
            return None;
        }
        if runtime.sdk_runtime.as_ref()?.required_cli_binary.as_deref()
            != Some(provider.cli_binary()?)
        {
            return None;
        }
        let environment =
            agent_runtime::session_store::default_overlay_for_provider(svc, provider.id())?;
        if runtime
            .effective_store_environment(None)
            .iter()
            .any(|entry| {
                environment
                    .get(&entry.variable)
                    .and_then(Option::as_ref)
                    .is_none()
                    || runtime
                        .inherited_environment_exclusions
                        .iter()
                        .any(|key| key.eq_ignore_ascii_case(&entry.variable))
            })
        {
            return None;
        }
        let account = provider.account_capability()?;
        let store = PathBuf::from(environment.get(&account.home_environment)?.as_ref()?);
        if !store.is_absolute() || !store.is_dir() {
            return None;
        }
        let store = std::fs::canonicalize(store).ok()?;
        let directory = codeterm_util::private_file::open_directory_owner_only(&store).ok()?;
        let store_identity = codeterm_util::fs_links::identity(&directory).ok()?;
        if !cwd.is_absolute() || !cwd.is_dir() {
            return None;
        }
        let installation = agent_runtime::login::local_installation_id(svc);
        let generation = provider_accounts::first_run_scope_generation(
            svc,
            installation.as_deref(),
            provider.id(),
            IMPLICIT_ACCOUNT,
            None,
        );
        Some(Self {
            picker,
            nonce,
            installation,
            generation,
            configuration,
            environment,
            store,
            store_identity,
            cwd: cwd.to_owned(),
            removals: runtime.inherited_environment_exclusions,
        })
    }
}

pub fn read(
    svc: &ServiceContext,
    config: &crate::config::ConfigState,
    provider_id: &str,
) -> FirstRunAuthStatus {
    let Some(_permit) = provider_accounts::first_run_probe_permit() else {
        return FirstRunAuthStatus::default();
    };
    read_with(
        svc,
        config,
        provider_id,
        &super::general_dir(),
        |provider, probe, scope| {
            crate::service::provider_signals_probe::capture_scoped_in(
                provider.cli_binary()?,
                &provider.cli_install_dirs(crate::agent::provider::current_platform_tag()),
                probe,
                &scope.cwd,
                scope.environment.clone(),
                &scope.removals,
            )
            .ok()
        },
    )
}

fn read_with(
    svc: &ServiceContext,
    config: &crate::config::ConfigState,
    provider_id: &str,
    cwd: &Path,
    read: impl FnOnce(&dyn AgentProvider, &AuthStatusProbe, &PendingScope) -> Option<serde_json::Value>,
) -> FirstRunAuthStatus {
    let signed_in = (|| {
        let provider = svc.agent_registry.provider_arc(provider_id)?;
        if provider.id() != provider_id {
            return None;
        }
        let probe = provider.auth_status_probe()?;
        let before = PendingScope::capture(svc, config, provider.as_ref(), cwd)?;
        let record = read(provider.as_ref(), &probe, &before)?;
        let status = provider.parse_auth_status(&record)?;
        if !status.logged_in {
            return None;
        }
        if let Some(directory) = status.config_directory.as_deref() {
            if !Path::new(directory).is_absolute()
                || std::fs::canonicalize(directory).ok()? != before.store
            {
                return None;
            }
        }
        let current = svc.agent_registry.provider_arc(provider_id)?;
        if !Arc::ptr_eq(&provider, &current)
            || PendingScope::capture(svc, config, current.as_ref(), cwd)? != before
        {
            return None;
        }
        Some(true)
    })()
    .unwrap_or(false);
    FirstRunAuthStatus { signed_in }
}

#[cfg(test)]
mod tests;

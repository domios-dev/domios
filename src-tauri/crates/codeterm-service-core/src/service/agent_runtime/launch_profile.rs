use super::model::RuntimeFailure;
use codeterm_plugin::{
    agent_runtime::{AgentRuntimeCapability, AgentRuntimeCommand, LaunchAuthority},
    provider::AgentProvider,
};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap},
    path::PathBuf,
};

/// The launch profile this tab's runtime was started on; a launch derived from the tab needs it too.
pub fn of_tab(tab: &crate::multiplexer::types::Tab) -> Option<String> {
    tab.agent_runtime_config
        .as_ref()?
        .get("launchProfile")?
        .as_str()
        .filter(|profile| !profile.is_empty())
        .map(str::to_owned)
}

pub(super) struct ResolvedLaunch {
    pub binary: PathBuf,
    /// The provider CLI that answers: `binary`, or the one its SDK host starts.
    pub cli: PathBuf,
    pub capability: AgentRuntimeCapability,
    pub env: BTreeMap<String, String>,
    pub extra_bin_dirs: Vec<PathBuf>,
    working_directory: Option<String>,
    profile: Option<String>,
    nonce: String,
}

impl ResolvedLaunch {
    /// A profile-less launch of `capability`'s own command from `binary`.
    #[cfg(test)]
    pub(super) fn unprofiled(binary: &str, capability: AgentRuntimeCapability) -> Self {
        Self {
            binary: PathBuf::from(binary),
            cli: PathBuf::from(binary),
            capability,
            env: BTreeMap::new(),
            extra_bin_dirs: Vec::new(),
            working_directory: None,
            profile: None,
            nonce: String::new(),
        }
    }

    /// The agent process's directory: the profile's host-owned one when declared, else the tab's.
    pub(super) fn process_cwd<'a>(&'a self, tab_cwd: &'a str) -> &'a str {
        self.working_directory.as_deref().unwrap_or(tab_cwd)
    }

    pub(super) fn profile(&self) -> Option<&str> {
        self.profile.as_deref()
    }

    pub(super) fn apply_environment(
        &self,
        env: &mut HashMap<String, String>,
        sandbox: BTreeMap<String, String>,
    ) {
        env.extend(self.env.clone());
        env.extend(sandbox);
    }

    pub(super) fn verifies(&self, svc: &crate::service::ServiceContext, tab: &str) -> bool {
        let mux = svc.mux.read();
        mux.get_tab(tab).is_some_and(|target| {
            target.session_binding_nonce.as_deref() == Some(self.nonce.as_str())
                && target
                    .agent_runtime_config
                    .as_ref()
                    .and_then(|config| config.get("launchProfile"))
                    == self
                        .profile
                        .as_ref()
                        .map(|profile| Value::String(profile.clone()))
                        .as_ref()
        })
    }
}

#[derive(Debug)]
struct SelectedLaunch {
    capability: AgentRuntimeCapability,
    env: BTreeMap<String, String>,
    profile: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum LaunchProfileError {
    BindingMismatch,
    InvalidReference,
    Declaration(String),
}
impl std::fmt::Display for LaunchProfileError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::BindingMismatch => f.write_str("the agent changed while it was starting"),
            Self::InvalidReference => f.write_str("the saved launch profile is not valid"),
            Self::Declaration(reason) => write!(f, "the launch profile cannot be used: {reason}"),
        }
    }
}

fn select(
    capability: &AgentRuntimeCapability,
    config: &Value,
    current_nonce: Option<&str>,
    expected_nonce: &str,
) -> Result<SelectedLaunch, LaunchProfileError> {
    if expected_nonce.is_empty() || current_nonce != Some(expected_nonce) {
        return Err(LaunchProfileError::BindingMismatch);
    }
    let profile = match config.get("launchProfile") {
        None => None,
        Some(Value::String(name)) if !name.is_empty() => Some(name.clone()),
        Some(_) => return Err(LaunchProfileError::InvalidReference),
    };
    let command = capability
        .profile_command(profile.as_deref())
        .map_err(|error| LaunchProfileError::Declaration(error.to_string()))?;
    let env = profile
        .as_ref()
        .and_then(|name| capability.launch_profiles.as_ref()?.get(name))
        .map(|profile| profile.env.clone())
        .unwrap_or_default();
    let mut resolved = capability.clone();
    resolved.command = command;
    if let (Some(bridges), Some(client)) = (
        resolved.client_bridges.as_mut(),
        profile
            .as_ref()
            .and_then(|name| capability.launch_profiles.as_ref()?.get(name))
            .and_then(|profile| profile.client_capabilities.as_ref()),
    ) {
        client.restrict(bridges);
    }
    Ok(SelectedLaunch {
        capability: resolved,
        env,
        profile,
    })
}

fn command_from_receipt(mut command: AgentRuntimeCommand) -> AgentRuntimeCommand {
    if let Some(script) = command.args.first_mut() {
        *script = codeterm_paths::strip_verbatim_prefix(script);
    }
    command
}

fn runtime_binary_failure(
    adapter: &dyn AgentProvider,
    binary: &str,
    error: codeterm_plugin::js_runtime::manifest::RuntimeManifestError,
) -> RuntimeFailure {
    if matches!(
        error,
        codeterm_plugin::js_runtime::manifest::RuntimeManifestError::BinaryUnavailable
    ) {
        let probe = adapter.probe_cli_binary(binary);
        let platform = crate::agent::provider::current_platform_tag();
        let preflight = crate::service::spawn_cli::ProviderPreflightError::BinaryUnavailable {
            provider_id: adapter.id().to_string(),
            display_name: adapter.display_name().to_string(),
            binary: binary.to_string(),
            searched: probe.searched,
            install_hint: adapter.install_command(platform),
        };
        return RuntimeFailure::SpawnFailed {
            reason: preflight.to_string(),
        };
    }
    RuntimeFailure::Refused(error.to_string())
}

#[cfg(test)]
fn verify_min_runtime_version(
    raw_output: &str,
    min_version: &str,
) -> Result<String, RuntimeFailure> {
    super::sdk_runtime_preflight::verify_min_runtime_version(raw_output, min_version)
        .map_err(|reason| RuntimeFailure::SpawnFailed { reason })
}

/// The program the launch runs. An absent SDK host runtime is left to `resolve_sdk_runtime`,
/// which may use Domios' own copy.
fn authorize_binary(
    adapter: &dyn AgentProvider,
    authority: &LaunchAuthority,
    selected: &SelectedLaunch,
) -> Result<Option<PathBuf>, RuntimeFailure> {
    use codeterm_plugin::js_runtime::manifest::RuntimeManifestError;
    match adapter.authorize_agent_runtime(authority, selected.profile.as_deref()) {
        Ok(path) => Ok(Some(path)),
        Err(RuntimeManifestError::BinaryUnavailable)
            if selected.capability.sdk_runtime.is_some() =>
        {
            Ok(None)
        }
        Err(error) => Err(runtime_binary_failure(
            adapter,
            &selected.capability.command.binary,
            error,
        )),
    }
}

/// The program to start, and the provider CLI that answers: the same one unless an SDK host starts it.
fn resolve_sdk_runtime(
    svc: &crate::service::ServiceContext,
    tab: &str,
    adapter: &dyn AgentProvider,
    binary: Option<PathBuf>,
    selected: &mut SelectedLaunch,
) -> Result<(PathBuf, PathBuf), RuntimeFailure> {
    let Some(sdk) = selected.capability.sdk_runtime.clone() else {
        let binary = binary.ok_or_else(|| RuntimeFailure::SpawnFailed {
            reason: format!("{} executable is unavailable", adapter.display_name()),
        })?;
        return Ok((binary.clone(), binary));
    };
    let mut cli = None;
    super::sdk_runtime_preflight::verify_plugin_trust(adapter)
        .map_err(|reason| RuntimeFailure::SpawnFailed { reason })?;
    let bundle_dir = adapter
        .bundle_dir()
        .ok_or_else(|| RuntimeFailure::SpawnFailed {
            reason: format!(
                "{} SDK runtime bundle directory is unavailable",
                adapter.display_name()
            ),
        })?;
    let script = selected
        .capability
        .resolve_bundle_script(&bundle_dir)
        .map_err(|error| RuntimeFailure::SpawnFailed {
            reason: format!(
                "{} SDK runtime host script invalid: {error}",
                adapter.display_name()
            ),
        })?
        .ok_or_else(|| RuntimeFailure::SpawnFailed {
            reason: format!("{} SDK runtime host script missing", adapter.display_name()),
        })?;
    let vendor = super::sdk_runtime_preflight::verify_packaged_sdk_vendor(
        adapter,
        &script,
        &bundle_dir,
        &sdk,
    )
    .map_err(|reason| RuntimeFailure::SpawnFailed { reason })?;
    let script_arg = codeterm_paths::strip_verbatim_prefix(&script.to_string_lossy());
    selected.capability.command.args.insert(0, script_arg);
    if let Some(cli_bin) = sdk.required_cli_binary.as_deref() {
        let probe = adapter.probe_cli_binary(cli_bin);
        let resolved_cli = match probe.resolution {
            codeterm_plugin::js_runtime::BinResolution::Found(path) => path,
            codeterm_plugin::js_runtime::BinResolution::Missing => {
                let platform = crate::agent::provider::current_platform_tag();
                let preflight =
                    crate::service::spawn_cli::ProviderPreflightError::BinaryUnavailable {
                        provider_id: adapter.id().to_string(),
                        display_name: adapter.display_name().to_string(),
                        binary: cli_bin.to_string(),
                        searched: probe.searched,
                        install_hint: adapter.install_command(platform),
                    };
                return Err(RuntimeFailure::SpawnFailed {
                    reason: preflight.to_string(),
                });
            }
            codeterm_plugin::js_runtime::BinResolution::Unknown => {
                return Err(RuntimeFailure::SpawnFailed {
                    reason: format!(
                        "{} executable '{cli_bin}' availability could not be verified",
                        adapter.display_name()
                    ),
                });
            }
        };
        super::sdk_runtime_preflight::verify_executable_binary(
            &resolved_cli,
            adapter.display_name(),
        )
        .map_err(|reason| RuntimeFailure::SpawnFailed { reason })?;
        selected.env.insert(
            sdk.executable_env.clone(),
            codeterm_paths::strip_verbatim_prefix(&resolved_cli.to_string_lossy()),
        );
        cli = Some(resolved_cli);
    }
    let (binary, host_version) = super::host_runtime::select(
        binary,
        &selected.capability.command.binary,
        &sdk.min_host_runtime_version,
    )
    .ok_or_else(|| RuntimeFailure::SpawnFailed {
        reason: super::sdk_runtime_preflight::missing_host_runtime_diagnostic(
            adapter.display_name(),
        ),
    })?;
    selected
        .env
        .insert("DOMIOS_SDK_PACKAGE".into(), sdk.sdk_package);
    selected
        .env
        .insert("DOMIOS_SDK_PINNED_VERSION".into(), sdk.sdk_version);
    selected
        .env
        .insert("DOMIOS_SDK_HOST_RUNTIME_VERSION".into(), host_version);
    selected
        .env
        .insert("DOMIOS_SDK_VENDOR_SHA256".into(), vendor.sha256);
    if let Some(installation_id) = super::login::local_installation_id(svc) {
        selected
            .env
            .insert("DOMIOS_RUNTIME_INSTALLATION_ID".into(), installation_id);
    }
    if let Some(profile_name) = selected.profile.as_deref() {
        selected.env.insert(
            "DOMIOS_RUNTIME_LAUNCH_PROFILE".into(),
            profile_name.to_owned(),
        );
    }
    let (account_id, billing_answer, subscription_scope, owner_chat) = {
        let mux = svc.mux.read();
        mux.get_tab(tab)
            .map(|target| {
                let account =
                    crate::service::provider_accounts::selected_account(target).to_owned();
                let billing = crate::service::provider_accounts::selected_billing_answer(
                    svc,
                    adapter.id(),
                    &account,
                    selected.profile.as_deref(),
                );
                let scope = super::login::subscription_scope_for_tab(svc, target);
                let owner_chat = crate::service::tab_conditions::is_owner_chat(target);
                (Some(account), billing, scope, owner_chat)
            })
            .unwrap_or((None, None, "none", false))
    };
    if let Some(account_id) = account_id {
        selected
            .env
            .insert("DOMIOS_RUNTIME_ACCOUNT_ID".into(), account_id);
    }
    if let Some(answer) = billing_answer {
        selected
            .env
            .insert("DOMIOS_RUNTIME_BILLING_METHOD".into(), answer.method);
        selected
            .env
            .insert("DOMIOS_RUNTIME_BILLING_BINDING".into(), answer.binding);
    }
    // The subscription scope is host-owned and derived from live tab and capability state.
    selected.env.insert(
        "DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE".into(),
        subscription_scope.into(),
    );
    selected.env.insert(
        "DOMIOS_RUNTIME_OWNER_CHAT".into(),
        if owner_chat { "1" } else { "0" }.into(),
    );
    let cli = cli.unwrap_or_else(|| binary.clone());
    Ok((binary, cli))
}

pub(super) fn resolve(
    svc: &crate::service::ServiceContext,
    tab: &str,
    authority: &LaunchAuthority,
    adapter: &dyn AgentProvider,
    capability: &AgentRuntimeCapability,
) -> Result<ResolvedLaunch, RuntimeFailure> {
    let mut selected = {
        let mux = svc.mux.read();
        let target = mux.get_tab(tab).ok_or(RuntimeFailure::Superseded)?;
        if authority.binding().tab_id != tab
            || target.agent_type.as_deref() != Some(authority.binding().provider_id.as_str())
        {
            return Err(RuntimeFailure::Superseded);
        }
        select(
            capability,
            target.agent_runtime_config.as_ref().unwrap_or(&Value::Null),
            target.session_binding_nonce.as_deref(),
            &authority.binding().binding_nonce,
        )
        .map_err(|error| RuntimeFailure::Refused(error.to_string()))?
    };
    let profile = selected
        .profile
        .as_deref()
        .and_then(|name| capability.launch_profiles.as_ref()?.get(name));
    let binary = if let (Some(name), Some(profile)) = (selected.profile.as_deref(), profile) {
        if profile.install.is_some() || profile.owner_configured {
            let root =
                super::launch_profile_install::profile_root(&authority.binding().provider_id)
                    .map_err(RuntimeFailure::Refused)?;
            super::launch_profile_install::recover_publication(
                &authority.binding().provider_id,
                &root,
                name,
            )
            .map_err(RuntimeFailure::Refused)?;
            let receipt = super::launch_profile_install::read_receipt(&root, name, profile)
                .map_err(RuntimeFailure::Refused)?
                .ok_or_else(|| {
                    RuntimeFailure::Refused(
                        "Profile requires an owner-confirmed install or local command receipt"
                            .into(),
                    )
                })?;
            selected.capability.command = command_from_receipt(receipt.command.clone());
            Some(PathBuf::from(receipt.command.binary))
        } else {
            authorize_binary(adapter, authority, &selected)?
        }
    } else {
        authorize_binary(adapter, authority, &selected)?
    };
    let (binary, cli) = resolve_sdk_runtime(svc, tab, adapter, binary, &mut selected)?;
    let working_directory = match (selected.profile.as_deref(), profile) {
        (Some(name), Some(profile)) => {
            super::working_directory::resolve(&authority.binding().provider_id, name, profile)?
        }
        _ => None,
    };
    if let Some(profile) = profile {
        selected
            .env
            .extend(super::launch_profile_install::secret_environment(
                svc,
                &authority.binding().provider_id,
                profile,
            )?);
        selected.env.extend(super::auth_env::auth_environment(
            svc,
            &authority.binding().provider_id,
            profile,
        )?);
    }
    let extra_bin_dirs = adapter.cli_install_dirs(crate::agent::provider::current_platform_tag());
    Ok(ResolvedLaunch {
        binary,
        cli,
        capability: selected.capability,
        env: selected.env,
        extra_bin_dirs,
        working_directory,
        profile: selected.profile,
        nonce: authority.binding().binding_nonce.clone(),
    })
}

#[cfg(test)]
mod tests;

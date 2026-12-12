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
        write!(f, "Runtime launch profile: {self:?}")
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
        let platform = crate::agent::provider::current_platform_tag();
        let probe = adapter.probe_cli_binary(binary);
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

fn verify_min_runtime_version(raw_output: &str, min_version: &str) -> Result<String, RuntimeFailure> {
    let required = semver::Version::parse(min_version).map_err(|_| {
        RuntimeFailure::Refused(format!("Invalid minimum host runtime version '{min_version}'"))
    })?;
    let token = raw_output
        .split_whitespace()
        .find_map(|part| {
            let trimmed = part.trim_start_matches(['v', 'V']);
            semver::Version::parse(trimmed).ok()
        })
        .ok_or_else(|| RuntimeFailure::SpawnFailed {
            reason: format!(
                "Host runtime version could not be verified against required >= {min_version}"
            ),
        })?;
    if token < required {
        return Err(RuntimeFailure::SpawnFailed {
            reason: format!(
                "Host runtime version {token} is below required minimum {min_version}"
            ),
        });
    }
    Ok(token.to_string())
}

fn probe_host_runtime_version(
    binary: &std::path::Path,
    min_version: &str,
) -> Result<String, RuntimeFailure> {
    let mut command = codeterm_plugin::provider_command::command(binary)
        .map_err(|reason| RuntimeFailure::SpawnFailed { reason })?;
    #[cfg(windows)]
    crate::process_util::no_window_std(&mut command);
    command
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    let mut child = command.spawn().map_err(|error| RuntimeFailure::SpawnFailed {
        reason: format!("Host runtime version probe failed: {error}"),
    })?;
    let mut stdout = child.stdout.take();
    let timeout = std::time::Duration::from_secs(5);
    let status = match wait_timeout::ChildExt::wait_timeout(&mut child, timeout) {
        Ok(Some(status)) => status,
        Ok(None) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(RuntimeFailure::SpawnFailed {
                reason: "Host runtime version probe timed out".into(),
            });
        }
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(RuntimeFailure::SpawnFailed {
                reason: format!("Host runtime version probe failed: {error}"),
            });
        }
    };
    let mut bytes = Vec::new();
    if let Some(reader) = stdout.take() {
        let _ = std::io::Read::read_to_end(&mut std::io::Read::take(reader, 4096), &mut bytes);
    }
    if !status.success() {
        return Err(RuntimeFailure::SpawnFailed {
            reason: format!(
                "Host runtime version probe exited with code {:?}",
                status.code()
            ),
        });
    }
    verify_min_runtime_version(&String::from_utf8_lossy(&bytes), min_version)
}

fn resolve_sdk_runtime(
    svc: &crate::service::ServiceContext,
    tab: &str,
    adapter: &dyn AgentProvider,
    binary: &std::path::Path,
    selected: &mut SelectedLaunch,
) -> Result<(), RuntimeFailure> {
    let Some(sdk) = selected.capability.sdk_runtime.clone() else {
        return Ok(());
    };
    let bundle_dir = adapter.bundle_dir().ok_or_else(|| RuntimeFailure::SpawnFailed {
        reason: format!(
            "{} SDK runtime bundle directory is unavailable",
            adapter.display_name()
        ),
    })?;
    let script = selected
        .capability
        .resolve_bundle_script(&bundle_dir)
        .map_err(|error| RuntimeFailure::SpawnFailed {
            reason: format!("{} SDK runtime host script invalid: {error}", adapter.display_name()),
        })?
        .ok_or_else(|| RuntimeFailure::SpawnFailed {
            reason: format!("{} SDK runtime host script missing", adapter.display_name()),
        })?;
    let host_version = probe_host_runtime_version(binary, &sdk.min_host_runtime_version)?;
    let script_arg = codeterm_paths::strip_verbatim_prefix(&script.to_string_lossy());
    selected.capability.command.args.insert(0, script_arg);
    if let Some(cli_bin) = sdk.required_cli_binary.as_deref() {
        let probe = adapter.probe_cli_binary(cli_bin);
        let resolved_cli = match probe.resolution {
            codeterm_plugin::js_runtime::BinResolution::Found(path) => path,
            codeterm_plugin::js_runtime::BinResolution::Missing => {
                let platform = crate::agent::provider::current_platform_tag();
                let preflight = crate::service::spawn_cli::ProviderPreflightError::BinaryUnavailable {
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
        selected.env.insert(
            sdk.executable_env.clone(),
            codeterm_paths::strip_verbatim_prefix(&resolved_cli.to_string_lossy()),
        );
    }
    selected
        .env
        .insert("DOMIOS_SDK_PACKAGE".into(), sdk.sdk_package);
    selected
        .env
        .insert("DOMIOS_SDK_PINNED_VERSION".into(), sdk.sdk_version);
    selected
        .env
        .insert("DOMIOS_SDK_HOST_RUNTIME_VERSION".into(), host_version);
    if let Some(installation_id) = super::login::local_installation_id(svc) {
        selected
            .env
            .insert("DOMIOS_RUNTIME_INSTALLATION_ID".into(), installation_id);
    }
    if let Some(profile_name) = selected.profile.as_deref() {
        selected
            .env
            .insert("DOMIOS_RUNTIME_LAUNCH_PROFILE".into(), profile_name.to_owned());
    }
    let (account_id, billing_method) = {
        let mux = svc.mux.read();
        mux.get_tab(tab)
            .map(|target| {
                let account = crate::service::provider_accounts::selected_account(target).to_owned();
                let billing = crate::service::provider_accounts::selected_billing_method(
                    svc,
                    target,
                    adapter.id(),
                    &account,
                    selected.profile.as_deref(),
                );
                (Some(account), billing)
            })
            .unwrap_or((None, None))
    };
    if let Some(account_id) = account_id {
        selected
            .env
            .insert("DOMIOS_RUNTIME_ACCOUNT_ID".into(), account_id);
    }
    if let Some(method) = billing_method {
        selected
            .env
            .insert("DOMIOS_RUNTIME_BILLING_METHOD".into(), method);
    }
    // Subscriber SDK authorization is strictly host-owned and fails closed until verified.
    selected
        .env
        .insert("DOMIOS_RUNTIME_SUBSCRIBER_APPROVAL".into(), "unverified".into());
    Ok(())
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
            PathBuf::from(receipt.command.binary)
        } else {
            adapter
                .authorize_agent_runtime(authority, selected.profile.as_deref())
                .map_err(|error| {
                    runtime_binary_failure(adapter, &selected.capability.command.binary, error)
                })?
        }
    } else {
        adapter
            .authorize_agent_runtime(authority, selected.profile.as_deref())
            .map_err(|error| {
                runtime_binary_failure(adapter, &selected.capability.command.binary, error)
            })?
    };
    resolve_sdk_runtime(svc, tab, adapter, &binary, &mut selected)?;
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

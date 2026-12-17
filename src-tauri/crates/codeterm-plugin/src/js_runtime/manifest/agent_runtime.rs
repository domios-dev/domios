use super::PluginManifest;
use crate::agent_runtime::{AgentRuntimeCapability, LaunchAuthority, RuntimeOperation};
use std::path::PathBuf;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RuntimeManifestError {
    CapabilityRequired,
    ChatContractRequired,
    InvalidCommand,
    ProfileRequired,
    UnknownProfile,
    InvalidProfile,
    SubprocessDenied,
    InvalidEnvironmentExclusion,
    InvalidStoreEnvironment,
    InvalidMethods,
    InvalidHttpTransport,
    ConsentRequired,
    BinaryUnavailable,
    BinaryUnknown,
}

impl std::fmt::Display for RuntimeManifestError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "agentRuntime: {self:?}")
    }
}
impl std::error::Error for RuntimeManifestError {}

impl PluginManifest {
    pub fn validate_agent_runtime(&self) -> Result<(), RuntimeManifestError> {
        let Some(runtime) = self.capabilities.agent_runtime.as_ref() else {
            return Ok(());
        };
        if !self.capabilities.agent_provider {
            return Err(RuntimeManifestError::CapabilityRequired);
        }
        let chat = &self.capabilities.chat_backend;
        if !(chat.enabled && chat.spawnable && chat.session_config) {
            return Err(RuntimeManifestError::ChatContractRequired);
        }
        runtime.validate_declaration()?;
        let binary = &runtime.command.binary;
        let basename = std::path::Path::new(binary)
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(binary);
        if !self
            .permissions
            .subprocess
            .allow
            .iter()
            .any(|allowed| allowed == binary || allowed == basename)
        {
            return Err(RuntimeManifestError::SubprocessDenied);
        }
        for profile in runtime
            .launch_profiles
            .iter()
            .flat_map(|profiles| profiles.values())
        {
            if !self.permissions.subprocess.allow.contains(&profile.binary) {
                return Err(RuntimeManifestError::SubprocessDenied);
            }
        }
        Ok(())
    }

    pub fn authorize_agent_runtime(
        &self,
        authority: &LaunchAuthority,
        profile: Option<&str>,
    ) -> Result<PathBuf, RuntimeManifestError> {
        self.validate_agent_runtime()?;
        if !authority.authorizes_provider(&self.id) {
            return Err(RuntimeManifestError::ConsentRequired);
        }
        let install_dirs = self.cli_install_dirs(crate::provider::current_platform_tag());
        self.capabilities
            .agent_runtime
            .as_ref()
            .ok_or(RuntimeManifestError::CapabilityRequired)?
            .resolve_profile_executable_with_aliases_in(
                profile,
                &self.cli_binary_aliases,
                &install_dirs,
            )
    }
}

impl AgentRuntimeCapability {
    pub fn profile_command(
        &self,
        profile: Option<&str>,
    ) -> Result<crate::agent_runtime::AgentRuntimeCommand, RuntimeManifestError> {
        self.validate_declaration()?;
        match (&self.launch_profiles, profile) {
            (None, None) => Ok(self.command.clone()),
            (None, Some(_)) => Err(RuntimeManifestError::UnknownProfile),
            (Some(_), None) => Err(RuntimeManifestError::ProfileRequired),
            (Some(profiles), Some(name)) => profiles
                .get(name)
                .map(|profile| crate::agent_runtime::AgentRuntimeCommand {
                    binary: profile.binary.clone(),
                    args: profile.args.clone(),
                })
                .ok_or(RuntimeManifestError::UnknownProfile),
        }
    }

    pub fn resolve_profile_executable(
        &self,
        profile: Option<&str>,
    ) -> Result<PathBuf, RuntimeManifestError> {
        self.resolve_profile_executable_in(profile, &[])
    }

    pub fn resolve_profile_executable_in(
        &self,
        profile: Option<&str>,
        extra_dirs: &[PathBuf],
    ) -> Result<PathBuf, RuntimeManifestError> {
        self.resolve_profile_executable_with_aliases_in(profile, &[], extra_dirs)
    }

    pub fn resolve_profile_executable_with_aliases_in(
        &self,
        profile: Option<&str>,
        aliases: &[String],
        extra_dirs: &[PathBuf],
    ) -> Result<PathBuf, RuntimeManifestError> {
        let command = self.profile_command(profile)?;
        if profile.is_some() || aliases.is_empty() {
            return resolve_binary_in(&command.binary, extra_dirs);
        }
        let candidates = super::super::cli_binary_candidates(&command.binary, aliases);
        resolve_binary_candidates_in(&candidates, extra_dirs)
    }

    pub fn resolve_executable(&self) -> Result<PathBuf, RuntimeManifestError> {
        self.resolve_profile_executable(None)
    }

    pub fn validate_declaration(&self) -> Result<(), RuntimeManifestError> {
        match (&self.runtime, &self.http_sse) {
            (crate::agent_runtime::AgentRuntimeProtocol::HttpSse, Some(http))
                if http.valid_for(self)
                    && self.envelope.is_none()
                    && self.launch_profiles.is_none() => {}
            (crate::agent_runtime::AgentRuntimeProtocol::StdioJsonrpc, None) => {}
            _ => return Err(RuntimeManifestError::InvalidHttpTransport),
        }
        if self.host_mcp.as_ref().is_some_and(|declaration| {
            declaration.param.is_empty()
                || declaration.param.len() > 128
                || !declaration
                    .param
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
                || declaration.methods.is_empty()
                || declaration
                    .methods
                    .iter()
                    .enumerate()
                    .any(|(index, method)| {
                        declaration.methods[..index].contains(method)
                            || !self
                                .request_methods
                                .values()
                                .any(|methods| methods.contains(method))
                    })
        }) {
            return Err(RuntimeManifestError::InvalidMethods);
        }
        if self.interrupt.as_ref().is_some_and(|interrupt| {
            !interrupt.before_first_turn
                || self
                    .request_methods
                    .get("interrupt")
                    .is_none_or(Vec::is_empty)
        }) {
            return Err(RuntimeManifestError::InvalidMethods);
        }
        if self
            .client_bridges
            .as_ref()
            .is_some_and(|bridges| !bridges.fs_read && !bridges.fs_write && !bridges.terminal)
        {
            return Err(RuntimeManifestError::InvalidMethods);
        }
        if self
            .reset_credits_min_version
            .as_ref()
            .is_some_and(|minimum| semver::Version::parse(minimum).is_err() || !self.usage)
        {
            return Err(RuntimeManifestError::InvalidMethods);
        }
        if self.goals.as_ref().is_some_and(|goals| {
            !goals
                .actions
                .contains(&crate::agent_runtime::RuntimeGoalAction::Read)
                || goals
                    .actions
                    .iter()
                    .enumerate()
                    .any(|(index, action)| goals.actions[..index].contains(action))
        }) {
            return Err(RuntimeManifestError::InvalidMethods);
        }
        if self.thread_history.as_ref().is_some_and(|history| {
            history.actions.is_empty()
                || history
                    .actions
                    .iter()
                    .enumerate()
                    .any(|(index, action)| history.actions[..index].contains(action))
        }) {
            return Err(RuntimeManifestError::InvalidMethods);
        }
        validate_command(&self.command)?;
        if let Some(sdk_runtime) = &self.sdk_runtime {
            if !valid_sdk_runtime(sdk_runtime) {
                return Err(RuntimeManifestError::InvalidCommand);
            }
        }
        if !valid_infrastructure_processes(&self.infrastructure_processes) {
            return Err(RuntimeManifestError::InvalidCommand);
        }
        if self.max_message_bytes == Some(0) {
            return Err(RuntimeManifestError::InvalidMethods);
        }
        if !crate::agent_runtime::limits_source::valid_registry_defaults(&self.registry_defaults) {
            return Err(RuntimeManifestError::InvalidProfile);
        }
        if let Some(profiles) = &self.launch_profiles {
            if profiles.len() > 128 {
                return Err(RuntimeManifestError::InvalidProfile);
            }
            for (name, profile) in profiles {
                if profile
                    .icon
                    .as_deref()
                    .is_some_and(|icon| !crate::plugin_icon::valid_relative_svg_path(icon))
                    || profile
                        .icon_url
                        .as_deref()
                        .is_some_and(|url| !crate::plugin_icon::registry::valid_url(url))
                    || profile.full_access_mode.as_deref().is_some_and(|mode| {
                        !crate::agent_runtime::RuntimeLaunchProfile::valid_session_mode(mode)
                    })
                    || profile.registry_id.as_deref().is_some_and(|id| {
                        id.is_empty()
                            || id.len() > 128
                            || !id
                                .bytes()
                                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                    })
                {
                    return Err(RuntimeManifestError::InvalidProfile);
                }
                if name.is_empty()
                    || name.len() > 128
                    || !name
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
                {
                    return Err(RuntimeManifestError::InvalidProfile);
                }
                validate_command(&crate::agent_runtime::AgentRuntimeCommand {
                    binary: profile.binary.clone(),
                    args: profile.args.clone(),
                })?;
                if profile.env.len() > 128
                    || profile.env.iter().any(|(key, value)| {
                        key.is_empty()
                            || key.len() > 128
                            || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                            || key.to_ascii_uppercase().starts_with("CODETERM")
                            || value.len() > 16384
                            || value.contains('\0')
                    })
                {
                    return Err(RuntimeManifestError::InvalidProfile);
                }
                if profile.secret_env.len() > 32
                    || profile.secret_env.iter().any(|(key, value)| {
                        key.is_empty()
                            || key.len() > 128
                            || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                            || key.to_ascii_uppercase().starts_with("CODETERM")
                            || value.is_empty()
                            || value.len() > 128
                            || !value
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b"_:-".contains(&b))
                    })
                {
                    return Err(RuntimeManifestError::InvalidProfile);
                }
                if profile
                    .limit_message
                    .as_ref()
                    .is_some_and(|contract| !contract.valid())
                    || profile
                        .mid_turn_prompt
                        .as_ref()
                        .is_some_and(|contract| !contract.valid())
                    || !valid_auth_env(&profile.auth_env)
                    || profile
                        .limits_source
                        .as_ref()
                        .is_some_and(|source| !source.valid_for(profile))
                    || profile.max_message_bytes == Some(0)
                {
                    return Err(RuntimeManifestError::InvalidProfile);
                }
                if !crate::agent_runtime::install_validation::validate(profile) {
                    return Err(RuntimeManifestError::InvalidProfile);
                }
                if !valid_store_environment(&profile.store_environment, |name| {
                    profile
                        .secret_env
                        .keys()
                        .any(|k| k.eq_ignore_ascii_case(name))
                        || profile
                            .auth_env
                            .keys()
                            .any(|k| k.eq_ignore_ascii_case(name))
                }) {
                    return Err(RuntimeManifestError::InvalidStoreEnvironment);
                }
                if let Some(detection) = &profile.detection {
                    validate_command(&crate::agent_runtime::AgentRuntimeCommand {
                        binary: profile.binary.clone(),
                        args: detection.args.clone(),
                    })?;
                }
            }
        }
        let command = &self.command;
        let exclusions = &self.inherited_environment_exclusions;
        if exclusions.len() > 128
            || exclusions.iter().any(|name| {
                name.is_empty()
                    || name.len() > 128
                    || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                    || name.starts_with("CODETERM_")
                    || name == "CODETERM"
            })
            || has_duplicates(exclusions)
        {
            return Err(RuntimeManifestError::InvalidEnvironmentExclusion);
        }
        if !valid_store_environment(&self.store_environment, |name| {
            self.http_sse.as_ref().is_some_and(|http| {
                http.password_env.eq_ignore_ascii_case(name)
                    || http.username_env.eq_ignore_ascii_case(name)
                    || http.alternatives.iter().any(|alt| {
                        alt.password_env.eq_ignore_ascii_case(name)
                            || alt.username_env.eq_ignore_ascii_case(name)
                    })
            })
        }) {
            return Err(RuntimeManifestError::InvalidStoreEnvironment);
        }
        if let Some(login) = &self.login {
            if login.methods.is_empty()
                || login.methods.len() > 3
                || login
                    .methods
                    .iter()
                    .enumerate()
                    .any(|(index, method)| login.methods[..index].contains(method))
                || login.terminal_command.as_ref().is_some_and(|terminal| {
                    terminal.len() > 4096
                        || terminal.split_whitespace().next() != Some(command.binary.as_str())
                        || !terminal
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || b" -_./\\:".contains(&byte))
                })
            {
                return Err(RuntimeManifestError::InvalidCommand);
            }
        }
        let kinds = [
            "backgroundProcesses",
            "initialize",
            "openThread",
            "forkThread",
            "resumeThread",
            "readHistory",
            "submitTurn",
            "interrupt",
            "answer",
            "answerQuestion",
            "control",
        ];
        if (self.background_processes
            && self
                .request_methods
                .get("backgroundProcesses")
                .is_none_or(|methods| methods.is_empty()))
            || has_duplicates(&self.turn_scoped_requests)
            || self.turn_scoped_requests.is_empty() && !self.unwritten_refusal_codes.is_empty()
            || self.turn_scoped_requests.iter().any(|kind| {
                kind != "submitTurn"
                    || self
                        .request_methods
                        .get(kind)
                        .is_none_or(|methods| methods.is_empty())
            })
            || self.request_methods.is_empty()
            || self
                .request_methods
                .iter()
                .any(|(kind, methods)| !kinds.contains(&kind.as_str()) || !valid_methods(methods))
            || !valid_methods(&self.notification_methods)
        {
            return Err(RuntimeManifestError::InvalidMethods);
        }
        Ok(())
    }

    pub fn permits_method(&self, operation: &RuntimeOperation, method: &str) -> bool {
        self.request_methods
            .get(operation.kind())
            .is_some_and(|methods| methods.iter().any(|allowed| allowed == method))
    }

    pub fn resolve_bundle_script(
        &self,
        bundle_dir: &std::path::Path,
    ) -> Result<Option<PathBuf>, RuntimeManifestError> {
        let Some(sdk) = &self.sdk_runtime else {
            return Ok(None);
        };
        if !valid_sdk_runtime(sdk) {
            return Err(RuntimeManifestError::InvalidCommand);
        }
        let canonical_root = bundle_dir
            .canonicalize()
            .map_err(|_| RuntimeManifestError::InvalidCommand)?;
        let candidate = canonical_root.join(&sdk.bundle_script);
        let canonical_script = candidate
            .canonicalize()
            .map_err(|_| RuntimeManifestError::BinaryUnavailable)?;
        if !canonical_script.starts_with(&canonical_root) || !canonical_script.is_file() {
            return Err(RuntimeManifestError::InvalidCommand);
        }
        Ok(Some(canonical_script))
    }
}

fn valid_sdk_runtime(sdk: &crate::agent_runtime::RuntimeSdkHost) -> bool {
    let valid_script = valid_store_subdir(&sdk.bundle_script)
        && sdk.bundle_script.len() <= 256
        && !sdk.bundle_script.contains("..");
    let valid_package = !sdk.sdk_package.is_empty()
        && sdk.sdk_package.len() <= 128
        && sdk
            .sdk_package
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'@' | b'/' | b'-' | b'_' | b'.'));
    let valid_version = semver::Version::parse(&sdk.sdk_version).is_ok();
    let valid_min_host = semver::Version::parse(&sdk.min_host_runtime_version).is_ok();
    let upper_env = sdk.executable_env.to_ascii_uppercase();
    let valid_env = !sdk.executable_env.is_empty()
        && sdk.executable_env.len() <= 128
        && sdk
            .executable_env
            .as_bytes()
            .first()
            .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_')
        && sdk
            .executable_env
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && !upper_env.starts_with("CODETERM")
        && !upper_env.ends_with("_API_KEY")
        && !upper_env.ends_with("_TOKEN")
        && !upper_env.ends_with("_SECRET")
        && !upper_env.ends_with("_PASSWORD");
    let valid_cli = sdk.required_cli_binary.as_deref().is_none_or(|bin| {
        !bin.is_empty()
            && bin.len() <= 128
            && !bin
                .chars()
                .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '/' | '\\'))
    });
    valid_script && valid_package && valid_version && valid_min_host && valid_env && valid_cli
}

fn valid_store_environment(
    entries: &[crate::agent_runtime::RuntimeStoreEnvironmentEntry],
    is_secret_var: impl Fn(&str) -> bool,
) -> bool {
    if entries.len() > 32 {
        return false;
    }
    let mut seen = std::collections::HashSet::new();
    entries.iter().all(|entry| {
        let name = entry.variable.as_str();
        let upper = name.to_ascii_uppercase();
        if name.is_empty()
            || name.len() > 128
            || !name
                .as_bytes()
                .first()
                .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_')
            || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            || upper.starts_with("CODETERM")
            || upper.ends_with("_API_KEY")
            || upper.ends_with("_TOKEN")
            || upper.ends_with("_SECRET")
            || upper.ends_with("_PASSWORD")
            || is_secret_var(name)
            || !seen.insert(upper)
        {
            return false;
        }
        if let Some(default_path) = entry.default_path.as_deref() {
            if !valid_store_default_path(default_path) {
                return false;
            }
        }
        if let Some(instance_subdir) = entry.instance_subdir.as_deref() {
            if !valid_store_subdir(instance_subdir) {
                return false;
            }
        }
        if let Some(subdir) = entry.subdir.as_deref() {
            if !valid_store_subdir(subdir) {
                return false;
            }
        }
        true
    })
}

fn valid_store_default_path(path: &str) -> bool {
    if path.is_empty()
        || path.len() > 512
        || !path.starts_with("~/")
        || path.contains(['\0', '\\'])
        || path.chars().any(char::is_control)
    {
        return false;
    }
    let rest = &path[2..];
    !rest.is_empty()
        && rest
            .split('/')
            .all(|segment| !segment.is_empty() && segment != "." && segment != "..")
}

fn valid_store_subdir(subdir: &str) -> bool {
    if subdir.is_empty()
        || subdir.len() > 256
        || subdir.starts_with(['/', '~'])
        || subdir.contains(['\0', '\\', ':'])
        || subdir.chars().any(char::is_control)
    {
        return false;
    }
    subdir
        .split('/')
        .all(|segment| !segment.is_empty() && segment != "." && segment != "..")
}

fn has_duplicates(values: &[String]) -> bool {
    let mut seen = std::collections::HashSet::new();
    values.iter().any(|value| !seen.insert(value))
}

fn valid_methods(methods: &[String]) -> bool {
    methods.len() <= 128
        && !has_duplicates(methods)
        && methods.iter().all(|method| {
            !method.is_empty()
                && method.len() <= 256
                && !method
                    .bytes()
                    .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
        })
}

fn valid_auth_env(
    auth_env: &std::collections::BTreeMap<String, crate::agent_runtime::RuntimeProfileAuthEnv>,
) -> bool {
    let mut methods = std::collections::HashSet::new();
    auth_env.len() <= 32
        && auth_env.iter().all(|(key, entry)| {
            !key.is_empty()
                && key.len() <= 128
                && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                && !key.to_ascii_uppercase().starts_with("CODETERM")
                && !entry.secret.is_empty()
                && entry.secret.len() <= 128
                && entry
                    .secret
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_:-".contains(&b))
                && !entry.methods.is_empty()
                && entry.methods.len() <= 8
                && valid_methods(&entry.methods)
                && entry.methods.iter().all(|method| methods.insert(method))
        })
}

#[cfg(test)]
mod tests;

fn valid_infrastructure_processes(
    specs: &[crate::agent_runtime::RuntimeInfrastructureProcess],
) -> bool {
    if specs.len() > 16 {
        return false;
    }
    let mut seen = std::collections::HashSet::new();
    specs.iter().all(|spec| {
        if spec.executable.is_empty()
            || spec.executable.len() > 256
            || spec
                .executable
                .chars()
                .any(|ch| ch.is_control() || ch.is_whitespace() || matches!(ch, '/' | '\\'))
        {
            return false;
        }
        let lower = spec.executable.to_ascii_lowercase();
        let stem = lower
            .strip_suffix(".exe")
            .or_else(|| lower.strip_suffix(".cmd"))
            .or_else(|| lower.strip_suffix(".bat"))
            .unwrap_or(&lower);
        if stem.is_empty()
            || matches!(
                stem,
                "sh" | "bash"
                    | "zsh"
                    | "fish"
                    | "dash"
                    | "csh"
                    | "tcsh"
                    | "ksh"
                    | "cmd"
                    | "powershell"
                    | "pwsh"
                    | "node"
                    | "npx"
                    | "npm"
                    | "pnpm"
                    | "bun"
                    | "bunx"
                    | "deno"
                    | "python"
                    | "python3"
                    | "py"
                    | "ruby"
                    | "perl"
            )
        {
            return false;
        }
        if spec.args_prefix.len() > 16
            || spec
                .args_prefix
                .iter()
                .any(|arg| arg.is_empty() || arg.len() > 256 || arg.chars().any(char::is_control))
        {
            return false;
        }
        seen.insert((stem.to_owned(), spec.args_prefix.clone()))
    })
}

fn validate_command(
    command: &crate::agent_runtime::AgentRuntimeCommand,
) -> Result<(), RuntimeManifestError> {
    let executable = command
        .binary
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(&command.binary)
        .to_ascii_lowercase();
    let executable = executable.strip_suffix(".exe").unwrap_or(&executable);
    if [
        "sh",
        "bash",
        "zsh",
        "fish",
        "dash",
        "csh",
        "tcsh",
        "ksh",
        "cmd",
        "powershell",
        "pwsh",
    ]
    .contains(&executable)
    {
        return Err(RuntimeManifestError::InvalidCommand);
    }

    if command.binary.is_empty()
        || command.binary.len() > 4096
        || command.binary.contains(['\0', '\r', '\n'])
        || command.args.len() > 128
        || command
            .args
            .iter()
            .any(|s| s.len() > 16384 || s.contains('\0'))
    {
        return Err(RuntimeManifestError::InvalidCommand);
    }
    Ok(())
}

fn resolve_binary_in(
    binary: &str,
    extra_dirs: &[PathBuf],
) -> Result<PathBuf, RuntimeManifestError> {
    resolve_binary_candidates_in(&[binary], extra_dirs)
}

fn resolve_binary_candidates_in(
    binaries: &[&str],
    extra_dirs: &[PathBuf],
) -> Result<PathBuf, RuntimeManifestError> {
    match super::super::probe_bin_candidates_with_extra_dirs(binaries, extra_dirs).resolution {
        super::super::BinResolution::Found(path) => Ok(path),
        super::super::BinResolution::Missing => Err(RuntimeManifestError::BinaryUnavailable),
        super::super::BinResolution::Unknown => Err(RuntimeManifestError::BinaryUnknown),
    }
}

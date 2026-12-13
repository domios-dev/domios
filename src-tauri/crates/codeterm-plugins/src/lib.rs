//! Plugin-management logic (list/install/update/channel/get/config) shared by the
//! CLI and the daemon, which both call [`run`] in-process so the daemon never forks
//! its own CLI. The socket-routed `plugin <id> <verb>` passthrough stays in the CLI crate.

use std::cell::RefCell;
use std::path::PathBuf;
use std::sync::Arc;

// Shared glob surface for submodules written against `super::*` — re-exports the names the old `cmd::plugin` facade did.
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::process::Command;

mod audit;
mod availability;
mod inventory;
pub mod update_source;
pub use availability::{frontend_stage_needed, AvailabilityItem, AvailabilityState, UpdateKind};
pub use inventory::{sync_core_cached, update_inventory};
mod update_status;
pub use availability::{update_availability, UpdateAvailability, UpdateOffer, UpdateSource};
use update_status::*;
mod agent_surface;
mod archive_channel;
mod channel;
pub use channel::{
    channel_kind, fetch_channel, materialize_channel, official_channel_url,
    refresh_fetched_channel, refresh_materialized_channel, validate_channel_name,
};
mod channel_failure;
pub use channel_failure::{ChannelFailure, ChannelFailureKind};
mod config;
mod git_probe;
mod git_tool;
mod install;
mod install_swap;
mod lifecycle;
pub use lifecycle::{
    with_install_lifecycle, with_install_verifier, InstallLifecycle, InstallOperation,
    InstallVerifier, Reload, StagedInstallProvenance,
};
mod list;
mod provenance;
use provenance::*;
mod retirement;
mod staging;
mod state;
mod types;
pub use types::{
    canonical_identifier_eq, is_official_channel_name, is_reserved_system_id,
    CachedChannelSnapshot, ChannelAppEntry, ChannelDiffRow, ChannelKind, ChannelListRow,
    ChannelManifest, ChannelPlugin, InstallSource, InstalledPluginRow,
    OFFICIAL_PLUGIN_CHANNEL_NAME,
};
pub mod snapshot_contracts;
pub mod system_fallback;
mod update;
mod user_config;
mod util;
pub use util::stop_live_git_children;
mod version;

#[cfg(test)]
mod tests;

use audit::*;
use channel::*;
use install::*;
use list::*;
use state::*;
use types::*;
use update::*;
use user_config::*;
use util::*;
use version::*;

/// Runtime context (data root + version) passed explicitly so the logic doesn't
/// depend on a process's env layout — the daemon and CLI resolve these differently.
#[derive(Clone, Debug)]
pub struct PluginCtx {
    pub data_root: PathBuf,
    pub version: Option<String>,
}

#[derive(Clone)]
pub struct PluginSecretValue(Arc<String>);

impl PluginSecretValue {
    fn new(value: String) -> Self {
        Self(Arc::new(value))
    }

    pub fn read_from(input: &mut impl std::io::Read, terminal: bool) -> Result<Self, String> {
        if terminal {
            return Err(
                "refusing to read a secret from a terminal; pipe the value to --secret".into(),
            );
        }
        let mut value = String::new();
        input
            .read_to_string(&mut value)
            .map_err(|_| "failed to read secret from stdin".to_string())?;
        let value = value
            .trim_end_matches(|character| character == '\r' || character == '\n')
            .to_string();
        if value.is_empty() {
            return Err("no secret provided on stdin".into());
        }
        Ok(Self::new(value))
    }

    fn expose(&self) -> &str {
        self.0.as_str()
    }
}

impl std::fmt::Debug for PluginSecretValue {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("PluginSecretValue([REDACTED])")
    }
}

thread_local! {
    static CTX: RefCell<Option<PluginCtx>> = const { RefCell::new(None) };
}

/// Restores the previous context on drop so nested/re-entrant calls and pooled
/// `spawn_blocking` threads never leak a stale data root.
struct CtxGuard(Option<PluginCtx>);

impl Drop for CtxGuard {
    fn drop(&mut self) {
        let prev = self.0.take();
        CTX.with(|c| *c.borrow_mut() = prev);
    }
}

fn enter_ctx(ctx: PluginCtx) -> CtxGuard {
    CTX.with(|c| {
        let prev = c.borrow_mut().replace(ctx);
        CtxGuard(prev)
    })
}

/// Plugin data root: the active [`PluginCtx`], else `CODETERM_DATA_DIR` (absolute),
/// else `~/.domios`. The env fallback is only for tests; real callers set a context first.
pub(crate) fn data_root() -> PathBuf {
    if let Some(root) = CTX.with(|c| c.borrow().as_ref().map(|x| x.data_root.clone())) {
        return root;
    }
    if let Ok(root) = std::env::var("CODETERM_DATA_DIR") {
        if !root.trim().is_empty() {
            let path = PathBuf::from(root);
            if path.is_absolute() {
                return path;
            }
        }
    }
    dirs::home_dir().unwrap_or_default().join(".domios")
}

/// Running host version from the active context. The environment fallback is
/// only used without a context, for tests.
pub(crate) fn ctx_version() -> Option<String> {
    CTX.with(|c| match c.borrow().as_ref() {
        Some(ctx) => ctx.version.clone(),
        None => std::env::var("CODETERM_VERSION")
            .ok()
            .filter(|s| !s.trim().is_empty()),
    })
}

/// Plugin-management action. Mirrors the CLI's clap `PluginAction` minus the
/// clap derive so the daemon can build it without depending on the CLI crate.
/// `Pass` is kept for failure auditing only — [`run`] never executes it
/// (the passthrough lives in the CLI, where the daemon socket is reachable).
#[derive(Clone, Debug)]
pub enum PluginAction {
    List,
    Install {
        id: Option<String>,
        from_dir: Option<String>,
        id_override: Option<String>,
        channel: Option<String>,
    },
    Update {
        id: Option<String>,
    },
    UpdateSystem {
        id: Option<String>,
    },
    Remove {
        id: String,
        force: bool,
        remove_data: bool,
    },
    Channel(PluginChannelAction),
    Get {
        id: String,
    },
    Config {
        id: String,
        set: Vec<String>,
        values_json: Option<String>,
        secret: Option<(String, PluginSecretValue)>,
        grant: Vec<String>,
        revoke: Vec<String>,
    },
    Settings {
        id: String,
        allow_host: Vec<String>,
        disallow_host: Vec<String>,
    },
    Pass(Vec<String>),
}

#[derive(Clone, Debug)]
pub enum PluginChannelAction {
    Add { url: String, name: Option<String> },
    EnsureDefault,
    List,
    Refresh { name: Option<String> },
    Diff { name: Option<String> },
    Remove { name: String, force: bool },
}

/// Execute a plugin-management action in-process and return the JSON value the
/// CLI would have printed with `--json`. On error, records the same
/// command-failure audit event the CLI does, then propagates the error.
pub fn run(ctx: PluginCtx, action: PluginAction) -> Result<serde_json::Value, String> {
    validate_action_ids(&action)?;
    let _guard = enter_ctx(ctx);
    let result = dispatch(action.clone());
    if let Err(e) = &result {
        let _ = audit_command_failure(&action, e);
    }
    result
}

fn validate_action_ids(action: &PluginAction) -> Result<(), String> {
    match action {
        PluginAction::Install {
            id, id_override, ..
        } => {
            if let Some(id) = id {
                PluginId::parse(id.clone())?;
            }
            if let Some(id) = id_override {
                PluginId::parse(id.clone())?;
            }
        }
        PluginAction::Update { id } | PluginAction::UpdateSystem { id } => {
            if let Some(id) = id {
                PluginId::parse(id.clone())?;
            }
        }
        PluginAction::Remove { id, .. }
        | PluginAction::Get { id }
        | PluginAction::Config { id, .. }
        | PluginAction::Settings { id, .. } => {
            PluginId::parse(id.clone())?;
        }
        _ => {}
    }
    Ok(())
}

fn dispatch(action: PluginAction) -> Result<serde_json::Value, String> {
    match action {
        PluginAction::List => list_installed(),
        PluginAction::Install {
            id,
            from_dir,
            id_override,
            channel,
        } => install_command(id, from_dir, id_override, channel),
        PluginAction::Update { id } => update_command(id),
        PluginAction::UpdateSystem { id } => update_system_command(id),
        PluginAction::Remove {
            id,
            force,
            remove_data,
        } => remove_installed(&id, force, remove_data),
        PluginAction::Channel(command) => channel_command(command),
        PluginAction::Get { id } => config::get_command(&id),
        PluginAction::Config {
            id,
            set,
            values_json,
            secret,
            grant,
            revoke,
        } => config::config_command(
            &id,
            &set,
            values_json.as_deref(),
            secret
                .as_ref()
                .map(|(field, value)| (field.as_str(), value)),
            &grant,
            &revoke,
        ),
        PluginAction::Settings {
            id,
            allow_host,
            disallow_host,
        } => config::settings_command(&id, &allow_host, &disallow_host),
        PluginAction::Pass(_) => Err("plugin passthrough is not available in-process".to_string()),
    }
}

/// Record a command-failure audit event for an action that failed outside
/// [`run`] (the CLI's socket passthrough). Establishes a context so the audit
/// log lands under the right data root.
pub fn audit_failure(ctx: PluginCtx, action: &PluginAction, error: &str) {
    let _guard = enter_ctx(ctx);
    let _ = audit_command_failure(action, error);
}

pub fn retire_unshipped_system_plugins(ctx: PluginCtx) -> Result<Vec<String>, String> {
    let _guard = enter_ctx(ctx);
    let shipped_ids = SYSTEM_PLUGIN_IDS.map(str::to_string);
    retirement::retire_missing_official_plugins(&shipped_ids, retired_system_plugin_ids())
}

pub fn cleanup_stale_staging(ctx: PluginCtx) -> Result<(), String> {
    let _guard = enter_ctx(ctx);
    let plugin_result = staging::cleanup_stale(&plugins_root());
    let channel_result = staging::cleanup_stale_channels(&channels_root());
    match (plugin_result, channel_result) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(error), Ok(())) | (Ok(()), Err(error)) => Err(error),
        (Err(plugins_err), Err(channels_err)) => Err(format!("{plugins_err}; {channels_err}")),
    }
}

/// Checks whether `id` may be installed as a third-party local `.dompl` package:
/// refuses invalid IDs, reserved/system IDs, official-channel IDs, and replacing an
/// existing official-channel install.
pub fn check_third_party_import_id_allowed(data_root: &Path, id: &str) -> Result<(), String> {
    let _guard = enter_ctx(PluginCtx {
        data_root: data_root.to_path_buf(),
        version: None,
    });
    install::check_third_party_import_id_allowed(id)
}

/// Checks `minCodeterm` semver compatibility against `host_version`.
pub fn check_min_codeterm_compatible(
    min_codeterm: Option<&str>,
    host_version: &str,
) -> Result<(), String> {
    let _guard = enter_ctx(PluginCtx {
        data_root: PathBuf::new(),
        version: Some(host_version.to_string()),
    });
    util::compat_check(min_codeterm)
}

/// Installs a validated, unpacked `.dompl` plugin directory as an unsigned third-party
/// local install through the shared staging, config-preservation, audit, and lifecycle path.
pub fn install_unpacked_package(
    ctx: PluginCtx,
    staged_dir: &Path,
    id: &str,
    file_hash: &str,
) -> Result<serde_json::Value, String> {
    let _guard = enter_ctx(ctx);
    install::install_unpacked_package(staged_dir, id, file_hash)
}

/// Reads the local cached `channel.json` and audit refresh state for `channel_name`
/// without performing any network or git operations.
pub fn read_cached_channel_snapshot(data_root: &Path, channel_name: &str) -> CachedChannelSnapshot {
    let _guard = enter_ctx(PluginCtx {
        data_root: data_root.to_path_buf(),
        version: None,
    });
    channel::read_cached_channel_snapshot_in_ctx(channel_name)
}

/// True only when `channel_name` is an official channel (`codeterm-core`, `codeterm-plugins`)
/// resolving to its official URL; never decided from a plugin id.
pub fn is_registered_official_channel(data_root: &Path, channel_name: &str) -> bool {
    let _guard = enter_ctx(PluginCtx {
        data_root: data_root.to_path_buf(),
        version: None,
    });
    channel::is_registered_official_channel_in_ctx(channel_name)
}

/// Resolves a channel plugin's validated relative path string (rejecting path traversal).
pub fn resolve_channel_plugin_rel_path(plugin: &ChannelPlugin) -> Result<String, String> {
    channel::plugin_path(plugin)
}

/// Computes a deterministic SHA-256 digest of the runtime files in a plugin bundle directory.
pub fn compute_plugin_bundle_digest(dir: &Path) -> Result<String, String> {
    install::compute_plugin_bundle_digest(dir)
}

/// Installs a plugin strictly from the verified local channel cache without re-fetching,
/// preserving install provenance, compatibility checks, audit logging, and lifecycle hooks.
/// When `expected_digest` is provided, the staged copy is verified against it before activation.
pub fn install_from_channel_cache(
    ctx: PluginCtx,
    channel_name: &str,
    plugin_id: &str,
    expected_digest: Option<&str>,
) -> Result<serde_json::Value, String> {
    let _guard = enter_ctx(ctx);
    install::install_from_channel_cache(channel_name, plugin_id, expected_digest)
}

#[cfg(test)]
pub(crate) fn test_env_lock() -> &'static std::sync::Mutex<()> {
    use std::sync::{Mutex, OnceLock};
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

#[cfg(test)]
mod test_support;

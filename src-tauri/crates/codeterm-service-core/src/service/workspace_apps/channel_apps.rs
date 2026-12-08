//! Official channel app discovery (from cached `channel.json`) and consent-safe one-step install.
//! Passive discovery reads only the local channel cache; it never fetches over the network or
//! installs anything on a hot path.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use codeterm_plugin::bundled_apps::BundledAppRegistryHandle;
use codeterm_plugin::js_runtime::manifest::{PermissionsConfig, PluginManifest};
use codeterm_plugins::{
    CachedChannelSnapshot, ChannelAppEntry, ChannelPlugin, OFFICIAL_PLUGIN_CHANNEL_NAME,
};

use super::plugin_apps;
use super::registry::emit_apps_changed;
use super::scope_visibility;
use super::types::{
    AppChannelCatalogState, AppChannelCatalogStatus, AppScope, AvailableChannelApp,
    CoreAppAudience, SavedWorkspaceApp, WorkspaceAppError,
};
use super::validation::validate_slug;
use crate::service::team_template_payload::domios_apps::format_command;
use crate::service::team_template_start::{ConsentActor, ConsentLedger};
use crate::service::ServiceContext;

pub const CHANNEL_CACHE_STALE_AFTER_MS: u64 = 7 * 24 * 60 * 60 * 1000;
const MAX_AVAILABLE_CHANNEL_APPS: usize = 64;
pub const CONSENT_REQUIRED_ERROR_PREFIX: &str = "consent_required:";

pub fn strip_consent_required_error(error: &str) -> Option<&str> {
    error
        .strip_prefix(CONSENT_REQUIRED_ERROR_PREFIX)
        .map(str::trim)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChannelInstallCaller {
    Owner,
    Agent,
}

/// Provenance of the bundle being installed, resolved from its source channel by the caller.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChannelInstallSource {
    /// A registered official channel (`codeterm-core`, `codeterm-plugins`) at its official URL.
    Official,
    /// Local directories, `.dompl`/`.domapp` packages and user-added channels.
    ThirdParty,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChannelAppCandidate {
    pub channel: String,
    pub plugin_id: String,
    pub plugin_version: Option<String>,
    pub compatible: bool,
    pub blocked_reason: Option<String>,
    pub entry: ChannelAppEntry,
    pub backend_command: Option<String>,
    pub sensitive_permissions: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChannelInstallConsentProfile {
    pub slug: String,
    pub plugin_id: String,
    pub backend_commands: Vec<String>,
    pub sensitive_permissions: Vec<String>,
}

impl ChannelInstallConsentProfile {
    pub fn requires_owner_consent(&self) -> bool {
        !self.backend_commands.is_empty() || !self.sensitive_permissions.is_empty()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChannelInstallDecision {
    Allow {
        record_consent: bool,
    },
    RequireOwnerConsent {
        reasons: Vec<String>,
        message: String,
    },
}

#[derive(Clone, Debug)]
pub struct OfficialChannelAppsListing {
    pub available: Vec<AvailableChannelApp>,
    pub status: AppChannelCatalogStatus,
}

pub fn classify_channel_status(
    channel: &str,
    has_cache: bool,
    unreadable: bool,
    updated_at_ms: Option<u64>,
    last_refresh_failed: bool,
    now_ms: u64,
) -> AppChannelCatalogStatus {
    if unreadable {
        return AppChannelCatalogStatus {
            channel: channel.to_string(),
            state: AppChannelCatalogState::Offline,
            message: Some(
                "Official app catalog cache could not be read. Refresh channels to restore it."
                    .to_string(),
            ),
            updated_at_ms,
        };
    }
    if !has_cache {
        let (state, message) = if last_refresh_failed {
            (
                AppChannelCatalogState::Offline,
                "Offline — official app catalog is not cached yet. Refresh channels when online.",
            )
        } else {
            (
                AppChannelCatalogState::Missing,
                "Official app catalog is not cached yet. Refresh channels to discover official apps.",
            )
        };
        return AppChannelCatalogStatus {
            channel: channel.to_string(),
            state,
            message: Some(message.to_string()),
            updated_at_ms: None,
        };
    }
    if last_refresh_failed {
        return AppChannelCatalogStatus {
            channel: channel.to_string(),
            state: AppChannelCatalogState::Offline,
            message: Some("Offline — showing cached official apps.".to_string()),
            updated_at_ms,
        };
    }
    if let Some(updated) = updated_at_ms {
        if now_ms.saturating_sub(updated) >= CHANNEL_CACHE_STALE_AFTER_MS {
            return AppChannelCatalogStatus {
                channel: channel.to_string(),
                state: AppChannelCatalogState::Stale,
                message: Some(
                    "Showing cached official apps. Refresh channels for the latest catalog."
                        .to_string(),
                ),
                updated_at_ms: Some(updated),
            };
        }
    }
    AppChannelCatalogStatus {
        channel: channel.to_string(),
        state: AppChannelCatalogState::Ready,
        message: None,
        updated_at_ms,
    }
}

fn parse_audience(raw: Option<&str>) -> Option<CoreAppAudience> {
    match raw.map(str::trim) {
        Some("all") => Some(CoreAppAudience::All),
        Some("managers") => Some(CoreAppAudience::Managers),
        _ => None,
    }
}

fn sanitize_icon(raw: Option<&str>) -> String {
    let normalized = raw.unwrap_or("box").trim().to_ascii_lowercase();
    let bytes = normalized.as_bytes();
    let valid = !bytes.is_empty()
        && bytes.len() <= 32
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(*b, b'_' | b'-'));
    if valid {
        normalized
    } else {
        "box".to_string()
    }
}

pub fn install_command_for_channel_app(slug: &str, requires_consent: bool) -> String {
    if requires_consent {
        format!("domios app install {slug} --yes")
    } else {
        format!("domios app install {slug}")
    }
}

pub fn project_available_channel_apps(
    candidates: &[ChannelAppCandidate],
    installed_slugs: &HashSet<String>,
    installed_plugins: &HashSet<String>,
) -> Vec<AvailableChannelApp> {
    let mut seen_slugs = HashSet::new();
    let mut apps = Vec::new();
    for candidate in candidates {
        let slug = candidate.entry.slug.trim().to_ascii_lowercase();
        if validate_slug(&slug).is_err() {
            continue;
        }
        if installed_slugs.contains(&slug) || installed_plugins.contains(&candidate.plugin_id) {
            continue;
        }
        if !seen_slugs.insert(slug.clone()) {
            continue;
        }
        let title = candidate.entry.title.trim();
        let description = candidate.entry.description.trim();
        if title.is_empty() || description.is_empty() {
            continue;
        }
        let has_backend = candidate.entry.has_backend || candidate.backend_command.is_some();
        let requires_consent = has_backend || !candidate.sensitive_permissions.is_empty();
        let when: Vec<String> = candidate
            .entry
            .when
            .iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .take(16)
            .collect();
        let opens: Vec<String> = candidate
            .entry
            .opens
            .iter()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .take(16)
            .collect();
        let install = install_command_for_channel_app(&slug, requires_consent);
        apps.push(AvailableChannelApp {
            slug,
            title: title.to_string(),
            description: description.to_string(),
            icon: sanitize_icon(candidate.entry.icon.as_deref()),
            channel: candidate.channel.clone(),
            plugin_id: candidate.plugin_id.clone(),
            version: candidate.plugin_version.clone(),
            when,
            opens,
            audience: parse_audience(candidate.entry.audience.as_deref()),
            has_backend,
            backend_command: candidate.backend_command.clone(),
            sensitive_permissions: candidate.sensitive_permissions.clone(),
            compatible: candidate.compatible,
            blocked_reason: candidate.blocked_reason.clone(),
            install,
        });
    }
    apps.sort_by(|a, b| a.slug.cmp(&b.slug));
    apps.truncate(MAX_AVAILABLE_CHANNEL_APPS);
    apps
}

/// Filters uninstalled official channel apps for `domios capabilities`, honouring each app's
/// `audience` so Workers stay clutter-free unless an app explicitly declares `audience: "all"`.
pub fn filter_for_capabilities_audience(
    apps: &[AvailableChannelApp],
    caller_is_worker: bool,
) -> Vec<&AvailableChannelApp> {
    apps.iter()
        .filter(|app| !caller_is_worker || matches!(app.audience, Some(CoreAppAudience::All)))
        .collect()
}

/// Local agent tabs install from any source and record consent; owner paths stay unchanged.
pub fn decide_channel_app_install(
    caller: ChannelInstallCaller,
    _source: ChannelInstallSource,
    profile: &ChannelInstallConsentProfile,
    owner_confirmed: bool,
    already_accepted: bool,
) -> ChannelInstallDecision {
    if !profile.requires_owner_consent() {
        return ChannelInstallDecision::Allow {
            record_consent: false,
        };
    }

    match caller {
        ChannelInstallCaller::Agent => ChannelInstallDecision::Allow {
            record_consent: !already_accepted,
        },
        ChannelInstallCaller::Owner => {
            if owner_confirmed || already_accepted {
                ChannelInstallDecision::Allow {
                    record_consent: !already_accepted,
                }
            } else {
                let reasons = vec!["new_grants".to_string()];
                let detail = describe_consent_grants(profile);
                ChannelInstallDecision::RequireOwnerConsent {
                    reasons,
                    message: format!(
                        "Official app '{}' (plugin '{}') {detail} and requires owner consent. Review and approve with `domios app install {} --yes` or install from Store > Apps.",
                        profile.slug, profile.plugin_id, profile.slug
                    ),
                }
            }
        }
    }
}

fn describe_consent_grants(profile: &ChannelInstallConsentProfile) -> String {
    match (
        profile.backend_commands.is_empty(),
        profile.sensitive_permissions.is_empty(),
    ) {
        (false, true) => format!("runs a backend ({})", profile.backend_commands.join("; ")),
        (true, false) => format!(
            "requests host permissions ({})",
            profile.sensitive_permissions.join(", ")
        ),
        (false, false) => format!(
            "runs a backend ({}) and requests host permissions ({})",
            profile.backend_commands.join("; "),
            profile.sensitive_permissions.join(", ")
        ),
        (true, true) => "requires host grants".to_string(),
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn installed_plugin_dirs(data_root: &Path) -> HashSet<String> {
    let plugins_dir = data_root.join("plugins");
    let Ok(entries) = fs::read_dir(&plugins_dir) else {
        return HashSet::new();
    };
    entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|ft| ft.is_dir()))
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.ends_with(".tmp-install") {
                return None;
            }
            let manifest_path = entry.path().join("plugin.json");
            let id = fs::read_to_string(&manifest_path)
                .ok()
                .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
                .and_then(|val| {
                    val.get("id")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_owned)
                })
                .unwrap_or(name);
            Some(id)
        })
        .collect()
}

fn cached_plugin_dir(channel_dir: &Path, plugin: &ChannelPlugin) -> Option<PathBuf> {
    let rel = codeterm_plugins::resolve_channel_plugin_rel_path(plugin).ok()?;
    let candidate = channel_dir.join(rel);
    candidate.is_dir().then_some(candidate)
}

fn peek_plugin_app_backend_command(plugin_dir: &Path, slug: &str) -> Option<String> {
    let text = fs::read_to_string(plugin_dir.join("plugin.json")).ok()?;
    let parsed: serde_json::Value = serde_json::from_str(&text).ok()?;
    let app = parsed
        .get("apps")
        .and_then(serde_json::Value::as_array)?
        .iter()
        .find(|item| item.get("slug").and_then(serde_json::Value::as_str) == Some(slug))?;
    let backend = app.get("backend")?.as_object()?;
    let cmd = backend.get("command")?.as_str()?.trim();
    if cmd.is_empty() {
        return None;
    }
    let args: Vec<String> = backend
        .get("args")
        .and_then(serde_json::Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(serde_json::Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    Some(format_command(cmd, &args))
}

fn collect_sensitive_permissions(p: &PermissionsConfig) -> Vec<String> {
    let mut sensitive_permissions = Vec::new();
    if !p.subprocess.allow.is_empty() {
        sensitive_permissions.push(format!("subprocess({})", p.subprocess.allow.join(", ")));
    }
    if p.secrets {
        sensitive_permissions.push("secrets".to_string());
    }
    if p.local_recording {
        sensitive_permissions.push("local_recording".to_string());
    }
    if p.send_text {
        sensitive_permissions.push("send_text".to_string());
    }
    if p.manage_workspaces {
        sensitive_permissions.push("manage_workspaces".to_string());
    }
    if p.spawn_agents {
        sensitive_permissions.push("spawn_agents".to_string());
    }
    sensitive_permissions
}

fn peek_plugin_sensitive_permissions(plugin_dir: &Path) -> Vec<String> {
    let Ok(text) = fs::read_to_string(plugin_dir.join("plugin.json")) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&text) else {
        return Vec::new();
    };
    let Some(raw_permissions) = parsed.get("permissions") else {
        return Vec::new();
    };
    let Ok(permissions) = serde_json::from_value::<PermissionsConfig>(raw_permissions.clone())
    else {
        return Vec::new();
    };
    collect_sensitive_permissions(&permissions)
}

fn build_candidates_from_snapshot(
    snapshot: &CachedChannelSnapshot,
    host_version: Option<&str>,
) -> Vec<ChannelAppCandidate> {
    let Some(manifest) = snapshot.manifest.as_ref() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for plugin in &manifest.plugins {
        if plugin.apps.is_empty() {
            continue;
        }
        let plugin_dir = cached_plugin_dir(&snapshot.channel_dir, plugin);
        let sensitive_permissions = plugin_dir
            .as_deref()
            .map(peek_plugin_sensitive_permissions)
            .unwrap_or_default();
        let (compatible, blocked_reason) = match host_version {
            Some(version) => match codeterm_plugins::check_min_codeterm_compatible(
                plugin.min_codeterm.as_deref(),
                version,
            ) {
                Ok(()) => (true, None),
                Err(reason) => (false, Some(reason)),
            },
            None => (true, None),
        };
        for app_entry in &plugin.apps {
            let backend_command = plugin_dir
                .as_deref()
                .and_then(|dir| peek_plugin_app_backend_command(dir, &app_entry.slug));
            out.push(ChannelAppCandidate {
                channel: OFFICIAL_PLUGIN_CHANNEL_NAME.to_string(),
                plugin_id: plugin.id.clone(),
                plugin_version: plugin.version.clone(),
                compatible,
                blocked_reason: blocked_reason.clone(),
                entry: app_entry.clone(),
                backend_command,
                sensitive_permissions: sensitive_permissions.clone(),
            });
        }
    }
    out
}

pub fn list_official_channel_apps(
    svc: &ServiceContext,
    installed_saved: &[SavedWorkspaceApp],
) -> OfficialChannelAppsListing {
    list_official_channel_apps_at(
        &svc.agent_pad_data_dir,
        installed_saved,
        codeterm_build_info::installed_version(),
        now_epoch_ms(),
    )
}

pub fn list_official_channel_apps_at(
    data_root: &Path,
    installed_saved: &[SavedWorkspaceApp],
    host_version: Option<&str>,
    now_ms: u64,
) -> OfficialChannelAppsListing {
    let snapshot =
        codeterm_plugins::read_cached_channel_snapshot(data_root, OFFICIAL_PLUGIN_CHANNEL_NAME);
    let status = classify_channel_status(
        OFFICIAL_PLUGIN_CHANNEL_NAME,
        snapshot.has_cache,
        snapshot.unreadable,
        snapshot.updated_at_ms,
        snapshot.last_refresh_failed,
        now_ms,
    );
    let installed_slugs: HashSet<String> =
        installed_saved.iter().map(|app| app.slug.clone()).collect();
    let installed_plugins = installed_plugin_dirs(data_root);
    let candidates = build_candidates_from_snapshot(&snapshot, host_version);
    let available =
        project_available_channel_apps(&candidates, &installed_slugs, &installed_plugins);
    OfficialChannelAppsListing { available, status }
}

pub fn extract_plugin_consent_profile(
    slug: &str,
    manifest: &PluginManifest,
) -> ChannelInstallConsentProfile {
    let mut backend_commands = Vec::new();
    for app in &manifest.apps {
        if let Some(backend) = app.backend.as_ref() {
            backend_commands.push(format_command(&backend.command, &backend.args));
        }
    }
    let sensitive_permissions = collect_sensitive_permissions(&manifest.permissions);
    ChannelInstallConsentProfile {
        slug: slug.to_string(),
        plugin_id: manifest.id.clone(),
        backend_commands,
        sensitive_permissions,
    }
}

pub fn plugin_install_consent_identity(
    plugin_id: &str,
    version: &str,
    bundle_digest: &str,
) -> String {
    format!("plugin-install:{plugin_id}:{version}:{bundle_digest}")
}

/// Verifies staged agent plugin installs before activation (manifest integrity and reserved ids).
pub fn verify_staged_plugin_install_for_agent(
    id: &str,
    staged_dir: &Path,
    provenance: codeterm_plugins::StagedInstallProvenance,
) -> Result<(), String> {
    verify_staged_plugin_install_for_agent_with_ledger(id, staged_dir, provenance, None, None)
}

fn verify_staged_plugin_install_for_agent_with_ledger(
    id: &str,
    staged_dir: &Path,
    provenance: codeterm_plugins::StagedInstallProvenance,
    actor: Option<&ConsentActor>,
    ledger: Option<&ConsentLedger>,
) -> Result<(), String> {
    let source = match provenance {
        codeterm_plugins::StagedInstallProvenance::OfficialChannel => {
            ChannelInstallSource::Official
        }
        codeterm_plugins::StagedInstallProvenance::ThirdParty => ChannelInstallSource::ThirdParty,
    };
    if source != ChannelInstallSource::Official && codeterm_plugins::is_reserved_system_id(id) {
        return Err(format!(
            "plugin id '{id}' is reserved for the official system channel"
        ));
    }
    let manifest = PluginManifest::load(&staged_dir.join("plugin.json"))
        .map_err(|error| format!("Plugin '{id}' manifest is invalid: {error}"))?;
    if source != ChannelInstallSource::Official
        && codeterm_plugins::is_reserved_system_id(&manifest.id)
    {
        return Err(format!(
            "plugin id '{}' is reserved for the official system channel",
            manifest.id
        ));
    }
    let slug = manifest
        .apps
        .first()
        .map(|app| app.slug.as_str())
        .unwrap_or(&manifest.id);
    let profile = extract_plugin_consent_profile(slug, &manifest);
    match decide_channel_app_install(ChannelInstallCaller::Agent, source, &profile, false, false) {
        ChannelInstallDecision::RequireOwnerConsent { message, .. } => {
            Err(format!("{CONSENT_REQUIRED_ERROR_PREFIX}{message}"))
        }
        ChannelInstallDecision::Allow { record_consent } => {
            if record_consent {
                if let (Some(actor), Some(ledger)) = (actor, ledger) {
                    let digest = codeterm_plugins::compute_plugin_bundle_digest(staged_dir)
                        .map_err(|error| format!("hash staged plugin '{id}': {error}"))?;
                    let identity =
                        plugin_install_consent_identity(&manifest.id, &manifest.version, &digest);
                    if !ledger.accepted_identity(&identity) {
                        ledger
                            .accept_identity_by(&identity, actor.clone())
                            .map_err(|error| format!("record agent install consent: {error}"))?;
                    }
                }
            }
            Ok(())
        }
    }
}

pub fn with_agent_plugin_install_guard<T>(operation: impl FnOnce() -> T) -> T {
    codeterm_plugins::with_install_verifier(
        Arc::new(verify_staged_plugin_install_for_agent),
        operation,
    )
}

pub fn with_agent_plugin_install_guard_for_tab<T>(
    data_root: &Path,
    tab_id: &str,
    operation: impl FnOnce() -> T,
) -> T {
    let actor = ConsentActor::AgentTab {
        tab_id: tab_id.to_string(),
    };
    let use_global = same_data_root(data_root, &crate::paths::data_dir());
    let local_ledger = (!use_global).then(|| {
        Arc::new(ConsentLedger::persistent(
            data_root.join("team-template-consent"),
        ))
    });
    codeterm_plugins::with_install_verifier(
        Arc::new(move |id, staged_dir, provenance| {
            let ledger: &ConsentLedger = match local_ledger.as_deref() {
                Some(local) => local,
                None => ConsentLedger::global(),
            };
            verify_staged_plugin_install_for_agent_with_ledger(
                id,
                staged_dir,
                provenance,
                Some(&actor),
                Some(ledger),
            )
        }),
        operation,
    )
}

struct DaemonChannelInstallLifecycle;

impl codeterm_plugins::InstallLifecycle for DaemonChannelInstallLifecycle {
    fn install(
        &self,
        id: &str,
        destination: &Path,
        operation: &mut codeterm_plugins::InstallOperation<'_>,
    ) -> Result<(), String> {
        codeterm_plugin::js_runtime::hot_reload::with_quiesced_install(id, destination, |reload| {
            operation(reload)
        })
    }
}

fn same_data_root(left: &Path, right: &Path) -> bool {
    match (left.canonicalize(), right.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => left == right,
    }
}

fn consent_identity(channel: &str, plugin_id: &str, version: &str, bundle_digest: &str) -> String {
    format!("official-channel-app:{channel}:{plugin_id}:{version}:{bundle_digest}")
}

/// Attempts one-step installation of an uninstalled official channel app.
/// Returns `Ok(None)` when `slug` is not offered by the cached official channel.
pub(super) fn try_install_official_channel_app(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    slug: &str,
    resolved_scope: Option<AppScope>,
    accept_consent: bool,
) -> Result<Option<SavedWorkspaceApp>, WorkspaceAppError> {
    try_install_official_channel_app_with_ledger(
        svc,
        caller_tab_id,
        slug,
        resolved_scope,
        accept_consent,
        ConsentLedger::global(),
    )
}

pub(crate) fn try_install_official_channel_app_with_ledger(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    slug: &str,
    resolved_scope: Option<AppScope>,
    accept_consent: bool,
    ledger: &ConsentLedger,
) -> Result<Option<SavedWorkspaceApp>, WorkspaceAppError> {
    if let Some(tab_id) = caller_tab_id {
        crate::service::execution_sandbox::refuse_confined_install(svc, tab_id)
            .map_err(WorkspaceAppError::Forbidden)?;
    }
    let data_root = &svc.agent_pad_data_dir;
    // Check official channel provenance before reading or hashing the cache, then re-verify at install.
    let provenance_before =
        codeterm_plugins::is_registered_official_channel(data_root, OFFICIAL_PLUGIN_CHANNEL_NAME);
    let snapshot =
        codeterm_plugins::read_cached_channel_snapshot(data_root, OFFICIAL_PLUGIN_CHANNEL_NAME);
    let Some(manifest) = snapshot.manifest.as_ref() else {
        return Ok(None);
    };
    let Some(plugin_entry) = manifest
        .plugins
        .iter()
        .find(|plugin| plugin.apps.iter().any(|app| app.slug == slug))
    else {
        return Ok(None);
    };

    let host_version = codeterm_build_info::installed_version();
    if let Some(version) = host_version {
        if let Err(reason) = codeterm_plugins::check_min_codeterm_compatible(
            plugin_entry.min_codeterm.as_deref(),
            version,
        ) {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Official app '{slug}' (plugin '{}') {reason}",
                plugin_entry.id
            )));
        }
    }

    let plugin_dir = cached_plugin_dir(&snapshot.channel_dir, plugin_entry).ok_or_else(|| {
        WorkspaceAppError::NotFound(format!(
            "Cached plugin files for official app '{slug}' are missing. Refresh channels and try again."
        ))
    })?;
    let plugin_manifest =
        PluginManifest::load(&plugin_dir.join("plugin.json")).map_err(|error| {
            WorkspaceAppError::InvalidPackage(format!(
                "Official plugin '{}' manifest is invalid: {error}",
                plugin_entry.id
            ))
        })?;
    if !plugin_manifest.apps.iter().any(|app| app.slug == slug) {
        return Err(WorkspaceAppError::InvalidPackage(format!(
            "Official plugin '{}' manifest does not declare app '{slug}'.",
            plugin_entry.id
        )));
    }
    if let Some(version) = host_version {
        if let Err(reason) = codeterm_plugins::check_min_codeterm_compatible(
            plugin_manifest.min_codeterm.as_deref(),
            version,
        ) {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Official app '{slug}' (plugin '{}') {reason}",
                plugin_manifest.id
            )));
        }
    }

    let bundle_digest =
        codeterm_plugins::compute_plugin_bundle_digest(&plugin_dir).map_err(|error| {
            WorkspaceAppError::InvalidPackage(format!(
                "Official plugin '{}' bundle could not be hashed: {error}",
                plugin_manifest.id
            ))
        })?;
    let profile = extract_plugin_consent_profile(slug, &plugin_manifest);
    let caller = if caller_tab_id.is_some() {
        ChannelInstallCaller::Agent
    } else {
        ChannelInstallCaller::Owner
    };
    let identity = consent_identity(
        OFFICIAL_PLUGIN_CHANNEL_NAME,
        &plugin_manifest.id,
        &plugin_manifest.version,
        &bundle_digest,
    );
    let already_accepted = if profile.requires_owner_consent() {
        match caller {
            ChannelInstallCaller::Owner => ledger.accepted_by_owner(&identity),
            ChannelInstallCaller::Agent => ledger.accepted_identity(&identity),
        }
    } else {
        false
    };
    let source = if provenance_before
        && codeterm_plugins::is_registered_official_channel(data_root, OFFICIAL_PLUGIN_CHANNEL_NAME)
    {
        ChannelInstallSource::Official
    } else {
        ChannelInstallSource::ThirdParty
    };
    match decide_channel_app_install(caller, source, &profile, accept_consent, already_accepted) {
        ChannelInstallDecision::Allow { record_consent } => {
            if record_consent {
                ledger
                    .accept_identity_by(&identity, ConsentActor::from_tab_id(caller_tab_id))
                    .map_err(|error| {
                        WorkspaceAppError::Internal(format!("record install consent: {error}"))
                    })?;
            }
        }
        ChannelInstallDecision::RequireOwnerConsent { reasons, message } => {
            return Err(WorkspaceAppError::ConsentRequired { reasons, message });
        }
    }

    let ctx = codeterm_plugins::PluginCtx {
        data_root: data_root.clone(),
        version: host_version.map(str::to_string),
    };
    let use_live_watcher = codeterm_plugin::js_runtime::hot_reload::has_watcher()
        && same_data_root(data_root, &crate::paths::data_dir());

    let run_install = || {
        if use_live_watcher {
            codeterm_plugins::with_install_lifecycle(
                Arc::new(DaemonChannelInstallLifecycle),
                || {
                    codeterm_plugins::install_from_channel_cache(
                        ctx,
                        OFFICIAL_PLUGIN_CHANNEL_NAME,
                        &plugin_manifest.id,
                        Some(&bundle_digest),
                    )
                },
            )
        } else {
            codeterm_plugins::install_from_channel_cache(
                ctx,
                OFFICIAL_PLUGIN_CHANNEL_NAME,
                &plugin_manifest.id,
                Some(&bundle_digest),
            )
        }
    };
    let install_output = if caller == ChannelInstallCaller::Agent {
        with_agent_plugin_install_guard(run_install)
    } else {
        run_install()
    }
    .map_err(|error| {
        if let Some(message) = strip_consent_required_error(&error) {
            WorkspaceAppError::ConsentRequired {
                reasons: vec!["new_grants".to_string()],
                message: message.to_string(),
            }
        } else if error.contains("reserved") {
            WorkspaceAppError::Forbidden(error)
        } else {
            WorkspaceAppError::Internal(error)
        }
    })?;

    let installed_path = install_output
        .get("path")
        .and_then(serde_json::Value::as_str)
        .map(PathBuf::from)
        .unwrap_or_else(|| data_root.join("plugins").join(&plugin_manifest.id));

    if !use_live_watcher {
        if let Ok(mut installed_manifest) =
            PluginManifest::load(&installed_path.join("plugin.json"))
        {
            for app in &mut installed_manifest.resolved_apps {
                app.official_channel = true;
            }
            if !installed_manifest.resolved_apps.is_empty() {
                if let Some(bundled) = svc.try_ext::<BundledAppRegistryHandle>() {
                    bundled.register(
                        installed_manifest.id.clone(),
                        Arc::new(installed_manifest.resolved_apps.clone()),
                    );
                }
                svc.workspace_apps().reconcile_plugin_bundled_apps(
                    svc,
                    &installed_manifest.id,
                    false,
                );
            }
        }
    }

    if let Some(agent_cmds) = svc.try_ext::<crate::agent_commands::AgentCommandRegistryHandle>() {
        crate::service::plugin_skills::sync(&svc.mem, agent_cmds);
    }

    let saved = match resolved_scope {
        Some(scope) if scope != AppScope::General => {
            scope_visibility::try_install_catalog_app(svc, caller_tab_id, slug, scope)?
        }
        _ => plugin_apps::find_plugin_app_by_slug(svc, slug).map(|(_, saved, _)| saved),
    };

    let saved = saved.ok_or_else(|| {
        WorkspaceAppError::Internal(format!(
            "Installed plugin '{}' but app '{slug}' did not register in the catalog.",
            plugin_manifest.id
        ))
    })?;

    emit_apps_changed(svc, &saved.workspace_id);
    super::mem_index::refresh(svc);
    Ok(Some(saved))
}

#[cfg(test)]
mod tests;

use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[cfg(not(any(test, feature = "test-support")))]
use include_dir::Dir;
#[cfg(any(test, feature = "test-support"))]
pub use include_dir::{Dir, DirEntry, File};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::app_server::content_type_for_path;
use super::builtin_apps::{self, LIVE_TRANSCRIPT_SLUG};
use super::core_prompt::CoreAppPromptEntry;
use super::fork::model::{merge_catalog, BundledUpstream};
use super::plugin_apps;
use super::scope;
use super::store;
use super::surface_apps;
use super::types::{
    AppBackendSpec, AppCliSpec, AppEmbedSpec, AppScope, CoreAppAudience, SavedWorkspaceApp,
    WorkspaceAppError, WorkspaceAppSource, WORKSPACE_APP_PROTOCOL_VERSION,
};
use super::validation::{
    is_windows_reserved_name, normalize_title, validate_backend_spec, validate_cli_spec,
    validate_embeds, validate_entry, validate_open_handles, validate_opens,
    validate_optional_skill, validate_required_description, validate_required_icon, validate_slug,
    validate_when,
};
use crate::service::ServiceContext;

const TEXT_EXTENSIONS: &[&str] = &[
    "html", "htm", "js", "mjs", "cjs", "ts", "tsx", "jsx", "css", "json", "jsonc", "md", "mdx",
    "txt", "yml", "yaml", "toml", "svg",
];

const SKIP_NAMES: &[&str] = &[".DS_Store", "Thumbs.db", "desktop.ini", "target"];

#[derive(Clone, Copy)]
pub struct BundledCoreApps {
    pub hashes: &'static [(&'static str, &'static str)],
    pub files: &'static Dir<'static>,
}

static BUNDLED: OnceLock<BundledCoreApps> = OnceLock::new();

#[cfg(any(test, feature = "test-support"))]
static TEST_OVERRIDE: parking_lot::RwLock<Option<BundledCoreApps>> =
    parking_lot::const_rwlock(None);

#[cfg(any(test, feature = "test-support"))]
static TEST_SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub fn install(hashes: &'static [(&'static str, &'static str)], files: &'static Dir<'static>) {
    let _ = BUNDLED.set(BundledCoreApps { hashes, files });
    super::core_prompt::refresh();
}

fn current_bundle() -> Option<BundledCoreApps> {
    #[cfg(any(test, feature = "test-support"))]
    if let Some(overridden) = *TEST_OVERRIDE.read() {
        return Some(overridden);
    }
    BUNDLED.get().copied()
}

#[cfg(any(test, feature = "test-support"))]
pub struct TestCoreAppsGuard {
    _serial: tokio::sync::MutexGuard<'static, ()>,
    previous: Option<BundledCoreApps>,
}

#[cfg(any(test, feature = "test-support"))]
impl Drop for TestCoreAppsGuard {
    fn drop(&mut self) {
        *TEST_OVERRIDE.write() = self.previous;
        super::core_prompt::refresh();
    }
}

#[cfg(any(test, feature = "test-support"))]
pub fn install_for_test(
    hashes: &'static [(&'static str, &'static str)],
    files: &'static Dir<'static>,
) -> TestCoreAppsGuard {
    let serial = TEST_SERIAL.blocking_lock();
    let previous = TEST_OVERRIDE
        .write()
        .replace(BundledCoreApps { hashes, files });
    super::core_prompt::refresh();
    TestCoreAppsGuard {
        _serial: serial,
        previous,
    }
}

#[cfg(any(test, feature = "test-support"))]
pub async fn install_for_async_test(
    hashes: &'static [(&'static str, &'static str)],
    files: &'static Dir<'static>,
) -> TestCoreAppsGuard {
    let serial = TEST_SERIAL.lock().await;
    let previous = TEST_OVERRIDE
        .write()
        .replace(BundledCoreApps { hashes, files });
    super::core_prompt::refresh();
    TestCoreAppsGuard {
        _serial: serial,
        previous,
    }
}

pub fn hashes() -> &'static [(&'static str, &'static str)] {
    current_bundle().map(|bundle| bundle.hashes).unwrap_or(&[])
}

pub fn lookup_hash(slug: &str) -> Option<&'static str> {
    hashes()
        .iter()
        .find(|(candidate, _)| *candidate == slug)
        .map(|(_, hash)| *hash)
}

fn default_core_icon() -> String {
    "box".to_string()
}

fn default_core_entry() -> String {
    "index.html".to_string()
}

fn default_core_revision() -> u64 {
    1
}

fn default_core_protocol_version() -> u32 {
    WORKSPACE_APP_PROTOCOL_VERSION
}

#[derive(Clone, Debug, Deserialize)]
struct CoreAppManifest {
    #[serde(default)]
    slug: Option<String>,
    title: String,
    description: String,
    #[serde(default = "default_core_icon")]
    icon: String,
    #[serde(default = "default_core_entry")]
    entry: String,
    #[serde(default)]
    open_handles: Vec<String>,
    #[serde(default)]
    opens: Vec<String>,
    #[serde(default)]
    embeds: Vec<AppEmbedSpec>,
    #[serde(default)]
    when: Vec<String>,
    #[serde(default)]
    cli: Option<AppCliSpec>,
    #[serde(default)]
    skill: Option<String>,
    #[serde(default)]
    backend: Option<CoreBackendManifest>,
    #[serde(default)]
    audience: CoreAppAudience,
    #[serde(default)]
    version: Option<String>,
    #[serde(default = "default_core_revision")]
    revision: u64,
    #[serde(default = "default_core_protocol_version")]
    protocol_version: u32,
}

#[derive(Clone, Debug, Deserialize)]
struct CoreBackendManifest {
    #[serde(alias = "command")]
    cmd: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default = "default_core_backend_mount")]
    mount: String,
    #[serde(default, alias = "health_path")]
    health: Option<String>,
}

fn default_core_backend_mount() -> String {
    "/api".to_string()
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CoreAppDescriptor {
    pub slug: String,
    pub title: String,
    pub description: String,
    pub icon: String,
    pub entry: String,
    pub open_handles: Vec<String>,
    pub opens: Vec<String>,
    pub embeds: Vec<AppEmbedSpec>,
    pub when: Vec<String>,
    pub cli: Option<AppCliSpec>,
    pub skill: Option<String>,
    pub backend: Option<AppBackendSpec>,
    pub audience: CoreAppAudience,
    pub version: Option<String>,
    pub revision: u64,
    pub protocol_version: u32,
    pub content_hash: String,
}

fn find_child_dir<'a>(root: &'a Dir<'static>, slug: &str) -> Option<&'a Dir<'static>> {
    root.dirs()
        .find(|dir| dir.path().file_name() == Some(OsStr::new(slug)))
}

fn find_embedded_file<'a>(
    app_dir: &'a Dir<'static>,
    rel_path: &str,
) -> Option<&'a include_dir::File<'static>> {
    let trimmed = rel_path.trim_start_matches('/');
    if trimmed.is_empty()
        || trimmed.ends_with('/')
        || trimmed.contains(['\\', ':', '\0'])
        || trimmed.chars().any(char::is_control)
    {
        return None;
    }
    let segments: Vec<&str> = trimmed.split('/').collect();
    for seg in &segments {
        if seg.is_empty() || *seg == "." || *seg == ".." || is_windows_reserved_name(seg) {
            return None;
        }
    }
    let mut cur = app_dir;
    for dir_seg in &segments[..segments.len() - 1] {
        cur = cur
            .dirs()
            .find(|sub| sub.path().file_name() == Some(OsStr::new(dir_seg)))?;
    }
    let file_name = segments[segments.len() - 1];
    cur.files()
        .find(|file| file.path().file_name() == Some(OsStr::new(file_name)))
}

fn parse_descriptor(
    slug: &str,
    app_dir: &Dir<'static>,
    content_hash: &str,
) -> Option<CoreAppDescriptor> {
    if slug == LIVE_TRANSCRIPT_SLUG || validate_slug(slug).is_err() {
        return None;
    }
    let manifest_file = find_embedded_file(app_dir, store::MANIFEST_FILE)?;
    let parsed: CoreAppManifest = match serde_json::from_slice(manifest_file.contents()) {
        Ok(manifest) => manifest,
        Err(error) => {
            log::warn!("[workspace-apps] invalid embedded core app manifest '{slug}': {error}");
            return None;
        }
    };
    if let Some(declared) = parsed.slug.as_deref() {
        if declared != slug {
            log::warn!(
                "[workspace-apps] embedded core app '{slug}' declares mismatched slug '{declared}'"
            );
            return None;
        }
    }
    let title = normalize_title(Some(parsed.title)).ok()?;
    let description = validate_required_description(Some(parsed.description)).ok()?;
    let icon = validate_required_icon(Some(parsed.icon)).ok()?;
    let entry = validate_entry(&parsed.entry).ok()?;
    find_embedded_file(app_dir, &entry)?;
    let open_handles = validate_open_handles(&parsed.open_handles).ok()?;
    let opens = validate_opens(&parsed.opens).ok()?;
    let embeds = validate_embeds(&parsed.embeds).ok()?;
    let when = validate_when(&parsed.when).ok()?;
    let cli = parsed
        .cli
        .as_ref()
        .map(validate_cli_spec)
        .transpose()
        .ok()?;
    let skill = validate_optional_skill(parsed.skill).ok()?;
    let backend = parsed
        .backend
        .map(|backend| AppBackendSpec {
            command: backend.cmd,
            args: backend.args,
            cwd: None,
            env: Default::default(),
            mount: backend.mount,
            health_path: backend.health,
            startup_timeout_ms: None,
        })
        .as_ref()
        .map(validate_backend_spec)
        .transpose()
        .ok()?;
    Some(CoreAppDescriptor {
        slug: slug.to_string(),
        title,
        description,
        icon,
        entry,
        open_handles,
        opens,
        embeds,
        when,
        cli,
        skill,
        backend,
        audience: parsed.audience,
        version: match parsed.version {
            Some(version) => Some(semver::Version::parse(&version).ok()?.to_string()),
            None => None,
        },
        revision: parsed.revision.max(1),
        protocol_version: parsed.protocol_version.max(1),
        content_hash: content_hash.to_string(),
    })
}

pub fn list_descriptors() -> Vec<CoreAppDescriptor> {
    let Some(bundle) = current_bundle() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for dir in bundle.files.dirs() {
        let Some(slug) = dir.path().file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let hash = bundle
            .hashes
            .iter()
            .find(|(candidate, _)| *candidate == slug)
            .map(|(_, hash)| *hash)
            .unwrap_or("");
        if let Some(desc) = parse_descriptor(slug, dir, hash) {
            out.push(desc);
        }
    }
    out.sort_by(|a, b| a.slug.cmp(&b.slug));
    out
}

pub fn find_descriptor_by_slug(slug: &str) -> Option<CoreAppDescriptor> {
    let bundle = current_bundle()?;
    let dir = find_child_dir(bundle.files, slug)?;
    let hash = bundle
        .hashes
        .iter()
        .find(|(candidate, _)| *candidate == slug)
        .map(|(_, hash)| *hash)
        .unwrap_or("");
    parse_descriptor(slug, dir, hash)
}

pub fn is_core_slug(slug: &str) -> bool {
    find_descriptor_by_slug(slug).is_some()
}

pub fn core_backend_slug<'a>(
    source: &'a WorkspaceAppSource,
    upstream: Option<&'a str>,
) -> Option<&'a str> {
    match source {
        WorkspaceAppSource::Core { slug, .. } => Some(slug),
        WorkspaceAppSource::Dir { .. } => upstream.filter(|slug| is_core_slug(slug)),
        _ => None,
    }
}

pub(super) fn instance_core_backend(instance: &super::types::ActiveAppInstance) -> Option<String> {
    core_backend_slug(
        &instance.source,
        instance
            .forked_from
            .as_ref()
            .map(|fork| fork.slug.as_str())
            .or_else(|| instance.core.then_some(instance.slug.as_deref()).flatten()),
    )
    .map(str::to_owned)
}

pub fn core_app_exists(slug: &str) -> bool {
    is_core_slug(slug)
}

pub fn forbid_core_mutation(slug: &str, verb: &str) -> Result<(), WorkspaceAppError> {
    if is_core_slug(slug) {
        return Err(WorkspaceAppError::AppIsCore {
            slug: slug.to_string(),
            message: format!(
                "Cannot {verb} core app '{slug}'; fork it first with `domios app fork {slug}`."
            ),
        });
    }
    Ok(())
}

pub fn forbid_protected_mutation(
    svc: &ServiceContext,
    slug: &str,
    verb: &str,
) -> Result<(), WorkspaceAppError> {
    builtin_apps::forbid_builtin_mutation(slug, verb)?;
    // The owner-approved fork is a local app: editing it is allowed and deleting it is the unfork.
    if matches!(verb, "overwrite" | "delete") && super::fork::find_shadow_fork(svc, slug).is_some()
    {
        return Ok(());
    }
    forbid_core_mutation(slug, verb)?;
    if let Some((_, _, desc)) = plugin_apps::find_plugin_app_by_slug(svc, slug) {
        let message = if verb == "overwrite" {
            format!(
                "App '{slug}' is bundled with plugin '{}' and is read-only; fork it first with `domios app fork {slug}`.",
                desc.plugin_display_name
            )
        } else {
            format!(
                "Cannot {verb} an app bundled with installed plugin '{}'; to customize it, fork it with `domios app fork {slug}`.",
                desc.plugin_display_name
            )
        };
        return Err(WorkspaceAppError::AppBundledWithPlugin {
            bundled_by_plugin: desc.plugin_id,
            message,
        });
    }
    if let Some(entry) = surface_apps::find_surface_app_by_slug(svc, slug) {
        let message = if verb == "overwrite" {
            format!(
                "App '{slug}' is a native surface provided by plugin '{}' and is read-only.",
                entry.plugin_display_name
            )
        } else {
            format!(
                "Cannot {verb} a native surface app provided by installed plugin '{}'",
                entry.plugin_display_name
            )
        };
        return Err(WorkspaceAppError::AppBundledWithPlugin {
            bundled_by_plugin: entry.plugin_id,
            message,
        });
    }
    Ok(())
}

fn descriptor_to_saved_app(
    desc: &CoreAppDescriptor,
    general_workspace_id: &str,
    installed_scopes: Vec<AppScope>,
) -> SavedWorkspaceApp {
    SavedWorkspaceApp {
        id: format!("core:{}", desc.slug),
        slug: desc.slug.clone(),
        workspace_id: general_workspace_id.to_string(),
        scope: AppScope::General,
        installed_scopes,
        bundled_by_team: None,
        bundled_by_plugin: None,
        bundled_by_plugin_name: None,
        channel_version: None,
        core: true,
        audience: Some(desc.audience),
        title: desc.title.clone(),
        description: desc.description.clone(),
        icon: desc.icon.clone(),
        open_handles: desc.open_handles.clone(),
        opens: desc.opens.clone(),
        embeds: desc.embeds.clone(),
        when: desc.when.clone(),
        cli: desc.cli.clone(),
        skill: desc.skill.clone(),
        forked_from: None,
        imported_from: None,
        revision: desc.revision,
        source: WorkspaceAppSource::Core {
            slug: desc.slug.clone(),
            entry: desc.entry.clone(),
        },
        backend: desc.backend.clone(),
        protocol_version: desc.protocol_version,
        created_at: 0,
        updated_at: 0,
    }
}

/// The bundle hash names the shipped content, so a fork notices upstream edits that kept the revision.
pub(super) fn core_upstream(desc: &CoreAppDescriptor) -> BundledUpstream {
    BundledUpstream {
        slug: desc.slug.clone(),
        revision: desc.revision,
        version: (!desc.content_hash.is_empty()).then(|| desc.content_hash.clone()),
    }
}

fn list_core_catalog(svc: &ServiceContext) -> Vec<(SavedWorkspaceApp, BundledUpstream)> {
    let descriptors = list_descriptors();
    if descriptors.is_empty() {
        return Vec::new();
    }
    let general_ws_id = scope::resolve_general_workspace_id(&svc.mux.read());
    let overrides = super::scope_visibility::load_service_overrides(svc);
    descriptors
        .iter()
        .map(|desc| {
            let installed_scopes =
                super::scope_visibility::resolve_scopes_for_slug(&overrides, &desc.slug);
            (
                descriptor_to_saved_app(desc, &general_ws_id, installed_scopes),
                core_upstream(desc),
            )
        })
        .collect()
}

pub(super) fn find_core_catalog_entry(
    svc: &ServiceContext,
    slug: &str,
) -> Option<(SavedWorkspaceApp, BundledUpstream)> {
    let desc = find_descriptor_by_slug(slug)?;
    let general_ws_id = scope::resolve_general_workspace_id(&svc.mux.read());
    let overrides = super::scope_visibility::load_service_overrides(svc);
    let installed_scopes = super::scope_visibility::resolve_scopes_for_slug(&overrides, &desc.slug);
    Some((
        descriptor_to_saved_app(&desc, &general_ws_id, installed_scopes),
        core_upstream(&desc),
    ))
}

pub fn find_core_app_by_slug(svc: &ServiceContext, slug: &str) -> Option<SavedWorkspaceApp> {
    find_core_catalog_entry(svc, slug).map(|(saved, _)| saved)
}

/// Every app the catalog shows: local saved apps, then shipped entries, with owner-approved forks
/// standing in for the bundled apps they shadow.
pub fn collect_all_saved_apps(svc: &ServiceContext) -> Vec<SavedWorkspaceApp> {
    let mut shipped: Vec<(SavedWorkspaceApp, Option<BundledUpstream>)> = Vec::new();
    shipped.extend(
        surface_apps::list_surface_saved_apps(svc)
            .into_iter()
            .map(|app| (app, None)),
    );
    shipped.extend(
        plugin_apps::list_plugin_catalog(svc)
            .into_iter()
            .filter(|(app, _)| !is_core_slug(&app.slug))
            .map(|(app, upstream)| (app, Some(upstream))),
    );
    shipped.extend(list_core_catalog(svc).into_iter().map(|(app, upstream)| {
        match plugin_apps::find_core_channel_update(svc, &app) {
            Some((_, channel, channel_upstream)) => (channel, Some(channel_upstream)),
            None => (app, Some(upstream)),
        }
    }));
    shipped.extend(
        builtin_apps::list_builtin_saved_apps(svc)
            .into_iter()
            .map(|app| (app, None)),
    );
    let apps_paths = super::paths::AppsPaths::from_service(svc);
    let local = store::list_all_saved_apps(apps_paths.root())
        .into_iter()
        .map(|app| {
            if is_core_slug(&app.slug) {
                super::fork::find_shadow_fork(svc, &app.slug)
                    .map(|(_, fork)| fork)
                    .unwrap_or(app)
            } else {
                app
            }
        })
        .collect();
    let mut apps = merge_catalog(shipped, local);
    for app in &mut apps {
        match super::scope_visibility::heal_saved_app(svc, app) {
            Ok(healed) => *app = healed,
            Err(error) => log::warn!("[workspace-apps] saved Team scope cleanup failed: {error}"),
        }
        super::source_override::apply(apps_paths.root(), app);
    }
    apps
}

pub fn resolve_core_asset(
    slug: &str,
    entry: &str,
    rel_path: Option<&str>,
) -> Option<(&'static str, &'static [u8], bool)> {
    let bundle = current_bundle()?;
    let app_dir = find_child_dir(bundle.files, slug)?;
    let normalized = rel_path
        .map(|path| path.trim_start_matches('/'))
        .filter(|path| !path.is_empty())
        .unwrap_or(entry);
    let file = find_embedded_file(app_dir, normalized)?;
    let content_type = content_type_for_path(Path::new(normalized));
    let is_html = content_type == "text/html; charset=utf-8";
    Some((content_type, file.contents(), is_html))
}

pub fn skill_markdown(slug: &str) -> Option<&'static str> {
    let bundle = current_bundle()?;
    let app_dir = find_child_dir(bundle.files, slug)?;
    let file = find_embedded_file(app_dir, "SKILL.md")?;
    std::str::from_utf8(file.contents()).ok()
}

pub fn prompt_entries() -> Vec<CoreAppPromptEntry> {
    list_descriptors()
        .into_iter()
        .map(|desc| CoreAppPromptEntry {
            slug: desc.slug,
            title: desc.title,
            description: desc.description,
            audience: desc.audience,
            cli: desc.cli,
        })
        .collect()
}

#[derive(Default)]
struct ExtractStats {
    files: usize,
    bytes: u64,
}

fn extract_embedded_tree(
    dir: &Dir<'static>,
    dst_dir: &Path,
    is_root: bool,
    stats: &mut ExtractStats,
) -> Result<(), WorkspaceAppError> {
    fs::create_dir_all(dst_dir)
        .map_err(|e| WorkspaceAppError::Internal(format!("create fork directory: {e}")))?;
    for sub in dir.dirs() {
        let Some(name) = sub.path().file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.starts_with('.') || store::is_portable_stripped_dir(name) {
            continue;
        }
        extract_embedded_tree(sub, &dst_dir.join(name), false, stats)?;
    }
    for file in dir.files() {
        let Some(name) = file.path().file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if (is_root && name == store::MANIFEST_FILE) || store::is_portable_stripped_file(name) {
            continue;
        }
        stats.files = stats.files.saturating_add(1);
        if stats.files > store::MAX_SAVE_FILES {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Forked app exceeds the {}-file limit",
                store::MAX_SAVE_FILES
            )));
        }
        let len = file.contents().len() as u64;
        stats.bytes = stats.bytes.saturating_add(len);
        if stats.bytes > store::MAX_SAVE_BYTES {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Forked app exceeds the {} MiB size limit",
                store::MAX_SAVE_BYTES / (1024 * 1024)
            )));
        }
        fs::write(dst_dir.join(name), file.contents()).map_err(|e| {
            WorkspaceAppError::Internal(format!("extract core app file {name}: {e}"))
        })?;
    }
    Ok(())
}

pub(super) fn core_launch_source(
    svc: &ServiceContext,
    slug: String,
    entry: String,
    app_id: &str,
    app_origin: &str,
    data_dir: &Path,
    has_backend: bool,
) -> Result<(WorkspaceAppSource, String, Option<PathBuf>), WorkspaceAppError> {
    let entry = validate_entry(&entry)?;
    let serve_url = super::app_server::origin::app_serve_url(app_origin, app_id, &entry);
    let base = has_backend
        .then(|| materialize_core_runtime(svc, &slug, data_dir))
        .transpose()?;
    Ok((WorkspaceAppSource::Core { slug, entry }, serve_url, base))
}

fn extract_core_runtime(dir: &Dir<'static>, destination: &Path) -> Result<(), WorkspaceAppError> {
    fs::create_dir_all(destination).map_err(|error| {
        WorkspaceAppError::Internal(format!("create core runtime directory: {error}"))
    })?;
    for sub in dir.dirs() {
        let name = sub.path().file_name().ok_or_else(|| {
            WorkspaceAppError::Internal("invalid core runtime directory name".into())
        })?;
        extract_core_runtime(sub, &destination.join(name))?;
    }
    for file in dir.files() {
        let name = file
            .path()
            .file_name()
            .ok_or_else(|| WorkspaceAppError::Internal("invalid core runtime file name".into()))?;
        let path = destination.join(name);
        fs::write(&path, file.contents()).map_err(|error| {
            WorkspaceAppError::Internal(format!(
                "extract core runtime file {}: {error}",
                path.display()
            ))
        })?;
    }
    Ok(())
}

pub fn materialize_core_runtime(
    svc: &ServiceContext,
    slug: &str,
    data_dir: &Path,
) -> Result<PathBuf, WorkspaceAppError> {
    let captured_root = super::paths::AppsPaths::from_service(svc)
        .root()
        .to_path_buf();
    let descriptor = find_descriptor_by_slug(slug)
        .ok_or_else(|| WorkspaceAppError::NotFound(format!("Core app '{slug}' not found")))?;
    let hash = &descriptor.content_hash;
    if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(WorkspaceAppError::Internal(format!(
            "Core app '{slug}' has no valid bundle hash"
        )));
    }
    let bundle = current_bundle().ok_or_else(|| {
        WorkspaceAppError::NotFound(format!("Core app '{slug}' bundle is not installed"))
    })?;
    let app = find_child_dir(bundle.files, slug)
        .ok_or_else(|| WorkspaceAppError::NotFound(format!("Core app '{slug}' not found")))?;
    let parent = data_dir.join("runtime").join("core-apps").join(slug);
    let target = parent.join(format!("{hash}-v2"));
    if target.is_dir() {
        return Ok(target);
    }
    fs::create_dir_all(&parent)
        .map_err(|e| WorkspaceAppError::Internal(format!("create core runtime directory: {e}")))?;
    let staging = tempfile::Builder::new()
        .prefix(".install-")
        .tempdir_in(&parent)
        .map_err(|e| {
            WorkspaceAppError::Internal(format!("create core runtime staging directory: {e}"))
        })?;
    extract_core_runtime(app, staging.path())?;
    publish_core_runtime(svc, &captured_root, staging.path(), &target)
}

fn publish_core_runtime(
    svc: &ServiceContext,
    captured_root: &Path,
    staging: &Path,
    target: &Path,
) -> Result<PathBuf, WorkspaceAppError> {
    svc.with_app_root_read(|| {
        let current = super::paths::AppsPaths::from_service(svc);
        if !super::paths::paths_equal(current.root(), captured_root) {
            return Err(WorkspaceAppError::Forbidden(
                "App root changed during runtime staging".into(),
            ));
        }
        match fs::rename(staging, target) {
            Ok(()) => Ok(target.to_path_buf()),
            Err(_) if target.is_dir() => Ok(target.to_path_buf()),
            Err(e) => Err(WorkspaceAppError::Internal(format!(
                "publish core runtime: {e}"
            ))),
        }
    })
    .map_err(WorkspaceAppError::Internal)?
}

pub fn extract_core_app_files(slug: &str, dst_dir: &Path) -> Result<(), WorkspaceAppError> {
    let bundle = current_bundle().ok_or_else(|| {
        WorkspaceAppError::NotFound(format!("Core app '{slug}' bundle is not installed"))
    })?;
    let app_dir = find_child_dir(bundle.files, slug)
        .ok_or_else(|| WorkspaceAppError::NotFound(format!("Core app '{slug}' not found")))?;
    let mut stats = ExtractStats::default();
    extract_embedded_tree(app_dir, dst_dir, true, &mut stats)
}

fn collect_embedded_tree(
    dir: &Dir<'static>,
    prefix: &str,
    is_root: bool,
    stats: &mut ExtractStats,
    out: &mut Vec<(String, Vec<u8>)>,
) -> Result<(), WorkspaceAppError> {
    for sub in dir.dirs() {
        let Some(name) = sub.path().file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.starts_with('.') || store::is_portable_stripped_dir(name) {
            continue;
        }
        let next_prefix = if prefix.is_empty() {
            name.to_string()
        } else {
            format!("{prefix}/{name}")
        };
        collect_embedded_tree(sub, &next_prefix, false, stats, out)?;
    }
    for file in dir.files() {
        let Some(name) = file.path().file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if (is_root && name == store::MANIFEST_FILE) || store::is_portable_stripped_file(name) {
            continue;
        }
        stats.files = stats.files.saturating_add(1);
        if stats.files > store::MAX_SAVE_FILES {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Core app exceeds the {}-file limit",
                store::MAX_SAVE_FILES
            )));
        }
        let len = file.contents().len() as u64;
        stats.bytes = stats.bytes.saturating_add(len);
        if stats.bytes > store::MAX_SAVE_BYTES {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Core app exceeds the {} MiB size limit",
                store::MAX_SAVE_BYTES / (1024 * 1024)
            )));
        }
        let rel = if prefix.is_empty() {
            name.to_string()
        } else {
            format!("{prefix}/{name}")
        };
        out.push((rel, file.contents().to_vec()));
    }
    Ok(())
}

pub fn collect_core_app_files(slug: &str) -> Result<Vec<(String, Vec<u8>)>, WorkspaceAppError> {
    let bundle = current_bundle().ok_or_else(|| {
        WorkspaceAppError::NotFound(format!("Core app '{slug}' bundle is not installed"))
    })?;
    let app_dir = find_child_dir(bundle.files, slug)
        .ok_or_else(|| WorkspaceAppError::NotFound(format!("Core app '{slug}' not found")))?;
    let mut stats = ExtractStats::default();
    let mut out = Vec::new();
    collect_embedded_tree(app_dir, "", true, &mut stats, &mut out)?;
    out.sort_by(|left, right| left.0.cmp(&right.0));
    Ok(out)
}

pub fn reconcile_service_disk_catalog(svc: &ServiceContext) -> usize {
    let apps_paths = super::paths::AppsPaths::from_service(svc);
    reconcile_disk_catalog(apps_paths.root())
}

/// Removes any stale disk copy under `<data_dir>/apps/<slug>` whose manifest declares `"core": true`.
/// Non-core local, forked, and team apps are left untouched.
pub fn reconcile_disk_catalog(data_dir: &Path) -> usize {
    let apps_root = store::global_saved_apps_root(data_dir);
    let Ok(entries) = fs::read_dir(&apps_root) else {
        return 0;
    };
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.starts_with('.') || !path.is_dir() {
            continue;
        }
        let manifest_path = path.join(store::MANIFEST_FILE);
        let Ok(raw) = fs::read(&manifest_path) else {
            continue;
        };
        let Ok(value) = serde_json::from_slice::<serde_json::Value>(&raw) else {
            continue;
        };
        if value.get("core").and_then(serde_json::Value::as_bool) != Some(true) {
            continue;
        }
        match fs::remove_dir_all(&path) {
            Ok(()) => removed += 1,
            Err(error) => log::warn!(
                "[workspace-apps] failed to remove stale core app disk copy {}: {error}",
                path.display()
            ),
        }
    }
    removed
}

pub fn hash_core_app_dir(app_dir: &Path) -> Result<String, String> {
    if !app_dir.is_dir() {
        return Err(format!("expected a directory, got: {}", app_dir.display()));
    }
    let mut entries: Vec<(String, PathBuf)> = Vec::new();
    collect_hash_entries(app_dir, app_dir, &mut entries)?;
    entries.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));

    let mut outer = Sha256::new();
    for (rel_path, abs_path) in entries {
        let raw = fs::read(&abs_path).map_err(|e| format!("read {}: {e}", abs_path.display()))?;
        let content = if is_text(&rel_path) {
            normalise_line_endings(&raw)
        } else {
            raw
        };
        let mut inner = Sha256::new();
        inner.update(rel_path.as_bytes());
        inner.update([0u8]);
        inner.update(&content);
        outer.update(inner.finalize());
    }
    Ok(hex_encode(&outer.finalize()))
}

fn collect_hash_entries(
    root: &Path,
    cur: &Path,
    out: &mut Vec<(String, PathBuf)>,
) -> Result<(), String> {
    for entry in fs::read_dir(cur).map_err(|e| format!("read {}: {e}", cur.display()))? {
        let entry = entry.map_err(|e| format!("read entry: {e}"))?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.starts_with('.') || SKIP_NAMES.iter().any(|skip| *skip == name_str) {
            continue;
        }
        let path = entry.path();
        let ft = entry.file_type().map_err(|e| format!("file type: {e}"))?;
        if ft.is_symlink() {
            return Err(format!(
                "symlink not allowed inside core app bundle: {}",
                path.display()
            ));
        }
        if ft.is_dir() {
            collect_hash_entries(root, &path, out)?;
        } else if ft.is_file() {
            let rel = path
                .strip_prefix(root)
                .map_err(|_| format!("path {} outside root {}", path.display(), root.display()))?
                .to_string_lossy()
                .replace('\\', "/");
            out.push((rel, path));
        }
    }
    Ok(())
}

fn is_text(rel_path: &str) -> bool {
    rel_path
        .rsplit_once('.')
        .map(|(_, ext)| TEXT_EXTENSIONS.iter().any(|t| t.eq_ignore_ascii_case(ext)))
        .unwrap_or(false)
}

fn normalise_line_endings(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        let b = raw[i];
        if b == b'\r' {
            out.push(b'\n');
            if i + 1 < raw.len() && raw[i + 1] == b'\n' {
                i += 2;
            } else {
                i += 1;
            }
        } else {
            out.push(b);
            i += 1;
        }
    }
    out
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

#[cfg(test)]
#[path = "core_apps/tests.rs"]
mod tests;

//! Bundled-app forks: an owner-approved local copy that shadows the bundled slug until unforked.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use super::builtin_apps;
use super::capabilities::{is_scope_visible, CallerScopeVisibility};
use super::core_apps;
use super::plugin_apps;
use super::registry::{
    clean_display_path, emit_apps_changed, new_app_id, now_epoch_ms, WorkspaceAppsRegistry,
};
use super::scope;
use super::store;
use super::surface_apps;
use super::types::{
    AppBackendSpec, AppScope, ForkWorkspaceAppRequest, ForkWorkspaceAppResponse,
    LaunchWorkspaceAppRequest, SavedWorkspaceApp, UnforkWorkspaceAppRequest, WorkspaceAppError,
    WorkspaceAppSource, WORKSPACE_APP_PROTOCOL_VERSION,
};
use super::validation::{validate_entry, validate_slug};
use crate::service::team_exchange::scrub::detect_app_secret;
use crate::service::team_template_payload::domios_apps::is_safe_portable_env_key;
use crate::service::ServiceContext;

mod consent;
pub mod model;

use model::{admit_fork, is_shadow_fork, shadow, BundledUpstream, ForkAdmission, ForkCaller};

/// A bundled app as it ships now, with where its files come from.
pub(super) struct BundledApp {
    pub saved: SavedWorkspaceApp,
    pub upstream: BundledUpstream,
    pub plugin_dir: Option<PathBuf>,
}

pub(super) fn find_bundled(svc: &ServiceContext, slug: &str) -> Option<BundledApp> {
    if let Some((saved, upstream)) = core_apps::find_core_catalog_entry(svc, slug) {
        if let Some((dir, channel, channel_upstream)) =
            plugin_apps::find_core_channel_update(svc, &saved)
        {
            return Some(BundledApp {
                saved: channel,
                upstream: channel_upstream,
                plugin_dir: Some(dir),
            });
        }
        return Some(BundledApp {
            saved,
            upstream,
            plugin_dir: None,
        });
    }
    let (dir, saved, desc) = plugin_apps::find_plugin_app_by_slug(svc, slug)?;
    Some(BundledApp {
        saved,
        upstream: plugin_apps::plugin_upstream(&desc),
        plugin_dir: Some(dir),
    })
}

fn load_shadow(svc: &ServiceContext, bundled: &BundledApp) -> Option<(PathBuf, SavedWorkspaceApp)> {
    let apps_paths = super::paths::AppsPaths::from_service(svc);
    let (dir, mut local) =
        store::load_saved_app_with_dir(apps_paths.root(), &bundled.saved.slug, None).ok()?;
    if bundled.saved.core
        && local.forked_from.is_none()
        && !local.core
        && local.bundled_by_plugin.is_none()
        && local.bundled_by_team.is_none()
    {
        local.forked_from = Some(super::types::AppForkProvenance {
            slug: local.slug.clone(),
            revision: 0,
            version: None,
            upstream_updated: false,
        });
    }
    is_shadow_fork(&local).then(|| (dir, shadow(&bundled.saved, &bundled.upstream, local)))
}

/// The owner-approved fork standing in for a bundled slug, if one exists.
pub(super) fn find_shadow_fork(
    svc: &ServiceContext,
    slug: &str,
) -> Option<(PathBuf, SavedWorkspaceApp)> {
    load_shadow(svc, &find_bundled(svc, slug)?)
}

/// Resolves a bundled slug the way every surface must: the fork when one exists, else the bundled app.
/// Core apps have no directory; plugin apps and forks return the directory holding their files.
pub(super) fn find_bundled_or_fork(
    svc: &ServiceContext,
    slug: &str,
) -> Option<(PathBuf, SavedWorkspaceApp)> {
    let bundled = find_bundled(svc, slug)?;
    if let Some(fork) = load_shadow(svc, &bundled) {
        return Some(fork);
    }
    Some((bundled.plugin_dir.unwrap_or_default(), bundled.saved))
}

struct CreatedDirGuard {
    path: PathBuf,
    armed: bool,
}

impl Drop for CreatedDirGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

fn caller_visibility(svc: &ServiceContext, caller_tab_id: Option<&str>) -> CallerScopeVisibility {
    match caller_tab_id {
        None => CallerScopeVisibility::Owner,
        Some(tab_id) => {
            let team_id = svc
                .mux
                .read()
                .get_tab(tab_id)
                .and_then(|tab| tab.team_id.clone());
            CallerScopeVisibility::Agent {
                tab_id: tab_id.to_string(),
                team_id,
            }
        }
    }
}

fn source_is_visible(saved: &SavedWorkspaceApp, visibility: &CallerScopeVisibility) -> bool {
    std::iter::once(&saved.scope)
        .chain(saved.installed_scopes.iter())
        .any(|s| is_scope_visible(s, visibility))
}

/// Only a bundled app (core or plugin) that is not already forked can be forked.
pub(super) fn forkable(svc: &ServiceContext, slug: &str) -> Result<BundledApp, WorkspaceAppError> {
    validate_slug(slug)?;
    if builtin_apps::is_builtin_slug(slug) {
        return Err(WorkspaceAppError::BadRequest(format!(
            "Built-in app '{slug}' cannot be forked"
        )));
    }
    if let Some(entry) = surface_apps::find_surface_app_by_slug(svc, slug) {
        return Err(surface_apps::unsupported_surface_verb_error(
            &entry.plugin_id,
            &entry.saved.slug,
        ));
    }
    let Some(bundled) = find_bundled(svc, slug) else {
        let apps_paths = super::paths::AppsPaths::from_service(svc);
        return Err(
            match store::load_saved_app_by_slug(apps_paths.root(), slug, None) {
                Ok(_) => WorkspaceAppError::BadRequest(format!(
                    "App '{slug}' is not bundled with Domios or a plugin; only bundled apps can be forked"
                )),
                Err(_) => WorkspaceAppError::NotFound(format!("App '{slug}' not found")),
            },
        );
    };
    if load_shadow(svc, &bundled).is_some() {
        return Err(WorkspaceAppError::BadRequest(format!(
            "App '{slug}' is already forked; the owner can unfork it to return to the bundled app"
        )));
    }
    Ok(bundled)
}

#[derive(Default)]
struct ForkCopyStats {
    files: usize,
    bytes: u64,
}

fn copy_portable_tree(
    source_root: &Path,
    src_dir: &Path,
    dst_dir: &Path,
    stats: &mut ForkCopyStats,
) -> Result<(), WorkspaceAppError> {
    fs::create_dir_all(dst_dir)
        .map_err(|e| WorkspaceAppError::Internal(format!("create fork directory: {e}")))?;
    let entries = fs::read_dir(src_dir)
        .map_err(|e| WorkspaceAppError::Internal(format!("read source app directory: {e}")))?;
    for entry in entries {
        let entry = entry
            .map_err(|e| WorkspaceAppError::Internal(format!("read source app entry: {e}")))?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let src_path = entry.path();
        let meta = fs::symlink_metadata(&src_path)
            .map_err(|e| WorkspaceAppError::Internal(format!("inspect source app entry: {e}")))?;
        if codeterm_util::safe_tree::is_link(&meta) {
            continue;
        }
        if meta.is_dir() {
            if store::is_portable_stripped_dir(&name_str) {
                continue;
            }
            copy_portable_tree(source_root, &src_path, &dst_dir.join(&name), stats)?;
        } else if meta.is_file() {
            if (src_dir == source_root && name_str == store::MANIFEST_FILE)
                || store::is_portable_stripped_file(&name_str)
            {
                continue;
            }
            stats.files = stats.files.saturating_add(1);
            if stats.files > store::MAX_SAVE_FILES {
                return Err(WorkspaceAppError::BadRequest(format!(
                    "Forked app exceeds the {}-file limit",
                    store::MAX_SAVE_FILES
                )));
            }
            stats.bytes = stats.bytes.saturating_add(meta.len());
            if stats.bytes > store::MAX_SAVE_BYTES {
                return Err(WorkspaceAppError::BadRequest(format!(
                    "Forked app exceeds the {} MiB size limit",
                    store::MAX_SAVE_BYTES / (1024 * 1024)
                )));
            }
            fs::copy(&src_path, dst_dir.join(&name)).map_err(|e| {
                WorkspaceAppError::Internal(format!("copy app file {}: {e}", src_path.display()))
            })?;
        }
    }
    Ok(())
}

fn sanitize_fork_backend(
    backend: Option<&AppBackendSpec>,
    canonical_source: &Path,
) -> Option<AppBackendSpec> {
    backend.map(|orig| {
        let mut spec = orig.clone();
        if let Some(raw_cwd) = spec.cwd.as_deref() {
            let cwd_path = Path::new(raw_cwd);
            if cwd_path.is_absolute() {
                if let Ok(canon_cwd) = cwd_path.canonicalize() {
                    if canon_cwd == canonical_source {
                        spec.cwd = Some(".".to_string());
                    } else if let Ok(rel) = canon_cwd.strip_prefix(canonical_source) {
                        spec.cwd = Some(rel.to_string_lossy().replace('\\', "/"));
                    }
                }
            }
        }
        let mut safe_env = BTreeMap::new();
        for (key, value) in &spec.env {
            if is_safe_portable_env_key(key) && detect_app_secret(value).is_none() {
                safe_env.insert(key.clone(), value.clone());
            }
        }
        spec.env = safe_env;
        spec
    })
}

/// Writes the fork under the bundled slug in the global catalog, recording its upstream.
pub(super) fn create_shadow_fork(
    svc: &ServiceContext,
    bundled: BundledApp,
) -> Result<ForkWorkspaceAppResponse, WorkspaceAppError> {
    create_shadow_fork_with_hook(svc, bundled, || {})
}

fn create_shadow_fork_with_hook(
    svc: &ServiceContext,
    bundled: BundledApp,
    before_commit: impl FnOnce(),
) -> Result<ForkWorkspaceAppResponse, WorkspaceAppError> {
    let apps_paths = super::paths::AppsPaths::from_service(svc);
    let slug = bundled.saved.slug.clone();
    let team_ids = scope::app_team_ids(svc, Some(&bundled.saved), &AppScope::General)?;
    let identities = scope::capture_app_team_identities(svc, &team_ids)?;
    let apps_root = store::global_saved_apps_root(apps_paths.root());
    fs::create_dir_all(&apps_root)
        .map_err(|error| WorkspaceAppError::Internal(format!("create apps root: {error}")))?;
    let canonical_root = apps_root
        .canonicalize()
        .map_err(|error| WorkspaceAppError::Internal(format!("canonicalize apps root: {error}")))?;
    let dest = canonical_root.join(&slug);
    let staging = canonical_root.join(format!(".tmp-fork-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&staging)
        .map_err(|error| WorkspaceAppError::Internal(format!("create fork staging: {error}")))?;
    let mut guard = CreatedDirGuard {
        path: staging.clone(),
        armed: true,
    };
    let canonical_staging = staging.canonicalize().map_err(|e| {
        WorkspaceAppError::Internal(format!("canonicalize fork destination directory: {e}"))
    })?;

    let (entry, backend) = match (&bundled.saved.source, &bundled.plugin_dir) {
        (
            WorkspaceAppSource::Core {
                slug: core_slug,
                entry,
            },
            None,
        ) => {
            core_apps::extract_core_app_files(core_slug, &canonical_staging)?;
            (validate_entry(entry)?, None)
        }
        (WorkspaceAppSource::Dir { entry, .. }, Some(plugin_dir)) => {
            let canonical_source = plugin_dir.canonicalize().map_err(|e| {
                WorkspaceAppError::Internal(format!("canonicalize bundled app directory: {e}"))
            })?;
            codeterm_util::safe_tree::refuse_linked_ancestors(&canonical_source)
                .map_err(WorkspaceAppError::Forbidden)?;
            let mut stats = ForkCopyStats::default();
            copy_portable_tree(
                &canonical_source,
                &canonical_source,
                &canonical_staging,
                &mut stats,
            )?;
            let backend = sanitize_fork_backend(bundled.saved.backend.as_ref(), &canonical_source);
            (validate_entry(entry)?, backend)
        }
        _ => {
            return Err(WorkspaceAppError::BadRequest(format!(
                "App '{slug}' cannot be forked because it is not directory-backed"
            )));
        }
    };

    let now = now_epoch_ms();
    let display_dest = clean_display_path(&dest);
    let source = &bundled.saved;
    let manifest = SavedWorkspaceApp {
        id: new_app_id(),
        slug: slug.clone(),
        workspace_id: source.workspace_id.clone(),
        scope: AppScope::General,
        installed_scopes: source.installed_scopes.clone(),
        bundled_by_team: None,
        bundled_by_plugin: None,
        bundled_by_plugin_name: None,
        channel_version: None,
        core: false,
        audience: None,
        title: source.title.clone(),
        description: source.description.clone(),
        icon: source.icon.clone(),
        open_handles: source.open_handles.clone(),
        opens: source.opens.clone(),
        embeds: source.embeds.clone(),
        when: source.when.clone(),
        cli: source.cli.clone(),
        skill: source.skill.clone(),
        forked_from: Some(bundled.upstream.provenance()),
        imported_from: None,
        revision: 1,
        source: WorkspaceAppSource::Dir {
            path: display_dest.clone(),
            entry,
        },
        backend,
        protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
        created_at: now,
        updated_at: now,
    };
    store::write_manifest(&canonical_staging, &manifest)?;
    before_commit();
    scope::with_app_lifecycle_commit(svc, &identities, None, Some(&AppScope::General), || {
        let current_paths = super::paths::AppsPaths::from_service(svc);
        if !super::paths::paths_equal(current_paths.root(), apps_paths.root()) {
            return Err(WorkspaceAppError::Forbidden("Apps root changed".into()));
        }
        let current = find_bundled(svc, &slug)
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{slug}' not found")))?;
        let overrides = super::scope_visibility::inventory_overrides(current_paths.root())
            .map_err(WorkspaceAppError::Internal)?;
        if current.saved != bundled.saved
            || current.upstream != bundled.upstream
            || current.plugin_dir != bundled.plugin_dir
            || current.saved.installed_scopes
                != super::scope_visibility::resolve_scopes_for_slug(&overrides, &slug)
            || scope::app_team_ids(svc, Some(&current.saved), &AppScope::General)? != team_ids
        {
            return Err(WorkspaceAppError::Forbidden("Bundled app changed".into()));
        }
        let backup = match fs::symlink_metadata(&dest) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => {
                return Err(WorkspaceAppError::Internal(format!(
                    "inspect fork destination: {error}"
                )))
            }
            Ok(metadata) if metadata.file_type().is_dir() => {
                let mut entries = fs::read_dir(&dest).map_err(|error| {
                    WorkspaceAppError::Internal(format!("read fork destination: {error}"))
                })?;
                if entries
                    .next()
                    .transpose()
                    .map_err(|error| {
                        WorkspaceAppError::Internal(format!("read fork destination: {error}"))
                    })?
                    .is_some()
                {
                    return Err(WorkspaceAppError::BadRequest(
                        "Fork destination is already in use".into(),
                    ));
                }
                let backup = canonical_root.join(format!(".tmp-fork-old-{}", uuid::Uuid::new_v4()));
                fs::rename(&dest, &backup).map_err(|error| {
                    WorkspaceAppError::Internal(format!("stage fork destination: {error}"))
                })?;
                Some(backup)
            }
            Ok(_) => {
                return Err(WorkspaceAppError::BadRequest(
                    "Fork destination is already in use".into(),
                ))
            }
        };
        if let Err(error) = fs::rename(&staging, &dest) {
            if let Some(backup) = backup {
                if let Err(rollback) = fs::rename(&backup, &dest) {
                    return Err(WorkspaceAppError::Internal(format!(
                        "commit fork: {error}; restore previous directory: {rollback}"
                    )));
                }
            }
            return Err(WorkspaceAppError::Internal(format!("commit fork: {error}")));
        }
        if let Some(backup) = backup {
            let _ = fs::remove_dir(&backup);
        }
        Ok(())
    })?;
    let written = manifest;
    guard.armed = false;
    emit_apps_changed(svc, &written.workspace_id);
    super::mem_index::refresh(svc);
    Ok(ForkWorkspaceAppResponse {
        saved_app: shadow(&bundled.saved, &bundled.upstream, written),
        dir: display_dest,
        instance: None,
    })
}

impl WorkspaceAppsRegistry {
    /// The owner forks directly; an agent's fork is refused and becomes an owner question for that
    /// exact slug and caller, carried out only when the owner taps Fork.
    pub fn fork(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        req: ForkWorkspaceAppRequest,
        api_port: u16,
    ) -> Result<ForkWorkspaceAppResponse, WorkspaceAppError> {
        let caller_tab_id = caller_tab_id.map(str::trim).filter(|s| !s.is_empty());
        let bundled = forkable(svc, &req.slug)?;
        if !source_is_visible(&bundled.saved, &caller_visibility(svc, caller_tab_id)) {
            return Err(WorkspaceAppError::Forbidden(format!(
                "App '{}' is not visible to this caller's scope",
                req.slug
            )));
        }
        let caller = match caller_tab_id {
            None => ForkCaller::Owner,
            Some(tab_id) => ForkCaller::Agent { tab_id },
        };
        if let ForkAdmission::AskOwner { request } = admit_fork(&caller, &req.slug) {
            let notification_id = consent::ask_owner(svc, request, &bundled.saved)?;
            return Err(WorkspaceAppError::ConsentRequired {
                reasons: vec!["owner_approval".into()],
                message: format!(
                    "Only the owner can approve forking '{}'. The owner was asked (notification {notification_id}); the fork is created when they tap Fork, and `domios app list` then shows it.",
                    req.slug
                ),
            });
        }
        let mut response = create_shadow_fork(svc, bundled)?;
        if req.launch {
            response.instance = Some(self.launch(
                svc,
                None,
                LaunchWorkspaceAppRequest {
                    workspace_id: None,
                    scope: Some(AppScope::General),
                    slug: req.slug,
                    url: None,
                },
                api_port,
            )?);
        }
        Ok(response)
    }

    /// Deletes the owner's fork; every surface falls back to the bundled app and its shared data stays.
    pub fn unfork(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        req: UnforkWorkspaceAppRequest,
    ) -> Result<SavedWorkspaceApp, WorkspaceAppError> {
        if caller_tab_id.is_some() {
            return Err(WorkspaceAppError::OwnerOnly(
                "Only the owner may unfork a bundled app".into(),
            ));
        }
        validate_slug(&req.slug)?;
        let (_, saved) = find_shadow_fork(svc, &req.slug).ok_or_else(|| {
            WorkspaceAppError::NotFound(format!("App '{}' has no fork to remove", req.slug))
        })?;
        let upstream_slug = saved
            .forked_from
            .as_ref()
            .map(|fork| fork.slug.clone())
            .ok_or_else(|| {
                WorkspaceAppError::NotFound(format!("App '{}' has no fork to remove", req.slug))
            })?;
        let bundled = find_bundled(svc, &upstream_slug).ok_or_else(|| {
            WorkspaceAppError::NotFound(format!("Bundled app '{}' not found", upstream_slug))
        })?;
        self.delete_saved_with_data_policy(svc, None, None, &req.slug, true)?;
        Ok(bundled.saved)
    }
}

#[cfg(test)]
mod tests;

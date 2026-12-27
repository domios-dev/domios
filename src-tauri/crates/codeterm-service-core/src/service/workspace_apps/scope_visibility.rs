use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use super::core_apps;
use super::deep_link::{install_hint_for_scope, is_saved_app_visible_in_scope};
use super::paths::AppsPaths;
use super::registry::emit_apps_changed;
use super::scope;
use super::store;
use super::surface_apps;
use super::types::{AppScope, SavedWorkspaceApp, WorkspaceAppError, WorkspaceAppSource};
use crate::service::ServiceContext;

pub const SCOPE_VISIBILITY_FILE: &str = "scope-visibility.json";
const SCOPE_VISIBILITY_VERSION: u32 = 1;

static VISIBILITY_IO_LOCK: Mutex<()> = Mutex::new(());

fn default_version() -> u32 {
    SCOPE_VISIBILITY_VERSION
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct ScopeVisibilityDoc {
    #[serde(default = "default_version")]
    version: u32,
    #[serde(default)]
    scopes: BTreeMap<String, Vec<AppScope>>,
}

impl Default for ScopeVisibilityDoc {
    fn default() -> Self {
        Self {
            version: SCOPE_VISIBILITY_VERSION,
            scopes: BTreeMap::new(),
        }
    }
}

/// Returns true for catalog-synthesized apps (Core, native Surface, and Plugin-bundled)
/// whose per-scope sidebar/agent visibility is stored in `scope-visibility.json` rather than
/// an on-disk app manifest.
pub fn is_scope_visibility_managed(saved: &SavedWorkspaceApp) -> bool {
    saved.core
        || matches!(
            saved.source,
            WorkspaceAppSource::Core { .. } | WorkspaceAppSource::Surface { .. }
        )
        || saved.bundled_by_plugin.is_some()
}

pub fn default_catalog_scopes() -> Vec<AppScope> {
    vec![AppScope::General]
}

pub fn resolve_scopes_for_slug(
    overrides: &BTreeMap<String, Vec<AppScope>>,
    slug: &str,
) -> Vec<AppScope> {
    overrides
        .get(slug)
        .cloned()
        .unwrap_or_else(default_catalog_scopes)
}

fn is_default_catalog_scopes(scopes: &[AppScope]) -> bool {
    scopes.len() == 1 && matches!(scopes.first(), Some(AppScope::General))
}

pub fn apply_add_scope(
    overrides: &mut BTreeMap<String, Vec<AppScope>>,
    slug: &str,
    scope: AppScope,
) -> Vec<AppScope> {
    let mut scopes = resolve_scopes_for_slug(overrides, slug);
    if !scopes.contains(&scope) {
        scopes.push(scope);
    }
    if is_default_catalog_scopes(&scopes) {
        overrides.remove(slug);
    } else {
        overrides.insert(slug.to_string(), scopes.clone());
    }
    scopes
}

pub fn apply_remove_scope(
    overrides: &mut BTreeMap<String, Vec<AppScope>>,
    slug: &str,
    scope: &AppScope,
) -> Vec<AppScope> {
    let mut scopes = resolve_scopes_for_slug(overrides, slug);
    scopes.retain(|existing| existing != scope);
    if is_default_catalog_scopes(&scopes) {
        overrides.remove(slug);
    } else {
        overrides.insert(slug.to_string(), scopes.clone());
    }
    scopes
}

pub fn check_catalog_launch_visibility(
    saved: &SavedWorkspaceApp,
    target_scope: &AppScope,
    caller_team_id: Option<&str>,
) -> Result<(), WorkspaceAppError> {
    if !is_scope_visibility_managed(saved) {
        return Ok(());
    }
    if is_saved_app_visible_in_scope(saved, target_scope, caller_team_id) {
        return Ok(());
    }
    let hint_scope = match target_scope {
        AppScope::Tab { .. } => match caller_team_id {
            Some(team_id) if !team_id.trim().is_empty() => AppScope::Team {
                team_id: team_id.to_string(),
            },
            _ => AppScope::General,
        },
        other => other.clone(),
    };
    let install_hint = install_hint_for_scope(&saved.slug, &hint_scope);
    let where_to_add = if saved.core || matches!(saved.source, WorkspaceAppSource::Core { .. }) {
        "Store → Apps (Core)"
    } else {
        "Store → Apps"
    };
    Err(WorkspaceAppError::AppNotAvailable {
        slug: saved.slug.clone(),
        install_hint: install_hint.clone(),
        message: format!(
            "App '{}' is not enabled in this scope. Add it back from {where_to_add} or run `{install_hint}`.",
            saved.slug
        ),
    })
}

pub fn visibility_file_path(data_dir: &Path) -> PathBuf {
    store::global_saved_apps_root(data_dir).join(SCOPE_VISIBILITY_FILE)
}

fn read_doc_unlocked(data_dir: &Path) -> ScopeVisibilityDoc {
    let path = visibility_file_path(data_dir);
    let raw = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return ScopeVisibilityDoc::default();
        }
        Err(err) => {
            log::warn!(
                "[workspace-apps] failed to read scope visibility {}: {err}",
                path.display()
            );
            return ScopeVisibilityDoc::default();
        }
    };
    match serde_json::from_str::<ScopeVisibilityDoc>(&raw) {
        Ok(doc) => doc,
        Err(err) => {
            log::warn!(
                "[workspace-apps] failed to parse scope visibility {}: {err}",
                path.display()
            );
            ScopeVisibilityDoc::default()
        }
    }
}

fn read_doc_for_update(data_dir: &Path) -> Result<ScopeVisibilityDoc, WorkspaceAppError> {
    let path = visibility_file_path(data_dir);
    let metadata = match fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(ScopeVisibilityDoc::default());
        }
        Err(error) => {
            return Err(WorkspaceAppError::Internal(format!(
                "read scope visibility: {error}"
            )))
        }
    };
    if !metadata.file_type().is_file() {
        return Err(WorkspaceAppError::Internal(
            "Scope visibility is not a regular file".into(),
        ));
    }
    let raw = fs::read_to_string(&path)
        .map_err(|error| WorkspaceAppError::Internal(format!("read scope visibility: {error}")))?;
    let doc: ScopeVisibilityDoc = serde_json::from_str(&raw)
        .map_err(|error| WorkspaceAppError::Internal(format!("parse scope visibility: {error}")))?;
    if doc.version != SCOPE_VISIBILITY_VERSION {
        return Err(WorkspaceAppError::Internal(format!(
            "unsupported scope visibility version {}",
            doc.version
        )));
    }
    for scopes in doc.scopes.values() {
        for scope in scopes {
            scope::validate_inventory_scope(scope).map_err(WorkspaceAppError::Internal)?;
        }
    }
    Ok(doc)
}

pub(super) fn validate_overrides_for_update(data_dir: &Path) -> Result<(), WorkspaceAppError> {
    let _guard = VISIBILITY_IO_LOCK.lock();
    read_doc_for_update(data_dir).map(|_| ())
}

fn write_doc_unlocked(data_dir: &Path, doc: &ScopeVisibilityDoc) -> Result<(), WorkspaceAppError> {
    let root = store::global_saved_apps_root(data_dir);
    fs::create_dir_all(&root)
        .map_err(|e| WorkspaceAppError::Internal(format!("create apps root dir: {e}")))?;
    let bytes = serde_json::to_vec_pretty(doc)
        .map_err(|e| WorkspaceAppError::Internal(format!("serialize scope visibility: {e}")))?;
    let mut tmp = tempfile::NamedTempFile::new_in(&root).map_err(|e| {
        WorkspaceAppError::Internal(format!("create scope visibility temp file: {e}"))
    })?;
    tmp.write_all(&bytes).map_err(|e| {
        WorkspaceAppError::Internal(format!("write scope visibility temp file: {e}"))
    })?;
    tmp.as_file().sync_all().map_err(|e| {
        WorkspaceAppError::Internal(format!("sync scope visibility temp file: {e}"))
    })?;
    tmp.persist(root.join(SCOPE_VISIBILITY_FILE))
        .map_err(|e| WorkspaceAppError::Internal(format!("persist scope visibility: {e}")))?;
    Ok(())
}

pub fn load_overrides(data_dir: &Path) -> BTreeMap<String, Vec<AppScope>> {
    let _guard = VISIBILITY_IO_LOCK.lock();
    read_doc_unlocked(data_dir).scopes
}

/// Requires the caller to hold app-root and Team admission throughout the lifecycle decision.
pub fn inventory_overrides(data_dir: &Path) -> Result<BTreeMap<String, Vec<AppScope>>, String> {
    let _guard = VISIBILITY_IO_LOCK.lock();
    let root = store::global_saved_apps_root(data_dir);
    let metadata = fs::symlink_metadata(&root)
        .map_err(|error| format!("inspect {}: {error}", root.display()))?;
    if !metadata.file_type().is_dir() {
        return Err(format!("not a directory: {}", root.display()));
    }
    let path = visibility_file_path(data_dir);
    let metadata = match fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(error) => return Err(format!("inspect {}: {error}", path.display())),
    };
    if !metadata.file_type().is_file() {
        return Err(format!("not a regular file: {}", path.display()));
    }
    let raw =
        fs::read_to_string(&path).map_err(|error| format!("read {}: {error}", path.display()))?;
    let doc: ScopeVisibilityDoc =
        serde_json::from_str(&raw).map_err(|error| format!("parse {}: {error}", path.display()))?;
    if doc.version != SCOPE_VISIBILITY_VERSION {
        return Err(format!(
            "unsupported scope visibility version {}",
            doc.version
        ));
    }
    for scopes in doc.scopes.values() {
        for scope in scopes {
            super::scope::validate_inventory_scope(scope)?;
        }
    }
    Ok(doc.scopes)
}

pub fn load_service_overrides(svc: &ServiceContext) -> BTreeMap<String, Vec<AppScope>> {
    let teams: std::collections::HashSet<_> = svc.mux.read().list_teams().into_iter().map(|team| team.id).collect();
    let paths = AppsPaths::from_service(svc);
    let _guard = VISIBILITY_IO_LOCK.lock();
    let mut doc = read_doc_unlocked(paths.root());
    if prune_team_scopes(&mut doc.scopes, |id| !teams.contains(id)) {
        if let Err(error) = write_doc_unlocked(paths.root(), &doc) {
            log::warn!("[workspace-apps] stale Team visibility cleanup failed: {error}");
        }
    }
    doc.scopes
}

fn prune_team_scopes(overrides: &mut BTreeMap<String, Vec<AppScope>>, remove: impl Fn(&str) -> bool) -> bool {
    let mut changed = false;
    overrides.retain(|_, scopes| {
        let before = scopes.len();
        scopes.retain(|scope| !matches!(scope, AppScope::Team { team_id } if remove(team_id)));
        if scopes.len() == before {
            return true;
        }
        changed = true;
        !scopes.is_empty() && !is_default_catalog_scopes(scopes)
    });
    changed
}

pub(super) fn remove_team_scopes(data_dir: &Path, team_id: &str) -> Result<(), WorkspaceAppError> {
    let _guard = VISIBILITY_IO_LOCK.lock();
    let mut doc = read_doc_for_update(data_dir)?;
    if prune_team_scopes(&mut doc.scopes, |id| id == team_id) {
        write_doc_unlocked(data_dir, &doc)?;
    }
    Ok(())
}

pub(super) fn heal_saved_app(svc: &ServiceContext, saved: &SavedWorkspaceApp) -> Result<SavedWorkspaceApp, WorkspaceAppError> {
    if is_scope_visibility_managed(saved) || saved.bundled_by_team.is_some() {
        return Ok(saved.clone());
    }
    let missing: std::collections::HashSet<_> = {
        let mux = svc.mux.read();
        std::iter::once(&saved.scope).chain(&saved.installed_scopes).filter_map(|scope| {
            match scope {
                AppScope::Team { team_id } if mux.get_team(team_id).is_none() => Some(team_id.clone()),
                _ => None,
            }
        }).collect()
    };
    if missing.is_empty() {
        return Ok(saved.clone());
    }
    super::registry_ops::commit_saved_scope_change(svc, None, &saved.slug, &AppScope::General, |current| {
        current.installed_scopes.retain(|scope| !matches!(scope, AppScope::Team { team_id } if missing.contains(team_id)));
        if matches!(&current.scope, AppScope::Team { team_id } if missing.contains(team_id)) {
            current.scope = current.installed_scopes.first().cloned().unwrap_or(AppScope::General);
        }
        if current.installed_scopes.is_empty() {
            current.installed_scopes.push(current.scope.clone());
        }
        Ok(())
    })
}

pub fn add_scope_for_slug(
    data_dir: &Path,
    slug: &str,
    scope: AppScope,
) -> Result<Vec<AppScope>, WorkspaceAppError> {
    let _guard = VISIBILITY_IO_LOCK.lock();
    let mut doc = read_doc_for_update(data_dir)?;
    let updated = apply_add_scope(&mut doc.scopes, slug, scope);
    write_doc_unlocked(data_dir, &doc)?;
    Ok(updated)
}

pub fn remove_scope_for_slug(
    data_dir: &Path,
    slug: &str,
    scope: &AppScope,
) -> Result<Vec<AppScope>, WorkspaceAppError> {
    let _guard = VISIBILITY_IO_LOCK.lock();
    let mut doc = read_doc_for_update(data_dir)?;
    let updated = apply_remove_scope(&mut doc.scopes, slug, scope);
    write_doc_unlocked(data_dir, &doc)?;
    Ok(updated)
}

fn find_catalog_saved_app(svc: &ServiceContext, slug: &str) -> Option<SavedWorkspaceApp> {
    if let Some((_, saved)) = super::fork::find_bundled_or_fork(svc, slug) {
        return Some(saved);
    }
    surface_apps::find_surface_app_by_slug(svc, slug).map(|entry| entry.saved)
}

pub(super) fn try_install_catalog_app(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    slug: &str,
    resolved_scope: AppScope,
) -> Result<Option<SavedWorkspaceApp>, WorkspaceAppError> {
    let Some(mut saved) = find_catalog_saved_app(svc, slug) else {
        return Ok(None);
    };
    let paths = AppsPaths::from_service(svc);
    let team_ids = scope::app_team_ids(svc, None, &resolved_scope)?;
    let identities = scope::capture_app_team_identities(svc, &team_ids)?;
    saved.installed_scopes = scope::with_app_lifecycle_commit(
        svc,
        &identities,
        caller_tab_id,
        Some(&resolved_scope),
        || {
            let current = AppsPaths::from_service(svc);
            if !super::paths::paths_equal(paths.root(), current.root())
                || scope::app_team_ids(svc, None, &resolved_scope)? != team_ids
            {
                return Err(WorkspaceAppError::Forbidden("App target changed".into()));
            }
            add_scope_for_slug(current.root(), slug, resolved_scope.clone())
        },
    )?;
    emit_apps_changed(svc, &saved.workspace_id);
    Ok(Some(saved))
}

pub(super) fn try_remove_catalog_app_from_scope(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    slug: &str,
    resolved_scope: &AppScope,
) -> Result<Option<SavedWorkspaceApp>, WorkspaceAppError> {
    let Some(mut saved) = find_catalog_saved_app(svc, slug) else {
        return Ok(None);
    };
    if caller_tab_id.is_some() {
        core_apps::forbid_protected_mutation(svc, slug, "uninstall")?;
    }
    let paths = AppsPaths::from_service(svc);
    let team_ids = scope::app_team_ids(svc, None, resolved_scope)?;
    let identities = scope::capture_app_team_identities(svc, &team_ids)?;
    saved.installed_scopes = scope::with_app_lifecycle_commit(
        svc,
        &identities,
        caller_tab_id,
        Some(resolved_scope),
        || {
            let current = AppsPaths::from_service(svc);
            if !super::paths::paths_equal(paths.root(), current.root())
                || scope::app_team_ids(svc, None, resolved_scope)? != team_ids
            {
                return Err(WorkspaceAppError::Forbidden("App target changed".into()));
            }
            remove_scope_for_slug(current.root(), slug, resolved_scope)
        },
    )?;
    emit_apps_changed(svc, &saved.workspace_id);
    Ok(Some(saved))
}

pub(super) fn filter_saved_for_caller(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    saved: &mut Vec<SavedWorkspaceApp>,
) {
    let Some(raw_tab) = caller_tab_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return;
    };
    let visibility = {
        let mux = svc.mux.read();
        let resolved = mux
            .resolve_tab_id(raw_tab)
            .unwrap_or_else(|| raw_tab.to_string());
        let team_id = mux.get_tab(&resolved).and_then(|tab| tab.team_id.clone());
        super::capabilities::CallerScopeVisibility::Agent {
            tab_id: resolved,
            team_id,
        }
    };
    saved.retain(|app| {
        !is_scope_visibility_managed(app)
            || !super::capabilities::effective_visible_scopes(app, &visibility).is_empty()
    });
}

pub(super) fn check_launch_visibility_for_caller(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    saved: &SavedWorkspaceApp,
    target_scope: &AppScope,
) -> Result<(), WorkspaceAppError> {
    let Some(raw_caller) = caller_tab_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    if !is_scope_visibility_managed(saved) {
        return Ok(());
    }
    let caller_team = {
        let mux = svc.mux.read();
        let resolved = mux
            .resolve_tab_id(raw_caller)
            .unwrap_or_else(|| raw_caller.to_string());
        mux.get_tab(&resolved).and_then(|tab| tab.team_id.clone())
    };
    check_catalog_launch_visibility(saved, target_scope, caller_team.as_deref())
}

#[cfg(test)]
#[path = "scope_visibility/tests.rs"]
mod tests;

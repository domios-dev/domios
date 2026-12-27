use std::path::Path;

use super::super::builtin_apps;
use super::super::paths::AppsPaths;
use super::super::registry::{now_epoch_ms, ActiveEntry, WorkspaceAppsRegistry};
use super::super::scope;
use super::super::store;
use super::super::types::{ActiveAppInstance, SavedWorkspaceApp, WorkspaceAppError};
use crate::service::ServiceContext;

pub(super) fn commit_saved_scope_change(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    slug: &str,
    resolved_scope: &super::super::types::AppScope,
    update: impl FnOnce(&mut SavedWorkspaceApp) -> Result<(), WorkspaceAppError>,
) -> Result<SavedWorkspaceApp, WorkspaceAppError> {
    let paths = AppsPaths::from_service(svc);
    let (dir, original) = store::load_saved_app_with_dir(paths.root(), slug, None)?;
    let team_ids = scope::app_team_ids(svc, Some(&original), resolved_scope)?;
    let identities = scope::capture_app_team_identities(svc, &team_ids)?;
    scope::with_app_lifecycle_commit(
        svc,
        &identities,
        caller_tab_id,
        Some(resolved_scope),
        || {
            let current_paths = AppsPaths::from_service(svc);
            if !super::super::paths::paths_equal(current_paths.root(), paths.root()) {
                return Err(WorkspaceAppError::Forbidden("Apps root changed".into()));
            }
            let (current_dir, mut saved) =
                store::load_saved_app_with_dir(current_paths.root(), slug, None)?;
            if !super::super::paths::paths_equal(&current_dir, &dir) || saved != original {
                return Err(WorkspaceAppError::Forbidden("Saved app changed".into()));
            }
            if scope::app_team_ids(svc, Some(&saved), resolved_scope)? != team_ids {
                return Err(WorkspaceAppError::Forbidden(
                    "App Team admission changed".into(),
                ));
            }
            update(&mut saved)?;
            saved.updated_at = now_epoch_ms();
            store::write_manifest(&current_dir, &saved)?;
            Ok(saved)
        },
    )
}

pub(in super::super) fn validate_upgrade_authority(
    svc: &ServiceContext,
    root: &Path,
    expected: &SavedWorkspaceApp,
) -> Result<(), WorkspaceAppError> {
    if super::super::scope_visibility::is_scope_visibility_managed(expected)
        || expected.forked_from.is_some()
    {
        super::super::scope_visibility::validate_overrides_for_update(root)?;
    }
    let current = if let Some((saved, _)) =
        builtin_apps::find_builtin_app_by_slug(svc, &expected.slug)
    {
        saved
    } else if let Some((_, saved)) = super::super::fork::find_bundled_or_fork(svc, &expected.slug) {
        saved
    } else {
        store::load_saved_app_by_slug(root, &expected.slug, Some(&expected.workspace_id))?
    };
    let current = super::super::scope_visibility::project_saved_scopes(svc, &current);
    if current.id != expected.id
        || current.revision != expected.revision
        || current.scope != expected.scope
        || current.installed_scopes != expected.installed_scopes
        || current.bundled_by_team != expected.bundled_by_team
    {
        return Err(WorkspaceAppError::Forbidden(
            "Saved app authority changed".into(),
        ));
    }
    Ok(())
}

impl WorkspaceAppsRegistry {
    pub(super) fn commit_upgrade_state(
        &self,
        svc: &ServiceContext,
        id: &str,
        expected: &ActiveAppInstance,
        team_ids: &[String],
        identities: &[scope::AppTeamIdentity],
        update: impl FnOnce(&mut ActiveEntry),
    ) -> Result<ActiveAppInstance, WorkspaceAppError> {
        scope::with_app_lifecycle_commit(svc, identities, None, None, || {
            let mux = svc.mux.read();
            let current_ids = scope::active_app_team_ids_locked(
                &mux,
                expected,
                &expected.scope,
                expected.controller_tab_id.as_deref(),
            )?;
            if current_ids.iter().any(|id| !team_ids.contains(id)) {
                return Err(WorkspaceAppError::Forbidden(
                    "App Team admission changed".into(),
                ));
            }
            let mut guard = self.inner.lock();
            let entry = guard
                .active
                .get_mut(id)
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{id}' not found")))?;
            if &entry.instance != expected {
                return Err(WorkspaceAppError::Forbidden("App changed".into()));
            }
            update(entry);
            let updated = entry.instance.clone();
            drop(guard);
            drop(mux);
            self.persist_app(svc, id);
            Ok(updated)
        })
    }
}

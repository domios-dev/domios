use super::super::core_apps;
use super::super::paths::AppsPaths;
use super::super::scope;
use super::super::store;
use super::super::types::WorkspaceAppError;
use super::super::validation::{validate_path_segment, validate_slug};
use super::{emit_apps_changed, WorkspaceAppsRegistry};
use crate::service::ServiceContext;

impl WorkspaceAppsRegistry {
    pub fn delete_saved(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        workspace_id: Option<&str>,
        slug: &str,
    ) -> Result<(), WorkspaceAppError> {
        self.delete_saved_with_data_policy(svc, caller_tab_id, workspace_id, slug, false)
    }

    pub(in super::super) fn delete_saved_with_data_policy(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        workspace_id: Option<&str>,
        slug: &str,
        preserve_data: bool,
    ) -> Result<(), WorkspaceAppError> {
        let authorize = || {
            if caller_tab_id.is_some_and(|tab| !scope::is_general_tab(&svc.mux.read(), tab)) {
                return Err(WorkspaceAppError::OwnerOnly(
                    "Only the owner or General may delete saved workspace apps".into(),
                ));
            }
            Ok(())
        };
        authorize()?;
        if let Some(ws) = workspace_id.filter(|s| !s.is_empty()) {
            validate_path_segment(ws, "workspace_id")?;
        }
        validate_slug(slug)?;

        let _launch = self.reserve_launch(slug);
        svc.with_app_root_write(|_| {
            authorize()?;
            self.delete_saved_under_root(svc, workspace_id, slug, preserve_data)
        })
        .map_err(WorkspaceAppError::Internal)?
    }

    fn delete_saved_under_root(
        &self,
        svc: &ServiceContext,
        workspace_id: Option<&str>,
        slug: &str,
        preserve_data: bool,
    ) -> Result<(), WorkspaceAppError> {
        core_apps::forbid_protected_mutation(svc, slug, "delete")?;
        let apps_paths = AppsPaths::from_service(svc);
        let candidates = store::saved_app_delete_candidates(apps_paths.root(), slug, workspace_id)?;
        let saved: Vec<_> = candidates
            .iter()
            .filter_map(|(_, dir)| store::read_saved_candidate(dir, slug).ok().flatten())
            .collect();
        if let Some(team_ref) = saved.iter().find_map(|app| app.bundled_by_team.as_deref()) {
            return Err(WorkspaceAppError::AppBundledWithTeam {
                bundled_by_team: team_ref.to_string(),
                message: "Cannot delete an app bundled with an installed team".into(),
            });
        }
        let preserve_data = preserve_data
            || super::super::fork::find_bundled(svc, slug).is_some()
            || saved.iter().any(|app| app.forked_from.is_some());
        let mut canonical_dirs = Vec::new();
        for (root, dir) in candidates {
            if let Some(dir) = store::contained_app_dir(&root, &dir)? {
                canonical_dirs.push(dir);
            }
        }
        let closed = self.take_active_instances(|entry| {
            entry.instance.slug.as_deref() == Some(slug)
                || canonical_dirs.iter().any(|dir| {
                    super::lifecycle::entry_matches_saved_dir(
                        &entry.instance.app_id,
                        entry,
                        slug,
                        Some(dir),
                        None,
                    )
                })
        });
        let closed_ids: Vec<String> = closed
            .into_iter()
            .map(|entry| self.finish_active_close(svc, entry))
            .collect();
        let closed_any = !closed_ids.is_empty();

        // Data goes before the manifest, so a failed removal leaves the app listed and retryable.
        if !preserve_data && (!canonical_dirs.is_empty() || closed_any) {
            let mut owned_ids: Vec<&str> = closed_ids.iter().map(String::as_str).collect();
            owned_ids.extend(saved.iter().map(|app| app.id.as_str()));
            store::delete_app_runtime_dirs(apps_paths.root(), slug, &owned_ids)?;
        }

        let deleted_disk = store::delete_saved_app_by_slug(apps_paths.root(), slug, workspace_id)?;
        if !closed_any && !deleted_disk {
            return Err(WorkspaceAppError::NotFound(format!(
                "Saved workspace app '{slug}' not found"
            )));
        }

        let notify_ws = saved
            .first()
            .map(|s| s.workspace_id.as_str())
            .or(workspace_id)
            .unwrap_or("");
        emit_apps_changed(svc, notify_ws);
        crate::service::workspace_apps::mem_index::refresh(svc);
        Ok(())
    }
}

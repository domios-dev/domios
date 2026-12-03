use super::super::core_apps;
use super::super::paths::AppsPaths;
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
        if caller_tab_id.is_some() {
            return Err(WorkspaceAppError::OwnerOnly(
                "Only the owner UI may delete saved workspace apps".into(),
            ));
        }
        if let Some(ws) = workspace_id.filter(|s| !s.is_empty()) {
            validate_path_segment(ws, "workspace_id")?;
        }
        validate_slug(slug)?;

        core_apps::forbid_protected_mutation(svc, slug, "delete")?;

        let apps_paths = AppsPaths::from_service(svc);
        let saved_opt = store::load_saved_app_by_slug(apps_paths.root(), slug, workspace_id).ok();
        if let Some(saved) = &saved_opt {
            if let Some(team_ref) = saved.bundled_by_team.as_deref() {
                return Err(WorkspaceAppError::AppBundledWithTeam {
                    bundled_by_team: team_ref.to_string(),
                    message: "Cannot delete an app bundled with an installed team".into(),
                });
            }
        }

        let (closed_ids, removed_backends) = {
            let mut guard = self.inner.lock();
            let matching: Vec<String> = guard
                .active
                .iter()
                .filter_map(|(id, entry)| {
                    let slug_matches = entry.instance.slug.as_deref() == Some(slug);
                    let ws_matches = workspace_id
                        .filter(|s| !s.is_empty())
                        .is_none_or(|ws| entry.instance.workspace_id == ws);
                    (slug_matches && ws_matches).then(|| id.clone())
                })
                .collect();
            let mut backends = Vec::new();
            for id in &matching {
                if let Some(entry) = guard.active.remove(id) {
                    if let Some(backend) = entry.backend {
                        backends.push(backend);
                    }
                }
                guard.order.retain(|item| item != id);
            }
            (matching, backends)
        };
        let closed_any = !closed_ids.is_empty();
        for id in &closed_ids {
            self.inspect.clear_app(id);
            self.unregister_app_watch(id);
        }

        for backend in removed_backends {
            backend.stop();
        }
        for id in &closed_ids {
            self.persist_delete(svc, id);
        }

        let deleted_disk = store::delete_saved_app_by_slug(apps_paths.root(), slug, workspace_id)?;
        if !closed_any && !deleted_disk {
            return Err(WorkspaceAppError::NotFound(format!(
                "Saved workspace app '{slug}' not found"
            )));
        }

        let notify_ws = saved_opt
            .as_ref()
            .map(|s| s.workspace_id.as_str())
            .or(workspace_id)
            .unwrap_or("");
        emit_apps_changed(svc, notify_ws);
        crate::service::workspace_apps::mem_index::refresh(svc);
        Ok(())
    }
}

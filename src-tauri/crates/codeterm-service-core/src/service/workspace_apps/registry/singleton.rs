use super::{emit_app_updated, emit_apps_changed, refresh_controller_title, WorkspaceAppsRegistry};
use crate::service::workspace_apps::types::{ActiveAppInstance, AppScope, WorkspaceAppError};
use crate::service::workspace_apps::{builtin_apps, scope};
use crate::service::ServiceContext;

impl WorkspaceAppsRegistry {
    pub(super) fn reuse_or_move_singleton_builtin(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        requested_workspace_id: Option<&str>,
        builtin_id: &str,
        slug: &str,
        target: &scope::ResolvedTarget,
    ) -> Result<Option<ActiveAppInstance>, WorkspaceAppError> {
        let snapshots: Vec<(String, ActiveAppInstance)> = {
            let guard = self.inner.lock();
            guard
                .order
                .iter()
                .filter_map(|id| {
                    let entry = guard.active.get(id)?;
                    (entry.instance.slug.as_deref() == Some(slug)
                        || builtin_apps::singleton_builtin_id(&entry.instance.source)
                            == Some(builtin_id))
                    .then(|| (id.clone(), entry.instance.clone()))
                })
                .collect()
        };
        if snapshots.is_empty() {
            return Ok(None);
        }
        let mut team_ids = scope::target_team_ids(
            svc,
            &target.scope,
            target.controller_tab_id.as_deref(),
            None,
        )?;
        for (_, instance) in &snapshots {
            team_ids.extend(scope::active_app_team_ids(
                svc,
                instance,
                &target.scope,
                target.controller_tab_id.as_deref(),
            )?);
        }
        team_ids.sort();
        team_ids.dedup();
        let identities = scope::capture_app_team_identities(svc, &team_ids)?;
        let (mut primary, changed, old_workspaces, duplicate_ids, backends) =
            scope::with_app_lifecycle_commit(
                svc,
                &identities,
                caller_tab_id,
                Some(&target.scope),
                || {
                    let mux = svc.mux.read();
                    scope::revalidate_open_target(
                        &mux,
                        caller_tab_id,
                        requested_workspace_id,
                        &target.scope,
                        &target.workspace_id,
                        target.controller_tab_id.as_deref(),
                    )?;
                    for (_, instance) in &snapshots {
                        let ids = scope::active_app_team_ids_locked(
                            &mux,
                            instance,
                            &target.scope,
                            target.controller_tab_id.as_deref(),
                        )?;
                        if ids.iter().any(|id| !team_ids.contains(id)) {
                            return Err(WorkspaceAppError::Forbidden(
                                "App Team admission changed".into(),
                            ));
                        }
                    }
                    let mut guard = self.inner.lock();
                    let matching_ids: Vec<String> = guard
                        .order
                        .iter()
                        .filter(|id| {
                            guard.active.get(*id).is_some_and(|entry| {
                                entry.instance.slug.as_deref() == Some(slug)
                                    || builtin_apps::singleton_builtin_id(&entry.instance.source)
                                        == Some(builtin_id)
                            })
                        })
                        .cloned()
                        .collect();
                    if matching_ids
                        != snapshots
                            .iter()
                            .map(|(id, _)| id.clone())
                            .collect::<Vec<_>>()
                        || snapshots.iter().any(|(id, snapshot)| {
                            guard
                                .active
                                .get(id)
                                .is_none_or(|entry| &entry.instance != snapshot)
                        })
                    {
                        return Err(WorkspaceAppError::Forbidden("App changed".into()));
                    }
                    let active_capture_owner = svc.live_capture_sessions().active_owner();
                    let primary_id = active_capture_owner
                        .as_deref()
                        .and_then(|owner| {
                            matching_ids.iter().find(|id| {
                                guard.active.get(*id).is_some_and(|entry| {
                        matches!(&entry.instance.scope, AppScope::Tab { tab_id } if tab_id == owner)
                    })
                            })
                        })
                        .or_else(|| matching_ids.first())
                        .cloned()
                        .ok_or_else(|| {
                            WorkspaceAppError::NotFound("Singleton app disappeared".into())
                        })?;
                    let mut old_workspaces = Vec::new();
                    let mut duplicate_ids = Vec::new();
                    let mut backends = Vec::new();
                    for id in matching_ids {
                        if id == primary_id {
                            continue;
                        }
                        if let Some(removed) = guard.active.remove(&id) {
                            if !old_workspaces.contains(&removed.instance.workspace_id) {
                                old_workspaces.push(removed.instance.workspace_id);
                            }
                            if let Some(backend) = removed.backend {
                                backends.push(backend);
                            }
                            duplicate_ids.push(id.clone());
                        }
                        guard.order.retain(|item| item != &id);
                    }
                    let entry = guard.active.get_mut(&primary_id).ok_or_else(|| {
                        WorkspaceAppError::NotFound("Singleton app disappeared".into())
                    })?;
                    let changed = entry.instance.scope != target.scope
                        || entry.instance.workspace_id != target.workspace_id
                        || entry.instance.controller_tab_id != target.controller_tab_id;
                    if changed {
                        if !old_workspaces.contains(&entry.instance.workspace_id) {
                            old_workspaces.push(entry.instance.workspace_id.clone());
                        }
                        entry.instance.scope = target.scope.clone();
                        entry.instance.workspace_id = target.workspace_id.clone();
                        entry.instance.controller_tab_id = target.controller_tab_id.clone();
                        entry.instance.controller_tab_title = target.controller_tab_title.clone();
                        entry.reassign_creator(&mux);
                    }
                    let primary = entry.instance.clone();
                    drop(guard);
                    drop(mux);
                    for id in &duplicate_ids {
                        self.persist_delete(svc, id);
                        self.release_app_site(id);
                    }
                    if changed || !duplicate_ids.is_empty() {
                        self.persist_app(svc, &primary.app_id);
                    }
                    Ok((primary, changed, old_workspaces, duplicate_ids, backends))
                },
            )?;
        for backend in backends {
            backend.stop();
        }
        for id in &duplicate_ids {
            self.unregister_app_watch(id);
        }
        refresh_controller_title(svc, &mut primary);
        if changed || !duplicate_ids.is_empty() {
            emit_app_updated(svc, &primary);
            emit_apps_changed(svc, &primary.workspace_id);
            for old_ws in old_workspaces {
                if old_ws != primary.workspace_id {
                    emit_apps_changed(svc, &old_ws);
                }
            }
        }
        Ok(Some(primary))
    }
}

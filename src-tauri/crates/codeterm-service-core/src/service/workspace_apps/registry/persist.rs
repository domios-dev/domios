use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use codeterm_plugin::bundled_apps::BundledAppRegistryHandle;
use codeterm_storage::{DeskWorkspaceApp, Storage};
use serde_json::Value;

use super::{
    emit_apps_changed, forbidden_ports, refresh_controller_title, scope_can_register, ActiveEntry,
    AppAssociationEvidence, WorkspaceAppsRegistry,
};
use crate::service::workspace_apps::builtin_apps;
use crate::service::workspace_apps::core_apps;
use crate::service::workspace_apps::paths::AppsPaths;
use crate::service::workspace_apps::store;
use crate::service::workspace_apps::types::{
    ActiveAppInstance, AppBackendRuntimeInfo, AppBackendSpec, AppBackendStatus, AppScope,
    WorkspaceAppSource,
};
use crate::service::workspace_apps::validation::{
    validate_backend_spec, validate_entry, validate_local_url,
};
use crate::service::ServiceContext;
use crate::startup::StorageAuthority;

const RESTORE_DEADLINE: Duration = Duration::from_secs(30);

fn storage_from_service(svc: &ServiceContext) -> Option<Storage> {
    svc.try_ext::<StorageAuthority>()
        .and_then(StorageAuthority::storage)
        .cloned()
}

fn scope_associates_team(
    mux: &crate::multiplexer::state::MultiplexerState,
    scope: &AppScope,
    team_id: &str,
) -> Result<bool, String> {
    let associated = match scope {
        AppScope::Team { team_id } => Some(team_id.as_str()),
        AppScope::Tab { tab_id } => mux
            .get_tab(tab_id)
            .ok_or_else(|| format!("app scope tab '{tab_id}' is unavailable"))?
            .team_id
            .as_deref(),
        AppScope::General => None,
    };
    if let Some(id) = associated {
        if id.is_empty() || id.trim() != id || mux.get_team(id).is_none() {
            return Err(format!("app Team identity '{id}' is unavailable"));
        }
    }
    Ok(associated == Some(team_id))
}

fn evidence_associates_team(
    mux: &crate::multiplexer::state::MultiplexerState,
    evidence: &AppAssociationEvidence,
    team_id: &str,
) -> Result<bool, String> {
    if scope_associates_team(mux, &evidence.scope, team_id)? {
        return Ok(true);
    }
    if let Some(owner) = &evidence.bundled_by_team {
        if scope_associates_team(
            mux,
            &AppScope::Team {
                team_id: owner.clone(),
            },
            team_id,
        )? {
            return Ok(true);
        }
    }
    if let Some(tab_id) = &evidence.controller_tab_id {
        if scope_associates_team(
            mux,
            &AppScope::Tab {
                tab_id: tab_id.clone(),
            },
            team_id,
        )? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn clean_display_path(path: &Path) -> String {
    codeterm_paths::strip_verbatim_prefix(&path.to_string_lossy())
}

fn to_desk_record(
    instance: &ActiveAppInstance,
    backend_base_dir: Option<&Path>,
) -> Result<DeskWorkspaceApp, String> {
    let scope_json = serde_json::to_string(&instance.scope).map_err(|e| e.to_string())?;
    let open_handles_json =
        serde_json::to_string(&instance.open_handles).map_err(|e| e.to_string())?;
    let source_json = serde_json::to_string(&instance.source).map_err(|e| e.to_string())?;
    let backend_spec_json = instance
        .backend
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|e| e.to_string())?;
    let state_json = instance
        .state
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|e| e.to_string())?;

    Ok(DeskWorkspaceApp {
        app_id: instance.app_id.clone(),
        slug: instance.slug.clone(),
        workspace_id: instance.workspace_id.clone(),
        scope_json,
        bundled_by_team: instance.bundled_by_team.clone(),
        bundled_by_plugin: instance.bundled_by_plugin.clone(),
        bundled_by_plugin_name: instance.bundled_by_plugin_name.clone(),
        title: instance.title.clone(),
        description: instance.description.clone(),
        icon: instance.icon.clone(),
        open_handles_json,
        saved: instance.saved,
        source_json,
        backend_spec_json,
        backend_base_dir: backend_base_dir.map(clean_display_path),
        controller_tab_id: instance.controller_tab_id.clone(),
        controller_tab_title: instance.controller_tab_title.clone(),
        revision: instance.revision.max(1),
        state_json,
        created_at: instance.created_at,
    })
}

fn enqueue_delete(svc: &ServiceContext, storage: &Storage, app_id: &str) {
    let id = app_id.to_string();
    let completion = storage.desk().delete_workspace_app(id.clone());
    svc.rt.spawn(async move {
        if let Err(err) = completion.await {
            log::warn!("[workspace-apps] failed to delete persisted app '{id}': {err}");
        }
    });
}

fn retain_unrestorable_row(_svc: &ServiceContext, _storage: &Storage, app_id: &str, reason: &str) {
    log::warn!("[workspace-apps] retaining unrestorable app '{app_id}': {reason}");
}

fn single_sentence_error(raw: &str) -> String {
    let first_line = raw
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("Backend failed to start on restore");
    let collapsed = first_line.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.ends_with(['.', '!', '?']) {
        collapsed
    } else {
        format!("{collapsed}.")
    }
}

struct DecodedRow {
    scope: AppScope,
    open_handles: Vec<String>,
    source: WorkspaceAppSource,
    backend_spec: Option<AppBackendSpec>,
    state: Option<Value>,
}

fn decode_row(row: &DeskWorkspaceApp) -> Result<DecodedRow, String> {
    let scope: AppScope = serde_json::from_str(&row.scope_json)
        .map_err(|err| format!("invalid scope JSON: {err}"))?;
    let open_handles: Vec<String> = serde_json::from_str(&row.open_handles_json)
        .map_err(|err| format!("invalid open_handles JSON: {err}"))?;
    let source: WorkspaceAppSource = serde_json::from_str(&row.source_json)
        .map_err(|err| format!("invalid source JSON: {err}"))?;
    let backend_spec = match row.backend_spec_json.as_deref() {
        Some(raw) => {
            let parsed: AppBackendSpec =
                serde_json::from_str(raw).map_err(|err| format!("invalid backend JSON: {err}"))?;
            Some(validate_backend_spec(&parsed).map_err(|err| err.to_string())?)
        }
        None => None,
    };
    let state = row
        .state_json
        .as_deref()
        .map(|raw| {
            serde_json::from_str::<Value>(raw).map_err(|err| format!("invalid state JSON: {err}"))
        })
        .transpose()?;
    Ok(DecodedRow {
        scope,
        open_handles,
        source,
        backend_spec,
        state,
    })
}

fn scope_is_restorable(
    svc: &ServiceContext,
    scope: &AppScope,
    controller_tab_id: Option<&str>,
) -> Result<(), String> {
    let mux = svc.mux.read();
    match scope {
        AppScope::Tab { tab_id } => {
            if mux.get_tab(tab_id).is_none() {
                return Err(format!("tab '{tab_id}' was not restored"));
            }
            if let Some(controller_id) = controller_tab_id {
                if controller_id != tab_id && mux.get_tab(controller_id).is_none() {
                    return Err(format!("controller tab '{controller_id}' was not restored"));
                }
            }
            Ok(())
        }
        AppScope::Team { team_id } => {
            let team_live = mux.get_team(team_id).is_some();
            if !team_live {
                return Err(format!("team '{team_id}' was not restored"));
            }
            Ok(())
        }
        AppScope::General => Ok(()),
    }
}

fn plugin_bundle_is_restorable(
    svc: &ServiceContext,
    bundled_by_plugin: Option<&str>,
    slug: Option<&str>,
) -> Result<(), String> {
    let Some(plugin_id) = bundled_by_plugin else {
        return Ok(());
    };
    let Some(registry) = svc.try_ext::<BundledAppRegistryHandle>() else {
        return Ok(());
    };
    let still_bundled = slug.is_some_and(|slug| {
        registry
            .get(plugin_id)
            .is_some_and(|apps| apps.iter().any(|app| app.slug == slug))
    });
    if !still_bundled {
        return Err(format!("plugin '{plugin_id}' no longer bundles this app"));
    }
    Ok(())
}

impl WorkspaceAppsRegistry {
    /// Requires off-runtime root and Team admission, settled desk writes, and externally fenced app storage.
    /// Surface tabs must be covered by the caller's separate membership inventory.
    pub fn team_has_app_associations(
        &self,
        svc: &ServiceContext,
        team_id: &str,
    ) -> Result<bool, String> {
        if team_id.is_empty() || team_id.trim() != team_id {
            return Err("invalid Team identity".into());
        }
        svc.try_ext::<crate::config::ConfigState>()
            .ok_or_else(|| "app configuration is unavailable".to_string())?;
        let paths = AppsPaths::from_service(svc);
        let saved = store::inventory_saved_apps(paths.root())?;
        let overrides = super::super::scope_visibility::inventory_overrides(paths.root())?;
        let persisted = self.inventory_persisted_app_scopes(svc)?;
        let active = self.inventory_active_app_scopes()?;
        let mux = svc.mux.read();
        if mux.get_team(team_id).is_none() {
            return Err(format!("Team '{team_id}' is unavailable"));
        }
        for app in saved {
            for scope in std::iter::once(&app.scope).chain(app.installed_scopes.iter()) {
                if scope_associates_team(&mux, scope, team_id)? {
                    return Ok(true);
                }
            }
            if let Some(owner) = app.bundled_by_team {
                if scope_associates_team(&mux, &AppScope::Team { team_id: owner }, team_id)? {
                    return Ok(true);
                }
            }
        }
        for scope in overrides.values().flatten() {
            if scope_associates_team(&mux, scope, team_id)? {
                return Ok(true);
            }
        }
        for evidence in persisted.iter().chain(active.iter()) {
            if evidence_associates_team(&mux, evidence, team_id)? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Requires callers to fence app commits and hold root and Team admission through the decision.
    pub fn inventory_active_app_scopes(&self) -> Result<Vec<AppAssociationEvidence>, String> {
        self.inner
            .lock()
            .active
            .values()
            .map(|entry| {
                super::super::scope::validate_inventory_scope(&entry.instance.scope)?;
                super::super::scope::validate_inventory_team(
                    entry.instance.bundled_by_team.as_deref(),
                )
                .map_err(|error| format!("active app '{}': {error}", entry.instance.app_id))?;
                if let Some(tab_id) = entry.instance.controller_tab_id.as_deref() {
                    super::super::scope::validate_inventory_scope(&AppScope::Tab {
                        tab_id: tab_id.to_string(),
                    })?;
                }
                Ok(AppAssociationEvidence {
                    scope: entry.instance.scope.clone(),
                    bundled_by_team: entry.instance.bundled_by_team.clone(),
                    controller_tab_id: entry.instance.controller_tab_id.clone(),
                })
            })
            .collect()
    }

    /// Requires off-runtime callers to fence commits and hold root and Team admission through the decision.
    pub fn inventory_persisted_app_scopes(
        &self,
        svc: &ServiceContext,
    ) -> Result<Vec<AppAssociationEvidence>, String> {
        let storage = storage_from_service(svc)
            .ok_or_else(|| "workspace app storage is unavailable".to_string())?;
        let rows = storage
            .desk()
            .list_workspace_apps()
            .wait(RESTORE_DEADLINE)
            .map_err(|error| format!("read persisted workspace apps: {error}"))?
            .value;
        rows.into_iter()
            .map(|row| {
                let decoded = decode_row(&row)
                    .map_err(|error| format!("decode persisted app '{}': {error}", row.app_id))?;
                super::super::scope::validate_inventory_scope(&decoded.scope)?;
                super::super::scope::validate_inventory_team(row.bundled_by_team.as_deref())
                    .map_err(|error| format!("persisted app '{}': {error}", row.app_id))?;
                if let Some(tab_id) = row.controller_tab_id.as_deref() {
                    super::super::scope::validate_inventory_scope(&AppScope::Tab {
                        tab_id: tab_id.to_string(),
                    })?;
                }
                Ok(AppAssociationEvidence {
                    scope: decoded.scope,
                    bundled_by_team: row.bundled_by_team,
                    controller_tab_id: row.controller_tab_id,
                })
            })
            .collect()
    }

    pub(crate) fn persist_app(&self, svc: &ServiceContext, app_id: &str) {
        let Some(storage) = storage_from_service(svc) else {
            return;
        };
        let snapshot = {
            let guard = self.inner.lock();
            guard
                .active
                .get(app_id)
                .map(|entry| (entry.instance.clone(), entry.backend_base_dir.clone()))
        };
        let Some((instance, backend_base_dir)) = snapshot else {
            return;
        };
        let row = match to_desk_record(&instance, backend_base_dir.as_deref()) {
            Ok(row) => row,
            Err(err) => {
                log::warn!(
                    "[workspace-apps] failed to serialize running app '{}': {err}",
                    instance.app_id
                );
                return;
            }
        };
        let id = row.app_id.clone();
        let completion = storage.desk().upsert_workspace_app(row);
        svc.rt.spawn(async move {
            if let Err(err) = completion.await {
                log::warn!("[workspace-apps] failed to persist running app '{id}': {err}");
            }
        });
    }

    pub(crate) fn persist_delete(&self, svc: &ServiceContext, app_id: &str) {
        let Some(storage) = storage_from_service(svc) else {
            return;
        };
        enqueue_delete(svc, &storage, app_id);
    }

    pub fn restore_from_storage(&self, svc: &ServiceContext) -> usize {
        if self.restored.swap(true, Ordering::AcqRel) {
            return 0;
        }
        let Some(storage) = storage_from_service(svc) else {
            self.restored.store(false, Ordering::Release);
            return 0;
        };
        let rows = match storage.desk().list_workspace_apps().wait(RESTORE_DEADLINE) {
            Ok(read) => read.value,
            Err(err) => {
                log::warn!("[workspace-apps] failed to read persisted apps on restore: {err}");
                self.restored.store(false, Ordering::Release);
                return 0;
            }
        };
        if rows.is_empty() {
            return 0;
        }

        let api_port = svc
            .try_ext::<crate::config::ConfigState>()
            .map(|cfg| cfg.lock().api.port)
            .unwrap_or(0);
        let forbidden = forbidden_ports(svc, api_port);

        let apps_paths = AppsPaths::from_service(svc);
        let apps_root = apps_paths.root();
        let mut restored_count = 0usize;
        let mut touched_workspaces: Vec<String> = Vec::new();
        let active_capture_owner = svc.live_capture_sessions().active_owner();

        // Duplicate rows remain protected until their durable ownership can be reconciled.
        let mut singleton_winners: std::collections::HashMap<String, (bool, u64, String)> =
            std::collections::HashMap::new();
        {
            let guard = self.inner.lock();
            for entry in guard.active.values() {
                if let Some(builtin_id) = builtin_apps::singleton_builtin_id(&entry.instance.source)
                {
                    singleton_winners.insert(
                        builtin_id.to_string(),
                        (true, u64::MAX, entry.instance.app_id.clone()),
                    );
                }
            }
        }
        for row in &rows {
            let Ok(decoded) = decode_row(row) else {
                continue;
            };
            let Some(builtin_id) = builtin_apps::singleton_builtin_id(&decoded.source) else {
                continue;
            };
            if scope_is_restorable(svc, &decoded.scope, row.controller_tab_id.as_deref()).is_err()
                || !builtin_apps::builtin_exists(builtin_id)
            {
                continue;
            }
            let owns_capture = active_capture_owner.as_deref().is_some_and(
                |owner| matches!(&decoded.scope, AppScope::Tab { tab_id } if tab_id == owner),
            );
            let candidate = (owns_capture, row.created_at, row.app_id.clone());
            let replace = singleton_winners
                .get(builtin_id)
                .is_none_or(|best| candidate > *best);
            if replace {
                singleton_winners.insert(builtin_id.to_string(), candidate);
            }
        }

        for mut row in rows {
            if self.inner.lock().active.contains_key(&row.app_id) {
                continue;
            }
            let mut decoded = match decode_row(&row) {
                Ok(decoded) => decoded,
                Err(reason) => {
                    retain_unrestorable_row(svc, &storage, &row.app_id, &reason);
                    continue;
                }
            };
            if let Some(builtin_id) = builtin_apps::singleton_builtin_id(&decoded.source) {
                let is_winner = singleton_winners
                    .get(builtin_id)
                    .is_some_and(|(_, _, winner_id)| winner_id == &row.app_id);
                if !is_winner {
                    retain_unrestorable_row(
                        svc,
                        &storage,
                        &row.app_id,
                        "duplicate singleton built-in app instance",
                    );
                    continue;
                }
            }
            if let Err(reason) =
                scope_is_restorable(svc, &decoded.scope, row.controller_tab_id.as_deref())
            {
                retain_unrestorable_row(svc, &storage, &row.app_id, &reason);
                continue;
            }
            let team_ids = match super::super::scope::target_team_ids(
                svc,
                &decoded.scope,
                row.controller_tab_id.as_deref(),
                row.bundled_by_team.as_deref(),
            ) {
                Ok(ids) => ids,
                Err(error) => {
                    retain_unrestorable_row(svc, &storage, &row.app_id, &error.to_string());
                    continue;
                }
            };
            let identities = match super::super::scope::capture_app_team_identities(svc, &team_ids)
            {
                Ok(identities) => identities,
                Err(error) => {
                    retain_unrestorable_row(svc, &storage, &row.app_id, &error.to_string());
                    continue;
                }
            };
            if row.bundled_by_plugin.is_some() {
                if let Some(slug) = row
                    .slug
                    .as_deref()
                    .filter(|slug| core_apps::core_app_exists(slug))
                {
                    if let Some((_, mut selected)) =
                        super::super::fork::find_bundled_or_fork(svc, slug)
                    {
                        super::super::source_override::apply(apps_root, &mut selected);
                        decoded.source = selected.source;
                        decoded.backend_spec = selected.backend;
                        row.bundled_by_plugin = selected.bundled_by_plugin;
                        row.bundled_by_plugin_name = selected.bundled_by_plugin_name;
                    }
                }
            }
            if let Err(reason) = plugin_bundle_is_restorable(
                svc,
                row.bundled_by_plugin.as_deref(),
                row.slug.as_deref(),
            ) {
                retain_unrestorable_row(svc, &storage, &row.app_id, &reason);
                continue;
            }

            let stored_base_dir = row.backend_base_dir.as_deref().map(PathBuf::from);
            let resolved_source = match decoded.source {
                WorkspaceAppSource::Dir { path, entry } => {
                    let entry = match validate_entry(&entry) {
                        Ok(entry) => entry,
                        Err(err) => {
                            retain_unrestorable_row(svc, &storage, &row.app_id, &err.to_string());
                            continue;
                        }
                    };
                    let dir_path = PathBuf::from(&path);
                    if !dir_path.is_dir() {
                        retain_unrestorable_row(
                            svc,
                            &storage,
                            &row.app_id,
                            &format!("source directory '{path}' is missing"),
                        );
                        continue;
                    }
                    let canonical_dir = dir_path.canonicalize().unwrap_or(dir_path);
                    let is_ephemeral = store::is_ephemeral_app_dir(apps_root, &canonical_dir);
                    let port = match self.ensure_server_port(svc) {
                        Ok(port) => port,
                        Err(err) => {
                            log::warn!(
                                "[workspace-apps] cannot start app server while restoring '{}': {err}",
                                row.app_id
                            );
                            continue;
                        }
                    };
                    let serve_url = format!("http://127.0.0.1:{port}/apps/{}/{entry}", row.app_id);
                    (
                        WorkspaceAppSource::Dir { path, entry },
                        serve_url,
                        is_ephemeral.then_some(canonical_dir.clone()),
                        Some(canonical_dir),
                        stored_base_dir,
                    )
                }
                WorkspaceAppSource::Url { url, watch_path } => {
                    if decoded.backend_spec.is_some() {
                        retain_unrestorable_row(
                            svc,
                            &storage,
                            &row.app_id,
                            "url source cannot combine with a managed backend",
                        );
                        continue;
                    }
                    let validated = match validate_local_url(&url, &forbidden) {
                        Ok(url) => url,
                        Err(err) => {
                            retain_unrestorable_row(svc, &storage, &row.app_id, &err.to_string());
                            continue;
                        }
                    };
                    (
                        WorkspaceAppSource::Url {
                            url: validated.clone(),
                            watch_path,
                        },
                        validated,
                        None,
                        None,
                        None,
                    )
                }
                WorkspaceAppSource::Backend => {
                    let Some(spec) = decoded.backend_spec.as_ref() else {
                        retain_unrestorable_row(
                            svc,
                            &storage,
                            &row.app_id,
                            "backend source is missing its backend specification",
                        );
                        continue;
                    };
                    let base_dir = stored_base_dir.or_else(|| {
                        if !row.saved {
                            return None;
                        }
                        row.slug.as_deref().and_then(|slug| {
                            store::load_saved_app_with_dir(
                                apps_root,
                                slug,
                                (!row.workspace_id.is_empty()).then_some(row.workspace_id.as_str()),
                            )
                            .ok()
                            .map(|(dir, _)| dir)
                        })
                    });
                    let has_absolute_cwd = spec
                        .cwd
                        .as_deref()
                        .is_some_and(|cwd| Path::new(cwd).is_absolute());
                    if !has_absolute_cwd {
                        let Some(dir) = base_dir.as_deref() else {
                            retain_unrestorable_row(
                                svc,
                                &storage,
                                &row.app_id,
                                "backend working directory is missing",
                            );
                            continue;
                        };
                        if !dir.is_dir() {
                            retain_unrestorable_row(
                                svc,
                                &storage,
                                &row.app_id,
                                &format!("backend directory '{}' is missing", dir.display()),
                            );
                            continue;
                        }
                    } else if let Some(abs_cwd) = spec.cwd.as_deref() {
                        if !Path::new(abs_cwd).is_dir() {
                            retain_unrestorable_row(
                                svc,
                                &storage,
                                &row.app_id,
                                &format!("backend directory '{abs_cwd}' is missing"),
                            );
                            continue;
                        }
                    }
                    let is_ephemeral = base_dir
                        .as_deref()
                        .is_some_and(|dir| store::is_ephemeral_app_dir(apps_root, dir));
                    let port = match self.ensure_server_port(svc) {
                        Ok(port) => port,
                        Err(err) => {
                            log::warn!(
                                "[workspace-apps] cannot start app server while restoring '{}': {err}",
                                row.app_id
                            );
                            continue;
                        }
                    };
                    let serve_url = format!("http://127.0.0.1:{port}/apps/{}/", row.app_id);
                    (
                        WorkspaceAppSource::Backend,
                        serve_url,
                        base_dir.clone().filter(|_| is_ephemeral),
                        base_dir,
                        None,
                    )
                }
                WorkspaceAppSource::Builtin { id } => {
                    if !builtin_apps::builtin_exists(&id) {
                        retain_unrestorable_row(
                            svc,
                            &storage,
                            &row.app_id,
                            &format!("built-in app '{id}' is unknown"),
                        );
                        continue;
                    }
                    let port = match self.ensure_server_port(svc) {
                        Ok(port) => port,
                        Err(err) => {
                            log::warn!(
                                "[workspace-apps] cannot start app server while restoring '{}': {err}",
                                row.app_id
                            );
                            continue;
                        }
                    };
                    let serve_url =
                        format!("http://127.0.0.1:{port}/apps/{}/index.html", row.app_id);
                    (
                        WorkspaceAppSource::Builtin { id },
                        serve_url,
                        None,
                        None,
                        None,
                    )
                }
                WorkspaceAppSource::Core { slug, entry } => {
                    let entry = match validate_entry(&entry) {
                        Ok(entry) => entry,
                        Err(err) => {
                            retain_unrestorable_row(svc, &storage, &row.app_id, &err.to_string());
                            continue;
                        }
                    };
                    if !core_apps::core_app_exists(&slug) {
                        retain_unrestorable_row(
                            svc,
                            &storage,
                            &row.app_id,
                            &format!("core app '{slug}' is no longer shipped"),
                        );
                        continue;
                    }
                    let Some(desc) = core_apps::find_descriptor_by_slug(&slug) else {
                        continue;
                    };
                    decoded.backend_spec = desc.backend;
                    let base = if decoded.backend_spec.is_some() {
                        match core_apps::materialize_core_runtime(
                            svc,
                            &slug,
                            &svc.agent_pad_data_dir,
                        ) {
                            Ok(base) => Some(base),
                            Err(err) => {
                                log::warn!(
                                    "[workspace-apps] cannot materialize core app '{slug}': {err}"
                                );
                                continue;
                            }
                        }
                    } else {
                        None
                    };
                    let port = match self.ensure_server_port(svc) {
                        Ok(port) => port,
                        Err(err) => {
                            log::warn!(
                                "[workspace-apps] cannot start app server while restoring '{}': {err}",
                                row.app_id
                            );
                            continue;
                        }
                    };
                    let serve_url = format!("http://127.0.0.1:{port}/apps/{}/{entry}", row.app_id);
                    (
                        WorkspaceAppSource::Core { slug, entry },
                        serve_url,
                        None,
                        base,
                        None,
                    )
                }
                WorkspaceAppSource::Surface { .. } => {
                    retain_unrestorable_row(
                        svc,
                        &storage,
                        &row.app_id,
                        "native surface apps are restored via their surface tab",
                    );
                    continue;
                }
            };

            let (source, serve_url, ephemeral_dir, app_dir_opt, fallback_base) = resolved_source;

            let saved_meta = if row.saved {
                row.slug.as_deref().and_then(|slug| {
                    super::super::fork::find_bundled_or_fork(svc, slug)
                        .map(|(_, saved)| saved)
                        .or_else(|| {
                            store::load_saved_app_by_slug(
                                apps_root,
                                slug,
                                (!row.workspace_id.is_empty()).then_some(row.workspace_id.as_str()),
                            )
                            .ok()
                        })
                })
            } else {
                None
            };
            let restored_core = saved_meta.as_ref().is_some_and(|meta| meta.core);
            let runtime_admission = decoded.backend_spec.as_ref().and_then(|spec| {
                super::super::node_runtime::is_node_core_backend(
                    &source,
                    restored_core,
                    &spec.command,
                )
                .then(super::super::node_runtime::admission)
            });
            let (managed_backend, backend_runtime, resolved_base_dir) = if let Some(Ok(Some(
                requirement,
            ))) =
                runtime_admission.as_ref()
            {
                (
                    None,
                    Some(super::super::node_runtime::runtime_info(
                        requirement.clone(),
                    )),
                    app_dir_opt.or(fallback_base),
                )
            } else if let Some(Err(message)) = runtime_admission {
                (
                    None,
                    Some(AppBackendRuntimeInfo {
                        status: AppBackendStatus::Failed,
                        requirement: None,
                        port: None,
                        exit_code: None,
                        error: Some(message),
                    }),
                    app_dir_opt.or(fallback_base),
                )
            } else if let Some(spec) = decoded.backend_spec.as_ref() {
                match super::super::backend::start_admitted_backend_for_app(
                    spec,
                    &source,
                    restored_core,
                    &row.app_id,
                    row.slug.as_deref(),
                    app_dir_opt.as_deref(),
                    fallback_base.as_deref(),
                    apps_root,
                ) {
                    Ok((backend, base)) => {
                        let runtime = backend.runtime_info();
                        (Some(backend), Some(runtime), Some(base))
                    }
                    Err(err) => {
                        let message = single_sentence_error(&err.to_string());
                        log::warn!(
                                "[workspace-apps] failed to restart backend for '{}' on restore: {message}",
                                row.app_id
                            );
                        (
                            None,
                            Some(AppBackendRuntimeInfo {
                                status: AppBackendStatus::Failed,
                                requirement: None,
                                port: None,
                                exit_code: None,
                                error: Some(message),
                            }),
                            app_dir_opt.or(fallback_base),
                        )
                    }
                }
            } else {
                (None, None, app_dir_opt.or(fallback_base))
            };

            let (core, audience, opens, embeds, when, cli, skill, forked_from) = match saved_meta {
                Some(meta) => (
                    meta.core,
                    meta.audience,
                    meta.opens,
                    meta.embeds,
                    meta.when,
                    meta.cli,
                    meta.skill,
                    meta.forked_from,
                ),
                None => (
                    matches!(source, WorkspaceAppSource::Core { .. }),
                    None,
                    Vec::new(),
                    Vec::new(),
                    Vec::new(),
                    None,
                    None,
                    None,
                ),
            };
            let mut instance = ActiveAppInstance {
                app_id: row.app_id.clone(),
                slug: row.slug,
                workspace_id: row.workspace_id,
                scope: decoded.scope,
                bundled_by_team: row.bundled_by_team,
                bundled_by_plugin: row.bundled_by_plugin,
                bundled_by_plugin_name: row.bundled_by_plugin_name,
                core,
                audience,
                title: row.title,
                description: row.description,
                icon: row.icon,
                open_handles: decoded.open_handles,
                opens,
                embeds,
                when,
                cli,
                skill,
                forked_from,
                saved: row.saved,
                source,
                backend: decoded.backend_spec,
                backend_runtime,
                serve_url,
                controller_tab_id: row.controller_tab_id,
                controller_tab_title: row.controller_tab_title,
                revision: row.revision,
                state: decoded.state,
                created_at: row.created_at,
            };
            refresh_controller_title(svc, &mut instance);

            let backend_for_watch = managed_backend.as_ref().map(Arc::clone);
            let source_for_watch = instance.source.clone();
            let expected_scope = instance.scope.clone();
            let inserted = super::super::scope::with_app_lifecycle_commit(
                svc,
                &identities,
                None,
                Some(&expected_scope),
                || {
                    let current_paths = AppsPaths::from_service(svc);
                    if !super::super::paths::paths_equal(current_paths.root(), apps_root) {
                        return Err(super::super::types::WorkspaceAppError::Forbidden(
                            "Apps root changed".into(),
                        ));
                    }
                    let mux = svc.mux.read();
                    if super::super::scope::target_team_ids_locked(
                        &mux,
                        &instance.scope,
                        instance.controller_tab_id.as_deref(),
                        instance.bundled_by_team.as_deref(),
                    )? != team_ids
                    {
                        return Err(super::super::types::WorkspaceAppError::Forbidden(
                            "App Team admission changed".into(),
                        ));
                    }
                    let resolved = super::super::scope::validate_and_resolve_scope(
                        &mux,
                        None,
                        instance.scope.clone(),
                        false,
                    )?;
                    if resolved != instance.scope {
                        return Err(super::super::types::WorkspaceAppError::Forbidden(
                            "App scope changed".into(),
                        ));
                    }
                    let mut guard = self.inner.lock();
                    if guard.active.contains_key(&instance.app_id)
                        || !scope_can_register(&instance.scope, |id| mux.get_tab(id).is_some())
                    {
                        Ok(false)
                    } else {
                        let ws_id = instance.workspace_id.clone();
                        guard.order.push(instance.app_id.clone());
                        guard.active.insert(
                            instance.app_id.clone(),
                            ActiveEntry {
                                instance,
                                ephemeral_dir,
                                backend: managed_backend,
                                backend_base_dir: resolved_base_dir,
                                granted_library_roots: Vec::new(),
                                watch_generation: 1,
                            },
                        );
                        if !touched_workspaces.contains(&ws_id) {
                            touched_workspaces.push(ws_id);
                        }
                        Ok(true)
                    }
                },
            );

            if matches!(&inserted, Ok(true)) {
                if let Some(backend) = backend_for_watch {
                    self.attach_backend_exit_listener(svc, &row.app_id, &backend);
                }
                self.sync_app_watch(svc, &row.app_id, &source_for_watch);
                restored_count += 1;
            } else {
                if let Err(error) = inserted {
                    log::warn!(
                        "[workspace-apps] restore admission failed for '{}': {error}",
                        row.app_id
                    );
                }
                if let Some(backend) = backend_for_watch {
                    backend.stop();
                }
            }
        }

        for ws_id in touched_workspaces {
            emit_apps_changed(svc, &ws_id);
        }
        restored_count
    }
}

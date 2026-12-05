use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::paths::AppsPaths;
use super::registry::WorkspaceAppsRegistry;
use super::scope;
use super::store;
use super::types::{SavedWorkspaceApp, WorkspaceAppError, WorkspaceAppSource};
use super::validation::{resolve_safe_file, validate_slug};
use crate::service::ServiceContext;

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct AppSourceRequest {
    pub slug: String,
    #[serde(default)]
    pub dir: Option<String>,
    #[serde(default)]
    pub released: bool,
}

pub(super) fn file(root: &Path) -> PathBuf {
    super::store::global_saved_apps_root(root).join(".source-overrides.json")
}

fn load(root: &Path) -> Result<BTreeMap<String, WorkspaceAppSource>, WorkspaceAppError> {
    match std::fs::read(file(root)) {
        Ok(data) => serde_json::from_slice(&data)
            .map_err(|e| WorkspaceAppError::Internal(format!("Invalid app source overrides: {e}"))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(e) => Err(WorkspaceAppError::Internal(format!(
            "Cannot read app source overrides: {e}"
        ))),
    }
}

fn save(
    root: &Path,
    overrides: &BTreeMap<String, WorkspaceAppSource>,
) -> Result<(), WorkspaceAppError> {
    let data =
        serde_json::to_vec(overrides).map_err(|e| WorkspaceAppError::Internal(e.to_string()))?;
    codeterm_util::atomic_write::write_atomic(&file(root), data)
        .map_err(|e| WorkspaceAppError::Internal(format!("Cannot save app source: {e}")))
}

fn commit_source_map(
    registry: &WorkspaceAppsRegistry,
    svc: &ServiceContext,
    root: &Path,
    app: &SavedWorkspaceApp,
    team_ids: &[String],
    identities: &[scope::AppTeamIdentity],
    original: &BTreeMap<String, WorkspaceAppSource>,
    updated: &BTreeMap<String, WorkspaceAppSource>,
) -> Result<(), WorkspaceAppError> {
    scope::with_app_lifecycle_commit(svc, identities, None, Some(&app.scope), || {
        let current = AppsPaths::from_service(svc);
        if !super::paths::paths_equal(current.root(), root)
            || scope::app_team_ids(svc, Some(app), &app.scope)? != team_ids
        {
            return Err(WorkspaceAppError::Forbidden("App target changed".into()));
        }
        super::registry_ops::validate_upgrade_authority(svc, current.root(), app)?;
        let _map_guard = registry.source_override_lock.lock();
        if &load(current.root())? != original {
            return Err(WorkspaceAppError::Forbidden(
                "App source overrides changed".into(),
            ));
        }
        save(current.root(), updated)
    })
}

fn resolve_dir(raw: &str, entry: &str) -> Result<WorkspaceAppSource, WorkspaceAppError> {
    let invalid =
        || WorkspaceAppError::BadRequest("App source directory is missing or invalid.".into());
    let dir = Path::new(raw).canonicalize().map_err(|_| invalid())?;
    if !dir.is_dir() || resolve_safe_file(&dir, entry).is_err() {
        return Err(invalid());
    }
    Ok(WorkspaceAppSource::Dir {
        path: super::paths::clean_display_path(&dir),
        entry: entry.to_string(),
    })
}

pub(super) fn apply(root: &Path, app: &mut SavedWorkspaceApp) {
    if let Ok(overrides) = load(root) {
        if let Some(source) = overrides.get(&app.slug) {
            app.source = source.clone();
        }
    }
}

fn authorize(
    dev: bool,
    caller_tab_id: Option<&str>,
    changing: bool,
) -> Result<(), WorkspaceAppError> {
    if caller_tab_id.is_some() {
        return Err(WorkspaceAppError::OwnerOnly(
            "Only the local owner may change app sources.".into(),
        ));
    }
    if changing && !dev {
        return Err(WorkspaceAppError::Forbidden(
            "App source overrides require DEV.".into(),
        ));
    }
    Ok(())
}

fn source_status(
    app: &SavedWorkspaceApp,
    overrides: &BTreeMap<String, WorkspaceAppSource>,
) -> Value {
    let source = overrides.get(&app.slug).unwrap_or(&app.source);
    let origin = if overrides.contains_key(&app.slug) {
        "development"
    } else if app.core && app.bundled_by_plugin.is_some() {
        "channel"
    } else if app.core {
        "built-in"
    } else {
        "released"
    };
    json!({ "slug": app.slug, "origin": origin, "source": source })
}

impl WorkspaceAppsRegistry {
    pub fn source(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        req: AppSourceRequest,
    ) -> Result<Value, WorkspaceAppError> {
        validate_slug(&req.slug)?;
        authorize(
            crate::paths::is_dev_instance(),
            caller_tab_id,
            req.dir.is_some() || req.released,
        )?;
        if req.dir.is_some() && req.released {
            return Err(WorkspaceAppError::BadRequest(
                "Choose a directory or the released source.".into(),
            ));
        }
        let _reservation = self.reserve_launch(&req.slug);
        let paths = AppsPaths::from_service(svc);
        let (dir, mut app) = super::fork::find_bundled_or_fork(svc, &req.slug)
            .or_else(|| store::load_saved_app_with_dir(paths.root(), &req.slug, None).ok())
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{}' not found.", req.slug)))?;
        let mut overrides = load(paths.root())?;
        if req.dir.is_none() && !req.released {
            let mut result = source_status(&app, &overrides);
            if result["origin"] == "channel" {
                if let Some(desc) = super::plugin_apps::list_plugin_descriptors(svc)
                    .into_iter()
                    .find(|desc| {
                        desc.slug == app.slug
                            && Some(desc.plugin_id.as_str()) == app.bundled_by_plugin.as_deref()
                    })
                {
                    result["version"] = json!(desc.plugin_version);
                }
            }
            return Ok(result);
        }
        let team_ids = scope::app_team_ids(svc, Some(&app), &app.scope)?;
        let identities = scope::capture_app_team_identities(svc, &team_ids)?;
        let original = overrides.clone();
        if let Some(raw) = req.dir.as_deref() {
            let entry = match &app.source {
                WorkspaceAppSource::Dir { entry, .. } | WorkspaceAppSource::Core { entry, .. } => {
                    entry
                }
                _ => {
                    return Err(WorkspaceAppError::BadRequest(
                        "App source does not support a directory override.".into(),
                    ))
                }
            };
            let source = resolve_dir(raw, entry)?;
            if let (WorkspaceAppSource::Dir { path, .. }, Some(backend)) = (&source, &app.backend) {
                super::validation::resolve_backend_cwd(
                    backend.cwd.as_deref(),
                    Some(Path::new(path)),
                    None,
                )
                .map_err(|_| {
                    WorkspaceAppError::BadRequest(
                        "App source directory is missing or invalid.".into(),
                    )
                })?;
            }
            overrides.insert(req.slug.clone(), source);
        } else {
            overrides.remove(&req.slug);
        }
        commit_source_map(
            self,
            svc,
            paths.root(),
            &app,
            &team_ids,
            &identities,
            &original,
            &overrides,
        )?;
        apply(paths.root(), &mut app);
        let ids = self
            .inner
            .lock()
            .active
            .values()
            .filter(|e| e.instance.slug.as_deref() == Some(&req.slug))
            .map(|e| e.instance.app_id.clone())
            .collect::<Vec<_>>();
        self.fan_out_upgrade_instances(svc, &app, &dir, &ids, None)?;
        Ok(source_status(&app, &overrides))
    }
}
#[cfg(test)]
mod tests;

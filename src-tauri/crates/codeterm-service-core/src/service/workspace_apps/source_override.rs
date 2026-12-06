use std::collections::BTreeMap;
use std::path::Path;
#[cfg(any(debug_assertions, test))]
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::paths::AppsPaths;
use super::registry::WorkspaceAppsRegistry;
#[cfg(debug_assertions)]
use super::scope;
use super::store;
use super::types::{SavedWorkspaceApp, WorkspaceAppError, WorkspaceAppSource};
#[cfg(debug_assertions)]
use super::validation::resolve_safe_file;
use super::validation::validate_slug;
use crate::service::tab_credentials::TabCaller;
use crate::service::ServiceContext;

pub struct AppSourceActor(SourceActor);

enum SourceActor {
    Owner,
    General {
        caller: TabCaller,
        token: String,
        session: String,
    },
}

impl AppSourceActor {
    pub fn local_owner() -> Self {
        Self(SourceActor::Owner)
    }

    pub fn local_general(
        svc: &ServiceContext,
        caller: TabCaller,
        token: String,
    ) -> Result<Self, WorkspaceAppError> {
        let session = svc
            .with_general_credential(&caller, &token, None, str::to_owned)
            .map_err(|_| authority_changed())?;
        Ok(Self(SourceActor::General {
            caller,
            token,
            session,
        }))
    }

    fn admit<T>(
        &self,
        svc: &ServiceContext,
        operation: impl FnOnce() -> T,
    ) -> Result<T, WorkspaceAppError> {
        match &self.0 {
            SourceActor::Owner => Ok(operation()),
            SourceActor::General {
                caller,
                token,
                session,
            } => svc
                .with_general_credential(caller, token, Some(session), |_| operation())
                .map_err(|_| authority_changed()),
        }
    }
}

fn authority_changed() -> WorkspaceAppError {
    WorkspaceAppError::OwnerOnly(
        "Only the local owner or current General may access app sources.".into(),
    )
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct AppSourceRequest {
    pub slug: String,
    #[serde(default)]
    pub dir: Option<String>,
    #[serde(default)]
    pub released: bool,
}

#[cfg(any(debug_assertions, test))]
pub(super) fn file(root: &Path) -> PathBuf {
    super::store::global_saved_apps_root(root).join(".source-overrides.json")
}

#[cfg(debug_assertions)]
fn load(root: &Path) -> Result<BTreeMap<String, WorkspaceAppSource>, WorkspaceAppError> {
    match std::fs::read(file(root)) {
        Ok(data) => {
            let entries: BTreeMap<String, WorkspaceAppSource> = serde_json::from_slice(&data)
                .map_err(|e| {
                    WorkspaceAppError::Internal(format!("Invalid app source overrides: {e}"))
                })?;
            entries
                .into_iter()
                .map(|(slug, source)| {
                    validate_slug(&slug)?;
                    let WorkspaceAppSource::Dir { path, entry } = source else {
                        return Err(WorkspaceAppError::BadRequest(
                            "App source directory is missing or invalid.".into(),
                        ));
                    };
                    Ok((slug, resolve_dir(&path, &entry)?))
                })
                .collect()
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(e) => Err(WorkspaceAppError::Internal(format!(
            "Cannot read app source overrides: {e}"
        ))),
    }
}

#[cfg(all(test, debug_assertions))]
fn save(
    root: &Path,
    overrides: &BTreeMap<String, WorkspaceAppSource>,
) -> Result<(), WorkspaceAppError> {
    let data =
        serde_json::to_vec(overrides).map_err(|e| WorkspaceAppError::Internal(e.to_string()))?;
    codeterm_util::atomic_write::write_atomic(&file(root), data)
        .map_err(|e| WorkspaceAppError::Internal(format!("Cannot save app source: {e}")))
}

#[cfg(debug_assertions)]
fn commit_source_map(
    registry: &WorkspaceAppsRegistry,
    svc: &ServiceContext,
    root: &Path,
    app: &SavedWorkspaceApp,
    team_ids: &[String],
    identities: &[scope::AppTeamIdentity],
    actor: &AppSourceActor,
    original: &BTreeMap<String, WorkspaceAppSource>,
    updated: &BTreeMap<String, WorkspaceAppSource>,
) -> Result<(), WorkspaceAppError> {
    let data =
        serde_json::to_vec(updated).map_err(|e| WorkspaceAppError::Internal(e.to_string()))?;
    if data.len() > 1024 * 1024 {
        return Err(WorkspaceAppError::BadRequest(
            "App source overrides exceed the size limit.".into(),
        ));
    }
    let mut prepared =
        codeterm_util::atomic_write::PreparedAtomicWrite::prepare(&file(root), &data)
            .map_err(|e| WorkspaceAppError::Internal(format!("Cannot prepare app source: {e}")))?;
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
        actor
            .admit(svc, || prepared.publish())?
            .map_err(|e| WorkspaceAppError::Internal(format!("Cannot save app source: {e}")))
    })
}

#[cfg(debug_assertions)]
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

#[cfg(debug_assertions)]
pub(super) fn apply(root: &Path, app: &mut SavedWorkspaceApp) {
    if let Ok(overrides) = load(root) {
        if let Some(source) = overrides.get(&app.slug) {
            app.source = source.clone();
        }
    }
}

#[cfg(not(debug_assertions))]
pub(super) fn apply(_root: &Path, _app: &mut SavedWorkspaceApp) {}

fn authorize(dev: bool, changing: bool) -> Result<(), WorkspaceAppError> {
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
    let mut result = json!({ "slug": app.slug, "origin": origin, "source": source });
    if origin == "channel" {
        if let Some(version) = &app.channel_version {
            result["version"] = json!(version);
        }
    }
    result
}

impl WorkspaceAppsRegistry {
    pub fn source(
        &self,
        svc: &ServiceContext,
        actor: &AppSourceActor,
        req: AppSourceRequest,
    ) -> Result<Value, WorkspaceAppError> {
        self.source_inner(svc, actor, req, crate::paths::is_dev_instance(), || {})
    }

    #[cfg(debug_assertions)]
    fn source_inner(
        &self,
        svc: &ServiceContext,
        actor: &AppSourceActor,
        req: AppSourceRequest,
        dev: bool,
        before_commit: impl FnOnce(),
    ) -> Result<Value, WorkspaceAppError> {
        validate_slug(&req.slug)?;
        actor.admit(svc, || ())?;
        authorize(dev, req.dir.is_some() || req.released)?;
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
            let result = source_status(&app, &overrides);
            return actor.admit(svc, || result);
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
        before_commit();
        commit_source_map(
            self,
            svc,
            paths.root(),
            &app,
            &team_ids,
            &identities,
            actor,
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
        let result = source_status(&app, &overrides);
        actor.admit(svc, || result)
    }

    #[cfg(not(debug_assertions))]
    fn source_inner(
        &self,
        svc: &ServiceContext,
        actor: &AppSourceActor,
        req: AppSourceRequest,
        _dev: bool,
        _before_commit: impl FnOnce(),
    ) -> Result<Value, WorkspaceAppError> {
        validate_slug(&req.slug)?;
        actor.admit(svc, || ())?;
        authorize(false, req.dir.is_some() || req.released)?;
        let _reservation = self.reserve_launch(&req.slug);
        let paths = AppsPaths::from_service(svc);
        let (_, app) = super::fork::find_bundled_or_fork(svc, &req.slug)
            .or_else(|| store::load_saved_app_with_dir(paths.root(), &req.slug, None).ok())
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{}' not found.", req.slug)))?;
        let result = source_status(&app, &BTreeMap::new());
        actor.admit(svc, || result)
    }
}
#[cfg(test)]
mod tests;

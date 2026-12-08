use serde_json::{json, Value};

use super::builtin_apps;
use super::registry::{refresh_controller_title, WorkspaceAppsRegistry};
use super::scope;
use super::store;
use super::types::{
    ActiveAppInstance, AppScope, LaunchWorkspaceAppRequest, OpenAppLinkRequest,
    OpenAppLinkResponse, SavedWorkspaceApp, WorkspaceAppError, DEFAULT_OPEN_LINK_HANDLE,
};
use super::validation::{validate_open_link_object, validate_post_handle, validate_slug};
use crate::service::ServiceContext;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActiveAppCandidate {
    pub app_id: String,
    pub slug: Option<String>,
    pub scope: AppScope,
}

pub fn install_hint_for_scope(slug: &str, scope: &AppScope) -> String {
    match scope {
        AppScope::Team { team_id } => {
            format!("domios app install {slug} --scope team --team {team_id}")
        }
        AppScope::Tab { tab_id } => {
            format!("domios app install {slug} --scope tab --tab {tab_id}")
        }
        AppScope::General => format!("domios app install {slug} --scope general"),
    }
}

pub fn is_saved_app_visible_in_scope(
    saved: &SavedWorkspaceApp,
    target_scope: &AppScope,
    target_tab_team_id: Option<&str>,
) -> bool {
    let matches_scope = |candidate: &AppScope| match target_scope {
        AppScope::General => matches!(candidate, AppScope::General),
        AppScope::Team { team_id } => {
            matches!(candidate, AppScope::General)
                || matches!(candidate, AppScope::Team { team_id: id } if id == team_id)
        }
        AppScope::Tab { tab_id } => {
            matches!(candidate, AppScope::General)
                || matches!(candidate, AppScope::Tab { tab_id: id } if id == tab_id)
                || matches!(candidate, AppScope::Team { team_id } if target_tab_team_id == Some(team_id.as_str()))
        }
    };

    if let Some(bundled_team) = saved.bundled_by_team.as_deref() {
        let bundled_scope = AppScope::Team {
            team_id: bundled_team.to_string(),
        };
        if matches_scope(&bundled_scope) {
            return true;
        }
    }

    scope::effective_installed_scopes(saved)
        .into_iter()
        .any(matches_scope)
}

pub fn admit_target_app_in_scope(
    slug: &str,
    saved: Option<&SavedWorkspaceApp>,
    target_scope: &AppScope,
    target_tab_team_id: Option<&str>,
) -> Result<(), WorkspaceAppError> {
    if let Some(app) = saved {
        if is_saved_app_visible_in_scope(app, target_scope, target_tab_team_id) {
            return Ok(());
        }
    }
    let install_hint = install_hint_for_scope(slug, target_scope);
    Err(WorkspaceAppError::AppNotAvailable {
        slug: slug.to_string(),
        install_hint: install_hint.clone(),
        message: format!(
            "App '{slug}' is not installed or visible in this scope. Install it with `{install_hint}`."
        ),
    })
}

pub fn select_reusable_instance(
    active: &[ActiveAppCandidate],
    slug: &str,
    target_scope: &AppScope,
) -> Option<String> {
    active
        .iter()
        .find(|candidate| {
            candidate.slug.as_deref() == Some(slug) && candidate.scope == *target_scope
        })
        .map(|candidate| candidate.app_id.clone())
}

pub fn build_open_link_payload(object: &str, payload: Option<Value>) -> Value {
    match payload {
        Some(extra) => json!({ "object": object, "payload": extra }),
        None => json!({ "object": object }),
    }
}

fn saved_has_team_scope(saved: &SavedWorkspaceApp, team_id: &str) -> bool {
    if saved.bundled_by_team.as_deref() == Some(team_id) {
        return true;
    }
    scope::effective_installed_scopes(saved)
        .into_iter()
        .any(|s| matches!(s, AppScope::Team { team_id: id } if id == team_id))
}

fn find_saved_app_by_slug(
    svc: &ServiceContext,
    slug: &str,
    workspace_id: Option<&str>,
) -> Option<SavedWorkspaceApp> {
    if let Some((saved, _)) = builtin_apps::find_builtin_app_by_slug(svc, slug) {
        return Some(saved);
    }
    if let Some((_, saved)) = super::fork::find_bundled_or_fork(svc, slug) {
        return Some(saved);
    }
    let apps_paths = super::paths::AppsPaths::from_service(svc);
    store::load_saved_app_by_slug(apps_paths.root(), slug, workspace_id).ok()
}

pub fn emit_app_open(svc: &ServiceContext, instance: &ActiveAppInstance, focus: bool) {
    svc.ui.emit(
        "workspace-app-open-link",
        json!({
            "delivery_id": "",
            "app_id": instance.app_id,
            "workspace_id": instance.workspace_id,
            "slug": instance.slug,
            "reused": true,
            "focus": focus,
            "instance": instance,
        }),
    );
}

fn new_delivery_id() -> String {
    let hex = uuid::Uuid::new_v4().simple().to_string();
    format!("lnk_{}", &hex[..12])
}

impl WorkspaceAppsRegistry {
    pub(super) fn running_instance(
        &self,
        slug: &str,
        scope: &AppScope,
    ) -> Option<ActiveAppInstance> {
        let guard = self.inner.lock();
        let candidates: Vec<ActiveAppCandidate> = guard
            .order
            .iter()
            .filter_map(|id| guard.active.get(id))
            .map(|entry| ActiveAppCandidate {
                app_id: entry.instance.app_id.clone(),
                slug: entry.instance.slug.clone(),
                scope: entry.instance.scope.clone(),
            })
            .collect();
        let id = select_reusable_instance(&candidates, slug, scope)?;
        guard.active.get(&id).map(|entry| {
            let mut instance = entry.instance.clone();
            if let Some(backend) = &entry.backend {
                instance.backend_runtime = Some(backend.runtime_info());
            }
            instance
        })
    }

    pub fn open_link(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        req: OpenAppLinkRequest,
        api_port: u16,
    ) -> Result<OpenAppLinkResponse, WorkspaceAppError> {
        self.open_link_with_focus(svc, caller_tab_id, req, api_port, caller_tab_id.is_none())
    }

    pub fn open_link_with_focus(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        req: OpenAppLinkRequest,
        api_port: u16,
        focus: bool,
    ) -> Result<OpenAppLinkResponse, WorkspaceAppError> {
        let slug = req.slug.trim().to_ascii_lowercase();
        validate_slug(&slug)?;
        let object = validate_open_link_object(&req.object)?;
        let handle = match req.handle.as_deref() {
            Some(raw) => validate_post_handle(raw)?,
            None => DEFAULT_OPEN_LINK_HANDLE.to_string(),
        };

        let caller_app_id = req
            .caller_app_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_owned);

        if caller_tab_id.is_some() && caller_app_id.is_some() {
            return Err(WorkspaceAppError::BadRequest(
                "Agent tabs cannot specify caller_app_id on open-link".into(),
            ));
        }
        if caller_app_id.is_some() && req.scope.is_some() {
            return Err(WorkspaceAppError::BadRequest(
                "App-initiated openApp derives scope from the calling app and cannot override scope".into(),
            ));
        }

        let active_candidates: Vec<ActiveAppCandidate> = {
            let guard = self.inner.lock();
            guard
                .order
                .iter()
                .filter_map(|id| guard.active.get(id))
                .map(|entry| ActiveAppCandidate {
                    app_id: entry.instance.app_id.clone(),
                    slug: entry.instance.slug.clone(),
                    scope: entry.instance.scope.clone(),
                })
                .collect()
        };

        let (target_scope, target_workspace_id, target_tab_team_id, sender_tab_title, saved) =
            if let Some(caller_id) = caller_app_id.as_deref() {
                let caller_instance = {
                    let guard = self.inner.lock();
                    guard
                        .active
                        .get(caller_id)
                        .map(|entry| entry.instance.clone())
                        .ok_or_else(|| {
                            WorkspaceAppError::NotFound(format!(
                                "Caller app '{caller_id}' not found"
                            ))
                        })?
                };
                let target_tab_team_id = match &caller_instance.scope {
                    AppScope::Tab { tab_id } => svc
                        .mux
                        .read()
                        .get_tab(tab_id)
                        .and_then(|tab| tab.team_id.clone()),
                    _ => None,
                };
                let saved = find_saved_app_by_slug(
                    svc,
                    &slug,
                    (!caller_instance.workspace_id.is_empty())
                        .then_some(caller_instance.workspace_id.as_str()),
                );
                (
                    caller_instance.scope,
                    (!caller_instance.workspace_id.is_empty())
                        .then_some(caller_instance.workspace_id),
                    target_tab_team_id,
                    None,
                    saved,
                )
            } else {
                let saved = find_saved_app_by_slug(svc, &slug, req.workspace_id.as_deref());
                let (resolved_scope, tab_team_id, tab_title) = {
                    let mux = svc.mux.read();
                    let _ = scope::validate_caller_workspace(
                        &mux,
                        caller_tab_id,
                        req.workspace_id.as_deref(),
                    )?;
                    let resolved_scope = match req.scope {
                        Some(explicit) => {
                            scope::validate_and_resolve_scope(&mux, caller_tab_id, explicit, true)?
                        }
                        None => match caller_tab_id {
                            Some(caller) => {
                                let caller_team =
                                    mux.get_tab(caller).and_then(|t| t.team_id.clone());
                                if let Some(team_id) = caller_team {
                                    let team_scope = AppScope::Team {
                                        team_id: team_id.clone(),
                                    };
                                    let running_in_team = select_reusable_instance(
                                        &active_candidates,
                                        &slug,
                                        &team_scope,
                                    )
                                    .is_some();
                                    let installed_in_team = saved
                                        .as_ref()
                                        .is_some_and(|s| saved_has_team_scope(s, &team_id));
                                    if running_in_team || installed_in_team {
                                        team_scope
                                    } else {
                                        AppScope::Tab {
                                            tab_id: caller.to_owned(),
                                        }
                                    }
                                } else if scope::is_general_tab(&mux, caller) {
                                    AppScope::General
                                } else {
                                    AppScope::Tab {
                                        tab_id: caller.to_owned(),
                                    }
                                }
                            }
                            None => match saved.as_ref().map(|s| &s.scope) {
                                Some(AppScope::Team { team_id })
                                    if mux.get_team(team_id).is_some() =>
                                {
                                    AppScope::Team {
                                        team_id: team_id.clone(),
                                    }
                                }
                                _ => AppScope::General,
                            },
                        },
                    };
                    let tab_team_id = match &resolved_scope {
                        AppScope::Tab { tab_id } => {
                            mux.get_tab(tab_id).and_then(|tab| tab.team_id.clone())
                        }
                        _ => None,
                    };
                    let tab_title =
                        caller_tab_id.and_then(|tid| mux.get_tab(tid).map(|tab| tab.title.clone()));
                    (resolved_scope, tab_team_id, tab_title)
                };
                (
                    resolved_scope,
                    req.workspace_id,
                    tab_team_id,
                    tab_title,
                    saved,
                )
            };

        admit_target_app_in_scope(
            &slug,
            saved.as_ref(),
            &target_scope,
            target_tab_team_id.as_deref(),
        )?;

        let (mut instance, reused) = match self.running_instance(&slug, &target_scope) {
            Some(existing) => (existing, true),
            None => {
                let launched = self.launch(
                    svc,
                    caller_tab_id,
                    LaunchWorkspaceAppRequest {
                        workspace_id: target_workspace_id,
                        scope: Some(target_scope),
                        slug: slug.clone(),
                        url: None,
                    },
                    api_port,
                )?;
                (launched, false)
            }
        };
        refresh_controller_title(svc, &mut instance);

        let delivery_id = new_delivery_id();
        let link_payload = build_open_link_payload(&object, req.payload);

        svc.ui.emit(
            "workspace-app-message",
            json!({
                "delivery_id": delivery_id,
                "app_id": instance.app_id,
                "workspace_id": instance.workspace_id,
                "handle": handle,
                "sender_tab_id": caller_tab_id,
                "sender_tab_title": sender_tab_title,
                "payload": link_payload,
            }),
        );
        svc.ui.emit(
            "workspace-app-open-link",
            json!({
                "delivery_id": delivery_id,
                "app_id": instance.app_id,
                "workspace_id": instance.workspace_id,
                "slug": slug,
                "reused": reused,
                "focus": focus,
                "handle": handle,
                "object": object,
                "sender_tab_id": caller_tab_id,
                "sender_tab_title": sender_tab_title,
                "payload": link_payload,
                "instance": instance,
            }),
        );

        Ok(OpenAppLinkResponse {
            app_id: instance.app_id.clone(),
            slug,
            reused,
            handle,
            object,
            delivery_id,
            instance,
        })
    }
}

#[cfg(test)]
#[path = "deep_link/tests.rs"]
mod tests;

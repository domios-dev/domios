use std::collections::HashSet;

use super::builtin_apps;
use super::plugin_apps;
use super::registry::WorkspaceAppsRegistry;
use super::store;
use super::types::{AppScope, CapabilityAppEntry, SavedWorkspaceApp};
use crate::service::ServiceContext;

pub const MAX_CAPABILITY_APPS: usize = 64;
const MAX_CAPABILITY_SCOPES: usize = 16;
const MAX_CAPABILITY_RUNNING: usize = 16;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CallerScopeVisibility {
    Owner,
    Agent {
        tab_id: String,
        team_id: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActiveAppRef {
    pub app_id: String,
    pub slug: String,
    pub scope: AppScope,
}

pub fn format_scope_label(scope: &AppScope) -> String {
    match scope {
        AppScope::General => "general".to_string(),
        AppScope::Team { team_id } => format!("team:{team_id}"),
        AppScope::Tab { tab_id } => format!("tab:{tab_id}"),
    }
}

pub fn is_scope_visible(scope: &AppScope, visibility: &CallerScopeVisibility) -> bool {
    match visibility {
        CallerScopeVisibility::Owner => true,
        CallerScopeVisibility::Agent { tab_id, team_id } => match scope {
            AppScope::General => true,
            AppScope::Team { team_id: app_team } => team_id.as_deref() == Some(app_team.as_str()),
            AppScope::Tab { tab_id: app_tab } => app_tab == tab_id,
        },
    }
}

fn effective_visible_scopes(
    saved: &SavedWorkspaceApp,
    visibility: &CallerScopeVisibility,
) -> Vec<String> {
    let mut scopes = Vec::new();
    for scope in std::iter::once(&saved.scope).chain(saved.installed_scopes.iter()) {
        if !is_scope_visible(scope, visibility) {
            continue;
        }
        let label = format_scope_label(scope);
        if !scopes.contains(&label) {
            if scopes.len() >= MAX_CAPABILITY_SCOPES {
                break;
            }
            scopes.push(label);
        }
    }
    scopes
}

pub fn project_capability_apps(
    saved: &[SavedWorkspaceApp],
    active: &[ActiveAppRef],
    visibility: &CallerScopeVisibility,
) -> Vec<CapabilityAppEntry> {
    let mut entries = Vec::new();
    for app in saved {
        let installed_scopes = effective_visible_scopes(app, visibility);
        if installed_scopes.is_empty() {
            continue;
        }
        let mut running = Vec::new();
        for inst in active {
            if inst.slug != app.slug || !is_scope_visible(&inst.scope, visibility) {
                continue;
            }
            if !running.contains(&inst.app_id) {
                if running.len() >= MAX_CAPABILITY_RUNNING {
                    break;
                }
                running.push(inst.app_id.clone());
            }
        }
        let is_bundled = app.bundled_by_team.is_some() || app.bundled_by_plugin.is_some();
        let is_builtin = matches!(app.source, super::types::WorkspaceAppSource::Builtin { .. });
        let editable = !is_bundled && !is_builtin;
        let fork_hint = is_bundled.then(|| format!("domios app fork {}", app.slug));
        entries.push(CapabilityAppEntry {
            slug: app.slug.clone(),
            title: app.title.clone(),
            description: app.description.clone(),
            when: app.when.clone(),
            installed_scopes,
            running,
            cli: app.cli.clone(),
            skill: app.skill.clone(),
            editable,
            fork_hint,
            forked_from: app.forked_from.clone(),
            launch: format!("domios app launch {} --scope team|general|tab", app.slug),
        });
    }
    entries.sort_by(|a, b| a.slug.cmp(&b.slug));
    entries.truncate(MAX_CAPABILITY_APPS);
    entries
}

impl WorkspaceAppsRegistry {
    pub fn capabilities_projection(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
    ) -> Vec<CapabilityAppEntry> {
        let visibility = match caller_tab_id.map(str::trim).filter(|id| !id.is_empty()) {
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
        };

        let active_refs: Vec<ActiveAppRef> = {
            let guard = self.inner.lock();
            guard
                .order
                .iter()
                .filter_map(|id| guard.active.get(id))
                .filter_map(|entry| {
                    let slug = entry.instance.slug.as_ref()?;
                    Some(ActiveAppRef {
                        app_id: entry.instance.app_id.clone(),
                        slug: slug.clone(),
                        scope: entry.instance.scope.clone(),
                    })
                })
                .collect()
        };

        let builtin_saved = builtin_apps::list_builtin_saved_apps(svc);
        let plugin_saved = plugin_apps::list_plugin_saved_apps(svc);
        let reserved_slugs: HashSet<&str> = builtin_saved
            .iter()
            .chain(plugin_saved.iter())
            .map(|app| app.slug.as_str())
            .collect();
        let mut combined_saved: Vec<SavedWorkspaceApp> =
            store::list_all_saved_apps(&svc.agent_pad_data_dir)
                .into_iter()
                .filter(|app| !reserved_slugs.contains(app.slug.as_str()))
                .collect();
        combined_saved.extend(plugin_saved);
        combined_saved.extend(builtin_saved);

        project_capability_apps(&combined_saved, &active_refs, &visibility)
    }
}

#[cfg(test)]
mod tests;

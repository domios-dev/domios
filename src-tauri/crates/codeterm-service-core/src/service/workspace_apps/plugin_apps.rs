use std::path::PathBuf;

use codeterm_plugin::bundled_apps::{
    BundledAppRegistryHandle, PluginBundledAppBackendSpec, PluginBundledAppDescriptor,
};

use super::scope;
use super::types::{
    AppBackendSpec, AppScope, SavedWorkspaceApp, WorkspaceAppSource, WORKSPACE_APP_PROTOCOL_VERSION,
};
use crate::service::ServiceContext;

fn clean_display_path(path: &std::path::Path) -> String {
    codeterm_paths::strip_verbatim_prefix(&path.to_string_lossy())
}

fn convert_backend(spec: &PluginBundledAppBackendSpec) -> AppBackendSpec {
    AppBackendSpec {
        command: spec.command.clone(),
        args: spec.args.clone(),
        cwd: spec.cwd.clone(),
        env: spec.env.clone(),
        mount: spec.mount.clone(),
        health_path: spec.health_path.clone(),
        startup_timeout_ms: spec.startup_timeout_ms,
    }
}

pub(super) fn descriptor_to_saved_app(
    desc: &PluginBundledAppDescriptor,
    general_workspace_id: &str,
) -> SavedWorkspaceApp {
    SavedWorkspaceApp {
        id: format!("plugin:{}:{}", desc.plugin_id, desc.slug),
        slug: desc.slug.clone(),
        workspace_id: general_workspace_id.to_string(),
        scope: AppScope::General,
        installed_scopes: vec![AppScope::General],
        bundled_by_team: None,
        bundled_by_plugin: Some(desc.plugin_id.clone()),
        bundled_by_plugin_name: Some(desc.plugin_display_name.clone()),
        title: desc.title.clone(),
        description: desc.description.clone(),
        icon: desc.icon.clone(),
        open_handles: desc.open_handles.clone(),
        source: WorkspaceAppSource::Dir {
            path: clean_display_path(&desc.dir),
            entry: desc.entry.clone(),
        },
        backend: desc.backend.as_ref().map(convert_backend),
        protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
        created_at: 0,
        updated_at: 0,
    }
}

pub(super) fn list_plugin_descriptors(svc: &ServiceContext) -> Vec<PluginBundledAppDescriptor> {
    let Some(registry) = svc.try_ext::<BundledAppRegistryHandle>() else {
        return Vec::new();
    };
    let mut descriptors: Vec<PluginBundledAppDescriptor> = registry
        .active()
        .into_iter()
        .flat_map(|apps| apps.iter().cloned().collect::<Vec<_>>())
        .collect();
    descriptors.sort_by(|a, b| {
        a.plugin_id
            .cmp(&b.plugin_id)
            .then_with(|| a.slug.cmp(&b.slug))
    });
    descriptors
}

pub(super) fn list_plugin_saved_apps(svc: &ServiceContext) -> Vec<SavedWorkspaceApp> {
    let descriptors = list_plugin_descriptors(svc);
    if descriptors.is_empty() {
        return Vec::new();
    }
    let general_ws_id = scope::resolve_general_workspace_id(&svc.mux.read());
    descriptors
        .iter()
        .map(|desc| descriptor_to_saved_app(desc, &general_ws_id))
        .collect()
}

pub(super) fn find_plugin_app_by_slug(
    svc: &ServiceContext,
    slug: &str,
) -> Option<(PathBuf, SavedWorkspaceApp, PluginBundledAppDescriptor)> {
    let desc = list_plugin_descriptors(svc)
        .into_iter()
        .find(|d| d.slug == slug)?;
    let general_ws_id = scope::resolve_general_workspace_id(&svc.mux.read());
    let saved = descriptor_to_saved_app(&desc, &general_ws_id);
    let dir = desc.dir.clone();
    Some((dir, saved, desc))
}

pub(super) fn plugin_secrets_proxy_allowed(
    registry: Option<&BundledAppRegistryHandle>,
    plugin_id: &str,
    slug: Option<&str>,
) -> bool {
    let Some(registry) = registry else {
        return false;
    };
    let Some(apps) = registry.get(plugin_id) else {
        return false;
    };
    match slug {
        Some(target_slug) => apps
            .iter()
            .any(|app| app.slug == target_slug && app.secrets_proxy_allowed),
        None => apps.iter().any(|app| app.secrets_proxy_allowed),
    }
}

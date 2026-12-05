use std::path::PathBuf;

use codeterm_plugin::bundled_apps::{
    BundledAppRegistryHandle, PluginBundledAppBackendSpec, PluginBundledAppDescriptor,
};

use super::fork::model::BundledUpstream;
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
    installed_scopes: Vec<AppScope>,
) -> SavedWorkspaceApp {
    SavedWorkspaceApp {
        id: format!("plugin:{}:{}", desc.plugin_id, desc.slug),
        slug: desc.slug.clone(),
        workspace_id: general_workspace_id.to_string(),
        scope: AppScope::General,
        installed_scopes,
        bundled_by_team: None,
        bundled_by_plugin: Some(desc.plugin_id.clone()),
        bundled_by_plugin_name: Some(desc.plugin_display_name.clone()),
        core: false,
        audience: desc.audience,
        title: desc.title.clone(),
        description: desc.description.clone(),
        icon: desc.icon.clone(),
        open_handles: desc.open_handles.clone(),
        opens: desc.opens.clone(),
        embeds: desc.embeds.clone(),
        when: desc.when.clone(),
        cli: desc.cli.clone(),
        skill: desc.skill.clone(),
        forked_from: None,
        imported_from: None,
        revision: desc.content_revision,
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

/// A plugin-bundled app moves with its plugin's version.
pub(super) fn plugin_upstream(desc: &PluginBundledAppDescriptor) -> BundledUpstream {
    BundledUpstream {
        slug: desc.slug.clone(),
        revision: desc.revision,
        version: Some(desc.plugin_version.clone()),
    }
}

pub(super) fn list_plugin_catalog(
    svc: &ServiceContext,
) -> Vec<(SavedWorkspaceApp, BundledUpstream)> {
    let descriptors = list_plugin_descriptors(svc);
    if descriptors.is_empty() {
        return Vec::new();
    }
    let general_ws_id = scope::resolve_general_workspace_id(&svc.mux.read());
    let overrides = super::scope_visibility::load_service_overrides(svc);
    descriptors
        .iter()
        .map(|desc| {
            let installed_scopes =
                super::scope_visibility::resolve_scopes_for_slug(&overrides, &desc.slug);
            (
                descriptor_to_saved_app(desc, &general_ws_id, installed_scopes),
                plugin_upstream(desc),
            )
        })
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
    let overrides = super::scope_visibility::load_service_overrides(svc);
    let installed_scopes = super::scope_visibility::resolve_scopes_for_slug(&overrides, &desc.slug);
    let saved = descriptor_to_saved_app(&desc, &general_ws_id, installed_scopes);
    let dir = desc.dir.clone();
    Some((dir, saved, desc))
}

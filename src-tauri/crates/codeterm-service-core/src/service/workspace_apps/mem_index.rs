//! Mirrors the saved Apps catalog into mem so "is there an app for X" recalls it.

use std::sync::atomic::{AtomicU64, Ordering};

use codeterm_plugin::plugin_index::{
    plan_plugin_index_sync, ExistingPluginIndexEntry, PluginIndexEntry,
};

use super::core_apps;
use super::types::{SavedWorkspaceApp, WorkspaceAppSource};
use crate::mem::{MemKind, MemManager, MemScope, NewMemItem};
use crate::service::ServiceContext;

pub const APP_INDEX_SOURCE_PREFIX: &str = "workspace-app:";
pub const MAX_INDEXED_APPS: usize = 64;
const APP_INDEX_IMPORTANCE: f64 = 5.0;

static SYNC_LOCK: parking_lot::Mutex<()> = parking_lot::const_mutex(());
static LATEST: AtomicU64 = AtomicU64::new(0);

/// Surfaces are skipped: the plugin index already carries them.
pub fn index_entries(apps: &[SavedWorkspaceApp]) -> Vec<PluginIndexEntry> {
    let mut apps: Vec<&SavedWorkspaceApp> = apps
        .iter()
        .filter(|app| !matches!(app.source, WorkspaceAppSource::Surface { .. }))
        .collect();
    apps.sort_by(|a, b| a.slug.cmp(&b.slug));
    apps.dedup_by(|a, b| a.slug == b.slug);
    apps.truncate(MAX_INDEXED_APPS);
    apps.into_iter().map(entry).collect()
}

fn entry(app: &SavedWorkspaceApp) -> PluginIndexEntry {
    let slug = &app.slug;
    let mut body = format!(
        "{}\n\nSaved Domios app `{slug}` is already built. Open it: `domios app open {slug}`. \
         The user finds it in Store > Apps (titlebar gear menu).\n",
        app.description.trim()
    );
    if !app.when.is_empty() {
        body.push_str(&format!("\nUse it for: {}\n", app.when.join("; ")));
    }
    if let Some(cli) = &app.cli {
        body.push_str(&format!("\nCLI: `{}`\n", cli.command));
    }
    if let Some(skill) = &app.skill {
        body.push_str(&format!("\nSkill: `{skill}`\n"));
    }
    PluginIndexEntry {
        plugin_id: slug.clone(),
        title: format!("App: {} ({slug})", app.title.trim()),
        summary: format!("Existing app `{slug}`: {}", app.description.trim()),
        tags: vec!["app".to_string(), "workspace-app".to_string()],
        body,
        source: format!("{APP_INDEX_SOURCE_PREFIX}{slug}"),
    }
}

fn sync(mem: &MemManager, desired: &[PluginIndexEntry]) {
    crate::mem::store::with_default_system_author("workspace-apps", || {
        let existing =
            match mem.list_by_source_prefix(MemKind::Skill.as_str(), APP_INDEX_SOURCE_PREFIX) {
                Ok(items) => items
                    .into_iter()
                    .map(|item| ExistingPluginIndexEntry {
                        mem_id: item.id,
                        title: item.title,
                        source: item.source.unwrap_or_default(),
                        body: item.body,
                    })
                    .collect::<Vec<_>>(),
                Err(error) => {
                    log::warn!("[app-index] list existing items failed: {error}");
                    return;
                }
            };
        let plan = plan_plugin_index_sync(desired, &existing);
        for id in plan.removals {
            if let Err(error) = mem.delete(&id) {
                log::warn!("[app-index] remove {id} failed: {error}");
            }
        }
        for item in plan.upserts {
            let slug = item.plugin_id.clone();
            let new_item = NewMemItem {
                kind: MemKind::Skill,
                scope: MemScope::Global,
                title: item.title,
                summary: Some(item.summary),
                area: None,
                tags: item.tags,
                body: item.body,
                source: Some(item.source),
                importance: APP_INDEX_IMPORTANCE,
                source_path: None,
                pinned: false,
            };
            if let Err(error) = mem.save_with_outcome(new_item, true) {
                log::warn!("[app-index] {slug}: save failed: {error}");
            }
        }
    })
}

/// Call after the saved catalog changes, with no registry lock held.
pub fn refresh(svc: &ServiceContext) {
    let mem = svc.mem.clone();
    let desired = index_entries(&core_apps::collect_all_saved_apps(svc));
    let generation = LATEST.fetch_add(1, Ordering::SeqCst) + 1;
    crate::async_runtime::spawn_blocking(move || {
        let _serial = SYNC_LOCK.lock();
        // A newer snapshot is queued: writing this one could resurrect a deleted app.
        if LATEST.load(Ordering::SeqCst) == generation {
            sync(&mem, &desired);
        }
    });
}

#[cfg(test)]
mod tests;

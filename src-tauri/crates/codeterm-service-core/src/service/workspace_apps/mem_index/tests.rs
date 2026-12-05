use serde_json::json;

use codeterm_plugin::plugin_index::{plan_plugin_index_sync, ExistingPluginIndexEntry};

use super::*;

fn app(slug: &str, source: serde_json::Value) -> SavedWorkspaceApp {
    serde_json::from_value(json!({
        "id": slug,
        "slug": slug,
        "title": slug,
        "description": "Visual board for drawing ideas",
        "when": ["sketch a board"],
        "source": source,
        "protocol_version": 1,
        "created_at": 0,
        "updated_at": 0,
    }))
    .expect("saved app fixture")
}

#[test]
fn saved_apps_index_by_slug_and_surfaces_stay_with_the_plugin_index() {
    let url = json!({"kind": "url", "url": "http://127.0.0.1:5000"});
    let surface = json!({"kind": "surface", "plugin_id": "browser", "surface_id": "browser"});
    let entries = index_entries(&[app("board", url.clone()), app("browser", surface)]);

    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].source, "workspace-app:board");
    assert!(entries[0].body.contains("sketch a board"));
    assert!(entries[0].body.contains("domios app open board"));

    let many: Vec<_> = (0..MAX_INDEXED_APPS + 3)
        .map(|n| app(&format!("a{n:03}"), url.clone()))
        .collect();
    assert_eq!(index_entries(&many).len(), MAX_INDEXED_APPS);
}

#[test]
fn deleted_app_is_removed_and_unchanged_app_is_not_rewritten() {
    let url = json!({"kind": "url", "url": "http://127.0.0.1:5000"});
    let desired = index_entries(&[app("keep", url.clone())]);
    let existing: Vec<_> = index_entries(&[app("keep", url.clone()), app("gone", url)])
        .into_iter()
        .map(|item| ExistingPluginIndexEntry {
            mem_id: item.plugin_id,
            title: item.title,
            source: item.source,
            body: item.body,
        })
        .collect();

    let plan = plan_plugin_index_sync(&desired, &existing);

    assert!(plan.upserts.is_empty());
    assert_eq!(plan.removals, vec!["gone".to_string()]);
}

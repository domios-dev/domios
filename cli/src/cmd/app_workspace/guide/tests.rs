use serde_json::json;

use super::*;

fn catalog() -> Value {
    json!({ "saved": [
        {"slug": "canvas", "title": "Canvas", "description": "Visual board for images and notes",
         "when": ["visual boards"], "opens": ["board"]},
        {"slug": "pc-monitor", "title": "PC Monitor", "description": "Disks, GPU and RAM"},
    ]})
}

#[test]
fn search_ranks_by_title_triggers_and_description_ignoring_filler() {
    let found = search(&catalog(), "is there an app for drawing boards");
    assert_eq!(found["matches"][0]["slug"], "canvas");
    assert_eq!(found["matches"].as_array().map(Vec::len), Some(1));

    let missing = search(&catalog(), "pomodoro timer app");
    assert_eq!(missing["matches"].as_array().map(Vec::len), Some(0));
    assert_eq!(missing["hint"], BUILD_HINT);
}

#[test]
fn only_unsaved_apps_get_a_save_next_step() {
    let instance = |saved: bool| {
        json!({"app_id": "app_1", "title": "Water", "saved": saved,
               "scope": {"kind": "tab"}, "controller_tab_title": "Nova"})
    };
    let (place, next) = location(&instance(false)).expect("location");
    assert!(place.contains("Nova"));
    assert!(next.expect("next").contains("app save app_1"));
    assert!(location(&instance(true)).expect("location").1.is_none());
}

#[test]
fn search_includes_uninstalled_official_channel_apps_and_calm_channel_status() {
    let catalog = json!({
        "saved": [],
        "available": [
            {
                "slug": "media-deck",
                "title": "Media Deck",
                "description": "Edit audio and video timelines",
                "channel": "codeterm-plugins",
                "plugin_id": "media-deck",
                "when": ["edit video"],
                "has_backend": true,
                "compatible": true,
                "install": "domios app install media-deck --yes"
            }
        ],
        "channel_status": {
            "channel": "codeterm-plugins",
            "state": "offline",
            "message": "Offline — showing cached official apps."
        }
    });
    let found = search(&catalog, "edit video");
    assert_eq!(found["matches"][0]["slug"], "media-deck");
    assert_eq!(found["matches"][0]["installed"], false);
    assert_eq!(
        found["matches"][0]["install"],
        "domios app install media-deck"
    );
    assert_eq!(found["channel_status"]["state"], "offline");

    let lines = search_lines(&found);
    assert!(lines[0].contains("not installed"));
    assert!(lines[0].contains("official channel, runs backend"));
    assert!(!lines[0].contains("owner consent"));
    assert!(!lines[0].contains("--yes"));
    assert!(lines[0].contains("domios app install media-deck"));
    assert!(lines
        .iter()
        .any(|l| l.contains("Offline — showing cached official apps.")));
}

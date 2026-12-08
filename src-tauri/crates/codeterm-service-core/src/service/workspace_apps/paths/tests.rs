use std::path::{Path, PathBuf};

use super::{
    expand_tilde, is_strictly_inside_with_case, normalize_lexical, paths_equal_with_case,
    rebase_path_with_case, AppsPaths,
};

fn abs(rel: &str) -> PathBuf {
    let trimmed = rel.trim_start_matches('/');
    if cfg!(windows) {
        PathBuf::from(format!("C:\\{}", trimmed.replace('/', "\\")))
    } else {
        PathBuf::from(format!("/{trimmed}"))
    }
}

#[test]
fn default_root_resolves_all_managed_subdirs_under_data_dir() {
    let home = abs("home/owner");
    let data_dir = abs("home/owner/.domios");
    let paths = AppsPaths::resolve_with_home(&data_dir, None, Some(&home));

    assert!(!paths.is_custom());
    assert_eq!(paths.root(), data_dir.as_path());
    assert_eq!(paths.saved_apps_dir(), data_dir.join("apps"));
    assert_eq!(
        paths.saved_app_dir("video-studio").unwrap(),
        data_dir.join("apps").join("video-studio")
    );
    assert_eq!(paths.apps_data_root(), data_dir.join("apps-data"));
    assert_eq!(
        paths.app_data_dirs_for("app_12345678", Some("video-studio")),
        vec![
            data_dir.join("apps-data").join("video-studio"),
            data_dir.join("apps-data").join("app_12345678"),
        ]
    );
    assert_eq!(
        paths.primary_app_data_dir("app_12345678", None),
        Some(data_dir.join("apps-data").join("app_12345678"))
    );
    assert_eq!(
        paths.canvas_data_root(),
        data_dir.join("apps-data").join("canvas")
    );
    assert_eq!(
        paths.ephemeral_apps_root(),
        data_dir.join("runtime").join("apps")
    );
    assert_eq!(
        paths.ephemeral_app_dir("app_abcd1234").unwrap(),
        data_dir.join("runtime").join("apps").join("app_abcd1234")
    );
}

#[test]
fn custom_root_resolves_catalog_data_canvas_and_ephemeral_together() {
    let home = abs("home/owner");
    let data_dir = abs("home/owner/.domios");
    let custom = abs("mnt/fast/domios-apps");
    let custom_with_slash = format!("{}/", custom.display());
    let paths = AppsPaths::resolve_with_home(&data_dir, Some(&custom_with_slash), Some(&home));

    assert!(paths.is_custom());
    assert_eq!(paths.root(), custom.as_path());
    assert_eq!(paths.default_root(), data_dir.as_path());
    assert_eq!(paths.saved_apps_dir(), custom.join("apps"));
    assert_eq!(paths.apps_data_root(), custom.join("apps-data"));
    assert_eq!(
        paths.canvas_data_root(),
        custom.join("apps-data").join("canvas")
    );
    assert_eq!(
        paths.ephemeral_apps_root(),
        custom.join("runtime").join("apps")
    );
}

#[test]
fn blank_or_matching_configured_root_stays_default() {
    let data_dir = abs("home/owner/.domios");
    let blank = AppsPaths::resolve_with_home(&data_dir, Some("   "), None);
    assert!(!blank.is_custom());
    assert_eq!(blank.root(), data_dir.as_path());

    let same_raw = format!("{}/", data_dir.display());
    let same = AppsPaths::resolve_with_home(&data_dir, Some(&same_raw), None);
    assert!(!same.is_custom());
    assert_eq!(same.root(), data_dir.as_path());
}

#[test]
fn tilde_expands_against_home_dir() {
    let home = abs("Users/alex");
    let expanded = expand_tilde("~/DomiosApps", Some(&home));
    assert_eq!(expanded, home.join("DomiosApps"));

    let default_dir = home.join(".domios");
    let paths = AppsPaths::resolve_with_home(&default_dir, Some("~/DomiosApps"), Some(&home));
    assert!(paths.is_custom());
    assert_eq!(paths.root(), home.join("DomiosApps").as_path());
}

#[test]
fn strict_containment_rejects_sibling_prefix_collision() {
    assert!(is_strictly_inside_with_case(
        Path::new("/data/apps-root/sub"),
        Path::new("/data/apps-root"),
        false,
    ));
    assert!(!is_strictly_inside_with_case(
        Path::new("/data/apps-root"),
        Path::new("/data/apps-root"),
        false,
    ));
    assert!(!is_strictly_inside_with_case(
        Path::new("/data/apps-root-2/sub"),
        Path::new("/data/apps-root"),
        false,
    ));
    assert!(is_strictly_inside_with_case(
        Path::new("/Data/Apps/Sub"),
        Path::new("/data/apps"),
        true,
    ));
    assert!(paths_equal_with_case(
        Path::new("/Data/Apps/"),
        Path::new("/data/apps"),
        true,
    ));
}

#[test]
fn managed_relative_covers_app_storage_and_leaves_other_files() {
    let root = abs("home/owner/.domios");
    let paths = AppsPaths::at(&root);
    for managed in [
        "apps/demo",
        "apps-data/demo",
        "runtime/apps/app_1",
        "workspaces/ws_1/apps/demo",
    ] {
        assert_eq!(
            paths.managed_relative(&root.join(managed)),
            Some(PathBuf::from(managed)),
            "{managed}"
        );
    }
    for other in [
        "runtime/agent-pads/tab",
        "workspaces/ws_1/notes",
        "projects",
    ] {
        assert_eq!(paths.managed_relative(&root.join(other)), None, "{other}");
    }
    assert_eq!(paths.managed_relative(&abs("elsewhere/apps/demo")), None);
    assert_eq!(
        paths.workspace_apps_dir("ws_1").unwrap(),
        root.join("workspaces").join("ws_1").join("apps")
    );
    assert!(paths.workspace_apps_dir("../x").is_err());
}

#[test]
fn rebase_path_remaps_descendants_and_ignores_external_paths() {
    let old = Path::new("/old/root");
    let new = Path::new("/new/root");

    assert_eq!(
        rebase_path_with_case(Path::new("/old/root/apps/demo"), old, new, false),
        Some(PathBuf::from("/new/root/apps/demo"))
    );
    assert_eq!(
        rebase_path_with_case(Path::new("/old/root/runtime/apps/app_1"), old, new, false),
        Some(PathBuf::from("/new/root/runtime/apps/app_1"))
    );
    assert_eq!(
        rebase_path_with_case(Path::new("/projects/my-app"), old, new, false),
        None
    );
    assert_eq!(
        rebase_path_with_case(Path::new("/old/root-other/apps/demo"), old, new, false),
        None
    );
    assert_eq!(
        normalize_lexical(Path::new("/a/./b/")),
        PathBuf::from("/a/b")
    );
}

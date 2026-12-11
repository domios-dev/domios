use std::fs;
use std::path::{Path, PathBuf};

use super::{
    parse_and_validate_target_path, plan_apps_root_move, preflight_target_dir, verify_copied_tree,
    AppsRootMoveError, AppsRootMovePlan, TargetState, APPS_ROOT_MOVE_PROGRESS_EVENT,
};
use crate::multiplexer::state::MultiplexerState;
use crate::service::test_fixture::ServiceFixture;
use crate::service::workspace_apps::paths::{clean_display_path, AppsPaths};
use crate::service::workspace_apps::store;
use crate::service::workspace_apps::types::{
    AppScope, LaunchWorkspaceAppRequest, OpenWorkspaceAppRequest, WorkspaceAppSource,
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
fn staged_root_cutover_refuses_an_intervening_app_admission() {
    let fixture = ServiceFixture::new(MultiplexerState::empty());
    let svc = &fixture.service;
    let epoch = svc.with_app_root_write(|write| write.epoch()).unwrap();
    svc.with_app_root_read(|| ()).unwrap();
    let mut switched = false;
    let result = super::with_valid_root_cutover(svc, &epoch, || {
        switched = true;
        Ok(())
    });
    assert!(matches!(
        result,
        Err(AppsRootMoveError::VerificationFailed(_))
    ));
    assert!(!switched);
}

#[test]
fn root_snapshot_excludes_staged_forks() {
    let data = tempfile::tempdir().unwrap();
    let root = data.path().join("apps");
    fs::create_dir_all(root.join("saved")).unwrap();
    fs::create_dir_all(root.join(".tmp-fork-copy")).unwrap();
    fs::write(root.join("saved").join("file"), "saved").unwrap();
    fs::write(root.join(".tmp-fork-copy").join("file"), "staged").unwrap();
    let (files, _, _, _) = super::fs_ops::collect_source_snapshot(data.path()).unwrap();
    assert_eq!(files.len(), 1);
}

#[test]
fn root_snapshot_rejects_an_unreadable_managed_root() {
    let data = tempfile::tempdir().unwrap();
    fs::write(data.path().join("apps"), "not a directory").unwrap();
    assert!(super::fs_ops::collect_source_snapshot(data.path()).is_err());
}

#[test]
fn parse_and_validate_target_path_accepts_absolute_tilde_and_default() {
    let home = abs("home/owner");
    let default_root = abs("home/owner/.domios");
    let custom = abs("mnt/fast/apps-root");
    let custom_trailing = format!("{}/", custom.display());

    assert_eq!(
        parse_and_validate_target_path(None, &default_root, Some(&home)).unwrap(),
        (default_root.clone(), true)
    );
    assert_eq!(
        parse_and_validate_target_path(Some("   "), &default_root, Some(&home)).unwrap(),
        (default_root.clone(), true)
    );
    assert_eq!(
        parse_and_validate_target_path(Some("~/CustomApps"), &default_root, Some(&home)).unwrap(),
        (home.join("CustomApps"), false)
    );
    assert_eq!(
        parse_and_validate_target_path(Some(&custom_trailing), &default_root, Some(&home)).unwrap(),
        (custom, false)
    );
}

#[test]
fn parse_and_validate_target_path_rejects_relative_traversal_control_and_reserved() {
    let default_root = abs("home/owner/.domios");
    let base = abs("mnt/fast");
    let bad_inputs = [
        "relative/apps".to_string(),
        format!("{}/../other", base.display()),
        format!("{}/\0bad", base.display()),
        format!("{}/line\nbreak", base.display()),
        format!("{}/CON/apps", base.display()),
        format!("{}/NUL", base.display()),
    ];

    for bad in &bad_inputs {
        let err = parse_and_validate_target_path(Some(bad), &default_root, None).unwrap_err();
        assert_eq!(
            err.code(),
            "invalid_path",
            "expected invalid_path for {bad}"
        );
    }
}

#[test]
fn plan_apps_root_move_classifies_noop_containment_and_valid_moves() {
    let default_root = abs("home/owner/.domios");
    let default_trailing = PathBuf::from(format!("{}/", default_root.display()));

    assert_eq!(
        plan_apps_root_move(&default_root, &default_trailing, &default_root).unwrap(),
        AppsRootMovePlan::Noop {
            root: default_root.clone(),
        }
    );

    let inside = plan_apps_root_move(
        &default_root,
        &default_root.join("apps").join("nested"),
        &default_root,
    )
    .unwrap_err();
    assert_eq!(inside.code(), "target_inside_source");

    let parent = plan_apps_root_move(
        &abs("mnt/fast/domios/apps-root"),
        &abs("mnt/fast/domios"),
        &default_root,
    )
    .unwrap_err();
    assert_eq!(parent.code(), "target_inside_source");

    let sibling = plan_apps_root_move(
        &abs("mnt/fast/apps-root"),
        &abs("mnt/fast/apps-root-2"),
        &default_root,
    )
    .unwrap();
    assert_eq!(
        sibling,
        AppsRootMovePlan::Move {
            from: abs("mnt/fast/apps-root"),
            to: abs("mnt/fast/apps-root-2"),
            to_is_default: false,
        }
    );

    let reset =
        plan_apps_root_move(&abs("mnt/fast/apps-root"), &default_root, &default_root).unwrap();
    assert_eq!(
        reset,
        AppsRootMovePlan::Move {
            from: abs("mnt/fast/apps-root"),
            to: default_root,
            to_is_default: true,
        }
    );
}

#[test]
fn preflight_refuses_non_empty_file_and_unwritable_targets() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let source = tmp.path().join("source");
    fs::create_dir_all(&source).unwrap();

    let non_empty = tmp.path().join("unrelated");
    fs::create_dir_all(&non_empty).unwrap();
    fs::write(non_empty.join("notes.txt"), "keep me").unwrap();
    let err = preflight_target_dir(&source, &non_empty, false).unwrap_err();
    assert_eq!(err.code(), "target_not_empty");

    let file_target = tmp.path().join("plain-file");
    fs::write(&file_target, "not a dir").unwrap();
    let err = preflight_target_dir(&source, &file_target, false).unwrap_err();
    assert_eq!(err.code(), "invalid_path");

    let child_of_file = file_target.join("nested");
    let err = preflight_target_dir(&source, &child_of_file, false).unwrap_err();
    assert_eq!(err.code(), "invalid_path");

    let empty_target = tmp.path().join("empty-target");
    fs::create_dir_all(&empty_target).unwrap();
    assert_eq!(
        preflight_target_dir(&source, &empty_target, false).unwrap(),
        TargetState::Free
    );

    let new_target = tmp.path().join("brand-new").join("apps-folder");
    assert_eq!(
        preflight_target_dir(&source, &new_target, false).unwrap(),
        TargetState::Missing
    );
}

#[test]
fn workspace_apps_and_running_instance_survive_move_and_move_back() {
    let source_app = tempfile::tempdir().expect("source app dir");
    let target_parent = tempfile::tempdir().expect("target parent");
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("Main".into(), None);
    let _tab = mux.create_tab(&ws.id).expect("tab");
    let fixture = ServiceFixture::new(mux);
    let default_root = fixture.service.agent_pad_data_dir.clone();
    let config_path = default_root.join("config.toml");
    fs::write(&config_path, "").unwrap();
    let apps = fixture.service.workspace_apps();

    fs::write(source_app.path().join("index.html"), "<h1>Office</h1>").unwrap();
    apps.open(
        &fixture.service,
        None,
        OpenWorkspaceAppRequest {
            scope: Some(AppScope::General),
            title: Some("global-app".into()),
            description: Some("Workspace app for root move".into()),
            icon: Some("box".into()),
            dir: Some(source_app.path().to_string_lossy().into_owned()),
            save: true,
            slug: Some("global-app".into()),
            ..Default::default()
        },
        0,
    )
    .expect("open and save");

    // A workspace-scoped saved app, with a running instance on it.
    let scoped_dir = AppsPaths::at(&default_root)
        .workspace_apps_dir(&ws.id)
        .unwrap()
        .join("office");
    fs::create_dir_all(&scoped_dir).unwrap();
    fs::write(scoped_dir.join("index.html"), "<h1>Office</h1>").unwrap();
    let mut manifest = store::load_saved_app_by_slug(&default_root, "global-app", None).unwrap();
    manifest.id = "app_office01".into();
    manifest.slug = "office".into();
    manifest.workspace_id = ws.id.clone();
    manifest.source = WorkspaceAppSource::Dir {
        path: clean_display_path(&scoped_dir),
        entry: "index.html".into(),
    };
    store::write_manifest(&scoped_dir, &manifest).unwrap();
    let running = apps
        .launch(
            &fixture.service,
            None,
            LaunchWorkspaceAppRequest {
                slug: "office".into(),
                scope: Some(AppScope::General),
                ..Default::default()
            },
            0,
        )
        .expect("launch workspace-scoped app");

    let assert_intact = |root: &Path| {
        let (dir, saved) = store::load_saved_app_with_dir(root, "office", None).unwrap();
        let expected = AppsPaths::at(root)
            .workspace_apps_dir(&ws.id)
            .unwrap()
            .join("office");
        assert_eq!(dir, expected);
        assert!(matches!(&saved.source, WorkspaceAppSource::Dir { path, .. }
            if Path::new(path) == expected));
        assert!(store::load_saved_app_by_slug(root, "global-app", None).is_ok());
        let roots = apps
            .app_reveal_roots(&fixture.service, &running.app_id)
            .expect("running instance");
        assert!(
            roots.workspace_roots.contains(&expected),
            "instance source must follow the root: {:?}",
            roots.workspace_roots
        );
        assert!(expected.join("index.html").is_file());
    };

    let new_root = target_parent.path().join("moved-apps");
    let move_to = |target: Option<&Path>| {
        let raw = target.map(|p| p.to_string_lossy().into_owned());
        apps.move_apps_root_at(&fixture.service, Some(&config_path), raw.as_deref())
    };

    move_to(Some(&new_root)).expect("move");
    assert_intact(&new_root);
    assert!(scoped_dir.join("index.html").is_file(), "original is kept");

    // Data written after the move must come back; the kept original is unchanged.
    let late = new_root.join("apps-data/office/late.json");
    fs::create_dir_all(late.parent().unwrap()).unwrap();
    fs::write(&late, "{}").unwrap();
    assert!(move_to(None).expect("move back to default").is_default);
    assert_intact(&default_root);
    assert!(default_root.join("apps-data/office/late.json").is_file());

    // A kept original edited since the move is never overwritten.
    let edited = new_root.join("apps/global-app/index.html");
    fs::write(&edited, "edited by hand").unwrap();
    let err = move_to(Some(&new_root)).unwrap_err();
    assert_eq!(err.code(), "target_not_empty");
    assert_eq!(fs::read_to_string(&edited).unwrap(), "edited by hand");
    assert_intact(&default_root);
}

#[test]
fn verify_copied_tree_detects_missing_or_corrupted_file() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let rel = PathBuf::from("apps").join("demo").join("index.html");
    let dest = tmp.path().join(&rel);
    fs::create_dir_all(dest.parent().unwrap()).unwrap();
    fs::write(&dest, b"hello world").unwrap();

    use sha2::{Digest, Sha256};
    let good_hash: [u8; 32] = Sha256::digest(b"hello world").into();
    let expected = vec![(rel.clone(), 11u64, good_hash)];
    assert!(verify_copied_tree(tmp.path(), &expected).is_ok());

    fs::write(&dest, b"hello CORRUPT").unwrap();
    let err = verify_copied_tree(tmp.path(), &expected).unwrap_err();
    assert_eq!(err.code(), "verification_failed");

    fs::write(&dest, b"hello wrld!").unwrap();
    let err = verify_copied_tree(tmp.path(), &expected).unwrap_err();
    assert_eq!(err.code(), "verification_failed");

    fs::remove_file(&dest).unwrap();
    let err = verify_copied_tree(tmp.path(), &expected).unwrap_err();
    assert_eq!(err.code(), "verification_failed");
}

#[test]
fn move_apps_root_copies_verifies_switches_updates_reveal_and_keeps_old_folder() {
    let source_app = tempfile::tempdir().expect("source app dir");
    let target_parent = tempfile::tempdir().expect("target parent");
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("Main".into(), None);
    let _tab = mux.create_tab(&ws.id).expect("tab");
    let fixture = ServiceFixture::new(mux);

    let default_root = fixture.service.agent_pad_data_dir.clone();
    let config_path = default_root.join("config.toml");
    fs::write(&config_path, "").unwrap();

    fs::write(source_app.path().join("index.html"), "<h1>Demo App</h1>").unwrap();
    fs::write(source_app.path().join("asset.txt"), "payload-bytes").unwrap();

    let apps = fixture.service.workspace_apps();
    let opened = apps
        .open(
            &fixture.service,
            None,
            OpenWorkspaceAppRequest {
                scope: Some(AppScope::General),
                title: Some("Demo App".into()),
                description: Some("Demo saved app".into()),
                icon: Some("box".into()),
                dir: Some(source_app.path().to_string_lossy().into_owned()),
                save: true,
                slug: Some("demo-app".into()),
                ..Default::default()
            },
            0,
        )
        .expect("open and save demo-app");

    let old_data_file = AppsPaths::from_service(&fixture.service)
        .apps_data_root()
        .join("demo-app")
        .join("project.json");
    fs::create_dir_all(old_data_file.parent().unwrap()).unwrap();
    fs::write(&old_data_file, r#"{"ok":true}"#).unwrap();

    let old_ephemeral_file = store::allocate_ephemeral_dir(&default_root, "app_ephem001")
        .unwrap()
        .join("index.html");
    fs::write(&old_ephemeral_file, "<p>ephemeral</p>").unwrap();

    let overrides = super::super::source_override::file(&default_root);
    fs::create_dir_all(overrides.parent().unwrap()).unwrap();
    let source_selection =
        br#"{"demo-app":{"kind":"dir","path":"/checkout","entry":"index.html"}}"#;
    fs::write(&overrides, source_selection).unwrap();

    let new_root = target_parent.path().join("moved-apps");

    let moved = apps
        .move_apps_root_at(
            &fixture.service,
            Some(&config_path),
            Some(&new_root.to_string_lossy()),
        )
        .expect("move apps root");

    assert_eq!(
        fs::read(super::super::source_override::file(&new_root)).unwrap(),
        source_selection
    );
    assert!(moved.changed);
    assert!(!moved.is_default);
    assert_eq!(moved.root, clean_display_path(&new_root));
    assert_eq!(
        moved.previous_root.as_deref(),
        Some(clean_display_path(&default_root).as_str())
    );
    assert!(moved.files_copied >= 4);
    assert!(moved.bytes_copied > 0);
    assert!(!moved.verified_sha256.is_empty());

    assert_eq!(
        fs::read_to_string(new_root.join("apps/demo-app/index.html")).unwrap(),
        "<h1>Demo App</h1>"
    );
    assert_eq!(
        fs::read_to_string(new_root.join("apps-data/demo-app/project.json")).unwrap(),
        r#"{"ok":true}"#
    );
    assert_eq!(
        fs::read_to_string(new_root.join("runtime/apps/app_ephem001/index.html")).unwrap(),
        "<p>ephemeral</p>"
    );

    assert!(
        default_root.join("apps/demo-app/index.html").is_file(),
        "old folder must be kept until owner deletes it"
    );
    assert!(old_data_file.is_file());

    let loaded_saved = store::load_saved_app_by_slug(&new_root, "demo-app", None).unwrap();
    match &loaded_saved.source {
        WorkspaceAppSource::Dir { path, .. } => {
            assert_eq!(
                Path::new(path),
                new_root.join("apps").join("demo-app").as_path()
            );
        }
        other => panic!("expected dir source, got {other:?}"),
    }

    let resolved = AppsPaths::from_service(&fixture.service);
    assert!(resolved.is_custom());
    assert_eq!(resolved.root(), new_root.as_path());
    assert_eq!(
        resolved.primary_app_data_dir(&opened.app_id, Some("demo-app")),
        Some(new_root.join("apps-data").join("demo-app"))
    );

    let reveal_roots = apps
        .app_reveal_roots(&fixture.service, &opened.app_id)
        .expect("reveal roots");
    assert!(
        reveal_roots
            .app_data_dirs
            .contains(&new_root.join("apps-data").join("demo-app")),
        "reveal roots must follow the new apps root automatically"
    );
    assert!(
        apps.resolve_reveal_path(
            &fixture.service,
            &opened.app_id,
            &new_root
                .join("apps-data/demo-app/project.json")
                .to_string_lossy(),
        )
        .is_ok(),
        "revealPath must admit files under the new apps-data root"
    );

    let events = fixture.ui.0.lock().clone();
    let phases: Vec<String> = events
        .iter()
        .filter(|(name, _)| name == APPS_ROOT_MOVE_PROGRESS_EVENT)
        .filter_map(|(_, payload)| {
            payload
                .get("phase")
                .and_then(|v| v.as_str())
                .map(str::to_owned)
        })
        .collect();
    assert!(phases.contains(&"validating".to_string()));
    assert!(phases.contains(&"stopping_backends".to_string()));
    assert!(phases.contains(&"copying".to_string()));
    assert!(phases.contains(&"verifying".to_string()));
    assert!(phases.contains(&"switching".to_string()));
    assert!(phases.contains(&"restarting_backends".to_string()));
    assert!(phases.contains(&"done".to_string()));

    let delete_old = apps
        .delete_previous_apps_root_at(&fixture.service, Some(&config_path))
        .expect("delete kept old folder");
    assert!(delete_old.ok);
    assert!(delete_old.removed_entries >= 3);
    assert!(!default_root.join("apps").exists());
    assert!(!default_root.join("apps-data").exists());
    assert!(!default_root.join("runtime/apps").exists());
    assert!(
        config_path.is_file(),
        "deleting old default apps subdirs must never delete config.toml or host data_dir"
    );

    let launched_after_delete = apps
        .launch(
            &fixture.service,
            None,
            LaunchWorkspaceAppRequest {
                slug: "demo-app".into(),
                scope: Some(AppScope::General),
                ..Default::default()
            },
            0,
        )
        .expect("saved app must launch cleanly from new root after old folder deletion");
    assert_eq!(launched_after_delete.slug.as_deref(), Some("demo-app"));

    let delete_again = apps
        .delete_previous_apps_root_at(&fixture.service, Some(&config_path))
        .unwrap_err();
    assert!(matches!(delete_again, AppsRootMoveError::NotFound(_)));

    let reset = apps
        .move_apps_root_at(&fixture.service, Some(&config_path), None)
        .expect("move back to default root");
    assert!(reset.changed);
    assert!(reset.is_default);
    assert!(default_root.join("apps/demo-app/index.html").is_file());
    assert!(new_root.join("apps/demo-app/index.html").is_file());

    apps.delete_previous_apps_root_at(&fixture.service, Some(&config_path))
        .expect("delete old custom folder");
    assert!(
        !new_root.exists(),
        "deleting an empty custom previous root should remove the folder itself"
    );
}

#[test]
fn move_apps_root_refusals_leave_active_root_unchanged() {
    let unrelated = tempfile::tempdir().expect("unrelated");
    let fixture = ServiceFixture::new(MultiplexerState::empty());
    let default_root = fixture.service.agent_pad_data_dir.clone();
    let config_path = default_root.join("config.toml");
    fs::write(&config_path, "").unwrap();

    let apps = fixture.service.workspace_apps();
    let nested = default_root.join("nested-apps");
    let err = apps
        .move_apps_root_at(
            &fixture.service,
            Some(&config_path),
            Some(&nested.to_string_lossy()),
        )
        .unwrap_err();
    assert_eq!(err.code(), "target_inside_source");

    fs::write(unrelated.path().join("other.txt"), "keep").unwrap();
    let err = apps
        .move_apps_root_at(
            &fixture.service,
            Some(&config_path),
            Some(&unrelated.path().to_string_lossy()),
        )
        .unwrap_err();
    assert_eq!(err.code(), "target_not_empty");

    let status = apps.apps_root_status(&fixture.service);
    assert!(status.is_default);
    assert_eq!(status.previous_root, None);
}

use super::*;

#[test]
#[cfg(debug_assertions)]
fn invalid_source_leaves_persisted_override_unchanged() {
    let tmp = tempfile::tempdir().unwrap();
    let valid = tmp.path().join("valid");
    std::fs::create_dir(&valid).unwrap();
    std::fs::write(valid.join("index.html"), "ok").unwrap();
    let source = resolve_dir(valid.to_str().unwrap(), "index.html").unwrap();
    let mut map = BTreeMap::new();
    map.insert("demo".into(), source.clone());
    save(tmp.path(), &map).unwrap();
    assert!(resolve_dir(tmp.path().join("missing").to_str().unwrap(), "index.html").is_err());
    assert!(resolve_dir(valid.to_str().unwrap(), "../escape").is_err());
    assert_eq!(load(tmp.path()).unwrap().get("demo"), Some(&source));
}

#[test]
#[cfg(debug_assertions)]
fn persisted_overrides_reject_non_directory_or_invalid_entries() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("payload");
    std::fs::create_dir(&dir).unwrap();
    std::fs::write(dir.join("index.html"), "ok").unwrap();
    for source in [
        WorkspaceAppSource::Backend,
        WorkspaceAppSource::Dir {
            path: dir.to_string_lossy().into_owned(),
            entry: "../escape".into(),
        },
    ] {
        save(tmp.path(), &BTreeMap::from([("demo".into(), source)])).unwrap();
        assert!(load(tmp.path()).is_err());
    }
}

#[test]
#[cfg(not(debug_assertions))]
fn release_ignores_persisted_development_sources() {
    let fixture = crate::service::test_fixture::ServiceFixture::new(
        crate::multiplexer::state::MultiplexerState::empty(),
    );
    let svc = &fixture.service;
    let paths = AppsPaths::from_service(svc);
    let mut app = super::super::builtin_apps::find_builtin_app_by_slug(
        svc,
        super::super::builtin_apps::LIVE_TRANSCRIPT_SLUG,
    )
    .unwrap()
    .0;
    let original = app.source.clone();
    let override_file = file(paths.root());
    std::fs::create_dir_all(override_file.parent().unwrap()).unwrap();
    std::fs::write(&override_file, b"not valid json").unwrap();
    apply(paths.root(), &mut app);
    assert_eq!(app.source, original);
    let status = source_status(&app, &BTreeMap::new());
    assert_ne!(status["origin"], "development");
    assert!(authorize(false, true).is_err());
}

#[test]
fn channel_status_includes_version_after_switching_back() {
    let fixture = crate::service::test_fixture::ServiceFixture::new(
        crate::multiplexer::state::MultiplexerState::empty(),
    );
    let svc = &fixture.service;
    let mut app = super::super::builtin_apps::find_builtin_app_by_slug(
        svc,
        super::super::builtin_apps::LIVE_TRANSCRIPT_SLUG,
    )
    .unwrap()
    .0;
    app.core = true;
    app.bundled_by_plugin = Some("channel".into());
    app.channel_version = Some("1.2.3".into());
    let status = source_status(&app, &BTreeMap::new());
    assert_eq!(status["origin"], "channel");
    assert_eq!(status["version"], "1.2.3");
}

#[test]
fn source_changes_require_local_owner_and_dev() {
    assert!(authorize(true, true).is_ok());
    assert!(authorize(false, true).is_err());
    assert!(authorize(false, false).is_ok());
}

#[test]
#[cfg(debug_assertions)]
fn stale_source_map_is_refused_without_overwriting_newer_state() {
    let fixture = crate::service::test_fixture::ServiceFixture::new(
        crate::multiplexer::state::MultiplexerState::empty(),
    );
    let svc = &fixture.service;
    let paths = AppsPaths::from_service(svc);
    let app = super::super::builtin_apps::find_builtin_app_by_slug(
        svc,
        super::super::builtin_apps::LIVE_TRANSCRIPT_SLUG,
    )
    .unwrap()
    .0;
    let original = BTreeMap::new();
    let mut newer = BTreeMap::new();
    let other = fixture.temp.path().join("other");
    std::fs::create_dir(&other).unwrap();
    std::fs::write(other.join("index.html"), "ok").unwrap();
    newer.insert(
        "other".into(),
        resolve_dir(other.to_str().unwrap(), "index.html").unwrap(),
    );
    save(paths.root(), &newer).unwrap();
    let team_ids = scope::app_team_ids(svc, Some(&app), &app.scope).unwrap();
    let identities = scope::capture_app_team_identities(svc, &team_ids).unwrap();
    let registry = WorkspaceAppsRegistry::new();
    let result = commit_source_map(
        &registry,
        svc,
        paths.root(),
        &app,
        &team_ids,
        &identities,
        &AppSourceActor::local_owner(),
        &original,
        &BTreeMap::new(),
    );
    assert!(matches!(result, Err(WorkspaceAppError::Forbidden(_))));
    assert_eq!(load(paths.root()).unwrap(), newer);
}

#[test]
#[cfg(debug_assertions)]
fn revoked_general_cannot_publish_or_upgrade_a_running_source() {
    use crate::multiplexer::state::MultiplexerState;
    use crate::service::test_fixture::ServiceFixture;
    use crate::service::workspace_apps::types::{
        AppScope, LaunchWorkspaceAppRequest, ListAppsFilter,
    };
    use include_dir::{Dir, DirEntry, File};

    static ENTRIES: &[DirEntry<'static>] = &[
        DirEntry::File(File::new(
            "demo/domios-app.json",
            br#"{"slug":"demo","title":"Demo","description":"Demo app","icon":"layout"}"#,
        )),
        DirEntry::File(File::new("demo/index.html", b"released")),
    ];
    static ROOT: Dir<'static> = Dir::new("", &[DirEntry::Dir(Dir::new("demo", ENTRIES))]);
    static HASHES: &[(&str, &str)] = &[("demo", "hash")];
    let _core = super::super::core_apps::install_for_test(HASHES, &ROOT);
    let mut mux = MultiplexerState::empty();
    let workspace = mux.create_workspace("General".into(), None);
    mux.set_workspace_protected(&workspace.id, true);
    let tab_id = mux.create_tab(&workspace.id).unwrap();
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.protected = true;
        crate::service::general_agent::identity::apply_general_agent_kind(tab);
        tab.agent_session_id = Some("session".into());
        tab.session_binding_nonce = Some("nonce".into());
        tab.reported_session_binding_nonce = Some("nonce".into());
    }
    let fixture = ServiceFixture::new(mux);
    let svc = &fixture.service;
    let token = svc.mint_tab_credential(&tab_id, "nonce").unwrap();
    let caller = svc.identify_tab_credential(&token).unwrap();
    assert!(AppSourceActor::local_general(svc, caller.clone(), "forged".into()).is_err());
    let actor = AppSourceActor::local_general(svc, caller, token).unwrap();
    let registry = svc.workspace_apps();
    let instance = registry
        .launch(
            svc,
            None,
            LaunchWorkspaceAppRequest {
                workspace_id: None,
                scope: Some(AppScope::General),
                slug: "demo".into(),
                url: None,
            },
            0,
        )
        .unwrap();
    let payload = fixture.temp.path().join("payload");
    std::fs::create_dir(&payload).unwrap();
    std::fs::write(payload.join("index.html"), "development").unwrap();
    let request = || AppSourceRequest {
        slug: "demo".into(),
        dir: Some(payload.to_string_lossy().into_owned()),
        released: false,
    };
    let result = registry.source_inner(svc, &actor, request(), true, || {
        svc.mux.write().get_tab_mut(&tab_id).unwrap().protected = false;
    });
    assert!(matches!(result, Err(WorkspaceAppError::OwnerOnly(_))));
    assert!(load(AppsPaths::from_service(svc).root())
        .unwrap()
        .is_empty());
    let active = registry
        .list(svc, &ListAppsFilter::default())
        .unwrap()
        .active;
    let current = active
        .iter()
        .find(|app| app.app_id == instance.app_id)
        .unwrap();
    assert!(matches!(current.source, WorkspaceAppSource::Core { .. }));
    svc.mux.write().get_tab_mut(&tab_id).unwrap().protected = true;
    let result = registry.source_inner(svc, &actor, request(), true, || {
        svc.mux
            .write()
            .get_tab_mut(&tab_id)
            .unwrap()
            .session_binding_nonce = Some("new-nonce".into());
    });
    assert!(matches!(result, Err(WorkspaceAppError::OwnerOnly(_))));
    assert!(load(AppsPaths::from_service(svc).root())
        .unwrap()
        .is_empty());
    svc.mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .session_binding_nonce = Some("nonce".into());
    let result = registry.source_inner(svc, &actor, request(), true, || {
        svc.revoke_tab_credential(&tab_id)
    });
    assert!(matches!(result, Err(WorkspaceAppError::OwnerOnly(_))));
    assert!(matches!(
        registry.source_inner(
            svc,
            &actor,
            AppSourceRequest {
                slug: "demo".into(),
                dir: None,
                released: false,
            },
            true,
            || {}
        ),
        Err(WorkspaceAppError::OwnerOnly(_))
    ));
    assert!(load(AppsPaths::from_service(svc).root())
        .unwrap()
        .is_empty());
    let token = svc.mint_tab_credential(&tab_id, "nonce").unwrap();
    let actor =
        AppSourceActor::local_general(svc, svc.identify_tab_credential(&token).unwrap(), token)
            .unwrap();
    assert!(registry
        .source_inner(svc, &actor, request(), true, || {})
        .is_ok());
    assert!(registry
        .source_inner(
            svc,
            &AppSourceActor::local_owner(),
            AppSourceRequest {
                slug: "demo".into(),
                dir: None,
                released: true
            },
            true,
            || {}
        )
        .is_ok());
}

use super::*;

#[test]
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
fn source_changes_require_local_owner_and_dev() {
    assert!(authorize(true, None, true).is_ok());
    assert!(authorize(false, None, true).is_err());
    assert!(authorize(true, Some("tab-agent"), true).is_err());
    assert!(authorize(false, None, false).is_ok());
}

#[test]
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
    newer.insert("other".into(), WorkspaceAppSource::Backend);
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
        &original,
        &BTreeMap::new(),
    );
    assert!(matches!(result, Err(WorkspaceAppError::Forbidden(_))));
    assert_eq!(load(paths.root()).unwrap(), newer);
}

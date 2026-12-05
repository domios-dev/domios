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

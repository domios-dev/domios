use super::*;

#[test]
fn credential_stamp_detects_creation_update_and_removal_without_reading_contents() {
    let dir = tempfile::tempdir().unwrap();
    let files = vec!["auth.json".to_string()];
    let missing = stamp_in(dir.path(), &files);
    assert_eq!(missing, stamp_in(dir.path(), &files));

    let auth = dir.path().join("auth.json");
    std::fs::write(&auth, b"opaque-a").unwrap();
    let created = stamp_in(dir.path(), &files);
    assert_ne!(missing, created);
    assert!(created.still_current());

    std::fs::write(&auth, b"opaque-longer-credential").unwrap();
    let updated = stamp_in(dir.path(), &files);
    assert_ne!(created, updated);
    assert!(!created.still_current());

    std::fs::remove_file(&auth).unwrap();
    assert_eq!(stamp_in(dir.path(), &files), missing);

    std::fs::create_dir(&auth).unwrap();
    let unavailable = updated.current();
    assert!(!unavailable.still_current());
}

#[test]
fn only_the_account_settings_of_a_busy_file_count_as_a_change() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let write = |value: serde_json::Value| std::fs::write(&path, value.to_string()).unwrap();
    let watch = || {
        let mut stamp = stamp_in(dir.path(), &[]);
        let files = [AccountSettingsFile {
            file: "settings.json".into(),
            keys: vec!["env".into(), "login.person".into()],
            project: false,
        }];
        stamp.watch_settings(dir.path(), files.iter());
        stamp
    };
    let missing = watch();
    write(serde_json::json!({"theme": "dark"}));
    assert_eq!(missing, missing.current(), "a setting of another kind");

    write(serde_json::json!({"theme": "dark", "login": {"person": "opaque-one"}}));
    let first = missing.current();
    assert_ne!(missing, first);
    write(serde_json::json!({"starts": 12345, "login": {"person": "opaque-one"}}));
    assert_eq!(first, first.current());
    assert!(!format!("{first:?}").contains("opaque-one"));

    std::fs::write(&path, "{ half").unwrap();
    let half = first.current();
    assert_ne!(first, half, "an unreadable file is checked, not assumed");
    assert!(half.still_current() && !half.temporarily_unavailable());

    write(serde_json::json!({"login": {"person": "opaque-other"}}));
    assert_ne!(first, first.current());
    std::fs::remove_file(&path).unwrap();
    assert_eq!(missing, first.current());
    assert!(
        !first.lost_required_file(&first.current()),
        "settings are not a sign-in"
    );
}

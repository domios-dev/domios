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
    assert!(!missing.permits_refresh_to(&created));
    assert!(created.still_current());

    std::fs::write(&auth, b"opaque-longer-credential").unwrap();
    let updated = stamp_in(dir.path(), &files);
    assert_ne!(created, updated);
    assert!(created.permits_refresh_to(&updated));
    assert!(!created.still_current());

    std::fs::remove_file(&auth).unwrap();
    assert_eq!(stamp_in(dir.path(), &files), missing);
    assert!(!updated.permits_refresh_to(&missing));

    std::fs::create_dir(&auth).unwrap();
    let unavailable = updated.current();
    assert!(!updated.permits_refresh_to(&unavailable));
    assert!(!unavailable.still_current());
}

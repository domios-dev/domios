use super::{Cache, ModelFiles};

#[test]
fn embedder_candidates_pinned_snapshot_cache_needs_no_ref_and_cannot_follow_another_revision() {
    const REVISION: &str = "614241f622f53c4eeff9890bdc4f31cfecc418b3";
    let directory = tempfile::tempdir().unwrap();
    let files = ModelFiles {
        cache: Cache::new(directory.path().to_path_buf()),
        revision: REVISION,
    };
    let repo = "intfloat/multilingual-e5-small";
    let snapshot = directory
        .path()
        .join("models--intfloat--multilingual-e5-small/snapshots")
        .join(REVISION);
    std::fs::create_dir_all(&snapshot).unwrap();
    let config = snapshot.join("config.json");
    std::fs::write(&config, r#"{"hidden_size":384}"#).unwrap();
    assert_eq!(files.cached(repo, "config.json"), Some(config));
    files
        .cache
        .repo(files.repo(repo))
        .create_ref("another-revision")
        .unwrap();
    assert_eq!(files.cached(repo, "model.safetensors"), None);
    let wrong = ModelFiles {
        cache: Cache::new(directory.path().to_path_buf()),
        revision: "0000000000000000000000000000000000000000",
    };
    wrong
        .cache
        .repo(wrong.repo(repo))
        .create_ref(REVISION)
        .unwrap();
    assert_eq!(wrong.cached(repo, "config.json"), None);
}

#[test]
fn model_cache_dir_shares_dev_cache_and_keeps_prod_separate() {
    use std::ffi::OsString;
    use std::path::PathBuf;

    let home = PathBuf::from("/machine/home");
    let dev_path = crate::resolve_model_cache_dir(None, Some(home.clone()), true);
    assert_eq!(dev_path, home.join(".domios-dev").join("fastembed_cache"));

    let prod_path = crate::resolve_model_cache_dir(None, Some(home.clone()), false);
    assert_eq!(prod_path, home.join(".domios").join("fastembed_cache"));
    assert_ne!(dev_path, prod_path);

    let explicit = crate::resolve_model_cache_dir(
        Some(OsString::from("/custom/embed")),
        Some(home.clone()),
        true,
    );
    assert_eq!(explicit, PathBuf::from("/custom/embed"));

    let empty_override =
        crate::resolve_model_cache_dir(Some(OsString::from("")), Some(home.clone()), true);
    assert_eq!(
        empty_override,
        home.join(".domios-dev").join("fastembed_cache")
    );
}

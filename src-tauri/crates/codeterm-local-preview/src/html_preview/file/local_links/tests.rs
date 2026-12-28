use super::*;

#[test]
fn network_and_device_link_targets_never_reach_the_target_opener() {
    let mut opened = Vec::new();
    for target in [
        r"\\server\share",
        "//server/share",
        r"\\?\UNC\server\share",
        r"\\.\PhysicalDrive0",
        r"\\?\GLOBALROOT\Device\HarddiskVolume1",
        r"/\server\share",
    ] {
        let result = with_local_target(
            Path::new(target),
            Path::new("/ordinary"),
            Path::new("report.md"),
            |path| {
                opened.push(path.to_path_buf());
                Ok(())
            },
        );
        assert!(result.is_err(), "{target}");
    }
    assert!(
        opened.is_empty(),
        "a refused target must never be resolved or opened"
    );
}

#[test]
fn ordinary_local_link_targets_keep_relative_parent_semantics() {
    #[cfg(windows)]
    let root = Path::new("C:/ordinary/nested");
    #[cfg(not(windows))]
    let root = Path::new("/ordinary/nested");
    let resolved = with_local_target(
        Path::new("../target"),
        root,
        Path::new("report.md"),
        |path| Ok(path.to_path_buf()),
    )
    .unwrap();
    assert_eq!(resolved, root.parent().unwrap().join("target/report.md"));
}

#[cfg(target_os = "macos")]
#[test]
fn macos_system_directory_links_keep_their_local_destinations() {
    for path in [Path::new("/tmp"), Path::new("/var")] {
        assert_eq!(
            resolve_local_path(path).unwrap(),
            path.canonicalize().unwrap()
        );
    }
}

#[cfg(unix)]
#[test]
fn resolves_a_local_link_chain_without_following_a_network_target() {
    let temp = tempfile::tempdir().unwrap();
    let root = crate::html_preview::preview_test_root(temp.path());
    std::fs::create_dir(root.join("target")).unwrap();
    let file = root.join("target/report.md");
    std::fs::write(&file, "opaque").unwrap();
    std::os::unix::fs::symlink("target", root.join("first")).unwrap();
    std::os::unix::fs::symlink("first", root.join("second")).unwrap();
    assert_eq!(
        resolve_local_path(&root.join("second/report.md")).unwrap(),
        file
    );
    std::os::unix::fs::symlink("//server/share", root.join("network")).unwrap();
    assert!(resolve_local_path(&root.join("network/report.md"))
        .unwrap_err()
        .to_string()
        .contains("Network and device"));
}

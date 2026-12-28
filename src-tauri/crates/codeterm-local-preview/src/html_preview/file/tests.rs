use super::*;
use std::io::Write;

#[test]
fn rejects_traversal_network_device_and_ads_paths() {
    for raw in [
        "relative.md",
        "/tmp/../x.md",
        "/tmp/./x.md",
        "//server/share/x.md",
        r"\\server\share\x.md",
        r"/\server\share\x.md",
        r"\/server/share/x.md",
        r"\\?\C:\x.md",
        r"\\.\C:\x.md",
        "/tmp/x.md:stream",
        "/tmp/NUL.txt",
        "/tmp/COM1.md",
        "/tmp/CONIN$.md",
        "/tmp/COM\u{00b9}.md",
        "file://server/share/x.md",
        "file:////server/share/x.md",
        "file:///%2Fserver/share/x.md",
        "file:///tmp/%2e%2e/x.md",
        "file:///tmp/%00x.md",
        "file:///tmp/%zz.md",
        "/B:/rendom-lane-results/../private.md",
    ] {
        assert!(checked_path(raw).is_err(), "{raw}");
    }
}

#[test]
fn normalizes_local_file_urls_before_validating_disk_paths() {
    #[cfg(windows)]
    for (raw, expected) in [
        ("/B:/report%20final.png", "B:/report%20final.png"),
        ("B:/100%.png", "B:/100%.png"),
    ] {
        assert_eq!(checked_path(raw).unwrap(), PathBuf::from(expected));
    }
    #[cfg(windows)]
    for raw in [
        "/B:/rendom-lane-results/compare ink.png",
        "file:///B:/rendom-lane-results/compare%20ink.png",
        "file://localhost/B:/rendom-lane-results/compare%20ink.png",
    ] {
        assert_eq!(
            checked_path(raw).unwrap(),
            PathBuf::from("B:/rendom-lane-results/compare ink.png")
        );
    }
    #[cfg(not(windows))]
    assert_eq!(
        checked_path("file:///tmp/compare%20ink.png").unwrap(),
        checked_path("/tmp/compare ink.png").unwrap()
    );
    #[cfg(windows)]
    let escaped = "file:///B:/tmp/compare%2520ink.png";
    #[cfg(not(windows))]
    let escaped = "file:///tmp/compare%2520ink.png";
    assert!(checked_path(escaped)
        .unwrap()
        .to_string_lossy()
        .contains("compare%20ink.png"));
}

#[test]
fn reads_are_bounded_even_when_the_open_file_grows() {
    let temp = tempfile::tempdir().unwrap();
    let path = crate::html_preview::preview_test_root(temp.path()).join("grow.txt");
    std::fs::write(&path, b"small").unwrap();
    let mut source = PreviewSource::open(path.to_str().unwrap(), &|_, _| Ok(())).unwrap();
    File::options()
        .append(true)
        .open(&path)
        .unwrap()
        .write_all(&[b'x'; 100])
        .unwrap();
    assert!(source.read(8).unwrap_err().contains("exceeds"));
}

#[test]
fn refuses_hardlink_aliases() {
    let temp = tempfile::tempdir().unwrap();
    let root = crate::html_preview::preview_test_root(temp.path());
    let original = root.join("original.txt");
    let alias = root.join("alias.txt");
    std::fs::write(&original, "opaque").unwrap();
    std::fs::hard_link(&original, &alias).unwrap();
    assert!(PreviewSource::open(alias.to_str().unwrap(), &|_, _| Ok(())).is_err());
}

#[test]
fn opened_handle_cannot_be_redirected_by_replacing_the_path() {
    let temp = tempfile::tempdir().unwrap();
    let root = crate::html_preview::preview_test_root(temp.path());
    let path = root.join("read.txt");
    std::fs::write(&path, "original").unwrap();
    let mut source = PreviewSource::open(path.to_str().unwrap(), &|_, _| Ok(())).unwrap();
    #[cfg(unix)]
    {
        std::fs::rename(&path, root.join("old.txt")).unwrap();
        std::fs::write(&path, "replacement").unwrap();
    }
    #[cfg(windows)]
    assert!(std::fs::rename(&path, root.join("old.txt")).is_err());
    assert_eq!(source.read(100).unwrap(), b"original");
}

#[cfg(unix)]
#[test]
fn refuses_symlink_file_and_ancestor_escapes() {
    let temp = tempfile::tempdir().unwrap();
    let root = crate::html_preview::preview_test_root(temp.path());
    std::fs::create_dir(root.join("target")).unwrap();
    std::fs::write(root.join("target/read.txt"), "opaque").unwrap();
    std::os::unix::fs::symlink(root.join("target"), root.join("alias")).unwrap();
    std::os::unix::fs::symlink(root.join("target/read.txt"), root.join("file.txt")).unwrap();
    for path in [root.join("alias/read.txt"), root.join("file.txt")] {
        assert!(PreviewSource::open(path.to_str().unwrap(), &|_, _| Ok(())).is_err());
    }
}

#[test]
fn guard_refuses_before_canonicalization_or_file_access() {
    let temp = tempfile::tempdir().unwrap();
    let path = crate::html_preview::preview_test_root(temp.path()).join("missing.txt");
    let error = PreviewSource::open(path.to_str().unwrap(), &|_, canonical| {
        assert!(canonical.is_none());
        Err("reference refusal".into())
    })
    .err()
    .unwrap();
    assert_eq!(error, "reference refusal");
}

#[cfg(windows)]
#[test]
fn an_opened_handle_is_compared_with_the_path_that_was_checked() {
    let temp = tempfile::tempdir().unwrap();
    let checked = temp.path().join("checked.txt");
    let swapped = temp.path().join("swapped.txt");
    for path in [&checked, &swapped] {
        std::fs::write(path, "opaque").unwrap();
    }
    let file = File::open(&checked).unwrap();
    assert_eq!(opened_path(&file).unwrap(), checked.canonicalize().unwrap());
    assert_ne!(opened_path(&file).unwrap(), swapped.canonicalize().unwrap());
}

#[cfg(not(windows))]
#[test]
fn a_drive_shaped_unix_directory_stays_on_the_file_hosts_filesystem() {
    assert_eq!(
        checked_path("/B:/report%20final.png").unwrap(),
        PathBuf::from("/B:/report%20final.png")
    );
    assert_eq!(
        checked_path("file:///B:/report%20final.png").unwrap(),
        PathBuf::from("/B:/report final.png")
    );
}

#[cfg(windows)]
#[test]
fn only_sync_client_tags_are_not_links() {
    for cloud in [
        0x9000_001A,
        0x9000_101A,
        0x9000_601A,
        0x9000_F01A,
        0x8000_0021,
    ] {
        assert!(is_cloud_tag(cloud), "{cloud:#x}");
    }
    // Symlink, junction, WSL link, app alias.
    for link in [0xA000_000C, 0xA000_0003, 0xA000_001D, 0x8000_001B] {
        assert!(!is_cloud_tag(link), "{link:#x}");
    }
}

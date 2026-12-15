use super::*;

#[test]
fn every_supported_computer_has_its_own_pinned_checksum() {
    let mut seen = std::collections::HashSet::new();
    for os in ["windows", "macos", "linux"] {
        for arch in ["x86_64", "aarch64"] {
            let (release, loader) = build(os, arch).unwrap();
            assert_eq!(release.sha256.len(), 64);
            assert!(release.sha256.bytes().all(|byte| byte.is_ascii_hexdigit()));
            assert!(seen.insert(release.sha256), "{os} {arch}");
            assert_eq!(loader.is_some(), os == "linux");
        }
    }
    assert_eq!(build("freebsd", "x86_64"), None);
}

#[test]
fn a_second_start_follows_the_running_download_and_gets_its_result() {
    for result in [Ok(PathBuf::from("node")), Err(Failure::Unsupported)] {
        let slot: Slot = Mutex::new(None);
        let (started, leader_started) = std::sync::mpsc::channel();
        let (joined, follower_joined) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            let (slot, outcome) = (&slot, &result);
            let leader = scope.spawn(move || {
                share(slot, &|_| (), |progress| {
                    progress(40);
                    started.send(()).unwrap();
                    follower_joined.recv().unwrap();
                    outcome.clone()
                })
            });
            leader_started.recv().unwrap();
            let seen = Mutex::new(Vec::new());
            let followed = share(
                slot,
                &|percent| {
                    seen.lock().push(percent);
                    joined.send(()).unwrap();
                },
                |_| panic!("a second download must not start"),
            );
            assert_eq!(*seen.lock(), [40]);
            assert_eq!(followed, result);
            assert_eq!(leader.join().unwrap(), result);
        });
        assert!(slot.lock().is_none());
    }
}

#[test]
fn a_copy_another_domios_published_first_is_used_as_it_is() {
    let root = tempfile::tempdir().unwrap();
    let staged = root.path().join("staged");
    let target = root.path().join("v1").join("node");
    let usable = |path: &Path| std::fs::read(path).is_ok_and(|body| body == b"good");

    std::fs::write(&staged, b"good").unwrap();
    assert_eq!(publish(&staged, &target, &usable).unwrap(), target);
    assert!(!staged.exists());

    std::fs::write(&staged, b"other").unwrap();
    publish(&staged, &target, &usable).unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"good");
}

#[test]
fn only_abandoned_downloads_are_swept() {
    let root = tempfile::tempdir().unwrap();
    let staging = root.path().join(format!("{STAGING}left"));
    let copy = root.path().join(format!("v{VERSION}"));
    std::fs::create_dir(&staging).unwrap();
    std::fs::create_dir(&copy).unwrap();
    sweep(root.path(), SystemTime::now());
    assert!(staging.exists());
    sweep(root.path(), SystemTime::now() + 3 * LIMIT);
    assert!(!staging.exists());
    assert!(copy.exists());
}

#[test]
fn only_the_node_executable_leaves_the_archive() {
    let root = tempfile::tempdir().unwrap();
    let release = |archive: &str| Release {
        archive: archive.into(),
        sha256: "",
    };

    let tarball = root.path().join("node.tar.gz");
    let mut tar = tar::Builder::new(flate2::write::GzEncoder::new(
        File::create(&tarball).unwrap(),
        flate2::Compression::fast(),
    ));
    for (name, body) in [
        ("node-v22.14.0-linux-x64/README.md", b"readme".as_slice()),
        ("node-v22.14.0-linux-x64/bin/node", b"tar node".as_slice()),
    ] {
        let mut header = tar::Header::new_gnu();
        header.set_size(body.len() as u64);
        header.set_mode(0o755);
        header.set_cksum();
        tar.append_data(&mut header, name, body).unwrap();
    }
    tar.into_inner().unwrap().finish().unwrap();

    let target = root.path().join("node");
    extract(
        &tarball,
        &release("node-v22.14.0-linux-x64.tar.gz"),
        &target,
    )
    .unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"tar node");
    assert!(extract(
        &tarball,
        &release("node-v22.14.0-darwin-x64.tar.gz"),
        &target
    )
    .is_err());
    assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 2);
}

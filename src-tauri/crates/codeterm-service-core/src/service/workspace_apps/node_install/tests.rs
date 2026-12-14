use super::*;

#[test]
fn release_list_yields_only_the_build_for_this_computer() {
    let sha = "a1".repeat(32);
    let sums = format!(
        "{other}  node-v22.14.0-darwin-arm64.tar.gz\n{other}  node-v22.14.0-win-x64.7z\n{sha}  node-v22.14.0-win-x64.zip\n{other}  win-x64/node.exe\n",
        other = "b2".repeat(32),
    );
    assert_eq!(
        release(&sums, "win-x64.zip"),
        Some(Release {
            version: "22.14.0".into(),
            archive: "node-v22.14.0-win-x64.zip".into(),
            sha256: sha,
        })
    );
    assert_eq!(release(&sums, "linux-x64.tar.gz"), None);
    assert_eq!(
        release("short  node-v22.14.0-win-x64.zip", "win-x64.zip"),
        None
    );
    assert_eq!(archive_suffix("freebsd", "x86_64"), None);
}

#[test]
fn only_the_node_executable_leaves_the_archive() {
    let root = tempfile::tempdir().unwrap();
    let release = |archive: &str| Release {
        version: "22.14.0".into(),
        archive: archive.into(),
        sha256: String::new(),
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

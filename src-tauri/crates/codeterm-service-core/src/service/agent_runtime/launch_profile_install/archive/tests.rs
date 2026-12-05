use super::*;
use std::sync::atomic::AtomicBool;

#[test]
fn rejects_unsafe_and_conflicting_paths_and_bounded_entries() {
    for name in [
        "../escape",
        "/absolute",
        "dir/../escape",
        "C:/escape",
        "dir\\escape",
        "NUL",
        "dir/name.",
    ] {
        assert!(relative(name).is_err(), "{name}");
    }
    let mut entries = Entries::new();
    entries.add("Dir/a", 1).unwrap();
    assert!(entries.add("dir/b", 1).is_err());
    assert!(Entries::new().add("huge", MAX_ENTRY + 1).is_err());
}

#[test]
fn tar_retains_adjacent_resources_and_tree_integrity() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("fixture.tar");
    let mut builder = tar::Builder::new(File::create(&path).unwrap());
    for (name, data) in [
        ("bin/agent", &b"executable"[..]),
        ("bin/resource", &b"resource"[..]),
    ] {
        let mut header = tar::Header::new_gnu();
        header.set_size(data.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        builder.append_data(&mut header, name, data).unwrap();
    }
    builder.finish().unwrap();
    let tree = temp.path().join("tree");
    fs::create_dir(&tree).unwrap();
    extract(&path, &tree, "/fixture.tar", &AtomicBool::new(false)).unwrap();
    assert_eq!(fs::read(tree.join("bin/resource")).unwrap(), b"resource");
    let before = tree_hash(&tree).unwrap();
    fs::write(tree.join("bin/resource"), b"changed").unwrap();
    assert_ne!(before, tree_hash(&tree).unwrap());
}

#[test]
fn tar_links_are_refused() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("fixture.tar");
    let mut builder = tar::Builder::new(File::create(&path).unwrap());
    let mut header = tar::Header::new_gnu();
    header.set_entry_type(tar::EntryType::Symlink);
    header.set_size(0);
    header.set_mode(0o777);
    header.set_link_name("../outside").unwrap();
    header.set_cksum();
    builder.append_data(&mut header, "link", &b""[..]).unwrap();
    builder.finish().unwrap();
    let tree = temp.path().join("tree");
    fs::create_dir(&tree).unwrap();
    assert!(extract(&path, &tree, "/fixture.tar", &AtomicBool::new(false)).is_err());
    assert!(!temp.path().join("outside").exists());
}

#[test]
fn zip_retains_resource_and_rejects_traversal_and_corruption() {
    use zip::write::SimpleFileOptions;
    for (name, accepted) in [("bin/resource", true), ("../escape", false)] {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("fixture.zip");
        let mut writer = zip::ZipWriter::new(File::create(&path).unwrap());
        writer
            .start_file(name, SimpleFileOptions::default())
            .unwrap();
        writer.write_all(b"resource").unwrap();
        writer.finish().unwrap();
        let tree = temp.path().join("tree");
        fs::create_dir(&tree).unwrap();
        assert_eq!(
            extract(&path, &tree, "/fixture.zip", &AtomicBool::new(false)).is_ok(),
            accepted
        );
        assert!(!temp.path().join("escape").exists());
        if accepted {
            assert_eq!(fs::read(tree.join(name)).unwrap(), b"resource");
        }
    }
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("bad.zip");
    fs::write(&path, b"not a zip").unwrap();
    assert!(extract(&path, temp.path(), "/bad.zip", &AtomicBool::new(false)).is_err());
}

#[test]
fn cancelled_archive_refuses_before_writing() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("fixture.tar");
    let mut builder = tar::Builder::new(File::create(&path).unwrap());
    let mut header = tar::Header::new_gnu();
    header.set_size(1);
    header.set_mode(0o644);
    header.set_cksum();
    builder.append_data(&mut header, "file", &b"x"[..]).unwrap();
    builder.finish().unwrap();
    let tree = temp.path().join("tree");
    fs::create_dir(&tree).unwrap();
    assert!(extract(&path, &tree, "/fixture.tar", &AtomicBool::new(true)).is_err());
    assert!(!tree.join("file").exists());
}

#[test]
fn pax_paths_are_applied_and_unsafe_overrides_are_rejected() {
    let mut records = tar::Builder::new(Vec::new());
    records
        .append_pax_extensions([("path", &b"bin/resource"[..])])
        .unwrap();
    let mut header = tar::Header::new_gnu();
    header.set_size(1);
    header.set_mode(0o644);
    header.set_cksum();
    records
        .append_data(&mut header, "placeholder", &b"x"[..])
        .unwrap();
    let data = records.into_inner().unwrap();
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("fixture.tar");
    fs::write(&path, data).unwrap();
    let tree = temp.path().join("tree");
    fs::create_dir(&tree).unwrap();
    extract(&path, &tree, "/fixture.tar", &AtomicBool::new(false)).unwrap();
    assert_eq!(fs::read(tree.join("bin/resource")).unwrap(), b"x");
    assert!(pax_path(b"18 path=../escape\n").is_ok_and(|value| relative(&value.unwrap()).is_err()));
    assert!(pax_path(b"10 size=1\n").is_err());
}

#[test]
fn gnu_long_name_is_checked_and_retained() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("fixture.tar");
    let mut builder = tar::Builder::new(File::create(&path).unwrap());
    let name = b"bin/long-resource\0";
    let mut meta = tar::Header::new_gnu();
    meta.set_entry_type(tar::EntryType::GNULongName);
    meta.set_size(name.len() as u64);
    meta.set_mode(0o644);
    meta.set_cksum();
    builder
        .append_data(&mut meta, "././@LongLink", &name[..])
        .unwrap();
    let mut header = tar::Header::new_gnu();
    header.set_size(1);
    header.set_mode(0o644);
    header.set_cksum();
    builder
        .append_data(&mut header, "placeholder", &b"x"[..])
        .unwrap();
    builder.finish().unwrap();
    let tree = temp.path().join("tree");
    fs::create_dir(&tree).unwrap();
    extract(&path, &tree, "/fixture.tar", &AtomicBool::new(false)).unwrap();
    assert_eq!(fs::read(tree.join("bin/long-resource")).unwrap(), b"x");
}

#[test]
fn truncated_gzip_stream_is_rejected() {
    let mut tar = tar::Builder::new(Vec::new());
    let mut header = tar::Header::new_gnu();
    header.set_size(1);
    header.set_mode(0o644);
    header.set_cksum();
    tar.append_data(&mut header, "file", &b"x"[..]).unwrap();
    let bytes = tar.into_inner().unwrap();
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    encoder.write_all(&bytes).unwrap();
    let mut compressed = encoder.finish().unwrap();
    compressed.truncate(compressed.len() - 8);
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("bad.tar.gz");
    fs::write(&path, compressed).unwrap();
    let tree = temp.path().join("tree");
    fs::create_dir(&tree).unwrap();
    assert!(extract(&path, &tree, "/bad.tar.gz", &AtomicBool::new(false)).is_err());
}

#[test]
fn concatenated_gzip_members_preserve_adjacent_resource() {
    use flate2::{write::GzEncoder, Compression};
    let mut archive = tar::Builder::new(Vec::new());
    for (name, bytes) in [
        ("bin/agent", &b"executable"[..]),
        ("bin/resource", &b"resource"[..]),
    ] {
        let mut header = tar::Header::new_gnu();
        header.set_size(bytes.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        archive.append_data(&mut header, name, bytes).unwrap();
    }
    let bytes = archive.into_inner().unwrap();
    let mut joined = Vec::new();
    for chunk in [&bytes[..1024], &bytes[1024..]] {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(chunk).unwrap();
        joined.extend(encoder.finish().unwrap());
    }
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("members.tar.gz");
    fs::write(&path, joined).unwrap();
    let tree = temp.path().join("tree");
    fs::create_dir(&tree).unwrap();
    extract(&path, &tree, "/members.tar.gz", &AtomicBool::new(false)).unwrap();
    assert_eq!(fs::read(tree.join("bin/agent")).unwrap(), b"executable");
    assert_eq!(fs::read(tree.join("bin/resource")).unwrap(), b"resource");
}

use std::fs;

use tempfile::tempdir;

use super::{
    copy_dropped_files_to_inbox, sanitize_inbox_basename, DropError, DropPolicy, APP_INBOX_DIR_NAME,
};

#[test]
fn inbox_naming_sanitizes_reserved_names_and_handles_collisions() {
    assert_eq!(
        sanitize_inbox_basename("NUL.txt"),
        ("file".to_string(), Some("txt".to_string()))
    );
    assert_eq!(sanitize_inbox_basename("CON"), ("file".to_string(), None));
    assert_eq!(
        sanitize_inbox_basename("COM1.mp4"),
        ("file".to_string(), Some("mp4".to_string()))
    );
    assert_eq!(
        sanitize_inbox_basename("LPT1 .txt"),
        ("file".to_string(), Some("txt".to_string()))
    );
    assert_eq!(
        sanitize_inbox_basename("lpt1 .foo.mp4"),
        ("file".to_string(), Some("mp4".to_string()))
    );
    assert_eq!(
        sanitize_inbox_basename("con..txt"),
        ("file".to_string(), Some("txt".to_string()))
    );
    assert_eq!(
        sanitize_inbox_basename("NUL . .mp4"),
        ("file".to_string(), Some("mp4".to_string()))
    );
    assert_eq!(
        sanitize_inbox_basename("../../evil:clip?.MP4"),
        ("evil_clip_".to_string(), Some("mp4".to_string()))
    );

    let tmp = tempdir().expect("tempdir");
    let src_dir_a = tmp.path().join("src-a");
    let src_dir_b = tmp.path().join("src-b");
    let inbox = tmp.path().join("app").join(APP_INBOX_DIR_NAME);
    fs::create_dir_all(&src_dir_a).unwrap();
    fs::create_dir_all(&src_dir_b).unwrap();

    let file_a = src_dir_a.join("clip.mp4");
    let file_b = src_dir_b.join("clip.mp4");
    fs::write(&file_a, b"first-video").unwrap();
    fs::write(&file_b, b"second-video-longer").unwrap();

    let policy = DropPolicy {
        max_drop_bytes: 1024 * 1024,
        max_files: 10,
    };

    let mut progress_events = Vec::new();
    let batch1 = copy_dropped_files_to_inbox(
        &inbox,
        APP_INBOX_DIR_NAME,
        &[file_a.clone(), file_b.clone()],
        &policy,
        "drop-1",
        |ev| progress_events.push(ev),
    )
    .expect("first batch should succeed");

    assert_eq!(batch1.len(), 2);
    assert_eq!(batch1[0].path, ".domios-inbox/clip.mp4");
    assert_eq!(batch1[0].name, "clip.mp4");
    assert_eq!(batch1[0].size, 11);
    assert_eq!(batch1[0].mime, "video/mp4");
    assert_eq!(batch1[1].path, ".domios-inbox/clip-2.mp4");
    assert_eq!(batch1[1].name, "clip.mp4");
    assert_eq!(batch1[1].size, 19);
    assert_eq!(batch1[1].mime, "video/mp4");

    // Originals remain untouched on disk (copied, never moved or linked).
    assert_eq!(fs::read(&file_a).unwrap(), b"first-video");
    assert_eq!(fs::read(&file_b).unwrap(), b"second-video-longer");

    // A subsequent drop with the same name allocates clip-3.mp4 without overwriting.
    let batch2 = copy_dropped_files_to_inbox(
        &inbox,
        APP_INBOX_DIR_NAME,
        &[file_a.clone()],
        &policy,
        "drop-2",
        |_| {},
    )
    .expect("second batch should succeed");
    assert_eq!(batch2[0].path, ".domios-inbox/clip-3.mp4");
    assert_eq!(fs::read(inbox.join("clip.mp4")).unwrap(), b"first-video");
    assert_eq!(
        fs::read(inbox.join("clip-2.mp4")).unwrap(),
        b"second-video-longer"
    );
    assert_eq!(fs::read(inbox.join("clip-3.mp4")).unwrap(), b"first-video");

    // Progress events include copying and done reaching total bytes.
    assert!(progress_events.iter().any(|ev| ev.phase == "copying"));
    let last = progress_events.last().expect("done event");
    assert_eq!(last.phase, "done");
    assert_eq!(last.bytes_copied, 30);
    assert_eq!(last.total_bytes, 30);
}

#[test]
fn refuses_drop_exceeding_size_cap_without_writing_files() {
    let tmp = tempdir().expect("tempdir");
    let src_dir = tmp.path().join("src");
    let inbox = tmp.path().join("app").join(APP_INBOX_DIR_NAME);
    fs::create_dir_all(&src_dir).unwrap();

    let img = src_dir.join("poster.png");
    let vid = src_dir.join("movie.mp4");
    fs::write(&img, vec![1u8; 600]).unwrap();
    fs::write(&vid, vec![2u8; 600]).unwrap();

    let tight_policy = DropPolicy {
        max_drop_bytes: 1000,
        max_files: 10,
    };

    let err = copy_dropped_files_to_inbox(
        &inbox,
        APP_INBOX_DIR_NAME,
        &[img.clone(), vid.clone()],
        &tight_policy,
        "drop-over",
        |_| {},
    )
    .expect_err("drop exceeding cap must be refused");

    assert_eq!(
        err,
        DropError::SizeCapExceeded {
            total_bytes: 1200,
            max_bytes: 1000,
        }
    );
    assert_eq!(err.code(), "drop_size_cap_exceeded");
    assert!(!inbox.exists(), "inbox must not be created on cap refusal");

    // Exact boundary succeeds.
    let exact_policy = DropPolicy {
        max_drop_bytes: 1200,
        max_files: 10,
    };
    let ok = copy_dropped_files_to_inbox(
        &inbox,
        APP_INBOX_DIR_NAME,
        &[img, vid],
        &exact_policy,
        "drop-exact",
        |_| {},
    )
    .expect("exact cap boundary should succeed");
    assert_eq!(ok.len(), 2);
}

#[test]
fn refuses_dropped_directories_explicitly_without_copying() {
    let tmp = tempdir().expect("tempdir");
    let src_dir = tmp.path().join("src");
    let folder = src_dir.join("footage-folder");
    let file = src_dir.join("still.png");
    let inbox = tmp.path().join("app").join(APP_INBOX_DIR_NAME);
    fs::create_dir_all(&folder).unwrap();
    fs::write(&file, b"png-bytes").unwrap();

    let policy = DropPolicy::default();
    let err = copy_dropped_files_to_inbox(
        &inbox,
        APP_INBOX_DIR_NAME,
        &[file, folder],
        &policy,
        "drop-dir",
        |_| {},
    )
    .expect_err("directory drop must be refused");

    assert_eq!(
        err,
        DropError::DirectoryNotAllowed {
            name: "footage-folder".to_string(),
        }
    );
    assert_eq!(err.code(), "directory_not_allowed");
    assert!(
        !inbox.exists(),
        "no files may be written when directory is refused"
    );
}

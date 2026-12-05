use super::*;
use std::io::Write;
use std::sync::atomic::{AtomicU64, Ordering};

static NEXT: AtomicU64 = AtomicU64::new(0);

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "domios-extract-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn archive(root: &Path, write: impl FnOnce(&mut zip::ZipWriter<std::fs::File>)) -> PathBuf {
    let path = root.join("archive.zip");
    let mut writer = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
    write(&mut writer);
    writer.finish().unwrap();
    path
}

#[test]
fn rejects_traversal_and_reserved_paths() {
    for path in [
        "../escape",
        "/absolute",
        "a/../../escape",
        "a\\escape",
        "CON/file",
        "a:stream",
    ] {
        assert!(safe_path(path).is_err(), "{path}");
    }
    assert_eq!(
        safe_path("chrome/bin").unwrap(),
        PathBuf::from("chrome/bin")
    );
}

#[test]
fn extracts_files_and_stops_before_writing_a_cancelled_archive() {
    let fixture = Fixture::new();
    let path = archive(&fixture.0, |writer| {
        writer
            .start_file("chrome/app", zip::write::SimpleFileOptions::default())
            .unwrap();
        writer.write_all(b"contents").unwrap();
    });
    let destination = fixture.0.join("result");
    std::fs::create_dir(&destination).unwrap();
    assert!(extract_zip_file(&path, &destination, || true).is_err());
    assert!(!destination.join("chrome/app").exists());
    extract_zip_file(&path, &destination, || false).unwrap();
    assert_eq!(
        std::fs::read(destination.join("chrome/app")).unwrap(),
        b"contents"
    );
    assert!(extract_zip_file(&path, &destination, || false).is_err());
}

#[cfg(unix)]
#[test]
fn refuses_links_that_escape_and_accepts_internal_links() {
    let fixture = Fixture::new();
    let path = archive(&fixture.0, |writer| {
        writer
            .add_symlink("escape", "..", zip::write::SimpleFileOptions::default())
            .unwrap();
    });
    let destination = fixture.0.join("result");
    std::fs::create_dir(&destination).unwrap();
    assert!(extract_zip_file(&path, &destination, || false).is_err());
    assert!(std::fs::symlink_metadata(destination.join("escape")).is_err());
    std::fs::remove_dir_all(&destination).unwrap();
    std::fs::remove_file(&path).unwrap();
    let path = archive(&fixture.0, |writer| {
        writer
            .start_file("folder/real", zip::write::SimpleFileOptions::default())
            .unwrap();
        writer.write_all(b"ok").unwrap();
        writer
            .add_symlink(
                "folder/link",
                "current",
                zip::write::SimpleFileOptions::default(),
            )
            .unwrap();
        writer
            .add_symlink(
                "folder/current",
                "real",
                zip::write::SimpleFileOptions::default(),
            )
            .unwrap();
    });
    std::fs::create_dir(&destination).unwrap();
    extract_zip_file(&path, &destination, || false).unwrap();
    assert_eq!(
        std::fs::read(destination.join("folder/link")).unwrap(),
        b"ok"
    );
}

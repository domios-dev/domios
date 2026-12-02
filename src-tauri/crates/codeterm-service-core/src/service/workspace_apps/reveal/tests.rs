use std::fs;
use std::path::Path;

use tempfile::tempdir;

use super::{admit_reveal_path, AppRevealRoots, RevealPathError};

fn create_symlink(original: &Path, link: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(original, link).is_ok()
    }
    #[cfg(windows)]
    {
        if original.is_dir() {
            std::os::windows::fs::symlink_dir(original, link).is_ok()
        } else {
            std::os::windows::fs::symlink_file(original, link).is_ok()
        }
    }
}

#[test]
fn accepts_files_inside_workspace_app_data_and_granted_library_roots() {
    let tmp = tempdir().expect("tempdir");
    let ws_root = tmp.path().join("workspace");
    let data_root = tmp.path().join("apps-data").join("video-studio");
    let lib_root = tmp.path().join("granted-library");
    fs::create_dir_all(ws_root.join("clips")).unwrap();
    fs::create_dir_all(data_root.join("cache")).unwrap();
    fs::create_dir_all(lib_root.join("footage")).unwrap();

    let ws_file = ws_root.join("clips").join("take1.mp4");
    let data_file = data_root.join("cache").join("thumb.png");
    let lib_file = lib_root.join("footage").join("raw.mov");
    fs::write(&ws_file, b"mp4").unwrap();
    fs::write(&data_file, b"png").unwrap();
    fs::write(&lib_file, b"mov").unwrap();

    let roots = AppRevealRoots {
        workspace_roots: vec![ws_root.clone()],
        app_data_dirs: vec![data_root.clone()],
        library_roots: vec![lib_root.clone()],
    };

    let admitted_ws_abs = admit_reveal_path(ws_file.to_str().unwrap(), &roots).expect("ws abs");
    assert_eq!(
        admitted_ws_abs.canonicalize().unwrap(),
        ws_file.canonicalize().unwrap()
    );

    let admitted_ws_rel = admit_reveal_path("clips/take1.mp4", &roots).expect("ws rel");
    assert_eq!(
        admitted_ws_rel.canonicalize().unwrap(),
        ws_file.canonicalize().unwrap()
    );

    let admitted_data = admit_reveal_path(data_file.to_str().unwrap(), &roots).expect("data abs");
    assert_eq!(
        admitted_data.canonicalize().unwrap(),
        data_file.canonicalize().unwrap()
    );

    let admitted_lib = admit_reveal_path(lib_file.to_str().unwrap(), &roots).expect("lib abs");
    assert_eq!(
        admitted_lib.canonicalize().unwrap(),
        lib_file.canonicalize().unwrap()
    );
}

#[test]
fn refuses_parent_traversal_different_root_and_directories() {
    let tmp = tempdir().expect("tempdir");
    let ws_root = tmp.path().join("app-a");
    let other_root = tmp.path().join("app-b");
    fs::create_dir_all(ws_root.join("sub")).unwrap();
    fs::create_dir_all(&other_root).unwrap();

    let secret = other_root.join("secret.txt");
    fs::write(&secret, b"secret").unwrap();

    let roots = AppRevealRoots {
        workspace_roots: vec![ws_root.clone()],
        ..Default::default()
    };

    // Relative .. traversal
    assert!(matches!(
        admit_reveal_path("../app-b/secret.txt", &roots),
        Err(RevealPathError::InvalidPath(_))
    ));
    // Absolute path containing ..
    let abs_traversal = format!("{}/../app-b/secret.txt", ws_root.display());
    assert!(matches!(
        admit_reveal_path(&abs_traversal, &roots),
        Err(RevealPathError::InvalidPath(_))
    ));
    // Different root (existing file)
    assert!(matches!(
        admit_reveal_path(secret.to_str().unwrap(), &roots),
        Err(RevealPathError::OutsideRoots(_))
    ));
    // Different root (nonexistent file must still return OutsideRoots, not NotFound)
    let missing_other = other_root.join("does-not-exist.txt");
    assert!(matches!(
        admit_reveal_path(missing_other.to_str().unwrap(), &roots),
        Err(RevealPathError::OutsideRoots(_))
    ));
    // Missing file inside own root returns NotFound
    let missing_inside = ws_root.join("missing.mp4");
    assert!(matches!(
        admit_reveal_path(missing_inside.to_str().unwrap(), &roots),
        Err(RevealPathError::NotFound(_))
    ));
    // Directory inside own root is refused (reveal regular files only)
    let subdir = ws_root.join("sub");
    assert!(matches!(
        admit_reveal_path(subdir.to_str().unwrap(), &roots),
        Err(RevealPathError::InvalidPath(_))
    ));
}

#[test]
fn refuses_unc_paths_and_device_names() {
    let tmp = tempdir().expect("tempdir");
    let ws_root = tmp.path().join("app");
    fs::create_dir_all(&ws_root).unwrap();
    let roots = AppRevealRoots {
        workspace_roots: vec![ws_root],
        ..Default::default()
    };

    for forbidden in [
        r"\\server\share\clip.mp4",
        "//server/share/clip.mp4",
        r"\\?\UNC\server\share\clip.mp4",
        r"\\.\NUL",
        r"\\.\PhysicalDrive0",
        r"\\?\C:\Windows\System32\cmd.exe",
        "/dev/null",
        "/dev/zero",
        "CON",
        "NUL",
        "AUX",
        "PRN",
        "COM1",
        "LPT9",
        "NUL.txt",
        "clips/CON.mp4",
        "clips/LPT1 .txt",
        "clips/lpt1 . .txt",
        "clips/con..mp4",
        "clips/NUL .foo.txt",
        "clips/COM9   ",
        "clips/clip.mp4:stream",
        "C:relative.txt",
        "",
        "   ",
    ] {
        assert!(
            matches!(
                admit_reveal_path(forbidden, &roots),
                Err(RevealPathError::InvalidPath(_))
            ),
            "expected InvalidPath for {forbidden:?}"
        );
    }
}

#[test]
fn refuses_symlink_escape_outside_roots() {
    let tmp = tempdir().expect("tempdir");
    let ws_root = tmp.path().join("app");
    let outside = tmp.path().join("outside");
    fs::create_dir_all(&ws_root).unwrap();
    fs::create_dir_all(&outside).unwrap();

    let outside_file = outside.join("private.key");
    fs::write(&outside_file, b"top-secret").unwrap();

    let link_file = ws_root.join("escape.mp4");
    if !create_symlink(&outside_file, &link_file) {
        // Windows without Developer Mode / symlink privilege: verify symlink_dir escape fallback
        // cannot silently pass; skip only if OS refused creating the test symlink itself.
        return;
    }

    let roots = AppRevealRoots {
        workspace_roots: vec![ws_root.clone()],
        ..Default::default()
    };

    assert!(matches!(
        admit_reveal_path(link_file.to_str().unwrap(), &roots),
        Err(RevealPathError::OutsideRoots(_))
    ));
    assert!(matches!(
        admit_reveal_path("escape.mp4", &roots),
        Err(RevealPathError::OutsideRoots(_))
    ));
}

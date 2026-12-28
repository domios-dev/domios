use super::*;

#[test]
fn applications_permission_refusal_preserves_the_running_version_and_names_administrator() {
    let refusal = target_write_error(
        "macos",
        Path::new("/Applications"),
        "Permission denied".into(),
    );
    assert_eq!(refusal, MAC_APPLICATIONS_REFUSAL);
    let result = evaluate_viability(
        100,
        Ok(()),
        Ok(PathBuf::from(
            "/Applications/Domios.app/Contents/MacOS/Domios",
        )),
        Ok(()),
        Ok(1024),
        Some((Err(refusal), Ok(1024))),
    );
    assert_eq!(result.unwrap_err(), MAC_APPLICATIONS_REFUSAL);
    assert_eq!(
        target_write_error("linux", Path::new("/Applications"), "opaque denial".into()),
        "opaque denial"
    );
}

#[test]
fn empty_payload_is_never_viable() {
    let err =
        evaluate_viability(0, Ok(()), Ok(PathBuf::from("/x")), Ok(()), Ok(1024), None).unwrap_err();
    assert!(err.contains("payload is empty"));
}

#[test]
fn unverified_payload_aborts_before_teardown() {
    let err = evaluate_viability(
        10,
        Err("signature mismatch".to_string()),
        Ok(PathBuf::from("/x/codeterm")),
        Ok(()),
        Ok(1024),
        None,
    )
    .unwrap_err();
    assert!(err.contains("installer payload verification failed"));
    assert!(err.contains("signature mismatch"));
}

#[test]
fn unresolved_relaunch_path_aborts_before_teardown() {
    let err = evaluate_viability(
        10,
        Ok(()),
        Err("no current exe".to_string()),
        Ok(()),
        Ok(1024),
        None,
    )
    .unwrap_err();
    assert!(err.contains("relaunch path unresolved"));
    assert!(err.contains("no current exe"));
}

#[test]
fn unwritable_staging_dir_aborts_before_teardown() {
    let err = evaluate_viability(
        10,
        Ok(()),
        Ok(PathBuf::from("/x/codeterm")),
        Err("Permission denied".to_string()),
        Ok(1024),
        None,
    )
    .unwrap_err();
    assert!(err.contains("staging dir not writable"));
    assert!(err.contains("Permission denied"));
}

#[test]
fn insufficient_staging_space_aborts_before_teardown() {
    let err = evaluate_viability(
        1024,
        Ok(()),
        Ok(PathBuf::from("/x/codeterm")),
        Ok(()),
        Ok(1500),
        None,
    )
    .unwrap_err();
    assert!(err.contains("insufficient space in staging dir"));
    assert!(err.contains("2048"));
    assert!(err.contains("1500"));
}

#[test]
fn unwritable_or_full_install_target_aborts_before_teardown() {
    let err = evaluate_viability(
        100,
        Ok(()),
        Ok(PathBuf::from(
            "/Applications/Domios.app/Contents/MacOS/Domios",
        )),
        Ok(()),
        Ok(1024),
        Some((Err("read-only volume".into()), Ok(1024))),
    )
    .unwrap_err();
    assert!(err.contains("install target not writable"));
    assert!(err.contains("read-only volume"));

    let full = evaluate_viability(
        100,
        Ok(()),
        Ok(PathBuf::from(
            "/Applications/Domios.app/Contents/MacOS/Domios",
        )),
        Ok(()),
        Ok(1024),
        Some((Ok(()), Ok(150))),
    )
    .unwrap_err();
    assert!(full.contains("insufficient space in install target"));
    assert!(full.contains("200"));
    assert!(full.contains("150"));
}

#[test]
fn platform_install_target_resolution_covers_macos_linux_and_windows() {
    assert_eq!(
        install_target_dir_for_platform(
            "macos",
            Path::new("/Applications/Domios.app/Contents/MacOS/Domios"),
            None,
        ),
        Some(PathBuf::from("/Applications"))
    );
    assert_eq!(
        install_target_dir_for_platform(
            "linux",
            Path::new("/tmp/.mount_Domios/usr/bin/domios"),
            Some(Path::new("/home/user/Applications/Domios.AppImage")),
        ),
        Some(PathBuf::from("/home/user/Applications"))
    );
    assert_eq!(
        install_target_dir_for_platform("linux", Path::new("/usr/bin/domios"), None),
        None
    );
    assert_eq!(
        install_target_dir_for_platform(
            "windows",
            Path::new("C:\\Program Files\\Domios\\Domios.exe"),
            None,
        ),
        None
    );
}

#[test]
fn all_inputs_ok_is_viable() {
    assert!(evaluate_viability(
        10,
        Ok(()),
        Ok(PathBuf::from("/x/codeterm")),
        Ok(()),
        Ok(1024),
        Some((Ok(()), Ok(1024))),
    )
    .is_ok());
}

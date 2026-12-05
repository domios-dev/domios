use super::*;

#[test]
fn official_checksum_pair_and_length_must_all_match() {
    let data = b"123456789";
    let crc = crc_update(!0, data, &crc_table());
    let digest = Md5::digest(data);
    let mut metadata = Metadata {
        size: "9".into(),
        md5: "JfnnlDI7RTiF9RgfG2JNCw==".into(),
        crc32c: "4waSgw==".into(),
    };
    assert!(checksums_match(9, 9, &digest, crc, &metadata));
    assert!(!checksums_match(8, 9, &digest, crc, &metadata));
    metadata.crc32c = "AAAAAAAA".into();
    assert!(!checksums_match(9, 9, &digest, crc, &metadata));
    metadata.crc32c = "4waSgw==".into();
    metadata.md5 = "AAAAAAAA".into();
    assert!(!checksums_match(9, 9, &digest, crc, &metadata));
}

#[test]
fn version_is_only_four_numeric_url_components() {
    assert!(valid_version("158.0.8127.107"));
    for invalid in [
        "1.2.3",
        "1.2.3.4/../x",
        "1.2.3.4?x",
        "1..3.4",
        "1.2.3.1234567",
    ] {
        assert!(!valid_version(invalid));
    }
}

#[test]
fn install_requires_missing_browser_and_system_choice_switches_to_bundle() {
    assert_eq!(install_choice(BrowserChoice::Auto, false), None);
    assert_eq!(
        install_choice(BrowserChoice::Auto, true),
        Some(BrowserChoice::Auto)
    );
    assert_eq!(
        install_choice(BrowserChoice::System, true),
        Some(BrowserChoice::Bundled)
    );
    assert_eq!(install_choice(BrowserChoice::Custom, true), None);
}

#[test]
fn cancellation_and_activation_have_a_single_winner() {
    let cancelled = InstallCancel::new();
    assert!(cancelled.cancel());
    assert!(!cancelled.commit());
    let committed = InstallCancel::new();
    assert!(committed.commit());
    assert!(!committed.cancel());
}

#[tokio::test]
async fn cancellation_interrupts_a_pending_download() {
    let cancel = InstallCancel::new();
    let mut work = Box::pin(cancellable(
        &cancel,
        tokio::time::Instant::now() + Duration::from_secs(30),
        std::future::pending::<Result<(), String>>(),
    ));
    assert!(futures_util::poll!(work.as_mut()).is_pending());
    assert!(cancel.cancel());
    let result = work.await;
    assert_eq!(result.unwrap_err(), "installation cancelled");
}

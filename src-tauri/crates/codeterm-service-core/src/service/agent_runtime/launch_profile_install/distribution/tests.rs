use super::*;

#[test]
fn binary_bytes_are_verified_before_materialization() {
    let bytes = b"opaque fixture executable";
    let expected = format!("{:x}", Sha256::digest(bytes));
    assert!(verify(bytes, &expected).is_ok());
    assert!(verify(b"tampered", &expected).is_err());
    assert!(verify(bytes, "").is_err());
    assert!(verify(bytes, &"0".repeat(64)).is_err());
}

#[test]
fn binary_download_limits_identify_declared_and_unknown_lengths() {
    let over = MAX_BINARY_DOWNLOAD + 1;
    let declared = check_download_size(Some(over), None).unwrap_err();
    assert!(
        declared.contains(&over.to_string()) && declared.contains(&MAX_BINARY_DOWNLOAD.to_string())
    );
    let streamed = check_download_size(None, Some(over)).unwrap_err();
    assert!(
        streamed.contains("unknown content length")
            && streamed.contains(&over.to_string())
            && streamed.contains(&MAX_BINARY_DOWNLOAD.to_string())
    );
    assert!(check_download_size(None, Some(MAX_BINARY_DOWNLOAD)).is_ok());
}

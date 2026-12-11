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
    let declared = check_download_size(Some(over), None, MAX_BINARY_DOWNLOAD).unwrap_err();
    assert!(
        declared.contains(&over.to_string()) && declared.contains(&MAX_BINARY_DOWNLOAD.to_string())
    );
    let streamed = check_download_size(None, Some(over), MAX_BINARY_DOWNLOAD).unwrap_err();
    assert!(
        streamed.contains("unknown content length")
            && streamed.contains(&over.to_string())
            && streamed.contains(&MAX_BINARY_DOWNLOAD.to_string())
    );
    assert!(check_download_size(None, Some(MAX_BINARY_DOWNLOAD), MAX_BINARY_DOWNLOAD).is_ok());
}

#[tokio::test]
async fn bounded_stream_reports_interruption_and_unknown_length_overflow() {
    let temp = tempfile::tempdir().unwrap();
    let mut output = std::fs::File::create(temp.path().join("download")).unwrap();
    let interrupted =
        futures_util::stream::iter(vec![Ok(bytes::Bytes::from_static(b"abc")), Err(())]);
    assert!(stream_download(interrupted, None, &mut output, 4)
        .await
        .unwrap_err()
        .contains("interrupted"));
    let overflow = futures_util::stream::iter(vec![
        Ok::<_, ()>(bytes::Bytes::from_static(b"abc")),
        Ok(bytes::Bytes::from_static(b"de")),
    ]);
    let error = stream_download(overflow, None, &mut output, 4)
        .await
        .unwrap_err();
    assert!(
        error.contains("observed 5")
            && error.contains("unknown content length")
            && error.contains("limit 4")
    );
    let short = futures_util::stream::iter(vec![Ok::<_, ()>(bytes::Bytes::from_static(b"abc"))]);
    assert!(stream_download(short, Some(4), &mut output, 4)
        .await
        .unwrap_err()
        .contains("declared 4 bytes, observed 3"));
}

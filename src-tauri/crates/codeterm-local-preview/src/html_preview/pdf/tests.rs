use crate::html_preview::{
    preview_test_root, read_local_preview_file_guarded, DOCUMENT_PREVIEW_FILE_LIMIT,
    PDF_PREVIEW_FILE_LIMIT,
};
use base64::Engine as _;

#[test]
fn pdf_header_is_required_for_binary_document_and_metadata() {
    let temp = tempfile::tempdir().unwrap();
    let path = preview_test_root(temp.path()).join("report.PDF");
    let raw = path.to_str().unwrap();
    let bytes = b"%PDF-1.7\n\0binary\n%%EOF";
    std::fs::write(&path, bytes).unwrap();
    let file = read_local_preview_file_guarded(raw, "document", |_, _| Ok(())).unwrap();
    assert_eq!(file.media_type, "application/pdf");
    assert_eq!(
        file.data,
        format!(
            "data:application/pdf;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        )
    );
    let info = read_local_preview_file_guarded(raw, "pdf-info", |_, _| Ok(())).unwrap();
    let info: serde_json::Value = serde_json::from_str(&info.data).unwrap();
    assert_eq!(info["size"], bytes.len() as u64);
    assert_eq!(info["limit"], PDF_PREVIEW_FILE_LIMIT);
    for kind in ["document", "pdf-info"] {
        assert!(read_local_preview_file_guarded(raw, kind, |_, _| {
            Err("Preview path is private".into())
        })
        .is_err());
    }
    std::fs::write(&path, b"plain text renamed to PDF").unwrap();
    for kind in ["document", "pdf-info"] {
        assert!(read_local_preview_file_guarded(raw, kind, |_, _| Ok(()))
            .unwrap_err()
            .contains("PDF file header"));
    }
    let renamed = path.with_extension("txt");
    std::fs::write(&renamed, bytes).unwrap();
    assert!(
        read_local_preview_file_guarded(renamed.to_str().unwrap(), "pdf-info", |_, _| Ok(()))
            .unwrap_err()
            .contains("extension")
    );
}

#[test]
fn oversized_pdf_keeps_metadata_but_binary_read_is_bounded_and_text_limit_stays() {
    use std::io::Write;
    let temp = tempfile::tempdir().unwrap();
    let path = preview_test_root(temp.path()).join("large.pdf");
    let mut file = std::fs::File::create(&path).unwrap();
    file.write_all(b"%PDF-1.7\n").unwrap();
    file.set_len(PDF_PREVIEW_FILE_LIMIT + 1).unwrap();
    drop(file);
    let raw = path.to_str().unwrap();
    let info = read_local_preview_file_guarded(raw, "pdf-info", |_, _| Ok(())).unwrap();
    let info: serde_json::Value = serde_json::from_str(&info.data).unwrap();
    assert_eq!(info["size"], PDF_PREVIEW_FILE_LIMIT + 1);
    assert!(
        read_local_preview_file_guarded(raw, "document", |_, _| Ok(()))
            .unwrap_err()
            .contains(&PDF_PREVIEW_FILE_LIMIT.to_string())
    );
    let text = path.with_extension("txt");
    std::fs::File::create(&text)
        .unwrap()
        .set_len(DOCUMENT_PREVIEW_FILE_LIMIT + 1)
        .unwrap();
    assert!(
        read_local_preview_file_guarded(text.to_str().unwrap(), "document", |_, _| Ok(()))
            .unwrap_err()
            .contains(&DOCUMENT_PREVIEW_FILE_LIMIT.to_string())
    );
}

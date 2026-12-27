use std::io::Read;

use super::{extension, file::PreviewSource, LocalPreviewFile, PDF_PREVIEW_FILE_LIMIT};

pub(super) fn validate_header(bytes: &[u8]) -> Result<(), String> {
    if !bytes.starts_with(b"%PDF-") {
        return Err("Unsupported PDF file header".into());
    }
    Ok(())
}

pub(super) fn info(source: &mut PreviewSource) -> Result<LocalPreviewFile, String> {
    if extension(&source.path) != "pdf" {
        return Err("PDF preview source must use .pdf extension".into());
    }
    let mut header = [0; 5];
    source
        .file
        .read_exact(&mut header)
        .map_err(|_| "Unsupported PDF file header".to_string())?;
    validate_header(&header)?;
    Ok(LocalPreviewFile {
        data: serde_json::json!({
            "size": source.size,
            "limit": PDF_PREVIEW_FILE_LIMIT,
        })
        .to_string(),
        media_type: "application/json".into(),
    })
}

#[cfg(test)]
mod tests;

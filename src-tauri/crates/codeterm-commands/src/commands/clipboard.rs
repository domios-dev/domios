use codeterm_service_core::attachments::CHAT_ATTACHMENT_EVICTION;

pub fn save_clipboard_image_core(bytes: Vec<u8>, ext: String) -> Result<String, String> {
    let path = codeterm_service_core::attachments::save_with_uuid(
        "images",
        &ext,
        &bytes,
        CHAT_ATTACHMENT_EVICTION,
    )?;
    Ok(path.to_string_lossy().to_string())
}

pub fn save_clipboard_file_core(bytes: Vec<u8>, filename: String) -> Result<String, String> {
    let path = codeterm_service_core::attachments::save_with_prefixed_name(
        "files",
        &filename,
        &bytes,
        CHAT_ATTACHMENT_EVICTION,
    )?;
    Ok(path.to_string_lossy().to_string())
}

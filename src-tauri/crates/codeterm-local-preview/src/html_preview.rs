use base64::Engine as _;
use serde::Serialize;

mod canvas_file;
mod file;
pub use canvas_file::{is_canvas_file, CANVAS_FILE_LIMIT};
pub(crate) use file::checked_root_path;
pub use file::{checked_path, resolve_local_path, resolve_local_root};
mod media_header;
mod media_info;
mod pad_inbox;
mod pdf;
mod video_header;
use file::{PinnedFile, PreviewSource};
pub use media_header::inspect_image_header;
pub use media_info::{inspect_preview_media, LocalPreviewMedia};
pub use pad_inbox::write_pad_inbox;

pub fn open_pad_share_source(
    raw: &str,
    guard: impl Fn(&std::path::Path, Option<&std::path::Path>) -> Result<(), String>,
    limit: Option<u64>,
) -> Result<(std::path::PathBuf, Option<Vec<u8>>), String> {
    let mut source = PreviewSource::open(raw, &guard)?;
    let bytes = limit.map(|limit| source.read(limit)).transpose()?;
    Ok((source.path, bytes))
}

pub fn read_text_tail_guarded(
    path: &str,
    guard: impl Fn(&std::path::Path, Option<&std::path::Path>) -> Result<(), String>,
    limit: u64,
) -> Result<LocalPreviewFile, String> {
    use std::io::{Read, Seek, SeekFrom};

    let mut source = PreviewSource::open(path, &guard)?;
    source
        .file
        .seek(SeekFrom::Start(source.size.saturating_sub(limit)))
        .map_err(|error| error.to_string())?;
    let mut bytes = Vec::new();
    source
        .file
        .take(limit)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    Ok(LocalPreviewFile {
        data: String::from_utf8_lossy(&bytes).into_owned(),
        media_type: "text/plain".into(),
    })
}

const HTML_PREVIEW_FILE_LIMIT: u64 = 200_000;
const DOCUMENT_PREVIEW_FILE_LIMIT: u64 = 1_000_000;
const IMAGE_PREVIEW_FILE_LIMIT: u64 = 10 * 1024 * 1024;
const VIDEO_PREVIEW_FILE_LIMIT: u64 = 48 * 1024 * 1024;
const PDF_PREVIEW_FILE_LIMIT: u64 = 32 * 1024 * 1024;

pub fn refusal_reason(error: &str) -> &'static str {
    match error {
        "Preview path is not referenced" => "unreferenced",
        "Preview path is private" => "private_path",
        "Tab not found" => "tab_missing",
        "Preview session changed" => "session_changed",
        value if value.starts_with("Unable to resolve preview file:") => "resolve_failed",
        value if value.starts_with("Unable to open preview file:") => "secure_open_failed",
        value if value.starts_with("Local preview source exceeds") => "size_limit",
        value
            if value.starts_with("Local preview path")
                || value.starts_with("Local preview device") =>
        {
            "invalid_path"
        }
        value if value.contains("UTF-8") || value.starts_with("Binary file:") => "binary_document",
        value
            if value.contains("extension")
                || value.contains("kind must")
                || value.contains("must use") =>
        {
            "unsupported_kind"
        }
        "Local preview source is not a file" => "not_a_file",
        "Local preview source is not a regular single-link file" => "unsafe_file",
        _ => "preview_failed",
    }
}

pub fn read_artifact_file(
    raw: &str,
    policy: &crate::PreviewPolicy,
    limit: u64,
) -> Result<Vec<u8>, String> {
    PreviewSource::open(raw, &|path, canonical| policy.authorize(path, canonical))?.read(limit)
}

pub fn read_image_artifact_file(
    raw: &str,
    policy: &crate::PreviewPolicy,
    limit: u64,
) -> Result<Vec<u8>, String> {
    PreviewSource::open(raw, &|path, canonical| {
        policy.authorize_image(path, canonical)
    })?
    .read(limit)
}

pub use codeterm_wire::api_contracts::LocalPreviewFile;

pub struct PassiveMediaSource {
    pub path: std::path::PathBuf,
    pub mime: &'static str,
    pub size: u64,
    source: PinnedFile,
}

impl PassiveMediaSource {
    /// Opens and closes the file per chunk: leases and stalled streams must never block deletion.
    pub fn read_exact_at(&mut self, offset: u64, length: usize) -> std::io::Result<Vec<u8>> {
        use std::io::{Read, Seek, SeekFrom};

        if length > 65536 || offset > self.size {
            return Err(std::io::ErrorKind::InvalidInput.into());
        }
        let available = self.size.saturating_sub(offset) as usize;
        let count = length.min(available);
        let mut bytes = vec![0u8; count];
        if count > 0 {
            let mut source = self.source.open()?;
            source.file.seek(SeekFrom::Start(offset))?;
            source.file.read_exact(&mut bytes)?;
        }
        Ok(bytes)
    }
}

pub fn passive_media_mime(path: &std::path::Path) -> Option<&'static str> {
    match extension(path).as_str() {
        "mp3" => Some("audio/mpeg"),
        "wav" => Some("audio/wav"),
        "ogg" | "oga" => Some("audio/ogg"),
        "m4a" => Some("audio/mp4"),
        "weba" => Some("audio/webm"),
        "flac" => Some("audio/flac"),
        "mp4" | "m4v" => Some("video/mp4"),
        "webm" => Some("video/webm"),
        "mov" => Some("video/quicktime"),
        "glb" => Some("model/gltf-binary"),
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "avif" => Some("image/avif"),
        "bmp" => Some("image/bmp"),
        _ => None,
    }
}

pub fn is_passive_media_mime(mime: &str) -> bool {
    let bare = mime.split(';').next().unwrap_or(mime).trim();
    matches!(
        bare.to_ascii_lowercase().as_str(),
        "audio/mpeg"
            | "audio/wav"
            | "audio/ogg"
            | "audio/mp4"
            | "audio/webm"
            | "audio/flac"
            | "video/mp4"
            | "video/webm"
            | "video/quicktime"
            | "model/gltf-binary"
            | "image/png"
            | "image/jpeg"
            | "image/gif"
            | "image/webp"
            | "image/avif"
            | "image/bmp"
    )
}

pub fn open_passive_media_guarded(
    raw: &str,
    guard: impl Fn(&std::path::Path, Option<&std::path::Path>) -> Result<(), String>,
) -> Result<PassiveMediaSource, String> {
    let source = PreviewSource::open(raw, &guard)?;
    let mime = passive_media_mime(&source.path)
        .ok_or_else(|| "Unsupported passive media file extension".to_string())?;
    if source.size == 0 {
        return Err("Passive media source is empty".into());
    }
    let pinned = PinnedFile::new(checked_path(raw)?, &source)
        .map_err(|error| format!("Unable to open preview file: {error}"))?;
    Ok(PassiveMediaSource {
        path: source.path,
        mime,
        size: source.size,
        source: pinned,
    })
}

pub fn open_passive_media_file(
    raw: &str,
    policy: &crate::PreviewPolicy,
) -> Result<PassiveMediaSource, String> {
    open_passive_media_guarded(raw, |path, canonical| {
        policy.authorize_passive_media(path, canonical)
    })
}

pub(crate) fn extension(path: &std::path::Path) -> String {
    path.extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}

/// Pictures, audio, video and 3D models, whether or not a preview can show them.
pub(crate) fn is_media_extension(extension: &str) -> bool {
    const KINDS: &str = "png jpg jpeg gif webp avif bmp svg ico tif tiff heic heif psd \
        mp3 wav ogg oga m4a weba flac aac opus mp4 m4v webm mov mkv avi glb gltf";
    KINDS.split_whitespace().any(|kind| kind == extension)
}

/// Media whose source is text, which a chat may show as a document once it names the file.
pub fn is_text_media(path: &std::path::Path) -> bool {
    matches!(extension(path).as_str(), "svg" | "gltf")
}

fn media(path: &std::path::Path, kind: &str) -> Result<(&'static str, u64), String> {
    let ext = extension(path);
    if kind == "canvas" {
        return is_canvas_file(path)
            .then_some(("application/json", CANVAS_FILE_LIMIT))
            .ok_or_else(|| "Canvas preview source must use .canvas.json".into());
    }
    let result = match (kind, ext.as_str()) {
        ("page", "html" | "htm") => ("text/html", HTML_PREVIEW_FILE_LIMIT),
        ("document", "md" | "markdown") => ("text/markdown", DOCUMENT_PREVIEW_FILE_LIMIT),
        ("document", "txt" | "log") => ("text/plain", DOCUMENT_PREVIEW_FILE_LIMIT),
        ("document", "json") => ("application/json", DOCUMENT_PREVIEW_FILE_LIMIT),
        ("document", "yaml" | "yml") => ("application/yaml", DOCUMENT_PREVIEW_FILE_LIMIT),
        ("document", "toml") => ("application/toml", DOCUMENT_PREVIEW_FILE_LIMIT),
        ("document", "csv") => ("text/csv", DOCUMENT_PREVIEW_FILE_LIMIT),
        ("document", "pdf") => ("application/pdf", PDF_PREVIEW_FILE_LIMIT),
        ("image", "png") => ("image/png", IMAGE_PREVIEW_FILE_LIMIT),
        ("image", "jpg" | "jpeg") => ("image/jpeg", IMAGE_PREVIEW_FILE_LIMIT),
        ("image", "gif") => ("image/gif", IMAGE_PREVIEW_FILE_LIMIT),
        ("image", "webp") => ("image/webp", IMAGE_PREVIEW_FILE_LIMIT),
        ("image", "bmp") => ("image/bmp", IMAGE_PREVIEW_FILE_LIMIT),
        ("image", "avif") => ("image/avif", IMAGE_PREVIEW_FILE_LIMIT),
        ("image", "svg") => ("image/svg+xml", IMAGE_PREVIEW_FILE_LIMIT),
        ("video", "mp4" | "m4v") => ("video/mp4", VIDEO_PREVIEW_FILE_LIMIT),
        ("video", "mov") => ("video/quicktime", VIDEO_PREVIEW_FILE_LIMIT),
        ("video", "webm") => ("video/webm", VIDEO_PREVIEW_FILE_LIMIT),
        ("page", _) => return Err("HTML preview source must use .html or .htm".into()),
        // Text named like a picture would otherwise pass the name rules and show its content.
        ("document", ext) if is_media_extension(ext) && !is_text_media(path) => {
            return Err("Unsupported document file extension".into())
        }
        ("document", _) => ("text/plain", DOCUMENT_PREVIEW_FILE_LIMIT),
        ("image" | "video", _) => return Err("Unsupported local preview file extension".into()),
        _ => return Err("Local preview kind must be page, image, video, or document".into()),
    };
    Ok(result)
}

fn preview_text(bytes: Vec<u8>) -> Result<String, String> {
    if bytes.contains(&0) {
        return Err("Binary file: text preview is unavailable".into());
    }
    String::from_utf8(bytes)
        .map_err(|_| "Binary or non-UTF-8 file: text preview is unavailable".to_string())
}

pub fn read_local_preview_file_guarded(
    path: &str,
    kind: &str,
    guard: impl Fn(&std::path::Path, Option<&std::path::Path>) -> Result<(), String>,
) -> Result<LocalPreviewFile, String> {
    let mut source = PreviewSource::open(path, &guard)?;
    if kind == "pdf-info" {
        return pdf::info(&mut source);
    }
    let (media_type, limit) = media(&source.path, kind)?;
    let bytes = source.read(limit)?;
    if media_type == "application/pdf" {
        pdf::validate_header(&bytes)?;
        return Ok(binary_file(media_type, &bytes));
    }
    if kind == "image" || kind == "video" {
        return Ok(binary_file(media_type, &bytes));
    }
    Ok(LocalPreviewFile {
        data: preview_text(bytes)?,
        media_type: media_type.into(),
    })
}

fn binary_file(media_type: &str, bytes: &[u8]) -> LocalPreviewFile {
    LocalPreviewFile {
        data: format!(
            "data:{media_type};base64,{}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        ),
        media_type: media_type.into(),
    }
}

pub fn read_original_image_file(
    path: &str,
    policy: &crate::PreviewPolicy,
    limit: u64,
) -> Result<LocalPreviewFile, String> {
    let mut source =
        PreviewSource::open(path, &|path, canonical| policy.authorize(path, canonical))?;
    let media_type = match extension(&source.path).as_str() {
        "heic" => "image/heic",
        "heif" => "image/heif",
        "tif" | "tiff" => "image/tiff",
        "dng" | "raw" | "cr2" | "cr3" | "nef" | "arw" | "orf" | "rw2" | "raf" | "pef" | "srw" => {
            "application/octet-stream"
        }
        _ => media(&source.path, "image")?.0,
    };
    Ok(binary_file(media_type, &source.read(limit)?))
}

pub fn read_local_image_file(
    path: &str,
    policy: &crate::PreviewPolicy,
) -> Result<LocalPreviewFile, String> {
    read_local_preview_file_guarded(path, "image", |path, canonical| {
        policy.authorize_image(path, canonical)
    })
}

#[derive(Debug, Serialize)]
pub struct LocalPreviewFiles {
    pub paths: Vec<String>,
    pub home: Option<String>,
    /// Sizes of the named pictures and videos; `inspect_preview_media` fills them.
    pub media: Vec<LocalPreviewMedia>,
}

pub fn check_local_preview_files_guarded(
    paths: Vec<String>,
    guard: impl Fn(&std::path::Path, Option<&std::path::Path>) -> Result<(), String>,
) -> LocalPreviewFiles {
    let paths = paths
        .into_iter()
        .filter(|path| {
            let mut source = match PreviewSource::open(path, &guard) {
                Ok(source) => source,
                Err(error) => {
                    log::debug!(
                        "[local-preview] inspection refused: {}",
                        refusal_reason(&error)
                    );
                    return false;
                }
            };
            if media(&source.path, "image").is_ok_and(|(_, limit)| source.size <= limit) {
                return true;
            }
            if extension(&source.path) == "pdf" {
                return pdf::info(&mut source).is_ok();
            }
            let result = media(&source.path, "document")
                .and_then(|(_, limit)| source.read(limit))
                .and_then(preview_text);
            if let Err(error) = &result {
                log::debug!(
                    "[local-preview] inspection refused: {}",
                    refusal_reason(error)
                );
            }
            result.is_ok()
        })
        .collect();
    LocalPreviewFiles {
        paths,
        home: dirs::home_dir().map(|path| path.to_string_lossy().into_owned()),
        media: Vec::new(),
    }
}

#[cfg(test)]
mod tests;

#[cfg(any(test, feature = "test-support"))]
pub fn preview_test_root(path: &std::path::Path) -> std::path::PathBuf {
    let canonical = path.canonicalize().unwrap();
    let text = canonical.to_string_lossy();
    std::path::PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(&text))
}

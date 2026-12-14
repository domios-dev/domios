use codeterm_wire::{
    domios::build_opening_tag,
    envelope::{parse_envelope_spans, MessageSegment},
};
use image::{ImageDecoder, ImageReader};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex, OnceLock};

mod headers;

const MODEL_EDGE: u32 = 2000;
const MODEL_BYTES: u64 = 4 * 1024 * 1024;
pub(super) const MAX_SOURCE_BYTES: u64 = 150 * 1024 * 1024;
const MAX_DECODE_PIXELS: u64 = 100_000_000;
const MAX_CONCURRENT_CONVERSIONS: usize = 2;

fn conversion_gate() -> &'static (Mutex<usize>, Condvar) {
    static GATE: OnceLock<(Mutex<usize>, Condvar)> = OnceLock::new();
    GATE.get_or_init(|| (Mutex::new(0), Condvar::new()))
}

struct ConversionPermit;

impl ConversionPermit {
    fn acquire() -> Self {
        let (lock, condvar) = conversion_gate();
        let mut active = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        while *active >= MAX_CONCURRENT_CONVERSIONS {
            active = condvar
                .wait(active)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        *active += 1;
        Self
    }
}

impl Drop for ConversionPermit {
    fn drop(&mut self) {
        let (lock, condvar) = conversion_gate();
        let mut active = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        *active = active.saturating_sub(1);
        condvar.notify_one();
    }
}

struct BoundedVecWriter {
    bytes: Vec<u8>,
    limit: usize,
    overflowed: bool,
}

impl BoundedVecWriter {
    fn new(limit: u64) -> Self {
        let limit = usize::try_from(limit).unwrap_or(usize::MAX);
        Self {
            bytes: Vec::with_capacity(limit.min(256 * 1024)),
            limit,
            overflowed: false,
        }
    }
}

impl Write for BoundedVecWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.bytes.len().saturating_add(buf.len()) > self.limit {
            self.overflowed = true;
            return Err(std::io::Error::new(
                std::io::ErrorKind::WriteZero,
                "model_bytes_exceeded",
            ));
        }
        self.bytes.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[derive(Debug, PartialEq, Eq)]
enum ImagePlan {
    Path,
    Inspect,
    Original,
    Jpeg,
    SystemJpeg,
    Refuse,
}

fn attachment_plan(
    extension: &str,
    bytes: u64,
    dimensions: Option<(u32, u32)>,
    animated: bool,
) -> ImagePlan {
    if bytes == 0 || bytes > MAX_SOURCE_BYTES {
        return ImagePlan::Refuse;
    }
    let native = matches!(extension, "jpg" | "jpeg" | "png");
    let direct = native || matches!(extension, "gif" | "webp");
    let camera = matches!(
        extension,
        "heic"
            | "heif"
            | "avif"
            | "tif"
            | "tiff"
            | "bmp"
            | "dng"
            | "raw"
            | "cr2"
            | "cr3"
            | "nef"
            | "arw"
            | "orf"
            | "rw2"
            | "raf"
            | "pef"
            | "srw"
    );
    if !direct && !camera {
        return ImagePlan::Path;
    }
    if camera || animated {
        return ImagePlan::SystemJpeg;
    }
    let Some((width, height)) = dimensions else {
        return if native {
            ImagePlan::Inspect
        } else {
            ImagePlan::SystemJpeg
        };
    };
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > MAX_DECODE_PIXELS {
        return ImagePlan::Refuse;
    }
    if bytes > MODEL_BYTES || width > MODEL_EDGE || height > MODEL_EDGE {
        if native {
            ImagePlan::Jpeg
        } else {
            ImagePlan::SystemJpeg
        }
    } else {
        ImagePlan::Original
    }
}

pub(super) fn extension(path: &Path) -> String {
    path.extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn marker(kind: &str, path: &Path, label: Option<&str>) -> String {
    let path = path.to_string_lossy();
    let mut attrs = vec![
        ("type", "attachment"),
        ("kind", kind),
        ("path", path.as_ref()),
    ];
    if let Some(label) = label {
        attrs.push(("label", label));
    }
    let tag = build_opening_tag(&attrs);
    format!("{} />", tag.trim_end_matches('>'))
}

pub(super) fn preview(
    source: &Path,
    load: impl FnOnce() -> Result<Vec<u8>, String>,
) -> Result<codeterm_wire::api_contracts::LocalPreviewFile, String> {
    use base64::Engine;
    use std::io::Cursor;
    if !matches!(extension(source).as_str(), "jpg" | "jpeg" | "png") {
        return Err("A host thumbnail is unavailable for this format; use the file path".into());
    }
    let bytes = load()?;
    let undecodable = |error: image::ImageError| format!("Image could not be decoded: {error}");
    let decoder = ImageReader::new(Cursor::new(&bytes))
        .with_guessed_format()
        .map_err(|error| error.to_string())?
        .into_decoder()
        .map_err(undecodable)?;
    let dimensions = decoder.dimensions();
    if attachment_plan(
        &extension(source),
        bytes.len() as u64,
        Some(dimensions),
        false,
    ) == ImagePlan::Refuse
    {
        return Err(format!(
            "Image dimensions exceed the safe decoding limit of {MAX_DECODE_PIXELS} pixels"
        ));
    }
    let decoded = image::DynamicImage::from_decoder(decoder).map_err(undecodable)?;
    let Some(jpeg) = encode_thumbnail_bounded(decoded, MODEL_BYTES)? else {
        return Err("Image thumbnail exceeds its size limit".into());
    };
    Ok(codeterm_wire::api_contracts::LocalPreviewFile {
        data: format!(
            "data:image/jpeg;base64,{}",
            base64::prelude::BASE64_STANDARD.encode(jpeg)
        ),
        media_type: "image/jpeg".into(),
    })
}

fn encode_thumbnail(
    decoded: image::DynamicImage,
    output: impl std::io::Write,
) -> Result<(), String> {
    let sized = if decoded.width() > MODEL_EDGE || decoded.height() > MODEL_EDGE {
        decoded.thumbnail(MODEL_EDGE, MODEL_EDGE)
    } else {
        decoded
    };
    encode_jpeg(sized, output)
}

fn encode_thumbnail_bounded(
    decoded: image::DynamicImage,
    model_bytes: u64,
) -> Result<Option<Vec<u8>>, String> {
    let mut writer = BoundedVecWriter::new(model_bytes);
    match encode_thumbnail(decoded, &mut writer) {
        Ok(()) => Ok(Some(writer.bytes)),
        Err(_) if writer.overflowed => Ok(None),
        Err(error) => Err(error),
    }
}

fn encode_jpeg(decoded: image::DynamicImage, output: impl std::io::Write) -> Result<(), String> {
    let rgb = decoded.into_rgb8();
    image::codecs::jpeg::JpegEncoder::new_with_quality(output, 80)
        .encode_image(&rgb)
        .map_err(|error| error.to_string())
}

#[derive(Debug, PartialEq, Eq)]
enum JpegCopy {
    Original,
    Model(PathBuf),
    FallbackFilePath,
}

fn jpeg_copy(
    source: &Path,
    destination: &Path,
    bytes: u64,
    model_bytes: u64,
) -> Result<JpegCopy, String> {
    let extension = extension(source);
    let header = headers::inspect(source, &extension);
    match attachment_plan(
        &extension,
        bytes,
        header.map(|value| value.0),
        header.is_some_and(|value| value.1),
    ) {
        ImagePlan::Path | ImagePlan::Original => return Ok(JpegCopy::Original),
        ImagePlan::SystemJpeg => {
            let _permit = ConversionPermit::acquire();
            return system_copy(source, destination, model_bytes);
        }
        ImagePlan::Refuse => return Err("Attachment exceeds the safe image size limit".into()),
        _ => {}
    }
    let mut decoder = ImageReader::open(source)
        .map_err(|error| error.to_string())?
        .with_guessed_format()
        .map_err(|error| error.to_string())?
        .into_decoder()
        .map_err(|error| format!("Cannot read image dimensions: {error}"))?;
    let dimensions = decoder.dimensions();
    match attachment_plan(&extension, bytes, Some(dimensions), false) {
        ImagePlan::Original => return Ok(JpegCopy::Original),
        ImagePlan::Refuse => return Err("Image dimensions exceed the safe decoding limit".into()),
        _ => {}
    }
    let orientation = decoder.orientation().ok();
    let jpeg = {
        let _permit = ConversionPermit::acquire();
        let mut decoded =
            image::DynamicImage::from_decoder(decoder).map_err(|error| error.to_string())?;
        if let Some(orientation) = orientation {
            decoded.apply_orientation(orientation);
        }
        encode_thumbnail_bounded(decoded, model_bytes)?
    };
    let Some(jpeg) = jpeg else {
        return Ok(JpegCopy::FallbackFilePath);
    };
    let mut file =
        tempfile::NamedTempFile::new_in(destination).map_err(|error| error.to_string())?;
    file.as_file_mut()
        .write_all(&jpeg)
        .map_err(|error| error.to_string())?;
    let target = destination.join(format!("{}-model.jpg", uuid::Uuid::new_v4().simple()));
    file.persist(&target).map_err(|error| error.to_string())?;
    Ok(JpegCopy::Model(target))
}

#[cfg(target_os = "macos")]
fn system_copy(source: &Path, destination: &Path, model_bytes: u64) -> Result<JpegCopy, String> {
    let output = tempfile::Builder::new()
        .suffix(".jpg")
        .tempfile_in(destination)
        .map_err(|error| error.to_string())?;
    let mut command = std::process::Command::new("/usr/bin/sips");
    command
        .args([
            "-s",
            "format",
            "jpeg",
            "-s",
            "formatOptions",
            "80",
            "-Z",
            "2000",
        ])
        .arg(source)
        .arg("--out")
        .arg(output.path());
    let result =
        codeterm_util::process_util::bounded_output(command, std::time::Duration::from_secs(60))
            .map_err(|error| format!("macOS image conversion failed: {error}"))?;
    if !result.status.success() {
        return Err("macOS could not convert this image".into());
    }
    let size = std::fs::metadata(output.path())
        .map_err(|error| error.to_string())?
        .len();
    let dimensions = ImageReader::open(output.path())
        .map_err(|error| error.to_string())?
        .with_guessed_format()
        .map_err(|error| error.to_string())?
        .into_dimensions()
        .map_err(|error| error.to_string())?;
    if size > model_bytes
        && size <= MAX_SOURCE_BYTES
        && dimensions.0 > 0
        && dimensions.1 > 0
        && dimensions.0 <= MODEL_EDGE
        && dimensions.1 <= MODEL_EDGE
    {
        return Ok(JpegCopy::FallbackFilePath);
    }
    if attachment_plan("jpg", size, Some(dimensions), false) != ImagePlan::Original {
        return Err("macOS did not produce a model-sized JPEG".into());
    }
    let target = destination.join(format!("{}-model.jpg", uuid::Uuid::new_v4().simple()));
    output.persist(&target).map_err(|error| error.to_string())?;
    Ok(JpegCopy::Model(target))
}

#[cfg(not(target_os = "macos"))]
fn system_copy(_source: &Path, _destination: &Path, _model_bytes: u64) -> Result<JpegCopy, String> {
    Err("This host cannot create a model preview for this image format; use the original file path or attach a JPEG or PNG".into())
}

pub(super) fn inspect_for_admission(text: &str) -> Result<bool, String> {
    let mut needs_deferred = false;
    for item in parse_envelope_spans(text) {
        let MessageSegment::Attachment { kind, path, .. } = item.segment else {
            continue;
        };
        if !matches!(kind.as_str(), "image" | "file") {
            continue;
        }
        let source = Path::new(&path);
        let ext = extension(source);
        if attachment_plan(&ext, 1, None, false) == ImagePlan::Path {
            continue;
        }
        let size = crate::attachments::validate_complete_file(source, MAX_SOURCE_BYTES)?;
        let header = headers::inspect(source, &ext);
        match attachment_plan(
            &ext,
            size,
            header.map(|value| value.0),
            header.is_some_and(|value| value.1),
        ) {
            ImagePlan::Path | ImagePlan::Original => continue,
            ImagePlan::Jpeg | ImagePlan::SystemJpeg => {
                needs_deferred = true;
                continue;
            }
            ImagePlan::Refuse => {
                return Err(format!(
                    "Image was not sent: Attachment exceeds the safe image size limit. Original kept at {path}"
                ));
            }
            ImagePlan::Inspect => {}
        }
        let dimensions = ImageReader::open(source)
            .map_err(|error| format!("Image was not sent: {error}. Original kept at {path}"))?
            .with_guessed_format()
            .map_err(|error| format!("Image was not sent: {error}. Original kept at {path}"))?
            .into_dimensions()
            .map_err(|error| {
                format!("Image was not sent: Cannot read image dimensions: {error}. Original kept at {path}")
            })?;
        match attachment_plan(&ext, size, Some(dimensions), false) {
            ImagePlan::Original => {}
            ImagePlan::Refuse => {
                return Err(format!(
                    "Image was not sent: Image dimensions exceed the safe decoding limit. Original kept at {path}"
                ));
            }
            ImagePlan::Jpeg | ImagePlan::SystemJpeg => {
                needs_deferred = true;
            }
            ImagePlan::Path | ImagePlan::Inspect => {}
        }
    }
    Ok(needs_deferred)
}

pub(super) fn prepare(
    text: String,
    destination: impl Fn() -> Result<PathBuf, String>,
    generated: impl FnMut(&Path) -> Result<(), String>,
) -> Result<String, String> {
    prepare_with_model_bytes(text, destination, generated, MODEL_BYTES)
}

fn prepare_with_model_bytes(
    text: String,
    destination: impl Fn() -> Result<PathBuf, String>,
    mut generated: impl FnMut(&Path) -> Result<(), String>,
    model_bytes: u64,
) -> Result<String, String> {
    let mut result = String::new();
    let mut cursor = 0;
    for item in parse_envelope_spans(&text) {
        let MessageSegment::Attachment {
            kind, path, label, ..
        } = item.segment
        else {
            continue;
        };
        let source = Path::new(&path);
        if !matches!(kind.as_str(), "image" | "file") {
            continue;
        }
        let plan = attachment_plan(&extension(source), 1, None, false);
        if plan == ImagePlan::Path {
            if kind == "image" {
                result.push_str(&text[cursor..item.span.start]);
                result.push_str(&marker("file", source, label.as_deref()));
                cursor = item.span.end;
            }
            continue;
        }
        let size = crate::attachments::validate_complete_file(source, MAX_SOURCE_BYTES)?;
        let converted = jpeg_copy(source, &destination()?, size, model_bytes);
        #[cfg(not(target_os = "macos"))]
        if let Err(error) = &converted {
            if plan == ImagePlan::SystemJpeg {
                result.push_str(&text[cursor..item.span.start]);
                result.push_str(&marker("file", source, label.as_deref()));
                result.push_str(&format!(
                    " [Model preview unavailable: {error}. Original kept.]"
                ));
                cursor = item.span.end;
                continue;
            }
        }
        let converted = converted
            .map_err(|error| format!("Image was not sent: {error}. Original kept at {path}"))?;
        match converted {
            JpegCopy::Original => continue,
            JpegCopy::FallbackFilePath => {
                result.push_str(&text[cursor..item.span.start]);
                result.push_str(&marker("file", source, label.as_deref()));
                cursor = item.span.end;
            }
            JpegCopy::Model(model) => {
                let model = codeterm_paths::simplified_path(&model);
                generated(&model)?;
                result.push_str(&text[cursor..item.span.start]);
                result.push_str(&marker("file", source, Some("original")));
                result.push(' ');
                result.push_str(&marker("image", &model, label.as_deref()));
                cursor = item.span.end;
            }
        }
    }
    if cursor == 0 {
        return Ok(text);
    }
    result.push_str(&text[cursor..]);
    Ok(result)
}

#[cfg(test)]
mod tests;

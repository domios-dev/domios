//! Sizes of the pictures and videos a preview check names, so a chat can reserve their boxes.

use serde::Serialize;

use super::{extension, file::PreviewSource, media_header::picture_size, video_header::video_size};

#[derive(Debug, PartialEq, Serialize)]
pub struct LocalPreviewMedia {
    pub path: String,
    /// Stored pixels for a picture, shown pixels for a video.
    pub width: u32,
    pub height: u32,
    /// The original picture is shown turned by a quarter.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub turned: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
}

/// `requested[i]` is reported for the file opened at `located[i]`. A file is measured only when
/// the read of its kind would be authorized; anything else is left out.
pub fn inspect_preview_media(
    requested: &[String],
    located: &[String],
    policy: &crate::PreviewPolicy,
) -> Vec<LocalPreviewMedia> {
    requested
        .iter()
        .zip(located)
        .filter_map(|(name, path)| measure(name, path, policy))
        .collect()
}

fn measure(name: &str, path: &str, policy: &crate::PreviewPolicy) -> Option<LocalPreviewMedia> {
    let kind = extension(std::path::Path::new(path));
    let video = matches!(kind.as_str(), "mp4" | "m4v" | "mov" | "webm");
    let picture = matches!(
        kind.as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "avif" | "svg"
    );
    if !video && !picture {
        return None;
    }
    let mut source = PreviewSource::open(path, &|requested, canonical| {
        if video {
            policy.authorize_passive_media(requested, canonical)
        } else {
            policy.authorize_image(requested, canonical)
        }
    })
    .ok()?;
    // The canonical extension decides the format, as it does for a read.
    let kind = extension(&source.path);
    let (width, height, turned, duration) = if video {
        let size = video_size(&mut source.file, &kind)?;
        (size.width, size.height, false, size.duration)
    } else {
        let size = picture_size(&mut source.file, &kind)?;
        (size.width, size.height, size.turned, None)
    };
    Some(LocalPreviewMedia {
        path: name.to_owned(),
        width,
        height,
        turned,
        duration,
    })
}

#[cfg(test)]
mod tests;

//! Picture sizes from file headers, so nothing is decoded to learn them.

use std::io::{Read, Seek, SeekFrom};

const SCAN_LIMIT: u64 = 256 * 1024;
const SVG_HEAD: u64 = 64 * 1024;
/// A vector picture with only a `viewBox` has a shape and no size; it is reported this large.
const UNSIZED_EDGE: f64 = 2000.0;

fn skip_blocks<R: Read + Seek>(file: &mut R) -> Option<()> {
    loop {
        if file.stream_position().ok()? > SCAN_LIMIT {
            return None;
        }
        let mut length = [0];
        file.read_exact(&mut length).ok()?;
        if length[0] == 0 {
            return Some(());
        }
        file.seek(SeekFrom::Current(i64::from(length[0]))).ok()?;
    }
}

/// The stored size of a PNG, JPEG, GIF or WebP picture, and whether it is animated.
pub fn inspect_image_header<R: Read + Seek>(
    file: &mut R,
    extension: &str,
) -> Option<((u32, u32), bool)> {
    let mut head = [0u8; 30];
    let count = file.read(&mut head).ok()?;
    if count < 13 {
        return None;
    }
    if extension == "png"
        && count >= 24
        && head[..8] == [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]
        && head[8..16] == [0, 0, 0, 13, b'I', b'H', b'D', b'R']
    {
        let width = u32::from_be_bytes([head[16], head[17], head[18], head[19]]);
        let height = u32::from_be_bytes([head[20], head[21], head[22], head[23]]);
        return Some(((width, height), false));
    }
    if matches!(extension, "jpg" | "jpeg") && head[..2] == [0xff, 0xd8] {
        return inspect_jpeg(file);
    }
    if extension == "gif" && matches!(&head[..6], b"GIF87a" | b"GIF89a") {
        let dimensions = (
            u32::from(u16::from_le_bytes([head[6], head[7]])),
            u32::from(u16::from_le_bytes([head[8], head[9]])),
        );
        let global = if head[10] & 0x80 != 0 {
            3 * (1u64 << ((head[10] & 7) + 1))
        } else {
            0
        };
        file.seek(SeekFrom::Start(13 + global)).ok()?;
        let mut frames = 0;
        loop {
            if file.stream_position().ok()? > SCAN_LIMIT {
                return Some((dimensions, true));
            }
            let mut tag = [0];
            file.read_exact(&mut tag).ok()?;
            match tag[0] {
                0x21 => {
                    file.read_exact(&mut tag).ok()?;
                    if skip_blocks(file).is_none() {
                        return Some((dimensions, true));
                    }
                }
                0x2c => {
                    frames += 1;
                    if frames > 1 {
                        return Some((dimensions, true));
                    }
                    let mut descriptor = [0; 9];
                    file.read_exact(&mut descriptor).ok()?;
                    if descriptor[8] & 0x80 != 0 {
                        file.seek(SeekFrom::Current(3 * (1i64 << ((descriptor[8] & 7) + 1))))
                            .ok()?;
                    }
                    file.read_exact(&mut tag).ok()?;
                    if skip_blocks(file).is_none() {
                        return Some((dimensions, true));
                    }
                }
                0x3b => return Some((dimensions, false)),
                _ => return None,
            }
        }
    }
    if extension != "webp" || &head[..4] != b"RIFF" || &head[8..12] != b"WEBP" {
        return None;
    }
    let le24 = |index| u32::from_le_bytes([head[index], head[index + 1], head[index + 2], 0]) + 1;
    match &head[12..16] {
        b"VP8X" if count >= 30 => Some(((le24(24), le24(27)), head[20] & 2 != 0)),
        b"VP8 " if count >= 30 && head[23..26] == [0x9d, 0x01, 0x2a] => Some((
            (
                u32::from(u16::from_le_bytes([head[26], head[27]]) & 0x3fff),
                u32::from(u16::from_le_bytes([head[28], head[29]]) & 0x3fff),
            ),
            false,
        )),
        b"VP8L" if count >= 25 && head[20] == 0x2f => {
            let bits = u32::from_le_bytes([head[21], head[22], head[23], head[24]]);
            Some((((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1), false))
        }
        _ => None,
    }
}

/// Walks JPEG segments up to the picture data; `visit` ends the walk by returning a value.
fn jpeg_segments<R: Read + Seek, T>(
    file: &mut R,
    mut visit: impl FnMut(&mut R, u8, u16) -> Option<Option<T>>,
) -> Option<T> {
    file.seek(SeekFrom::Start(2)).ok()?;
    loop {
        if file.stream_position().ok()? > SCAN_LIMIT {
            return None;
        }
        let mut byte = [0u8; 1];
        file.read_exact(&mut byte).ok()?;
        if byte[0] != 0xff {
            return None;
        }
        // Fill bytes count against the scan limit too: a hostile file is nothing but them.
        let mut left = SCAN_LIMIT.saturating_sub(file.stream_position().ok()?);
        let marker = loop {
            left = left.checked_sub(1)?;
            file.read_exact(&mut byte).ok()?;
            if byte[0] != 0xff {
                break byte[0];
            }
        };
        if matches!(marker, 0x00 | 0xd9 | 0xda) {
            return None;
        }
        if matches!(marker, 0x01 | 0xd0..=0xd8) {
            continue;
        }
        let mut len_bytes = [0u8; 2];
        file.read_exact(&mut len_bytes).ok()?;
        let len = u16::from_be_bytes(len_bytes);
        if len < 2 {
            return None;
        }
        let next = file.stream_position().ok()? + u64::from(len - 2);
        if let Some(found) = visit(file, marker, len - 2)? {
            return Some(found);
        }
        file.seek(SeekFrom::Start(next)).ok()?;
    }
}

fn is_frame_marker(marker: u8) -> bool {
    matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf)
}

fn inspect_jpeg<R: Read + Seek>(file: &mut R) -> Option<((u32, u32), bool)> {
    jpeg_segments(file, |file, marker, length| {
        if !is_frame_marker(marker) {
            return Some(None);
        }
        if length < 5 {
            return None;
        }
        let mut sof = [0u8; 5];
        file.read_exact(&mut sof).ok()?;
        let height = u32::from(u16::from_be_bytes([sof[1], sof[2]]));
        let width = u32::from(u16::from_be_bytes([sof[3], sof[4]]));
        Some(Some(((width, height), false)))
    })
}

/// EXIF orientations 5 to 8 show the stored picture turned by a quarter.
fn jpeg_turned<R: Read + Seek>(file: &mut R) -> bool {
    jpeg_segments(file, |file, marker, length| {
        if is_frame_marker(marker) {
            return Some(Some(false));
        }
        if marker != 0xe1 {
            return Some(None);
        }
        let mut segment = vec![0u8; usize::from(length)];
        file.read_exact(&mut segment).ok()?;
        Some(
            segment
                .strip_prefix(b"Exif\0\0".as_slice())
                .and_then(exif_orientation)
                .map(|orientation| (5..=8).contains(&orientation)),
        )
    })
    .unwrap_or(false)
}

fn exif_orientation(tiff: &[u8]) -> Option<u16> {
    let little = match tiff.get(..2)? {
        b"II" => true,
        b"MM" => false,
        _ => return None,
    };
    let short = |at: usize| {
        let bytes: [u8; 2] = tiff.get(at..at.checked_add(2)?)?.try_into().ok()?;
        Some(if little {
            u16::from_le_bytes(bytes)
        } else {
            u16::from_be_bytes(bytes)
        })
    };
    let long = |at: usize| {
        let bytes: [u8; 4] = tiff.get(at..at.checked_add(4)?)?.try_into().ok()?;
        Some(if little {
            u32::from_le_bytes(bytes)
        } else {
            u32::from_be_bytes(bytes)
        })
    };
    let directory = usize::try_from(long(4)?).ok()?;
    let entries = usize::from(short(directory)?);
    (0..entries)
        .map(|index| directory.saturating_add(2 + index * 12))
        .find(|entry| short(*entry) == Some(0x0112))
        .and_then(|entry| short(entry + 8))
}

pub(super) struct PictureSize {
    pub width: u32,
    pub height: u32,
    pub turned: bool,
}

/// The stored size of every picture format a chat shows.
pub(super) fn picture_size<R: Read + Seek>(file: &mut R, extension: &str) -> Option<PictureSize> {
    file.seek(SeekFrom::Start(0)).ok()?;
    let ((width, height), turned) = match extension {
        "bmp" => (bmp_size(file)?, false),
        "svg" => (svg_size(file)?, false),
        "avif" => avif_size(file)?,
        _ => {
            let (size, _) = inspect_image_header(file, extension)?;
            let turned = matches!(extension, "jpg" | "jpeg") && jpeg_turned(file);
            (size, turned)
        }
    };
    (width > 0 && height > 0).then_some(PictureSize {
        width,
        height,
        turned,
    })
}

fn bmp_size<R: Read>(file: &mut R) -> Option<(u32, u32)> {
    let mut head = [0u8; 26];
    file.read_exact(&mut head).ok()?;
    if &head[..2] != b"BM" {
        return None;
    }
    if u32::from_le_bytes(head[14..18].try_into().ok()?) == 12 {
        return Some((
            u32::from(u16::from_le_bytes([head[18], head[19]])),
            u32::from(u16::from_le_bytes([head[20], head[21]])),
        ));
    }
    // A negative height only says the rows run from the top.
    Some((
        i32::from_le_bytes(head[18..22].try_into().ok()?).unsigned_abs(),
        i32::from_le_bytes(head[22..26].try_into().ok()?).unsigned_abs(),
    ))
}

fn svg_size<R: Read>(file: &mut R) -> Option<(u32, u32)> {
    let mut bytes = Vec::new();
    file.take(SVG_HEAD).read_to_end(&mut bytes).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    let tag = &text[text.find("<svg")?..];
    let tag = &tag[..tag.find('>')?];
    let pixels = |name| {
        let value = svg_attribute(tag, name)?.trim();
        let value = value.strip_suffix("px").unwrap_or(value);
        value.parse::<f64>().ok().filter(|value| *value >= 1.0)
    };
    let (width, height) = match (pixels("width"), pixels("height")) {
        (Some(width), Some(height)) => (width, height),
        _ => {
            let mut parts = svg_attribute(tag, "viewBox")?
                .split([' ', ',', '\t', '\r', '\n'])
                .filter(|part| !part.is_empty())
                .skip(2)
                .map(|part| part.parse::<f64>().ok());
            let (width, height) = (parts.next()??, parts.next()??);
            if width <= 0.0 || height <= 0.0 {
                return None;
            }
            let scale = UNSIZED_EDGE / width.max(height);
            (width * scale, height * scale)
        }
    };
    // The float casts saturate, and a zero is rejected by the caller.
    Some((width.round() as u32, height.round() as u32))
}

fn svg_attribute<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    tag.match_indices(name).find_map(|(at, _)| {
        if !tag[..at].ends_with(|c: char| c.is_ascii_whitespace()) {
            return None;
        }
        let rest = tag[at + name.len()..].trim_start().strip_prefix('=')?;
        let rest = rest.trim_start();
        let quote = rest.chars().next().filter(|c| matches!(c, '"' | '\''))?;
        rest[1..].split(quote).next()
    })
}

/// The largest picture an AVIF declares (thumbnails are smaller), and whether it is turned.
fn avif_size<R: Read>(file: &mut R) -> Option<((u32, u32), bool)> {
    let mut bytes = Vec::new();
    file.take(SCAN_LIMIT).read_to_end(&mut bytes).ok()?;
    if bytes.get(4..8)? != b"ftyp" {
        return None;
    }
    let word = |at: usize| Some(u32::from_be_bytes(bytes.get(at..at + 4)?.try_into().ok()?));
    let size = (0..bytes.len().saturating_sub(16))
        .filter(|at| &bytes[*at..*at + 4] == b"ispe")
        .filter_map(|at| Some((word(at + 8)?, word(at + 12)?)))
        .max_by_key(|(width, height)| u64::from(*width) * u64::from(*height))?;
    let turned = bytes
        .windows(5)
        .any(|window| &window[..4] == b"irot" && window[4] & 1 == 1);
    Some((size, turned))
}

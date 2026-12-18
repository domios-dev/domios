//! Video size and length from container headers (MP4/MOV and WebM).

use std::io::{Read, Seek, SeekFrom};

/// Bounds the walk over a damaged or hostile file.
const MAX_ELEMENTS: usize = 4096;

#[derive(Debug, Default, PartialEq)]
pub(super) struct VideoSize {
    pub width: u32,
    pub height: u32,
    /// Seconds.
    pub duration: Option<f64>,
}

/// The size as a player shows it, rotation applied.
pub(super) fn video_size<R: Read + Seek>(file: &mut R, extension: &str) -> Option<VideoSize> {
    let size = match extension {
        "webm" => webm_size(file),
        _ => mp4_size(file),
    }?;
    (size.width > 0 && size.height > 0).then_some(size)
}

struct Mp4Box {
    name: [u8; 4],
    body: u64,
    end: u64,
}

fn mp4_box<R: Read + Seek>(file: &mut R, at: u64, limit: u64) -> Option<Mp4Box> {
    if at.checked_add(8)? > limit {
        return None;
    }
    file.seek(SeekFrom::Start(at)).ok()?;
    let mut head = [0u8; 8];
    file.read_exact(&mut head).ok()?;
    let name = head[4..8].try_into().ok()?;
    let (size, header) = match u32::from_be_bytes(head[..4].try_into().ok()?) {
        0 => (limit - at, 8),
        1 => {
            let mut large = [0u8; 8];
            file.read_exact(&mut large).ok()?;
            (u64::from_be_bytes(large), 16)
        }
        size => (u64::from(size), 8),
    };
    if size < header {
        return None;
    }
    Some(Mp4Box {
        name,
        body: at + header,
        end: at.checked_add(size)?.min(limit),
    })
}

fn read_at<R: Read + Seek, const N: usize>(file: &mut R, at: u64) -> Option<[u8; N]> {
    file.seek(SeekFrom::Start(at)).ok()?;
    let mut bytes = [0u8; N];
    file.read_exact(&mut bytes).ok()?;
    Some(bytes)
}

fn mp4_size<R: Read + Seek>(file: &mut R) -> Option<VideoSize> {
    let length = file.seek(SeekFrom::End(0)).ok()?;
    let mut found = VideoSize::default();
    let mut pending = vec![(0u64, length)];
    let mut budget = MAX_ELEMENTS;
    while let Some((mut at, limit)) = pending.pop() {
        while let Some(item) = mp4_box(file, at, limit) {
            // Out of budget: what was already found still stands.
            let Some(left) = budget.checked_sub(1) else {
                break;
            };
            budget = left;
            match &item.name {
                // All that is wanted sits in the index: walk it now, and nothing after it, so
                // the fragments of a fragmented movie never spend the budget first.
                b"moov" => {
                    pending = vec![(item.body, item.end)];
                    break;
                }
                b"trak" => pending.push((item.body, item.end)),
                b"mvhd" => found.duration = mp4_duration(file, item.body),
                // Only the video track declares a size.
                b"tkhd" if found.width == 0 => {
                    if let Some((width, height)) = mp4_track_size(file, item.body) {
                        found.width = width;
                        found.height = height;
                    }
                }
                _ => {}
            }
            at = item.end;
        }
    }
    Some(found)
}

fn mp4_duration<R: Read + Seek>(file: &mut R, body: u64) -> Option<f64> {
    let [version] = read_at::<R, 1>(file, body)?;
    let (timescale, ticks) = if version == 1 {
        let timescale = u32::from_be_bytes(read_at(file, body + 20)?);
        (timescale, u64::from_be_bytes(read_at(file, body + 24)?))
    } else {
        let timescale = u32::from_be_bytes(read_at(file, body + 12)?);
        let ticks = u32::from_be_bytes(read_at(file, body + 16)?);
        (timescale, u64::from(ticks))
    };
    (timescale > 0 && ticks > 0).then(|| ticks as f64 / f64::from(timescale))
}

fn mp4_track_size<R: Read + Seek>(file: &mut R, body: u64) -> Option<(u32, u32)> {
    let [version] = read_at::<R, 1>(file, body)?;
    let matrix = body + if version == 1 { 52 } else { 40 };
    let a = i32::from_be_bytes(read_at(file, matrix)?);
    let b = i32::from_be_bytes(read_at(file, matrix + 4)?);
    // 16.16 fixed point.
    let width = u32::from_be_bytes(read_at(file, matrix + 36)?) >> 16;
    let height = u32::from_be_bytes(read_at(file, matrix + 40)?) >> 16;
    if width == 0 || height == 0 {
        return None;
    }
    // A quarter turn, as phones record portrait video.
    Some(if a == 0 && b != 0 {
        (height, width)
    } else {
        (width, height)
    })
}

/// An EBML number; identifiers keep their length marker, sizes drop it.
fn ebml_number<R: Read>(file: &mut R, keep_marker: bool) -> Option<u64> {
    let mut first = [0u8; 1];
    file.read_exact(&mut first).ok()?;
    let length = first[0].leading_zeros() + 1;
    if length > 8 {
        return None;
    }
    let mut value = u64::from(first[0]);
    if !keep_marker {
        value &= 0xffu64 >> length;
    }
    for _ in 1..length {
        let mut byte = [0u8; 1];
        file.read_exact(&mut byte).ok()?;
        value = (value << 8) | u64::from(byte[0]);
    }
    let unknown = !keep_marker && value == (1u64 << (7 * length)) - 1;
    Some(if unknown { u64::MAX } else { value })
}

fn ebml_payload<R: Read>(file: &mut R, size: u64) -> Option<([u8; 8], usize)> {
    let size = usize::try_from(size).ok().filter(|size| *size <= 8)?;
    let mut bytes = [0u8; 8];
    file.read_exact(&mut bytes[..size]).ok()?;
    Some((bytes, size))
}

fn ebml_uint<R: Read>(file: &mut R, size: u64) -> Option<u64> {
    let (bytes, size) = ebml_payload(file, size)?;
    Some(
        bytes[..size]
            .iter()
            .fold(0, |value, byte| (value << 8) | u64::from(*byte)),
    )
}

fn ebml_float<R: Read>(file: &mut R, size: u64) -> Option<f64> {
    let (bytes, size) = ebml_payload(file, size)?;
    match size {
        4 => Some(f64::from(f32::from_be_bytes(bytes[..4].try_into().ok()?))),
        8 => Some(f64::from_be_bytes(bytes)),
        _ => None,
    }
}

fn webm_size<R: Read + Seek>(file: &mut R) -> Option<VideoSize> {
    file.seek(SeekFrom::Start(0)).ok()?;
    if ebml_number(file, true)? != 0x1A45_DFA3 {
        return None;
    }
    let header = ebml_number(file, false)?;
    file.seek(SeekFrom::Current(i64::try_from(header).ok()?))
        .ok()?;
    let (mut pixels, mut display) = ((0, 0), (0, 0));
    let mut display_unit = 0;
    let mut scale = 1_000_000;
    let mut ticks = None;
    for _ in 0..MAX_ELEMENTS {
        let Some(id) = ebml_number(file, true) else {
            break;
        };
        let Some(size) = ebml_number(file, false) else {
            break;
        };
        match id {
            // Segment, Info, Tracks, TrackEntry, Video: their children follow.
            0x1853_8067 | 0x1549_A966 | 0x1654_AE6B | 0xAE | 0xE0 => {}
            0xB0 => pixels.0 = ebml_uint(file, size)?,
            0xBA => pixels.1 = ebml_uint(file, size)?,
            0x54B0 => display.0 = ebml_uint(file, size)?,
            0x54BA => display.1 = ebml_uint(file, size)?,
            0x54B2 => display_unit = ebml_uint(file, size)?,
            0x2A_D7B1 => scale = ebml_uint(file, size)?,
            0x4489 => ticks = ebml_float(file, size),
            // The first cluster: every header is behind us.
            0x1F43_B675 => break,
            _ => {
                let Ok(skip) = i64::try_from(size) else {
                    break;
                };
                if file.seek(SeekFrom::Current(skip)).is_err() {
                    break;
                }
            }
        }
    }
    let (width, height) = if display_unit == 0 && display.0 > 0 && display.1 > 0 {
        display
    } else {
        pixels
    };
    Some(VideoSize {
        width: u32::try_from(width).ok()?,
        height: u32::try_from(height).ok()?,
        duration: ticks.map(|ticks| ticks * scale as f64 / 1e9),
    })
}

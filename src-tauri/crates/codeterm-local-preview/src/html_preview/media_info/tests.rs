use std::io::Cursor;

use super::super::{media_header::picture_size, video_header::video_size};

fn png(width: u32, height: u32) -> Vec<u8> {
    let mut bytes = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13];
    bytes.extend_from_slice(b"IHDR");
    bytes.extend_from_slice(&width.to_be_bytes());
    bytes.extend_from_slice(&height.to_be_bytes());
    bytes.extend_from_slice(&[8, 6, 0, 0, 0, 0]);
    bytes
}

/// A JPEG frame of 400x300 stored pixels behind an EXIF block naming `orientation`.
fn jpeg(orientation: u16) -> Vec<u8> {
    let mut exif = b"Exif\0\0MM\0\x2a\0\0\0\x08\0\x01".to_vec();
    exif.extend_from_slice(&[0x01, 0x12, 0, 3, 0, 0, 0, 1]);
    exif.extend_from_slice(&orientation.to_be_bytes());
    exif.extend_from_slice(&[0, 0]);
    let mut bytes = vec![0xff, 0xd8, 0xff, 0xe1];
    bytes.extend_from_slice(&u16::try_from(exif.len() + 2).unwrap().to_be_bytes());
    bytes.extend_from_slice(&exif);
    bytes.extend_from_slice(&[0xff, 0xc0, 0, 11, 8, 0x01, 0x2c, 0x01, 0x90, 1, 1, 0x11, 0]);
    bytes
}

fn mp4_box(name: &str, body: &[u8]) -> Vec<u8> {
    let mut bytes = u32::try_from(body.len() + 8)
        .unwrap()
        .to_be_bytes()
        .to_vec();
    bytes.extend_from_slice(name.as_bytes());
    bytes.extend_from_slice(body);
    bytes
}

/// A movie whose 1920x1080 track is turned a quarter when `turned`, with its index at the end.
fn mp4(turned: bool) -> Vec<u8> {
    let mut mvhd = vec![0u8; 20];
    mvhd[12..16].copy_from_slice(&1000u32.to_be_bytes());
    mvhd[16..20].copy_from_slice(&2500u32.to_be_bytes());
    let mut tkhd = vec![0u8; 84];
    let (a, b): (i32, i32) = if turned { (0, 0x1_0000) } else { (0x1_0000, 0) };
    tkhd[40..44].copy_from_slice(&a.to_be_bytes());
    tkhd[44..48].copy_from_slice(&b.to_be_bytes());
    tkhd[76..80].copy_from_slice(&(1920u32 << 16).to_be_bytes());
    tkhd[80..84].copy_from_slice(&(1080u32 << 16).to_be_bytes());
    let mut movie = mp4_box("mvhd", &mvhd);
    movie.extend(mp4_box("trak", &mp4_box("tkhd", &tkhd)));
    let mut file = mp4_box("ftyp", b"isom");
    file.extend(mp4_box("mdat", &[0u8; 64]));
    file.extend(mp4_box("moov", &movie));
    file
}

fn picture(bytes: Vec<u8>, extension: &str) -> Option<(u32, u32, bool)> {
    picture_size(&mut Cursor::new(bytes), extension).map(|s| (s.width, s.height, s.turned))
}

fn video(bytes: Vec<u8>, extension: &str) -> Option<(u32, u32, Option<f64>)> {
    video_size(&mut Cursor::new(bytes), extension).map(|s| (s.width, s.height, s.duration))
}

#[test]
fn pictures_report_stored_size_and_a_quarter_turn() {
    assert_eq!(picture(png(1920, 1080), "png"), Some((1920, 1080, false)));
    assert_eq!(picture(jpeg(1), "jpg"), Some((400, 300, false)));
    assert_eq!(picture(jpeg(6), "jpg"), Some((400, 300, true)));
    let svg = br#"<?xml version="1.0"?><svg width="320px" height="200" viewBox="0 0 8 5">"#;
    assert_eq!(picture(svg.to_vec(), "svg"), Some((320, 200, false)));
    let shape = br#"<svg viewBox="0 0 24 12"></svg>"#;
    assert_eq!(picture(shape.to_vec(), "svg"), Some((2000, 1000, false)));
}

#[test]
fn unreadable_headers_report_nothing() {
    assert_eq!(picture(b"not a picture at all".to_vec(), "png"), None);
    assert_eq!(picture(png(0, 10), "png"), None);
    assert_eq!(video(b"not a video".to_vec(), "mp4"), None);
    assert_eq!(video(b"not a video".to_vec(), "webm"), None);
}

#[test]
fn jpeg_fill_bytes_stop_at_the_scan_limit() {
    let mut bytes = vec![0xff, 0xd8];
    bytes.resize(300 * 1024, 0xff);
    // A valid frame past the limit: finding it would mean the fill was walked to the end.
    bytes.extend_from_slice(&[0xc0, 0, 11, 8, 0x01, 0x2c, 0x01, 0x90, 1, 1, 0x11, 0]);
    assert_eq!(picture(bytes, "jpg"), None);
}

#[test]
fn a_video_with_too_many_boxes_keeps_the_size_already_found() {
    // Padding after the track header, inside the last track, runs the walk out of budget.
    let mut file = mp4(false);
    let padding: Vec<u8> = (0..5000).flat_map(|_| mp4_box("free", &[])).collect();
    for name in [b"moov", b"trak"] {
        let at = file.windows(4).position(|window| window == name).unwrap() - 4;
        let size = u32::from_be_bytes(file[at..at + 4].try_into().unwrap());
        let grown = size + u32::try_from(padding.len()).unwrap();
        file[at..at + 4].copy_from_slice(&grown.to_be_bytes());
    }
    file.extend(padding);
    assert_eq!(
        video(file, "mp4").map(|(w, h, _)| (w, h)),
        Some((1920, 1080))
    );
}

#[test]
fn a_fragmented_movie_reports_its_size_however_many_fragments_follow() {
    let mut file = mp4(false);
    file.extend((0..5000).flat_map(|_| mp4_box("moof", &[])));
    assert_eq!(video(file, "mp4"), Some((1920, 1080, Some(2.5))));
}

#[test]
fn videos_report_shown_size_and_length() {
    assert_eq!(video(mp4(false), "mp4"), Some((1920, 1080, Some(2.5))));
    assert_eq!(video(mp4(true), "mov"), Some((1080, 1920, Some(2.5))));
}

#[test]
fn webm_reports_its_video_track() {
    let mut file = vec![0x1a, 0x45, 0xdf, 0xa3, 0x80];
    // A segment of unknown size, as recorders write it.
    file.extend_from_slice(&[
        0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    ]);
    file.extend_from_slice(&[0x16, 0x54, 0xae, 0x6b, 0x8c, 0xae, 0x8a, 0xe0, 0x88]);
    file.extend_from_slice(&[0xb0, 0x82, 0x02, 0x80, 0xba, 0x82, 0x01, 0x68]);
    file.extend_from_slice(&[0x1f, 0x43, 0xb6, 0x75, 0x80]);
    assert_eq!(video(file, "webm"), Some((640, 360, None)));
}

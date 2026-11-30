use super::*;

#[test]
fn attachment_type_and_size_matrix() {
    for extension in ["jpg", "jpeg", "png", "gif", "webp"] {
        assert_eq!(
            attachment_plan(extension, MODEL_BYTES, Some((2000, 1500)), false),
            ImagePlan::Original
        );
        let expected = if matches!(extension, "gif" | "webp") {
            ImagePlan::SystemJpeg
        } else {
            ImagePlan::Jpeg
        };
        assert_eq!(
            attachment_plan(extension, MODEL_BYTES + 1, Some((2000, 1500)), false),
            expected
        );
        assert_eq!(
            attachment_plan(extension, 100, Some((2001, 1500)), false),
            expected
        );
        assert_eq!(
            attachment_plan(extension, 100, Some((0, 1)), false),
            ImagePlan::Refuse
        );
        assert_eq!(
            attachment_plan(extension, 100, Some((16000, 16000)), false),
            ImagePlan::Refuse
        );
    }
    for extension in [
        "heic", "heif", "avif", "tif", "tiff", "bmp", "dng", "raw", "cr2", "cr3", "nef", "arw",
        "orf", "rw2", "raf", "pef", "srw",
    ] {
        assert_eq!(
            attachment_plan(extension, 25 * 1024 * 1024, None, false),
            ImagePlan::SystemJpeg
        );
    }
    for extension in ["gif", "webp"] {
        assert_eq!(
            attachment_plan(extension, 100, Some((100, 100)), true),
            ImagePlan::SystemJpeg
        );
    }
    for extension in [
        "svg", "mov", "mp4", "webm", "mp3", "wav", "m4a", "pdf", "zip", "docx", "xlsx", "pptx",
        "rs", "ts", "txt", "bin", "unknown",
    ] {
        assert_eq!(
            attachment_plan(extension, 100 * 1024 * 1024, None, false),
            ImagePlan::Path
        );
        assert_eq!(
            attachment_plan(extension, MAX_SOURCE_BYTES, None, false),
            ImagePlan::Path
        );
    }
    assert_eq!(
        attachment_plan("jpg", MAX_SOURCE_BYTES + 1, None, false),
        ImagePlan::Refuse
    );
    assert_eq!(attachment_plan("jpg", 0, None, false), ImagePlan::Refuse);
}

#[test]
fn large_image_keeps_original_and_delivers_a_bounded_jpeg() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("phone.png");
    let image = image::RgbImage::from_pixel(2200, 20, image::Rgb([5, 30, 200]));
    image.save(&source).unwrap();
    let original = std::fs::read(&source).unwrap();
    let text = format!("before {} after", marker("image", &source, Some("image1")));
    let prepared = prepare(text, || Ok(dir.path().canonicalize().unwrap()), |_| Ok(())).unwrap();
    let segments = codeterm_wire::envelope::parse_envelope(&prepared);
    let paths: Vec<_> = segments
        .into_iter()
        .filter_map(|segment| match segment {
            MessageSegment::Attachment { kind, path, .. } => Some((kind, path)),
            _ => None,
        })
        .collect();
    assert_eq!(paths.len(), 2);
    assert_eq!(
        paths[0],
        ("file".into(), source.to_string_lossy().into_owned())
    );
    assert_eq!(paths[1].0, "image");
    let model = Path::new(&paths[1].1);
    assert!(codeterm_local_preview::html_preview::checked_path(&paths[1].1).is_ok());
    assert!(!paths[1].1.starts_with(r"\\?\"));
    assert_eq!(
        ImageReader::open(model).unwrap().into_dimensions().unwrap(),
        (2000, 18)
    );
    assert!(std::fs::metadata(model).unwrap().len() <= MODEL_BYTES);
    assert_eq!(std::fs::read(source).unwrap(), original);
    assert!(prepared.starts_with("before ") && prepared.ends_with(" after"));
    let thumbnail = preview(Path::new("phone.png"), || Ok(original)).unwrap();
    assert_eq!(thumbnail.media_type, "image/jpeg");
    assert!(thumbnail.data.starts_with("data:image/jpeg;base64,"));
}

#[test]
fn path_only_types_do_not_open_or_decode_files() {
    for extension in ["mov", "pdf", "zip", "bin", "svg"] {
        let input = marker(
            "file",
            Path::new(&format!("/missing/file.{extension}")),
            None,
        );
        assert_eq!(
            prepare(
                input.clone(),
                || panic!("must not allocate preview storage"),
                |_| panic!("must not register a model")
            )
            .unwrap(),
            input
        );
        assert!(
            preview(Path::new(&format!("/missing/file.{extension}")), || panic!(
                "must not load bytes for a file chip"
            ))
            .is_err()
        );
    }
    let svg = marker("image", Path::new("/missing/vector.svg"), Some("image1"));
    let output = prepare(
        svg,
        || panic!("must not decode SVG"),
        |_| panic!("must not register SVG"),
    )
    .unwrap();
    assert!(output.contains("kind=\"file\""));
    let quoted = "`<domios type=\"attachment\" kind=\"image\" path=\"/missing/phone.jpg\" />`";
    assert_eq!(
        prepare(
            quoted.into(),
            || panic!("quoted examples are not files"),
            |_| panic!("must not register quoted files")
        )
        .unwrap(),
        quoted
    );
}

#[test]
fn gif_metadata_distinguishes_a_single_image_from_animation() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("image.gif");
    let mut header = b"GIF89a".to_vec();
    header.extend_from_slice(&[1, 0, 1, 0, 0, 0, 0]);
    let frame = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0];
    for frames in [1, 2] {
        let mut bytes = header.clone();
        for _ in 0..frames {
            bytes.extend_from_slice(&frame);
        }
        bytes.push(0x3b);
        std::fs::write(&path, bytes).unwrap();
        assert_eq!(headers::inspect(&path, "gif"), Some(((1, 1), frames > 1)));
    }
}

#[cfg(not(target_os = "macos"))]
#[test]
fn unavailable_camera_decoder_delivers_original_with_an_explanation() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("phone.HEIC");
    std::fs::write(&path, b"opaque-camera-original").unwrap();
    let output = prepare(
        marker("file", &path, None),
        || Ok(dir.path().to_path_buf()),
        |_| panic!("an unavailable conversion creates no model authority"),
    )
    .unwrap();
    assert!(output.contains("kind=\"file\""));
    assert!(output.contains("Model preview unavailable"));
    assert_eq!(std::fs::read(path).unwrap(), b"opaque-camera-original");
}

#[test]
fn oversized_model_jpeg_falls_back_to_original_file_path() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("dense.png");
    let image = image::RgbImage::from_pixel(2200, 20, image::Rgb([5, 30, 200]));
    image.save(&source).unwrap();
    let original = std::fs::read(&source).unwrap();
    let text = format!("before {} after", marker("image", &source, Some("image1")));
    let prepared = prepare_with_model_bytes(
        text,
        || Ok(dir.path().canonicalize().unwrap()),
        |_| panic!("fallback must not register a model copy"),
        16,
    )
    .unwrap();
    let attachments: Vec<_> = codeterm_wire::envelope::parse_envelope(&prepared)
        .into_iter()
        .filter_map(|segment| match segment {
            MessageSegment::Attachment {
                kind, path, label, ..
            } => Some((kind, path, label)),
            _ => None,
        })
        .collect();
    assert_eq!(
        attachments,
        vec![(
            "file".into(),
            source.to_string_lossy().into_owned(),
            Some("image1".into()),
        )]
    );
    assert!(prepared.starts_with("before ") && prepared.ends_with(" after"));
    let generated_jpegs: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.file_name().to_string_lossy().ends_with("-model.jpg"))
        .collect();
    assert!(generated_jpegs.is_empty());
    assert_eq!(std::fs::read(&source).unwrap(), original);
}

fn write_valid_oversized_png(path: &Path, width: u32, height: u32, min_bytes: usize) {
    let mut encoded = Vec::new();
    let img = image::RgbImage::from_pixel(width, height, image::Rgb([18, 92, 164]));
    img.write_to(
        &mut std::io::Cursor::new(&mut encoded),
        image::ImageFormat::Png,
    )
    .unwrap();
    // Insert a valid ancillary tEXt chunk before IEND so the PNG is >4 MiB and fully decodable.
    let iend_len = 12;
    let pad = min_bytes.saturating_sub(encoded.len());
    if pad > 0 {
        let mut chunk_data = Vec::with_capacity(pad + 5);
        chunk_data.extend_from_slice(b"pad\0");
        chunk_data.resize(pad + 4, b'x');
        let mut out = Vec::with_capacity(encoded.len() + chunk_data.len() + 12);
        out.extend_from_slice(&encoded[..encoded.len() - iend_len]);
        out.extend_from_slice(&(chunk_data.len() as u32).to_be_bytes());
        out.extend_from_slice(b"tEXt");
        out.extend_from_slice(&chunk_data);
        // CRC32 over type + data (IEEE polynomial 0xedb88320).
        let mut crc: u32 = 0xffff_ffff;
        for &byte in b"tEXt".iter().chain(chunk_data.iter()) {
            crc ^= u32::from(byte);
            for _ in 0..8 {
                crc = if crc & 1 != 0 {
                    (crc >> 1) ^ 0xedb8_8320
                } else {
                    crc >> 1
                };
            }
        }
        out.extend_from_slice(&(!crc).to_be_bytes());
        out.extend_from_slice(&encoded[encoded.len() - iend_len..]);
        std::fs::write(path, out).unwrap();
    } else {
        std::fs::write(path, encoded).unwrap();
    }
}

#[test]
fn six_file_batch_admission_inspect_skips_decode_and_defers_large_png() {
    let dir = tempfile::tempdir().unwrap();
    let large_png = dir.path().join("large.png");
    let small_png = dir.path().join("small.png");
    let small_jpg = dir.path().join("small.jpg");
    let sample_pdf = dir.path().join("sample.pdf");
    let notes_txt = dir.path().join("notes.txt");
    let large_wav = dir.path().join("large.wav");

    // Valid PNG IHDR (1200x1200 RGB) followed by undecodable bytes > 4 MiB:
    // proves inspect_for_admission validates header + size without decoding pixels.
    let mut header_only = Vec::new();
    image::RgbImage::from_pixel(1200, 1200, image::Rgb([10, 20, 30]))
        .write_to(
            &mut std::io::Cursor::new(&mut header_only),
            image::ImageFormat::Png,
        )
        .unwrap();
    header_only.truncate(33); // PNG signature (8) + IHDR chunk (25)
    header_only.resize(4 * 1024 * 1024 + 20 * 1024, 0xff);
    std::fs::write(&large_png, &header_only).unwrap();

    image::RgbImage::from_pixel(128, 128, image::Rgb([200, 10, 10]))
        .save(&small_png)
        .unwrap();
    image::RgbImage::from_pixel(64, 64, image::Rgb([10, 200, 10]))
        .save(&small_jpg)
        .unwrap();
    std::fs::write(&sample_pdf, b"%PDF-1.4\nopaque\n").unwrap();
    std::fs::write(&notes_txt, b"opaque-notes\n").unwrap();
    std::fs::write(&large_wav, vec![0u8; 1_200_000]).unwrap();

    let batch = format!(
        "opaque-prompt\n\n{}\n{}\n{}\n{}\n{}\n{}",
        marker("image", &large_png, None),
        marker("image", &small_png, None),
        marker("image", &small_jpg, None),
        marker("file", &sample_pdf, None),
        marker("file", &notes_txt, None),
        marker("voice", &large_wav, None),
    );

    let started = std::time::Instant::now();
    let deferred = inspect_for_admission(&batch).unwrap();
    let elapsed = started.elapsed();
    assert!(
        deferred,
        "4+ MiB PNG must defer heavy conversion off admission"
    );
    assert!(
        elapsed < std::time::Duration::from_millis(500),
        "admission inspect took {elapsed:?}, expected < 500ms"
    );

    // Small-only batch needs no deferred conversion.
    let small_only = format!(
        "opaque\n{}\n{}\n{}\n{}",
        marker("image", &small_png, None),
        marker("image", &small_jpg, None),
        marker("file", &sample_pdf, None),
        marker("voice", &large_wav, None),
    );
    assert!(!inspect_for_admission(&small_only).unwrap());

    // Empty image is still refused before admission.
    let empty_png = dir.path().join("empty.png");
    std::fs::write(&empty_png, b"").unwrap();
    assert!(inspect_for_admission(&marker("image", &empty_png, None)).is_err());
}

#[test]
fn within_edge_oversized_png_converts_via_bounded_buffer_without_resizing() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("within-edge.png");
    write_valid_oversized_png(&source, 1200, 1200, 4 * 1024 * 1024 + 16 * 1024);
    let original = std::fs::read(&source).unwrap();
    assert!(original.len() as u64 > MODEL_BYTES);

    let text = format!("opaque {}", marker("image", &source, Some("img")));
    let prepared = prepare(text, || Ok(dir.path().canonicalize().unwrap()), |_| Ok(())).unwrap();
    let attachments: Vec<_> = codeterm_wire::envelope::parse_envelope(&prepared)
        .into_iter()
        .filter_map(|segment| match segment {
            MessageSegment::Attachment { kind, path, .. } => Some((kind, path)),
            _ => None,
        })
        .collect();
    assert_eq!(attachments.len(), 2);
    assert_eq!(
        attachments[0],
        ("file".into(), source.to_string_lossy().into_owned())
    );
    assert_eq!(attachments[1].0, "image");
    let model = Path::new(&attachments[1].1);
    assert_eq!(
        ImageReader::open(model).unwrap().into_dimensions().unwrap(),
        (1200, 1200)
    );
    assert!(std::fs::metadata(model).unwrap().len() <= MODEL_BYTES);
    assert_eq!(std::fs::read(&source).unwrap(), original);
}

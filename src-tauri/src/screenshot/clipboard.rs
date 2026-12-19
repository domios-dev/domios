use codeterm_client_shell::app_runtime::AppHandle;

pub(crate) enum ClipboardImage {
    RgbaAndPng {
        rgba: Vec<u8>,
        width: u32,
        height: u32,
        png: Vec<u8>,
    },
    #[cfg_attr(not(any(all(unix, not(target_os = "macos")), test)), allow(dead_code))]
    EncodedPng(Vec<u8>),
}

/// Pure decision helper: determines whether a captured payload is valid to place on the clipboard.
/// Cancelled captures never invoke clipboard copy, and empty or mismatched buffers are skipped.
pub(crate) fn should_copy_image(image: &ClipboardImage) -> bool {
    match image {
        ClipboardImage::RgbaAndPng {
            rgba,
            width,
            height,
            png,
        } => {
            if *width == 0 || *height == 0 || png.is_empty() {
                return false;
            }
            let expected = (*width as usize)
                .checked_mul(*height as usize)
                .and_then(|px| px.checked_mul(4));
            expected == Some(rgba.len())
        }
        ClipboardImage::EncodedPng(png) => !png.is_empty(),
    }
}

/// Composites an RGBA channel over white so 24-bit DIB output never turns translucent alpha black.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(crate) fn flatten_rgba_channel_over_white(channel: u8, alpha: u8) -> u8 {
    if alpha == 255 {
        return channel;
    }
    let c = channel as u32;
    let a = alpha as u32;
    let inv = 255 - a;
    ((c * a + 255 * inv + 127) / 255) as u8
}

/// Builds a Windows `CF_DIB` payload: 40-byte `BITMAPINFOHEADER` followed by bottom-up
/// 24-bit `BI_RGB` BGR rows padded to 4-byte boundaries, with alpha flattened over white.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(crate) fn build_cf_dib_24(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 {
        return Err("Cannot build DIB for empty image".into());
    }
    let width_i32 = i32::try_from(width).map_err(|_| "Image width exceeds DIB limit")?;
    let height_i32 = i32::try_from(height).map_err(|_| "Image height exceeds DIB limit")?;
    let expected_rgba = (width as usize)
        .checked_mul(height as usize)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| "Image dimensions overflow RGBA buffer size".to_string())?;
    if rgba.len() != expected_rgba {
        return Err("RGBA buffer length does not match image dimensions".into());
    }

    let row_bytes = (width as usize)
        .checked_mul(3)
        .ok_or_else(|| "Image row stride overflows".to_string())?;
    let row_stride = row_bytes
        .checked_add(3)
        .map(|n| n & !3)
        .ok_or_else(|| "Aligned DIB row stride overflows".to_string())?;
    let pixel_bytes = row_stride
        .checked_mul(height as usize)
        .ok_or_else(|| "DIB pixel buffer size overflows".to_string())?;
    let image_size_u32 =
        u32::try_from(pixel_bytes).map_err(|_| "DIB pixel data exceeds 32-bit size limit")?;
    let total_bytes = 40usize
        .checked_add(pixel_bytes)
        .ok_or_else(|| "Total DIB size overflows".to_string())?;

    let mut out = vec![0u8; total_bytes];
    // BITMAPINFOHEADER (40 bytes, little-endian).
    out[0..4].copy_from_slice(&40u32.to_le_bytes()); // biSize
    out[4..8].copy_from_slice(&width_i32.to_le_bytes()); // biWidth
    out[8..12].copy_from_slice(&height_i32.to_le_bytes()); // biHeight (>0 = bottom-up)
    out[12..14].copy_from_slice(&1u16.to_le_bytes()); // biPlanes
    out[14..16].copy_from_slice(&24u16.to_le_bytes()); // biBitCount
    out[16..20].copy_from_slice(&0u32.to_le_bytes()); // biCompression = BI_RGB
    out[20..24].copy_from_slice(&image_size_u32.to_le_bytes()); // biSizeImage

    let src_row_stride = (width as usize) * 4;
    for y in 0..(height as usize) {
        let src_y = (height as usize) - 1 - y;
        let src_row = &rgba[src_y * src_row_stride..(src_y + 1) * src_row_stride];
        let dst_row = &mut out[40 + y * row_stride..40 + (y + 1) * row_stride];
        for x in 0..(width as usize) {
            let s = x * 4;
            let a = src_row[s + 3];
            let r = flatten_rgba_channel_over_white(src_row[s], a);
            let g = flatten_rgba_channel_over_white(src_row[s + 1], a);
            let b = flatten_rgba_channel_over_white(src_row[s + 2], a);
            let d = x * 3;
            dst_row[d] = b;
            dst_row[d + 1] = g;
            dst_row[d + 2] = r;
        }
    }
    Ok(out)
}

/// Decodes a PNG buffer into packed RGBA8 pixels off the UI thread (used for Linux Wayland portal captures).
#[cfg_attr(not(any(all(unix, not(target_os = "macos")), test)), allow(dead_code))]
pub(crate) fn decode_png_to_rgba(png_bytes: &[u8]) -> Result<(Vec<u8>, u32, u32), String> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(png_bytes));
    decoder.set_transformations(
        png::Transformations::EXPAND | png::Transformations::STRIP_16 | png::Transformations::ALPHA,
    );
    let mut reader = decoder
        .read_info()
        .map_err(|err| format!("PNG clipboard decode header failed: {err}"))?;
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let info = reader
        .next_frame(&mut buf)
        .map_err(|err| format!("PNG clipboard decode frame failed: {err}"))?;
    buf.truncate(info.buffer_size());

    let rgba = match info.color_type {
        png::ColorType::Rgba => buf,
        png::ColorType::Rgb => {
            let mut out = Vec::with_capacity((info.width as usize) * (info.height as usize) * 4);
            for chunk in buf.chunks_exact(3) {
                out.extend_from_slice(&[chunk[0], chunk[1], chunk[2], 255]);
            }
            out
        }
        png::ColorType::GrayscaleAlpha => {
            let mut out = Vec::with_capacity((info.width as usize) * (info.height as usize) * 4);
            for chunk in buf.chunks_exact(2) {
                out.extend_from_slice(&[chunk[0], chunk[0], chunk[0], chunk[1]]);
            }
            out
        }
        png::ColorType::Grayscale => {
            let mut out = Vec::with_capacity((info.width as usize) * (info.height as usize) * 4);
            for &v in &buf {
                out.extend_from_slice(&[v, v, v, 255]);
            }
            out
        }
        other => {
            return Err(format!(
                "Unsupported decoded PNG color type for clipboard: {other:?}"
            ));
        }
    };
    Ok((rgba, info.width, info.height))
}

/// Copies a confirmed screenshot to the system clipboard without blocking the caller,
/// async runtime, or UI thread. Failures are debug-logged only and never affect chat delivery.
pub(crate) fn copy_captured_image_async(app: &AppHandle, image: ClipboardImage) {
    if !should_copy_image(&image) {
        log::debug!("[screenshot] skipping clipboard copy for empty or invalid image");
        return;
    }

    #[cfg(windows)]
    {
        let _ = app;
        if let Err(err) = std::thread::Builder::new()
            .name("domios-screenshot-clipboard".into())
            .spawn(move || {
                if let Err(copy_err) = copy_windows(image) {
                    log::debug!("[screenshot] Windows clipboard copy failed: {copy_err}");
                }
            })
        {
            log::debug!("[screenshot] could not spawn clipboard worker: {err}");
        }
    }

    #[cfg(target_os = "macos")]
    {
        let app_for_main = app.clone();
        if let Err(err) = std::thread::Builder::new()
            .name("domios-screenshot-clipboard".into())
            .spawn(move || {
                let ClipboardImage::RgbaAndPng { png, .. } = image else {
                    return;
                };
                // Encode TIFF off the main thread so the NSPasteboard write on main thread is instant.
                let tiff = encode_macos_tiff(&png);
                if let Err(schedule_err) = app_for_main.run_on_main_thread(move || {
                    if let Err(copy_err) = write_macos_pasteboard(&png, tiff.as_deref()) {
                        log::debug!("[screenshot] macOS clipboard copy failed: {copy_err}");
                    }
                }) {
                    log::debug!(
                        "[screenshot] could not schedule macOS clipboard write: {schedule_err}"
                    );
                }
            })
        {
            log::debug!("[screenshot] could not spawn macOS clipboard worker: {err}");
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let app_for_main = app.clone();
        match image {
            ClipboardImage::RgbaAndPng {
                rgba,
                width,
                height,
                ..
            } => {
                if let Err(err) = app_for_main.run_on_main_thread(move || {
                    if let Err(copy_err) = copy_linux_gtk_rgba(rgba, width, height) {
                        log::debug!("[screenshot] Linux clipboard copy failed: {copy_err}");
                    }
                }) {
                    log::debug!("[screenshot] could not schedule Linux clipboard write: {err}");
                }
            }
            ClipboardImage::EncodedPng(png_bytes) => {
                if let Err(err) = std::thread::Builder::new()
                    .name("domios-screenshot-clipboard".into())
                    .spawn(move || match decode_png_to_rgba(&png_bytes) {
                        Ok((rgba, width, height)) => {
                            if let Err(schedule_err) = app_for_main.run_on_main_thread(move || {
                                if let Err(copy_err) = copy_linux_gtk_rgba(rgba, width, height) {
                                    log::debug!(
                                        "[screenshot] Linux clipboard copy failed: {copy_err}"
                                    );
                                }
                            }) {
                                log::debug!(
                                    "[screenshot] could not schedule Linux clipboard write: {schedule_err}"
                                );
                            }
                        }
                        Err(decode_err) => {
                            log::debug!("[screenshot] Linux clipboard PNG decode failed: {decode_err}");
                        }
                    })
                {
                    log::debug!("[screenshot] could not spawn Linux clipboard worker: {err}");
                }
            }
        }
    }

    #[cfg(not(any(windows, unix)))]
    {
        let _ = (app, image);
    }
}

#[cfg(windows)]
fn copy_windows(image: ClipboardImage) -> Result<(), String> {
    use std::time::Duration;
    use windows::core::w;
    use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL};
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
    };
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

    const CF_DIB: u32 = 8;

    struct ClipboardGuard;
    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseClipboard();
            }
        }
    }

    fn alloc_and_set(format: u32, data: &[u8]) -> Result<(), String> {
        let hmem: HGLOBAL = unsafe { GlobalAlloc(GMEM_MOVEABLE, data.len()) }
            .map_err(|err| format!("GlobalAlloc failed: {err}"))?;
        let ptr = unsafe { GlobalLock(hmem) };
        if ptr.is_null() {
            unsafe {
                let _ = GlobalFree(Some(hmem));
            }
            return Err("GlobalLock returned null".into());
        }
        unsafe {
            std::ptr::copy_nonoverlapping(data.as_ptr(), ptr.cast::<u8>(), data.len());
            let _ = GlobalUnlock(hmem);
        }
        if let Err(err) = unsafe { SetClipboardData(format, Some(HANDLE(hmem.0))) } {
            unsafe {
                let _ = GlobalFree(Some(hmem));
            }
            return Err(format!("SetClipboardData(format={format}) failed: {err}"));
        }
        // On success the OS owns `hmem` and frees it when the clipboard is next emptied.
        Ok(())
    }

    let ClipboardImage::RgbaAndPng {
        rgba,
        width,
        height,
        png,
    } = image
    else {
        return Err("Unsupported clipboard payload on Windows".into());
    };

    // Build CF_DIB before opening the clipboard so the global clipboard lock is held minimally.
    let dib = build_cf_dib_24(&rgba, width, height)?;

    // Clipboard History or another app can hold the lock briefly; bounded retry off-thread only.
    let mut opened = false;
    for attempt in 0..5 {
        if unsafe { OpenClipboard(None) }.is_ok() {
            opened = true;
            break;
        }
        if attempt < 4 {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    if !opened {
        return Err("OpenClipboard failed after retries".into());
    }
    let _guard = ClipboardGuard;

    unsafe {
        EmptyClipboard().map_err(|err| format!("EmptyClipboard failed: {err}"))?;
    }

    // Write both PNG (Telegram, browsers, Office) and CF_DIB (Paint, Win32 apps).
    let png_format = unsafe { RegisterClipboardFormatW(w!("PNG")) };
    let mut wrote_any = false;
    if png_format != 0 {
        match alloc_and_set(png_format, &png) {
            Ok(()) => wrote_any = true,
            Err(err) => log::debug!("[screenshot] Windows PNG clipboard format failed: {err}"),
        }
    }
    match alloc_and_set(CF_DIB, &dib) {
        Ok(()) => wrote_any = true,
        Err(err) => log::debug!("[screenshot] Windows CF_DIB clipboard format failed: {err}"),
    }

    if !wrote_any {
        return Err("Failed to write any Windows clipboard image format".into());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn encode_macos_tiff(png: &[u8]) -> Option<Vec<u8>> {
    use objc2::rc::autoreleasepool;
    use objc2::AnyThread;
    use objc2_app_kit::NSImage;
    use objc2_foundation::NSData;

    autoreleasepool(|_| {
        let png_data = NSData::with_bytes(png);
        let image = NSImage::initWithData(NSImage::alloc(), &png_data)?;
        let tiff_data = image.TIFFRepresentation()?;
        Some(tiff_data.to_vec())
    })
}

#[cfg(target_os = "macos")]
fn write_macos_pasteboard(png: &[u8], tiff: Option<&[u8]>) -> Result<(), String> {
    use objc2_app_kit::{NSPasteboard, NSPasteboardTypePNG, NSPasteboardTypeTIFF};
    use objc2_foundation::{NSArray, NSData};

    let png_type = unsafe { NSPasteboardTypePNG };
    let tiff_type = unsafe { NSPasteboardTypeTIFF };
    let png_data = NSData::with_bytes(png);
    let tiff_data = tiff.map(NSData::with_bytes);

    let pb = NSPasteboard::generalPasteboard();
    let types = if tiff_data.is_some() {
        NSArray::from_slice(&[png_type, tiff_type])
    } else {
        NSArray::from_slice(&[png_type])
    };
    unsafe {
        pb.declareTypes_owner(&types, None);
    }

    let wrote_png = pb.setData_forType(Some(&png_data), png_type);
    let wrote_tiff = tiff_data
        .as_deref()
        .map(|data| pb.setData_forType(Some(data), tiff_type))
        .unwrap_or(false);

    if !wrote_png && !wrote_tiff {
        return Err("NSPasteboard setData_forType failed for both PNG and TIFF".into());
    }
    Ok(())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn copy_linux_gtk_rgba(rgba: Vec<u8>, width: u32, height: u32) -> Result<(), String> {
    if !gtk::is_initialized_main_thread() {
        return Err("GTK is not initialized on the main thread".into());
    }
    let width_i32 = i32::try_from(width).map_err(|_| "Image width exceeds Pixbuf limit")?;
    let height_i32 = i32::try_from(height).map_err(|_| "Image height exceeds Pixbuf limit")?;
    let rowstride = width
        .checked_mul(4)
        .and_then(|s| i32::try_from(s).ok())
        .ok_or_else(|| "Image row stride exceeds Pixbuf limit".to_string())?;
    let bytes = gtk::glib::Bytes::from_owned(rgba);
    let pixbuf = gtk::gdk_pixbuf::Pixbuf::from_bytes(
        &bytes,
        gtk::gdk_pixbuf::Colorspace::Rgb,
        true,
        8,
        width_i32,
        height_i32,
        rowstride,
    );
    let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
    clipboard.set_image(&pixbuf);
    clipboard.store();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn should_copy_image_accepts_valid_payloads_and_rejects_empty_or_mismatched() {
        assert!(should_copy_image(&ClipboardImage::RgbaAndPng {
            rgba: vec![255; 2 * 2 * 4],
            width: 2,
            height: 2,
            png: vec![0x89, b'P', b'N', b'G'],
        }));
        assert!(should_copy_image(&ClipboardImage::EncodedPng(vec![
            1, 2, 3
        ])));
        assert!(!should_copy_image(&ClipboardImage::EncodedPng(Vec::new())));
        assert!(!should_copy_image(&ClipboardImage::RgbaAndPng {
            rgba: Vec::new(),
            width: 0,
            height: 2,
            png: vec![1],
        }));
        assert!(!should_copy_image(&ClipboardImage::RgbaAndPng {
            rgba: vec![0; 12],
            width: 2,
            height: 2,
            png: vec![1],
        }));
        assert!(!should_copy_image(&ClipboardImage::RgbaAndPng {
            rgba: vec![0; 16],
            width: 2,
            height: 2,
            png: Vec::new(),
        }));
    }

    #[test]
    fn flatten_rgba_channel_over_white_keeps_opaque_exact_and_never_turns_alpha_black() {
        assert_eq!(flatten_rgba_channel_over_white(0, 255), 0);
        assert_eq!(flatten_rgba_channel_over_white(123, 255), 123);
        assert_eq!(flatten_rgba_channel_over_white(0, 0), 255);
        assert_eq!(flatten_rgba_channel_over_white(10, 0), 255);
        assert_eq!(flatten_rgba_channel_over_white(0, 128), 127);
        assert_eq!(flatten_rgba_channel_over_white(255, 128), 255);
    }

    #[test]
    fn build_cf_dib_24_writes_bottom_up_4byte_aligned_bgr_with_white_alpha_composite() {
        // 3x2 image: 3*3 = 9 bytes per row -> padded to 12 bytes per row (3 zero padding bytes).
        #[rustfmt::skip]
        let rgba: Vec<u8> = vec![
            // Top row (y = 0): Red opaque, Green transparent, Blue 50% alpha
            255, 0, 0, 255,   0, 200, 0, 0,   0, 0, 0, 128,
            // Bottom row (y = 1): Cyan opaque, White opaque, Dark gray opaque
            10, 20, 30, 255,  255, 255, 255, 255,  40, 50, 60, 255,
        ];
        let dib = build_cf_dib_24(&rgba, 3, 2).expect("valid 3x2 DIB");

        // Header checks (BITMAPINFOHEADER = 40 bytes, image size = 12 * 2 = 24 bytes).
        assert_eq!(dib.len(), 40 + 24);
        assert_eq!(u32::from_le_bytes(dib[0..4].try_into().unwrap()), 40);
        assert_eq!(i32::from_le_bytes(dib[4..8].try_into().unwrap()), 3);
        assert_eq!(i32::from_le_bytes(dib[8..12].try_into().unwrap()), 2);
        assert_eq!(u16::from_le_bytes(dib[12..14].try_into().unwrap()), 1);
        assert_eq!(u16::from_le_bytes(dib[14..16].try_into().unwrap()), 24);
        assert_eq!(u32::from_le_bytes(dib[16..20].try_into().unwrap()), 0);
        assert_eq!(u32::from_le_bytes(dib[20..24].try_into().unwrap()), 24);

        // First DIB row is source bottom row (y = 1) in BGR order + 3 zero padding bytes.
        assert_eq!(
            &dib[40..52],
            &[30, 20, 10, 255, 255, 255, 60, 50, 40, 0, 0, 0]
        );
        // Second DIB row is source top row (y = 0): Red -> BGR(0,0,255), transparent -> white(255,255,255), 50% black -> gray(127,127,127).
        assert_eq!(
            &dib[52..64],
            &[0, 0, 255, 255, 255, 255, 127, 127, 127, 0, 0, 0]
        );
    }

    #[test]
    fn build_cf_dib_24_rejects_empty_or_wrong_length() {
        assert!(build_cf_dib_24(&[], 0, 1).is_err());
        assert!(build_cf_dib_24(&[0; 8], 2, 2).is_err());
    }

    #[test]
    fn decode_png_to_rgba_round_trips_cropped_png() {
        let rgba = vec![
            10, 20, 30, 255, 40, 50, 60, 200, 70, 80, 90, 255, 100, 110, 120, 255,
        ];
        let png_bytes =
            super::super::types::crop_rgba_to_png(&rgba, 2, 2, 0, 0, 2, 2).expect("encode PNG");
        let (decoded, w, h) = decode_png_to_rgba(&png_bytes).expect("decode PNG");
        assert_eq!((w, h), (2, 2));
        assert_eq!(decoded, rgba);
    }
}

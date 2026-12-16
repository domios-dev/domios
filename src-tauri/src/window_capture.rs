#[cfg(any(not(target_os = "macos"), test))]
use std::io::Cursor;
use std::time::Duration;

use codeterm_client_shell::app_runtime::Runtime;

const MAX_REGION_SIDE_CSS: f64 = 8192.0;
#[cfg(not(target_os = "macos"))]
const MAX_CAPTURE_PNG_BYTES: usize = 32 * 1024 * 1024;
const MAX_CROPPED_PNG_BYTES: usize = 8 * 1024 * 1024;
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct CaptureRegion {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub viewport_width: f64,
    pub viewport_height: f64,
}

impl CaptureRegion {
    #[cfg(all(unix, not(target_os = "macos")))]
    fn covers_viewport(&self) -> bool {
        self.x == 0.0
            && self.y == 0.0
            && self.width == self.viewport_width
            && self.height == self.viewport_height
    }
}

fn validate_region(region: CaptureRegion) -> Result<CaptureRegion, String> {
    let values = [
        region.x,
        region.y,
        region.width,
        region.height,
        region.viewport_width,
        region.viewport_height,
    ];
    if values.iter().any(|value| !value.is_finite()) {
        return Err("capture_window_region: region coordinates must be finite".into());
    }
    if region.x < 0.0 || region.y < 0.0 {
        return Err("capture_window_region: region origin must be non-negative".into());
    }
    if region.width < 1.0 || region.height < 1.0 {
        return Err("capture_window_region: region is empty".into());
    }
    if region.width > MAX_REGION_SIDE_CSS || region.height > MAX_REGION_SIDE_CSS {
        return Err(format!(
            "capture_window_region: region exceeds {MAX_REGION_SIDE_CSS} px"
        ));
    }
    if region.viewport_width <= 0.0 || region.viewport_height <= 0.0 {
        return Err("capture_window_region: viewport dimensions must be positive".into());
    }
    Ok(region)
}

#[cfg(any(not(target_os = "macos"), test))]
pub(crate) fn compute_pixel_crop(
    region: CaptureRegion,
    img_w: u32,
    img_h: u32,
    fallback_scale: f64,
) -> Option<(u32, u32, u32, u32)> {
    if img_w == 0 || img_h == 0 {
        return None;
    }
    let scale = if fallback_scale.is_finite() && fallback_scale > 0.0 {
        fallback_scale
    } else {
        1.0
    };
    let sx = if region.viewport_width > 0.0 {
        img_w as f64 / region.viewport_width
    } else {
        scale
    };
    let sy = if region.viewport_height > 0.0 {
        img_h as f64 / region.viewport_height
    } else {
        scale
    };
    let clamp = |value: f64, limit: u32| value.round().clamp(0.0, limit as f64) as u32;
    let left = clamp(region.x * sx, img_w);
    let top = clamp(region.y * sy, img_h);
    let right = clamp((region.x + region.width) * sx, img_w);
    let bottom = clamp((region.y + region.height) * sy, img_h);
    if right <= left || bottom <= top {
        return None;
    }
    Some((left, top, right - left, bottom - top))
}

#[cfg(any(not(target_os = "macos"), test))]
pub(crate) fn crop_png_region(
    png_bytes: &[u8],
    region: CaptureRegion,
    fallback_scale: f64,
) -> Result<Vec<u8>, String> {
    let mut decoder = png::Decoder::new(Cursor::new(png_bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder
        .read_info()
        .map_err(|err| format!("capture_window_region: decode info: {err}"))?;
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let info = reader
        .next_frame(&mut buf)
        .map_err(|err| format!("capture_window_region: decode frame: {err}"))?;
    if info.bit_depth != png::BitDepth::Eight {
        return Err("capture_window_region: unsupported PNG bit depth".into());
    }
    let bpp = match info.color_type {
        png::ColorType::Rgba => 4usize,
        png::ColorType::Rgb => 3usize,
        png::ColorType::GrayscaleAlpha => 2usize,
        png::ColorType::Grayscale => 1usize,
        _ => return Err("capture_window_region: unsupported PNG color type".into()),
    };
    let (cx, cy, cw, ch) = compute_pixel_crop(region, info.width, info.height, fallback_scale)
        .ok_or_else(|| {
            "capture_window_region: selection lies outside the captured webview".to_string()
        })?;
    let src_stride = (info.width as usize) * bpp;
    let dst_stride = (cw as usize) * bpp;
    let mut cropped = vec![0u8; dst_stride * (ch as usize)];
    for row in 0..(ch as usize) {
        let src_start = ((cy as usize) + row) * src_stride + (cx as usize) * bpp;
        let src_end = src_start + dst_stride;
        if src_end > buf.len() {
            return Err("capture_window_region: decoded frame shorter than expected".into());
        }
        let dst_start = row * dst_stride;
        cropped[dst_start..dst_start + dst_stride].copy_from_slice(&buf[src_start..src_end]);
    }
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, cw, ch);
        encoder.set_color(info.color_type);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|err| format!("capture_window_region: encode header: {err}"))?;
        writer
            .write_image_data(&cropped)
            .map_err(|err| format!("capture_window_region: encode image: {err}"))?;
    }
    if out.len() > MAX_CROPPED_PNG_BYTES {
        return Err("capture_window_region: cropped screenshot exceeds size limit".into());
    }
    Ok(out)
}

#[tauri::command]
pub(crate) async fn capture_window_region(
    webview: tauri::Webview<Runtime>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    viewport_width: f64,
    viewport_height: f64,
) -> Result<Vec<u8>, String> {
    let region = validate_region(CaptureRegion {
        x,
        y,
        width,
        height,
        viewport_width,
        viewport_height,
    })?;
    let scale = webview.window().scale_factor().unwrap_or(1.0);
    capture_platform_region(webview, region, scale, CAPTURE_TIMEOUT).await
}

/// PNG of a whole webview, for a native app surface's stand-in image while host UI covers it.
#[cfg(not(windows))]
pub(crate) async fn capture_webview_viewport(
    webview: tauri::Webview<Runtime>,
    timeout: Duration,
) -> Result<Vec<u8>, String> {
    // WebKitGTK snapshots the view's visible area itself; tauri's size of an app webview placed
    // by the GTK overlay layer is not its allocation.
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        capture_gtk_visible(webview, timeout).await
    }
    #[cfg(not(all(unix, not(target_os = "macos"))))]
    {
        capture_sized_viewport(webview, timeout).await
    }
}

#[cfg(target_os = "macos")]
async fn capture_sized_viewport(
    webview: tauri::Webview<Runtime>,
    timeout: Duration,
) -> Result<Vec<u8>, String> {
    let scale = webview.window().scale_factor().unwrap_or(1.0);
    let size = webview
        .size()
        .map_err(|err| format!("capture_webview_viewport: size unavailable: {err}"))?
        .to_logical::<f64>(scale);
    let region = validate_region(CaptureRegion {
        x: 0.0,
        y: 0.0,
        width: size.width,
        height: size.height,
        viewport_width: size.width,
        viewport_height: size.height,
    })?;
    // A covered app's webview is hidden right after this request, so its snapshot cannot wait
    // for a screen update that a hidden view never gets.
    capture_macos_region(webview, region, timeout, false).await
}

#[cfg(windows)]
async fn capture_platform_region(
    webview: tauri::Webview<Runtime>,
    region: CaptureRegion,
    scale: f64,
    timeout: Duration,
) -> Result<Vec<u8>, String> {
    use std::sync::Arc;

    use parking_lot::Mutex;
    use webview2_com::CapturePreviewCompletedHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG;
    use windows::Win32::System::Com::{IStream, STREAM_SEEK_SET};
    use windows::Win32::UI::Shell::SHCreateMemStream;

    fn read_istream_all(stream: &IStream) -> Result<Vec<u8>, String> {
        unsafe { stream.Seek(0, STREAM_SEEK_SET, None) }
            .map_err(|err| format!("capture_window_region: stream seek failed: {err}"))?;
        let mut out = Vec::new();
        let mut chunk = [0u8; 65_536];
        loop {
            let mut read = 0u32;
            let hr = unsafe {
                stream.Read(
                    chunk.as_mut_ptr().cast(),
                    chunk.len() as u32,
                    Some(&mut read),
                )
            };
            if hr.is_err() {
                return Err(format!("capture_window_region: stream read failed: {hr:?}"));
            }
            if read == 0 {
                break;
            }
            let count = read as usize;
            if out.len().saturating_add(count) > MAX_CAPTURE_PNG_BYTES {
                return Err("capture_window_region: captured frame exceeds size limit".into());
            }
            out.extend_from_slice(&chunk[..count]);
        }
        Ok(out)
    }

    struct RestoreMinimizedVisibility {
        webview: tauri::Webview<Runtime>,
        restore: bool,
    }
    impl Drop for RestoreMinimizedVisibility {
        fn drop(&mut self) {
            if self.restore {
                crate::webview_visibility::rehide_if_still_minimized(&self.webview);
            }
        }
    }

    let temporarily_shown = crate::webview_visibility::is_hidden_for_minimize(webview.label());
    let _restore_guard = RestoreMinimizedVisibility {
        webview: webview.clone(),
        restore: temporarily_shown,
    };

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<Vec<u8>, String>>();
    let slot = Arc::new(Mutex::new(Some(tx)));
    let dispatch_slot = Arc::clone(&slot);

    webview
        .with_webview(move |wv| {
            let finish = |result: Result<Vec<u8>, String>| {
                if let Some(sender) = dispatch_slot.lock().take() {
                    let _ = sender.send(result);
                }
            };
            if temporarily_shown {
                let _ = unsafe { wv.controller().SetIsVisible(true) };
            }
            let core = match unsafe { wv.controller().CoreWebView2() } {
                Ok(core) => core,
                Err(err) => {
                    finish(Err(format!(
                        "capture_window_region: CoreWebView2 unavailable: {err}"
                    )));
                    return;
                }
            };
            let Some(stream) = (unsafe { SHCreateMemStream(None) }) else {
                finish(Err(
                    "capture_window_region: failed to allocate capture stream".into(),
                ));
                return;
            };
            let read_stream = stream.clone();
            let handler_slot = Arc::clone(&dispatch_slot);
            let handler = CapturePreviewCompletedHandler::create(Box::new(
                move |res: windows::core::Result<()>| {
                    let outcome = res
                        .map_err(|err| {
                            format!("capture_window_region: CapturePreview failed: {err}")
                        })
                        .and_then(|()| read_istream_all(&read_stream));
                    if let Some(sender) = handler_slot.lock().take() {
                        let _ = sender.send(outcome);
                    }
                    Ok(())
                },
            ));
            let call = unsafe {
                core.CapturePreview(
                    COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                    &stream,
                    &handler,
                )
            };
            if let Err(err) = call {
                finish(Err(format!(
                    "capture_window_region: CapturePreview call failed: {err}"
                )));
            }
        })
        .map_err(|err| format!("capture_window_region: webview dispatch failed: {err}"))?;

    let full_png = tokio::time::timeout(timeout, rx)
        .await
        .map_err(|_| "capture_window_region: timed out waiting for webview capture".to_string())?
        .map_err(|_| "capture_window_region: capture channel closed".to_string())??;

    tokio::task::spawn_blocking(move || crop_png_region(&full_png, region, scale))
        .await
        .map_err(|err| format!("capture_window_region: crop task failed: {err}"))?
}

#[cfg(target_os = "macos")]
async fn capture_platform_region(
    webview: tauri::Webview<Runtime>,
    region: CaptureRegion,
    _scale: f64,
    timeout: Duration,
) -> Result<Vec<u8>, String> {
    capture_macos_region(webview, region, timeout, true).await
}

#[cfg(target_os = "macos")]
async fn capture_macos_region(
    webview: tauri::Webview<Runtime>,
    region: CaptureRegion,
    timeout: Duration,
    after_screen_updates: bool,
) -> Result<Vec<u8>, String> {
    use std::sync::Arc;

    use block2::RcBlock;
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
    use objc2_core_foundation::{CGPoint, CGRect, CGSize};
    use objc2_foundation::{NSDictionary, NSError};
    use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};
    use parking_lot::Mutex;

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<Vec<u8>, String>>();
    let slot = Arc::new(Mutex::new(Some(tx)));
    let dispatch_slot = Arc::clone(&slot);

    webview
        .with_webview(move |wv| {
            let finish = |result: Result<Vec<u8>, String>| {
                if let Some(sender) = dispatch_slot.lock().take() {
                    let _ = sender.send(result);
                }
            };
            let Some(mtm) = MainThreadMarker::new() else {
                finish(Err(
                    "capture_window_region: WKWebView snapshot must run on the main thread".into(),
                ));
                return;
            };
            let wk_ptr = wv.inner() as *const WKWebView;
            if wk_ptr.is_null() {
                finish(Err(
                    "capture_window_region: WKWebView pointer is null".into()
                ));
                return;
            }
            let wk: &WKWebView = unsafe { &*wk_ptr };
            let config = unsafe { WKSnapshotConfiguration::new(mtm) };
            unsafe {
                config.setAfterScreenUpdates(after_screen_updates);
                config.setRect(CGRect {
                    origin: CGPoint {
                        x: region.x,
                        y: region.y,
                    },
                    size: CGSize {
                        width: region.width,
                        height: region.height,
                    },
                });
            }
            let block_slot = Arc::clone(&dispatch_slot);
            let block = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
                let outcome = if !error.is_null() {
                    Err("capture_window_region: WKWebView snapshot failed".into())
                } else if image.is_null() {
                    Err("capture_window_region: WKWebView returned no image".into())
                } else {
                    let img: &NSImage = unsafe { &*image };
                    img.TIFFRepresentation()
                        .ok_or_else(|| {
                            "capture_window_region: TIFF representation unavailable".to_string()
                        })
                        .and_then(|tiff| {
                            NSBitmapImageRep::imageRepWithData(&tiff).ok_or_else(|| {
                                "capture_window_region: bitmap image rep unavailable".to_string()
                            })
                        })
                        .and_then(|rep| {
                            let props = NSDictionary::new();
                            unsafe {
                                rep.representationUsingType_properties(
                                    NSBitmapImageFileType::PNG,
                                    &props,
                                )
                            }
                            .ok_or_else(|| {
                                "capture_window_region: PNG encoding unavailable".to_string()
                            })
                        })
                        .and_then(|data| {
                            let bytes = data.to_vec();
                            if bytes.len() > MAX_CROPPED_PNG_BYTES {
                                Err("capture_window_region: screenshot exceeds size limit".into())
                            } else {
                                Ok(bytes)
                            }
                        })
                };
                if let Some(sender) = block_slot.lock().take() {
                    let _ = sender.send(outcome);
                }
            });
            // A WebKit exception must not cross into Rust: it would abort the whole client.
            let requested = objc2::exception::catch(std::panic::AssertUnwindSafe(|| unsafe {
                wk.takeSnapshotWithConfiguration_completionHandler(Some(&config), &block);
            }));
            if let Err(exception) = requested {
                finish(Err(format!(
                    "capture_window_region: WKWebView snapshot raised {exception:?}"
                )));
            }
        })
        .map_err(|err| format!("capture_window_region: webview dispatch failed: {err}"))?;

    tokio::time::timeout(timeout, rx)
        .await
        .map_err(|_| "capture_window_region: timed out waiting for webview snapshot".to_string())?
        .map_err(|_| "capture_window_region: snapshot channel closed".to_string())?
}

#[cfg(all(unix, not(target_os = "macos")))]
async fn capture_platform_region(
    webview: tauri::Webview<Runtime>,
    region: CaptureRegion,
    scale: f64,
    timeout: Duration,
) -> Result<Vec<u8>, String> {
    let full_png = capture_gtk_visible(webview, timeout).await?;
    if region.covers_viewport() {
        return Ok(full_png);
    }

    tokio::task::spawn_blocking(move || crop_png_region(&full_png, region, scale))
        .await
        .map_err(|err| format!("capture_window_region: crop task failed: {err}"))?
}

#[cfg(all(unix, not(target_os = "macos")))]
async fn capture_gtk_visible(
    webview: tauri::Webview<Runtime>,
    timeout: Duration,
) -> Result<Vec<u8>, String> {
    use std::sync::Arc;

    use parking_lot::Mutex;
    use webkit2gtk::{SnapshotOptions, SnapshotRegion, WebViewExt};

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<Vec<u8>, String>>();
    let slot = Arc::new(Mutex::new(Some(tx)));
    let dispatch_slot = Arc::clone(&slot);

    webview
        .with_webview(move |wv| {
            let view = wv.inner();
            let cb_slot = Arc::clone(&dispatch_slot);
            view.snapshot(
                SnapshotRegion::Visible,
                SnapshotOptions::NONE,
                webkit2gtk::gio::Cancellable::NONE,
                move |res| {
                    let outcome = res
                        .map_err(|err| {
                            format!("capture_window_region: webkit snapshot failed: {err}")
                        })
                        .and_then(|surface| {
                            let mut bytes = Vec::new();
                            surface.write_to_png(&mut bytes).map_err(|err| {
                                format!("capture_window_region: cairo PNG encode failed: {err}")
                            })?;
                            if bytes.len() > MAX_CAPTURE_PNG_BYTES {
                                return Err(
                                    "capture_window_region: captured frame exceeds size limit"
                                        .into(),
                                );
                            }
                            Ok(bytes)
                        });
                    if let Some(sender) = cb_slot.lock().take() {
                        let _ = sender.send(outcome);
                    }
                },
            );
        })
        .map_err(|err| format!("capture_window_region: webview dispatch failed: {err}"))?;

    tokio::time::timeout(timeout, rx)
        .await
        .map_err(|_| "capture_window_region: timed out waiting for webview snapshot".to_string())?
        .map_err(|_| "capture_window_region: snapshot channel closed".to_string())?
}

#[cfg(not(any(windows, unix)))]
async fn capture_platform_region(
    _webview: tauri::Webview<Runtime>,
    _region: CaptureRegion,
    _scale: f64,
    _timeout: Duration,
) -> Result<Vec<u8>, String> {
    Err("capture_window_region: unsupported platform".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode_test_rgba_png(width: u32, height: u32) -> Vec<u8> {
        let mut pixels = vec![0u8; (width * height * 4) as usize];
        for y in 0..height {
            for x in 0..width {
                let idx = ((y * width + x) * 4) as usize;
                pixels[idx] = (x & 0xff) as u8;
                pixels[idx + 1] = (y & 0xff) as u8;
                pixels[idx + 2] = 0x80;
                pixels[idx + 3] = 0xff;
            }
        }
        let mut out = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut out, width, height);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().expect("header");
            writer.write_image_data(&pixels).expect("data");
        }
        out
    }

    #[test]
    fn crop_png_region_scales_hidpi_and_preserves_exact_pixels() {
        let full = encode_test_rgba_png(200, 100);
        let region = CaptureRegion {
            x: 10.0,
            y: 5.0,
            width: 20.0,
            height: 15.0,
            viewport_width: 100.0,
            viewport_height: 50.0,
        };
        let cropped = crop_png_region(&full, region, 2.0).expect("crop succeeds");
        let decoder = png::Decoder::new(Cursor::new(&cropped));
        let mut reader = decoder.read_info().expect("read cropped info");
        let mut buf = vec![0u8; reader.output_buffer_size()];
        let info = reader.next_frame(&mut buf).expect("decode cropped");
        assert_eq!((info.width, info.height), (40, 30));
        // Top-left cropped pixel corresponds to (20, 10) in the 2x full image.
        assert_eq!(&buf[0..4], &[20, 10, 0x80, 0xff]);
    }

    #[test]
    fn validate_region_rejects_empty_and_non_finite() {
        let bad = CaptureRegion {
            x: 0.0,
            y: 0.0,
            width: 0.0,
            height: 10.0,
            viewport_width: 100.0,
            viewport_height: 100.0,
        };
        assert!(validate_region(bad).is_err());
        let nan = CaptureRegion {
            width: f64::NAN,
            ..bad
        };
        assert!(validate_region(nan).is_err());
    }
}

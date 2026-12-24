use std::io::Cursor;

use serde::{Deserialize, Serialize};

pub(crate) const OVERLAY_LABEL_PREFIX: &str = "screenshot-overlay-";
pub(crate) const MAX_CAPTURE_PNG_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MonitorDescriptor {
    pub id: String,
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
    pub is_primary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowCandidate {
    pub id: String,
    pub title: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub is_domios: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct CapturedMonitor {
    pub descriptor: MonitorDescriptor,
    /// Raw RGBA8 pixel buffer (width * height * 4), kept strictly in RAM until confirm or cancel.
    pub rgba: Vec<u8>,
    /// Logical window placement `(x, y, width, height)` for platforms whose window coords are logical points (macOS/X11 GDK).
    pub overlay_logical_rect: Option<(f64, f64, f64, f64)>,
}

#[derive(Debug, Clone)]
pub(crate) struct DesktopSnapshot {
    pub monitors: Vec<CapturedMonitor>,
    pub windows: Vec<WindowCandidate>,
    pub cursor_monitor_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OverlaySessionState {
    pub session_id: String,
    pub monitor: MonitorDescriptor,
    pub windows: Vec<WindowCandidate>,
    pub hide_domios: bool,
    pub paint_visible_while_cloaked: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OverlayAssignment {
    pub slot: usize,
    pub monitor_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionStartPayload {
    pub session_id: String,
    pub assignments: Vec<OverlayAssignment>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RevealPayload {
    pub session_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClearPayload {
    pub session_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum BeginCaptureResponse {
    Overlay {
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    #[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
    Captured {
        path: String,
    },
    #[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
    Cancelled,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    PermissionRequired {
        #[serde(rename = "settingsUrl")]
        settings_url: String,
    },
    Error {
        message: String,
    },
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GlobalHotkeyResponse {
    pub status: &'static str,
    pub shortcut: String,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CapturedEventPayload {
    pub tab_id: Option<String>,
    pub path: String,
    pub from_global_hotkey: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HotkeyKey {
    Letter(u8),
    Digit(u8),
    Function(u8),
    PrintScreen,
    Space,
    Tab,
    Enter,
    Escape,
    Backspace,
    Delete,
    ArrowUp,
    ArrowDown,
    ArrowLeft,
    ArrowRight,
    Minus,
    Equal,
    Comma,
    Period,
    Slash,
    Semicolon,
    Quote,
    Backquote,
    BracketLeft,
    BracketRight,
    Backslash,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ParsedShortcut {
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
    pub super_key: bool,
    pub key: HotkeyKey,
}

/// Parses a Domios keybinding string (e.g. `Alt+4`, `Option+4`) into OS-agnostic modifiers + key.
pub(crate) fn parse_shortcut(raw: &str, is_macos: bool) -> Result<Option<ParsedShortcut>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let normalized = if let Some(prefix) = trimmed.strip_suffix("++") {
        format!("{prefix}+=")
    } else {
        trimmed.to_owned()
    };

    let mut ctrl = false;
    let mut alt = false;
    let mut shift = false;
    let mut super_key = false;
    let mut explicit_ctrl = false;
    let mut key: Option<HotkeyKey> = None;

    for token in normalized
        .split('+')
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let lower = token.to_ascii_lowercase();
        match lower.as_str() {
            "mod" | "cmd" | "command" | "meta" | "super" | "win" => {
                if is_macos {
                    super_key = true;
                } else if matches!(lower.as_str(), "super" | "win") {
                    super_key = true;
                } else {
                    ctrl = true;
                }
            }
            "ctrl" | "control" => {
                explicit_ctrl = true;
            }
            "alt" | "opt" | "option" => {
                alt = true;
            }
            "shift" => {
                shift = true;
            }
            _ => {
                let parsed = parse_key_token(token)
                    .ok_or_else(|| format!("Unsupported shortcut key: {token}"))?;
                key = Some(parsed);
            }
        }
    }

    let Some(key) = key else {
        return Err("Shortcut needs a main key alongside modifiers.".into());
    };

    // Match frontend keybindings.ts: `Ctrl+X` means Cmd on macOS unless it is `Ctrl+Tab`.
    if explicit_ctrl {
        if is_macos && !super_key && key != HotkeyKey::Tab {
            super_key = true;
        } else {
            ctrl = true;
        }
    }

    Ok(Some(ParsedShortcut {
        ctrl,
        alt,
        shift,
        super_key,
        key,
    }))
}

fn parse_key_token(token: &str) -> Option<HotkeyKey> {
    if token.len() == 1 {
        let byte = token.as_bytes()[0];
        if byte.is_ascii_alphabetic() {
            return Some(HotkeyKey::Letter(byte.to_ascii_uppercase()));
        }
        if byte.is_ascii_digit() {
            return Some(HotkeyKey::Digit(byte - b'0'));
        }
    }
    let lower = token.to_ascii_lowercase();
    if let Some(num) = lower.strip_prefix('f') {
        if let Ok(n) = num.parse::<u8>() {
            if (1..=24).contains(&n) {
                return Some(HotkeyKey::Function(n));
            }
        }
    }
    match lower.as_str() {
        "prtsc" | "printscreen" | "print" => Some(HotkeyKey::PrintScreen),
        "space" => Some(HotkeyKey::Space),
        "tab" => Some(HotkeyKey::Tab),
        "enter" | "return" => Some(HotkeyKey::Enter),
        "esc" | "escape" => Some(HotkeyKey::Escape),
        "backspace" | "bksp" => Some(HotkeyKey::Backspace),
        "delete" | "del" => Some(HotkeyKey::Delete),
        "arrowup" | "up" => Some(HotkeyKey::ArrowUp),
        "arrowdown" | "down" => Some(HotkeyKey::ArrowDown),
        "arrowleft" | "left" => Some(HotkeyKey::ArrowLeft),
        "arrowright" | "right" => Some(HotkeyKey::ArrowRight),
        "-" | "minus" => Some(HotkeyKey::Minus),
        "=" | "+" | "equal" => Some(HotkeyKey::Equal),
        "," | "comma" => Some(HotkeyKey::Comma),
        "." | "period" => Some(HotkeyKey::Period),
        "/" | "slash" => Some(HotkeyKey::Slash),
        ";" | "semicolon" => Some(HotkeyKey::Semicolon),
        "'" | "quote" => Some(HotkeyKey::Quote),
        "`" | "backquote" => Some(HotkeyKey::Backquote),
        "[" | "bracketleft" => Some(HotkeyKey::BracketLeft),
        "]" | "bracketright" => Some(HotkeyKey::BracketRight),
        "\\" | "backslash" => Some(HotkeyKey::Backslash),
        _ => None,
    }
}

/// Converts an IEEE 754 binary16 (half-float) value to `f32` for Windows HDR scRGB surfaces.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(crate) fn f16_to_f32(bits: u16) -> f32 {
    let sign = ((bits >> 15) & 1) as u32;
    let exp = ((bits >> 10) & 0x1f) as u32;
    let mant = (bits & 0x03ff) as u32;
    let f32_bits = if exp == 0 {
        if mant == 0 {
            sign << 31
        } else {
            let mut m = mant;
            let mut e = 127 - 14;
            while (m & 0x0400) == 0 {
                m <<= 1;
                e -= 1;
            }
            m &= 0x03ff;
            (sign << 31) | (e << 23) | (m << 13)
        }
    } else if exp == 31 {
        (sign << 31) | (0xff << 23) | (mant << 13)
    } else {
        (sign << 31) | ((exp + (127 - 15)) << 23) | (mant << 13)
    };
    f32::from_bits(f32_bits)
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn linear_to_srgb_u8(linear: f32) -> u8 {
    let clamped = linear.clamp(0.0, 1.0);
    let srgb = if clamped <= 0.0031308 {
        clamped * 12.92
    } else {
        1.055 * clamped.powf(1.0 / 2.4) - 0.055
    };
    (srgb * 255.0).round().clamp(0.0, 255.0) as u8
}

/// Tone-maps a linear scRGB HDR pixel (`DXGI_FORMAT_R16G16B16A16_FLOAT`) into sRGB RGBA8.
/// SDR content (`<= sdr_white_scale`) stays color-accurate; HDR highlights above SDR white roll off smoothly.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(crate) fn tonemap_scrgb_pixel(r: f32, g: f32, b: f32, sdr_white_scale: f32) -> [u8; 4] {
    let scale = if sdr_white_scale.is_finite() && sdr_white_scale > 0.1 {
        sdr_white_scale
    } else {
        1.0
    };
    let nr = (r / scale).max(0.0);
    let ng = (g / scale).max(0.0);
    let nb = (b / scale).max(0.0);

    // Preserve SDR luminance 1:1 up to 0.85, then apply a smooth Reinhard shoulder so HDR highlights stay legible.
    let peak = nr.max(ng).max(nb);
    let (tr, tg, tb) = if peak > 0.85 {
        let excess = peak - 0.85;
        let compressed = 0.85 + (0.15 * excess) / (0.15 + excess);
        let factor = compressed / peak;
        (nr * factor, ng * factor, nb * factor)
    } else {
        (nr, ng, nb)
    };

    [
        linear_to_srgb_u8(tr),
        linear_to_srgb_u8(tg),
        linear_to_srgb_u8(tb),
        255,
    ]
}

pub(crate) struct CroppedImage {
    pub rgba: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub png: Vec<u8>,
}

/// Crops a physical pixel rectangle from an in-memory RGBA8 buffer and encodes a PNG,
/// returning both the cropped RGBA8 pixels (for clipboard formats) and the PNG bytes.
pub(crate) fn crop_rgba_and_encode_png(
    rgba: &[u8],
    img_w: u32,
    img_h: u32,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
) -> Result<CroppedImage, String> {
    if img_w == 0 || img_h == 0 || width == 0 || height == 0 {
        return Err("Capture region is empty".into());
    }
    let left = x.min(img_w.saturating_sub(1));
    let top = y.min(img_h.saturating_sub(1));
    let right = x.saturating_add(width).min(img_w);
    let bottom = y.saturating_add(height).min(img_h);
    let cw = right.saturating_sub(left);
    let ch = bottom.saturating_sub(top);
    if cw == 0 || ch == 0 {
        return Err("Capture region lies outside monitor bounds".into());
    }
    let src_stride = (img_w as usize) * 4;
    let dst_stride = (cw as usize) * 4;
    let mut cropped = vec![0u8; dst_stride * (ch as usize)];
    for row in 0..(ch as usize) {
        let src_start = ((top as usize) + row) * src_stride + (left as usize) * 4;
        let src_end = src_start + dst_stride;
        if src_end > rgba.len() {
            return Err("Monitor frame buffer ended before crop bounds".into());
        }
        let dst_start = row * dst_stride;
        cropped[dst_start..dst_start + dst_stride].copy_from_slice(&rgba[src_start..src_end]);
    }
    let png = encode_rgba_png(&cropped, cw, ch)?;
    Ok(CroppedImage {
        rgba: cropped,
        width: cw,
        height: ch,
        png,
    })
}

/// Crops a physical pixel rectangle from an in-memory RGBA8 buffer and encodes a PNG.
#[cfg(test)]
pub(crate) fn crop_rgba_to_png(
    rgba: &[u8],
    img_w: u32,
    img_h: u32,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
) -> Result<Vec<u8>, String> {
    Ok(crop_rgba_and_encode_png(rgba, img_w, img_h, x, y, width, height)?.png)
}

fn encode_rgba_png(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let opaque = rgba.chunks_exact(4).all(|px| px[3] == 255);
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(Cursor::new(&mut out), width, height);
        encoder.set_color(if opaque {
            png::ColorType::Rgb
        } else {
            png::ColorType::Rgba
        });
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Default);
        encoder.set_adaptive_filter(png::AdaptiveFilterType::Adaptive);
        let mut writer = encoder
            .write_header()
            .map_err(|err| format!("PNG header encode failed: {err}"))?;
        if opaque {
            let mut rgb = Vec::with_capacity((width as usize) * (height as usize) * 3);
            for px in rgba.chunks_exact(4) {
                rgb.extend_from_slice(&px[..3]);
            }
            writer
                .write_image_data(&rgb)
                .map_err(|err| format!("PNG pixel encode failed: {err}"))?;
        } else {
            writer
                .write_image_data(rgba)
                .map_err(|err| format!("PNG pixel encode failed: {err}"))?;
        }
    }
    if out.len() > MAX_CAPTURE_PNG_BYTES {
        return Err("Screenshot exceeds size limit".into());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_platform_defaults_and_removable_empty_binding() {
        assert_eq!(parse_shortcut("", false).unwrap(), None);
        assert_eq!(
            parse_shortcut("Alt+4", false).unwrap(),
            Some(ParsedShortcut {
                ctrl: false,
                alt: true,
                shift: false,
                super_key: false,
                key: HotkeyKey::Digit(4),
            })
        );
        assert_eq!(
            parse_shortcut("Option+4", true).unwrap(),
            Some(ParsedShortcut {
                ctrl: false,
                alt: true,
                shift: false,
                super_key: false,
                key: HotkeyKey::Digit(4),
            })
        );
        assert_eq!(
            parse_shortcut("Ctrl+PrintScreen", false).unwrap(),
            Some(ParsedShortcut {
                ctrl: true,
                alt: false,
                shift: false,
                super_key: false,
                key: HotkeyKey::PrintScreen,
            })
        );
        assert_eq!(
            parse_shortcut("Ctrl+Tab", true).unwrap(),
            Some(ParsedShortcut {
                ctrl: true,
                alt: false,
                shift: false,
                super_key: false,
                key: HotkeyKey::Tab,
            })
        );
    }

    #[test]
    fn hdr_fp16_conversion_and_scrgb_tonemap_preserve_sdr_and_compress_highlights() {
        assert!((f16_to_f32(0x3c00) - 1.0).abs() < 1e-4);
        assert!((f16_to_f32(0x4000) - 2.0).abs() < 1e-4);
        assert!((f16_to_f32(0x0000) - 0.0).abs() < 1e-6);

        let black = tonemap_scrgb_pixel(0.0, 0.0, 0.0, 3.0);
        assert_eq!(black, [0, 0, 0, 255]);

        let mid = tonemap_scrgb_pixel(0.6, 0.6, 0.6, 3.0);
        assert!(mid[0] > 100 && mid[0] < 140);

        // Bright HDR highlight (e.g. 12.0 linear at 240-nit SDR white = 4x SDR white) rolls off smoothly below clipping.
        let hdr = tonemap_scrgb_pixel(12.0, 6.0, 3.0, 3.0);
        assert!(hdr[0] > hdr[1] && hdr[1] > hdr[2]);
        assert_eq!(hdr[3], 255);
    }

    #[test]
    fn crop_rgba_to_png_extracts_exact_subregion() {
        let width = 8u32;
        let height = 6u32;
        let mut rgba = vec![0u8; (width * height * 4) as usize];
        for y in 0..height {
            for x in 0..width {
                let idx = ((y * width + x) * 4) as usize;
                rgba[idx] = (x * 10) as u8;
                rgba[idx + 1] = (y * 20) as u8;
                rgba[idx + 2] = 99;
                rgba[idx + 3] = 255;
            }
        }
        let png_bytes = crop_rgba_to_png(&rgba, width, height, 2, 1, 3, 2).unwrap();
        let decoder = png::Decoder::new(Cursor::new(png_bytes));
        let mut reader = decoder.read_info().unwrap();
        let mut buf = vec![0u8; reader.output_buffer_size()];
        let info = reader.next_frame(&mut buf).unwrap();
        assert_eq!((info.width, info.height), (3, 2));
        assert_eq!(info.color_type, png::ColorType::Rgb);
        assert_eq!(&buf[0..3], &[20, 20, 99]);

        rgba[((1 * width + 2) * 4 + 3) as usize] = 128;
        let translucent = crop_rgba_to_png(&rgba, width, height, 2, 1, 3, 2).unwrap();
        let decoder = png::Decoder::new(Cursor::new(translucent));
        let mut reader = decoder.read_info().unwrap();
        let mut buf = vec![0u8; reader.output_buffer_size()];
        let info = reader.next_frame(&mut buf).unwrap();
        assert_eq!(info.color_type, png::ColorType::Rgba);
        assert_eq!(&buf[0..4], &[20, 20, 99, 128]);
    }

    #[test]
    fn crop_rgba_to_png_compresses_ui_frame_losslessly_under_two_megabytes() {
        let width = 1739u32;
        let height = 1639u32;
        let mut rgba = vec![0u8; (width as usize) * (height as usize) * 4];
        for y in 0..height {
            let row_offset = (y as usize) * (width as usize) * 4;
            for x in 0..width {
                let (r, g, b) = if y < 48 {
                    let shade = 24u8.saturating_add(((x * 20) / width) as u8);
                    (shade, shade.saturating_add(4), shade.saturating_add(10))
                } else if x < 280 {
                    if x == 279 || y % 36 == 0 {
                        (48, 54, 61)
                    } else if (20..240).contains(&x) && (y % 36) >= 12 && (y % 36) <= 22 {
                        (201, 209, 217)
                    } else {
                        (22, 27, 34)
                    }
                } else {
                    let card_y = y % 180;
                    if (320..1680).contains(&x) && (20..150).contains(&card_y) {
                        if card_y == 20 || card_y == 149 || x == 320 || x == 1679 {
                            (56, 63, 72)
                        } else if (344..1400).contains(&x)
                            && (card_y % 20) >= 6
                            && (card_y % 20) <= 13
                            && ((x / 9) + (card_y / 20)) % 5 != 0
                        {
                            (230, 237, 243)
                        } else {
                            (28, 33, 40)
                        }
                    } else {
                        (13, 17, 23)
                    }
                };
                let idx = row_offset + (x as usize) * 4;
                rgba[idx] = r;
                rgba[idx + 1] = g;
                rgba[idx + 2] = b;
                rgba[idx + 3] = 255;
            }
        }

        let png_bytes = crop_rgba_to_png(&rgba, width, height, 0, 0, width, height).unwrap();
        assert!(
            png_bytes.len() < 2 * 1024 * 1024,
            "expected synthetic UI PNG under 2 MiB, got {} bytes",
            png_bytes.len()
        );

        let decoder = png::Decoder::new(Cursor::new(png_bytes));
        let mut reader = decoder.read_info().unwrap();
        let mut decoded = vec![0u8; reader.output_buffer_size()];
        let info = reader.next_frame(&mut decoded).unwrap();
        assert_eq!((info.width, info.height), (width, height));
        assert_eq!(info.color_type, png::ColorType::Rgb);
        let decoded = &decoded[..info.buffer_size()];
        assert_eq!(decoded.len(), (width as usize) * (height as usize) * 3);
        for (px_rgba, px_rgb) in rgba.chunks_exact(4).zip(decoded.chunks_exact(3)) {
            assert_eq!(&px_rgba[..3], px_rgb);
        }
    }
}

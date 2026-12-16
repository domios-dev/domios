use std::ffi::{c_char, c_double, c_void, CStr};
use std::ptr;

use core_foundation::base::TCFType;
use core_foundation::string::CFString;

use super::types::{CapturedMonitor, DesktopSnapshot, MonitorDescriptor, WindowCandidate};

pub(crate) const SCREEN_RECORDING_SETTINGS_URL: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
struct CGPoint {
    x: c_double,
    y: c_double,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
struct CGSize {
    width: c_double,
    height: c_double,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
struct CGRect {
    origin: CGPoint,
    size: CGSize,
}

type CGDirectDisplayID = u32;
type CGImageRef = *mut c_void;
type CGContextRef = *mut c_void;
type CGColorSpaceRef = *mut c_void;
type CGEventRef = *mut c_void;
type CFTypeRef = *const c_void;
type CFArrayRef = *const c_void;
type CFDictionaryRef = *const c_void;
type CFStringRef = *const c_void;
type CFNumberRef = *const c_void;

const K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY: u32 = 1 << 0;
const K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS: u32 = 1 << 4;
const K_CG_WINDOW_IMAGE_BEST_RESOLUTION: u32 = 1 << 3;
const K_CG_IMAGE_ALPHA_NONE_SKIP_LAST: u32 = 5;
const K_CG_BITMAP_BYTE_ORDER_32_BIG: u32 = 4 << 12;
const K_CF_NUMBER_SINT64_TYPE: isize = 4;
const K_CF_NUMBER_FLOAT64_TYPE: isize = 6;
const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
    fn CGGetActiveDisplayList(
        max_displays: u32,
        active_displays: *mut CGDirectDisplayID,
        display_count: *mut u32,
    ) -> i32;
    fn CGMainDisplayID() -> CGDirectDisplayID;
    fn CGDisplayBounds(display: CGDirectDisplayID) -> CGRect;
    fn CGDisplayCreateImage(display: CGDirectDisplayID) -> CGImageRef;
    fn CGWindowListCreateImageFromArray(
        screen_bounds: CGRect,
        window_array: CFArrayRef,
        image_option: u32,
    ) -> CGImageRef;
    fn CGImageGetWidth(image: CGImageRef) -> usize;
    fn CGImageGetHeight(image: CGImageRef) -> usize;
    fn CGImageRelease(image: CGImageRef);
    fn CGColorSpaceCreateWithName(name: CFStringRef) -> CGColorSpaceRef;
    fn CGColorSpaceCreateDeviceRGB() -> CGColorSpaceRef;
    fn CGColorSpaceRelease(space: CGColorSpaceRef);
    fn CGBitmapContextCreate(
        data: *mut c_void,
        width: usize,
        height: usize,
        bits_per_component: usize,
        bytes_per_row: usize,
        space: CGColorSpaceRef,
        bitmap_info: u32,
    ) -> CGContextRef;
    fn CGContextDrawImage(ctx: CGContextRef, rect: CGRect, image: CGImageRef);
    fn CGContextRelease(ctx: CGContextRef);
    fn CGEventCreate(source: *const c_void) -> CGEventRef;
    fn CGEventGetLocation(event: CGEventRef) -> CGPoint;
    fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: u32) -> CFArrayRef;
    fn CGRectMakeWithDictionaryRepresentation(dict: CFDictionaryRef, rect: *mut CGRect) -> bool;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(cf: CFTypeRef);
    fn CFArrayCreate(
        allocator: CFTypeRef,
        values: *const CFTypeRef,
        num_values: isize,
        call_backs: *const c_void,
    ) -> CFArrayRef;
    fn CFArrayGetCount(array: CFArrayRef) -> isize;
    fn CFArrayGetValueAtIndex(array: CFArrayRef, idx: isize) -> CFTypeRef;
    fn CFDictionaryGetValue(dict: CFDictionaryRef, key: CFTypeRef) -> CFTypeRef;
    fn CFNumberGetValue(number: CFNumberRef, the_type: isize, value_ptr: *mut c_void) -> bool;
    fn CFStringGetCString(
        the_string: CFStringRef,
        buffer: *mut c_char,
        buffer_size: isize,
        encoding: u32,
    ) -> bool;
}

pub(crate) fn has_screen_recording_permission() -> bool {
    unsafe { CGPreflightScreenCaptureAccess() }
}

pub(crate) fn request_screen_recording_permission() -> bool {
    unsafe { CGRequestScreenCaptureAccess() }
}

struct DisplayLayout {
    id: String,
    bounds: CGRect,
    scale: f64,
    virtual_x: i32,
    virtual_y: i32,
}

pub(crate) fn capture_desktop_snapshot(hide_domios: bool) -> Result<DesktopSnapshot, String> {
    if !has_screen_recording_permission() {
        return Err("Screen Recording permission is required to capture the screen.".into());
    }

    let mut display_ids = [0u32; 32];
    let mut count = 0u32;
    let status = unsafe {
        CGGetActiveDisplayList(
            display_ids.len() as u32,
            display_ids.as_mut_ptr(),
            &mut count,
        )
    };
    if status != 0 || count == 0 {
        return Err("No active macOS displays found.".into());
    }
    let main_id = unsafe { CGMainDisplayID() };
    let cursor_pt = current_cursor_location();
    let non_domios_window_ids = if hide_domios {
        Some(collect_non_domios_window_ids())
    } else {
        None
    };

    let mut monitors = Vec::with_capacity(count as usize);
    let mut layouts = Vec::with_capacity(count as usize);
    let mut cursor_monitor_id: Option<String> = None;
    let mut next_virtual_x = 0i32;

    for (index, &display_id) in display_ids.iter().take(count as usize).enumerate() {
        let bounds = unsafe { CGDisplayBounds(display_id) };
        let (rgba, width, height) =
            capture_display_rgba(display_id, bounds, non_domios_window_ids.as_deref())?;
        let scale = if bounds.size.width > 0.0 {
            (width as f64 / bounds.size.width).max(1.0)
        } else {
            1.0
        };
        let mon_id = format!("monitor-{index}");
        if cursor_monitor_id.is_none() && rect_contains(bounds, cursor_pt) {
            cursor_monitor_id = Some(mon_id.clone());
        }
        let descriptor = MonitorDescriptor {
            id: mon_id.clone(),
            name: format!("Display {}", index + 1),
            x: next_virtual_x,
            y: 0,
            width,
            height,
            scale_factor: scale,
            is_primary: display_id == main_id,
        };
        layouts.push(DisplayLayout {
            id: mon_id,
            bounds,
            scale,
            virtual_x: next_virtual_x,
            virtual_y: 0,
        });
        next_virtual_x = next_virtual_x.saturating_add(width as i32);
        monitors.push(CapturedMonitor {
            descriptor,
            rgba,
            overlay_logical_rect: Some((
                bounds.origin.x,
                bounds.origin.y,
                bounds.size.width,
                bounds.size.height,
            )),
        });
    }

    let windows = enumerate_windows(&layouts);
    let cursor_monitor_id = cursor_monitor_id
        .or_else(|| {
            monitors
                .iter()
                .find(|m| m.descriptor.is_primary)
                .map(|m| m.descriptor.id.clone())
        })
        .or_else(|| monitors.first().map(|m| m.descriptor.id.clone()))
        .unwrap_or_else(|| "monitor-0".to_owned());

    Ok(DesktopSnapshot {
        monitors,
        windows,
        cursor_monitor_id,
    })
}

fn current_cursor_location() -> CGPoint {
    unsafe {
        let ev = CGEventCreate(ptr::null());
        if ev.is_null() {
            return CGPoint::default();
        }
        let pt = CGEventGetLocation(ev);
        CFRelease(ev as CFTypeRef);
        pt
    }
}

fn rect_contains(rect: CGRect, pt: CGPoint) -> bool {
    pt.x >= rect.origin.x
        && pt.x < rect.origin.x + rect.size.width
        && pt.y >= rect.origin.y
        && pt.y < rect.origin.y + rect.size.height
}

/// Collects every on-screen CGWindowID (including wallpaper/desktop) except Domios windows.
fn collect_non_domios_window_ids() -> Vec<CFTypeRef> {
    let self_pid = std::process::id() as i64;
    let key_pid = CFString::new("kCGWindowOwnerPID");
    let key_number = CFString::new("kCGWindowNumber");
    let mut ids = Vec::new();
    unsafe {
        let list = CGWindowListCopyWindowInfo(K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY, 0);
        if list.is_null() {
            return ids;
        }
        let count = CFArrayGetCount(list);
        for i in 0..count {
            let dict = CFArrayGetValueAtIndex(list, i);
            if dict.is_null() {
                continue;
            }
            if dict_i64(dict, &key_pid).unwrap_or(0) == self_pid {
                continue;
            }
            if let Some(num) = dict_i64(dict, &key_number) {
                if num > 0 {
                    // CGWindowListCreateImageFromArray expects raw CGWindowID values cast to pointers.
                    ids.push(num as usize as CFTypeRef);
                }
            }
        }
        CFRelease(list);
    }
    ids
}

fn capture_display_rgba(
    display_id: CGDirectDisplayID,
    bounds: CGRect,
    non_domios_window_ids: Option<&[CFTypeRef]>,
) -> Result<(Vec<u8>, u32, u32), String> {
    unsafe {
        let mut image: CGImageRef = ptr::null_mut();
        if let Some(ids) = non_domios_window_ids {
            if !ids.is_empty() {
                let array = CFArrayCreate(
                    ptr::null(),
                    ids.as_ptr(),
                    ids.len() as isize,
                    ptr::null(),
                );
                if !array.is_null() {
                    image = CGWindowListCreateImageFromArray(
                        bounds,
                        array,
                        K_CG_WINDOW_IMAGE_BEST_RESOLUTION,
                    );
                    CFRelease(array);
                }
            }
        }
        if image.is_null() {
            image = CGDisplayCreateImage(display_id);
        }
        if image.is_null() {
            return Err("macOS denied screen capture for this display.".into());
        }
        let width = CGImageGetWidth(image);
        let height = CGImageGetHeight(image);
        if width == 0 || height == 0 {
            CGImageRelease(image);
            return Err("Captured macOS display image was empty.".into());
        }

        let srgb_name = CFString::new("kCGColorSpaceSRGB");
        let mut color_space = CGColorSpaceCreateWithName(srgb_name.as_concrete_TypeRef().cast());
        if color_space.is_null() {
            color_space = CGColorSpaceCreateDeviceRGB();
        }
        if color_space.is_null() {
            CGImageRelease(image);
            return Err("Could not create sRGB color space for screenshot.".into());
        }

        let bytes_per_row = width * 4;
        let mut rgba = vec![0u8; bytes_per_row * height];
        let ctx = CGBitmapContextCreate(
            rgba.as_mut_ptr().cast(),
            width,
            height,
            8,
            bytes_per_row,
            color_space,
            K_CG_IMAGE_ALPHA_NONE_SKIP_LAST | K_CG_BITMAP_BYTE_ORDER_32_BIG,
        );
        if ctx.is_null() {
            CGColorSpaceRelease(color_space);
            CGImageRelease(image);
            return Err("Could not create bitmap context for macOS capture.".into());
        }

        let draw_rect = CGRect {
            origin: CGPoint { x: 0.0, y: 0.0 },
            size: CGSize {
                width: width as c_double,
                height: height as c_double,
            },
        };
        CGContextDrawImage(ctx, draw_rect, image);
        CGContextRelease(ctx);
        CGColorSpaceRelease(color_space);
        CGImageRelease(image);

        for chunk in rgba.chunks_exact_mut(4) {
            chunk[3] = 255;
        }
        Ok((rgba, width as u32, height as u32))
    }
}

fn dict_i64(dict: CFDictionaryRef, key: &CFString) -> Option<i64> {
    unsafe {
        let raw = CFDictionaryGetValue(dict, key.as_concrete_TypeRef().cast());
        if raw.is_null() {
            return None;
        }
        let mut value = 0i64;
        CFNumberGetValue(
            raw,
            K_CF_NUMBER_SINT64_TYPE,
            (&mut value as *mut i64).cast(),
        )
        .then_some(value)
    }
}

fn dict_f64(dict: CFDictionaryRef, key: &CFString) -> Option<f64> {
    unsafe {
        let raw = CFDictionaryGetValue(dict, key.as_concrete_TypeRef().cast());
        if raw.is_null() {
            return None;
        }
        let mut value = 0.0f64;
        CFNumberGetValue(
            raw,
            K_CF_NUMBER_FLOAT64_TYPE,
            (&mut value as *mut f64).cast(),
        )
        .then_some(value)
    }
}

fn dict_string(dict: CFDictionaryRef, key: &CFString) -> Option<String> {
    unsafe {
        let raw = CFDictionaryGetValue(dict, key.as_concrete_TypeRef().cast());
        if raw.is_null() {
            return None;
        }
        let mut buf = [0u8; 512];
        if CFStringGetCString(
            raw,
            buf.as_mut_ptr().cast::<c_char>(),
            buf.len() as isize,
            K_CF_STRING_ENCODING_UTF8,
        ) {
            CStr::from_ptr(buf.as_ptr().cast::<c_char>())
                .to_str()
                .ok()
                .map(str::to_owned)
        } else {
            None
        }
    }
}

fn enumerate_windows(layouts: &[DisplayLayout]) -> Vec<WindowCandidate> {
    let self_pid = std::process::id() as i64;
    let key_layer = CFString::new("kCGWindowLayer");
    let key_alpha = CFString::new("kCGWindowAlpha");
    let key_bounds = CFString::new("kCGWindowBounds");
    let key_number = CFString::new("kCGWindowNumber");
    let key_pid = CFString::new("kCGWindowOwnerPID");
    let key_name = CFString::new("kCGWindowName");
    let key_owner = CFString::new("kCGWindowOwnerName");

    let mut out = Vec::new();
    unsafe {
        let list = CGWindowListCopyWindowInfo(
            K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS,
            0,
        );
        if list.is_null() {
            return out;
        }
        let count = CFArrayGetCount(list);
        for i in 0..count {
            let dict = CFArrayGetValueAtIndex(list, i);
            if dict.is_null() {
                continue;
            }
            if dict_i64(dict, &key_layer).unwrap_or(-1) != 0 {
                continue;
            }
            if dict_f64(dict, &key_alpha).unwrap_or(0.0) <= 0.01 {
                continue;
            }
            let bounds_ref = CFDictionaryGetValue(dict, key_bounds.as_concrete_TypeRef().cast());
            if bounds_ref.is_null() {
                continue;
            }
            let mut rect = CGRect::default();
            if !CGRectMakeWithDictionaryRepresentation(bounds_ref, &mut rect) {
                continue;
            }
            if rect.size.width < 32.0 || rect.size.height < 32.0 {
                continue;
            }
            let title = dict_string(dict, &key_name)
                .filter(|s| !s.is_empty())
                .or_else(|| dict_string(dict, &key_owner))
                .unwrap_or_default();
            if title.is_empty() || title == "Domios Screenshot" {
                continue;
            }
            let pid = dict_i64(dict, &key_pid).unwrap_or(0);
            let win_num = dict_i64(dict, &key_number).unwrap_or(i as i64);

            // Project logical macOS window bounds into each intersecting display's virtual pixel frame.
            let win_right = rect.origin.x + rect.size.width;
            let win_bottom = rect.origin.y + rect.size.height;
            for layout in layouts {
                let mon_right = layout.bounds.origin.x + layout.bounds.size.width;
                let mon_bottom = layout.bounds.origin.y + layout.bounds.size.height;
                let left = rect.origin.x.max(layout.bounds.origin.x);
                let top = rect.origin.y.max(layout.bounds.origin.y);
                let right = win_right.min(mon_right);
                let bottom = win_bottom.min(mon_bottom);
                if right - left < 32.0 || bottom - top < 32.0 {
                    continue;
                }
                let px = layout.virtual_x
                    + ((left - layout.bounds.origin.x) * layout.scale).round() as i32;
                let py = layout.virtual_y
                    + ((top - layout.bounds.origin.y) * layout.scale).round() as i32;
                let pw = ((right - left) * layout.scale).round().max(1.0) as u32;
                let ph = ((bottom - top) * layout.scale).round().max(1.0) as u32;
                out.push(WindowCandidate {
                    id: format!("mac-{win_num}-{}", layout.id),
                    title: title.clone(),
                    x: px,
                    y: py,
                    width: pw,
                    height: ph,
                    is_domios: pid == self_pid,
                });
            }
        }
        CFRelease(list);
    }
    out
}

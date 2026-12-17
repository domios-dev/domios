use std::ffi::{c_char, c_int, c_long, c_uchar, c_uint, c_ulong, c_void, CString};
use std::ptr;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use codeterm_client_shell::app_runtime::AppHandle;
use codeterm_util::attachments::{
    save_with_prefixed_name, EvictionPolicy, CHAT_UPLOAD_CACHE_BYTES,
};
use gtk::gdk::prelude::*;
use gtk::gio;
use gtk::glib;
use parking_lot::Mutex;

use super::types::{
    BeginCaptureResponse, CapturedMonitor, DesktopSnapshot, MonitorDescriptor, WindowCandidate,
};

pub(crate) fn is_wayland() -> bool {
    std::env::var_os("WAYLAND_DISPLAY").is_some()
        || std::env::var("XDG_SESSION_TYPE")
            .map(|v| v.eq_ignore_ascii_case("wayland"))
            .unwrap_or(false)
}

pub(crate) enum WaylandCaptureOutcome {
    Captured { path: String, png_bytes: Vec<u8> },
    Other(BeginCaptureResponse),
}

/// Interactive capture via `org.freedesktop.portal.Screenshot` on Wayland.
/// Nothing is saved into Domios until the person confirms in the system portal dialog.
pub(crate) async fn capture_wayland_portal(
    app: &AppHandle,
) -> Result<WaylandCaptureOutcome, String> {
    let handle_token = format!("domios_shot_{}", uuid::Uuid::new_v4().simple());
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<Option<String>, String>>();
    let slot = Arc::new(Mutex::new(Some(tx)));

    let (sub_tx, sub_rx) = tokio::sync::oneshot::channel::<
        Result<(gio::DBusConnection, gio::SignalSubscriptionId), String>,
    >();
    let token_for_main = handle_token.clone();
    let slot_for_cb = Arc::clone(&slot);

    app.run_on_main_thread(move || {
        let setup = (|| -> Result<(gio::DBusConnection, gio::SignalSubscriptionId), String> {
            let conn = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE).map_err(
                |err| format!("Could not connect to session D-Bus for screenshot portal: {err}"),
            )?;
            let unique = conn
                .unique_name()
                .ok_or_else(|| "D-Bus session connection has no unique name".to_string())?;
            let sender = unique.as_str().trim_start_matches(':').replace('.', "_");
            let request_path =
                format!("/org/freedesktop/portal/desktop/request/{sender}/{token_for_main}");

            let cb_slot = Arc::clone(&slot_for_cb);
            let sub_id = conn.signal_subscribe(
                Some("org.freedesktop.portal.Desktop"),
                Some("org.freedesktop.portal.Request"),
                Some("Response"),
                Some(&request_path),
                None,
                gio::DBusSignalFlags::NONE,
                move |_, _, _, _, _, params| {
                    let response_code = params.child_value(0).get::<u32>().unwrap_or(2);
                    let outcome = if response_code == 0 {
                        let dict_var = params.child_value(1);
                        let dict = glib::VariantDict::new(Some(&dict_var));
                        match dict.lookup::<String>("uri") {
                            Ok(Some(uri)) => Ok(Some(uri)),
                            _ => Err("Screenshot portal did not return an image URI.".into()),
                        }
                    } else {
                        Ok(None)
                    };
                    if let Some(sender) = cb_slot.lock().take() {
                        let _ = sender.send(outcome);
                    }
                },
            );

            let options = glib::VariantDict::new(None);
            options.insert("handle_token", token_for_main.as_str());
            options.insert("modal", true);
            options.insert("interactive", true);
            let params = glib::Variant::tuple_from_iter(["".to_variant(), options.end()]);

            if let Err(err) = conn.call_sync(
                Some("org.freedesktop.portal.Desktop"),
                "/org/freedesktop/portal/desktop",
                "org.freedesktop.portal.Screenshot",
                "Screenshot",
                Some(&params),
                None,
                gio::DBusCallFlags::NONE,
                10_000,
                gio::Cancellable::NONE,
            ) {
                conn.signal_unsubscribe(sub_id);
                return Err(format!("Screenshot portal request failed: {err}"));
            }
            Ok((conn, sub_id))
        })();
        let _ = sub_tx.send(setup);
    })
    .map_err(|err| format!("Could not schedule Wayland screenshot portal: {err}"))?;

    let (conn, sub_id) = sub_rx
        .await
        .map_err(|_| "Wayland portal setup channel closed".to_string())??;

    let awaited = tokio::time::timeout(Duration::from_secs(120), rx).await;
    let _ = app.run_on_main_thread(move || {
        conn.signal_unsubscribe(sub_id);
    });

    let uri = match awaited {
        Ok(Ok(Ok(Some(uri)))) => uri,
        Ok(Ok(Ok(None))) => {
            return Ok(WaylandCaptureOutcome::Other(
                BeginCaptureResponse::Cancelled,
            ))
        }
        Ok(Ok(Err(message))) => {
            return Ok(WaylandCaptureOutcome::Other(BeginCaptureResponse::Error {
                message,
            }))
        }
        Ok(Err(_)) => {
            return Ok(WaylandCaptureOutcome::Other(
                BeginCaptureResponse::Cancelled,
            ))
        }
        Err(_) => {
            return Ok(WaylandCaptureOutcome::Other(BeginCaptureResponse::Error {
                message: "Timed out waiting for the screenshot portal.".into(),
            }))
        }
    };

    let (saved, png_bytes) =
        tokio::task::spawn_blocking(move || -> Result<(String, Vec<u8>), String> {
            let parsed =
                url::Url::parse(&uri).map_err(|err| format!("Invalid portal URI: {err}"))?;
            let source_path = parsed
                .to_file_path()
                .map_err(|_| "Screenshot portal returned a non-file URI.".to_string())?;
            let bytes = std::fs::read(&source_path)
                .map_err(|err| format!("Could not read portal screenshot file: {err}"))?;
            let ts = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            let dest = save_with_prefixed_name(
                "chat",
                &format!("screenshot-{ts}.png"),
                &bytes,
                EvictionPolicy::MaxBytes(CHAT_UPLOAD_CACHE_BYTES),
            )?;
            Ok((dest.to_string_lossy().into_owned(), bytes))
        })
        .await
        .map_err(|err| format!("Portal file import interrupted: {err}"))??;

    Ok(WaylandCaptureOutcome::Captured {
        path: saved,
        png_bytes,
    })
}

struct X11MonitorGeometry {
    descriptor: MonitorDescriptor,
    logical_rect: (f64, f64, f64, f64),
}

pub(crate) async fn capture_x11_desktop(app: &AppHandle) -> Result<DesktopSnapshot, String> {
    let (tx, rx) =
        tokio::sync::oneshot::channel::<Result<(Vec<X11MonitorGeometry>, String), String>>();
    app.run_on_main_thread(move || {
        let _ = tx.send(query_gdk_monitors());
    })
    .map_err(|err| format!("Could not query X11 displays: {err}"))?;

    let (geometries, cursor_monitor_id) = rx
        .await
        .map_err(|_| "Display query channel closed".to_string())??;

    tokio::task::spawn_blocking(move || capture_x11_blocking(geometries, cursor_monitor_id))
        .await
        .map_err(|err| format!("X11 capture task failed: {err}"))?
}

fn query_gdk_monitors() -> Result<(Vec<X11MonitorGeometry>, String), String> {
    let display =
        gtk::gdk::Display::default().ok_or_else(|| "No active GDK display found.".to_string())?;
    let count = display.n_monitors();
    if count <= 0 {
        return Err("No active X11 displays found.".into());
    }

    let cursor = display
        .default_seat()
        .and_then(|seat| seat.pointer())
        .map(|ptr| {
            let (_screen, x, y) = ptr.position();
            (x, y)
        });

    let mut result = Vec::with_capacity(count as usize);
    let mut cursor_monitor_id: Option<String> = None;

    for i in 0..count {
        let Some(monitor) = display.monitor(i) else {
            continue;
        };
        let geom = monitor.geometry();
        let scale = monitor.scale_factor().max(1);
        let id = format!("monitor-{i}");
        if let Some((cx, cy)) = cursor {
            if cx >= geom.x()
                && cx < geom.x() + geom.width()
                && cy >= geom.y()
                && cy < geom.y() + geom.height()
            {
                cursor_monitor_id = Some(id.clone());
            }
        }
        let name = monitor
            .model()
            .map(|s| s.to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("Display {}", i + 1));
        result.push(X11MonitorGeometry {
            descriptor: MonitorDescriptor {
                id,
                name,
                x: geom.x() * scale,
                y: geom.y() * scale,
                width: (geom.width() * scale).max(1) as u32,
                height: (geom.height() * scale).max(1) as u32,
                scale_factor: scale as f64,
                is_primary: monitor.is_primary(),
            },
            logical_rect: (
                geom.x() as f64,
                geom.y() as f64,
                geom.width() as f64,
                geom.height() as f64,
            ),
        });
    }

    let cursor_id = cursor_monitor_id
        .or_else(|| {
            result
                .iter()
                .find(|m| m.descriptor.is_primary)
                .map(|m| m.descriptor.id.clone())
        })
        .or_else(|| result.first().map(|m| m.descriptor.id.clone()))
        .unwrap_or_else(|| "monitor-0".to_owned());

    Ok((result, cursor_id))
}

#[repr(C)]
#[allow(dead_code)]
struct XImageFuncs {
    create_image: *const c_void,
    destroy_image: Option<unsafe extern "C" fn(*mut XImage) -> c_int>,
    get_pixel: *const c_void,
    put_pixel: *const c_void,
    sub_image: *const c_void,
    add_pixel: *const c_void,
}

#[repr(C)]
#[allow(dead_code)]
struct XImage {
    width: c_int,
    height: c_int,
    xoffset: c_int,
    format: c_int,
    data: *mut c_char,
    byte_order: c_int,
    bitmap_unit: c_int,
    bitmap_bit_order: c_int,
    bitmap_pad: c_int,
    depth: c_int,
    bytes_per_line: c_int,
    bits_per_pixel: c_int,
    red_mask: c_ulong,
    green_mask: c_ulong,
    blue_mask: c_ulong,
    obdata: *mut c_char,
    f: XImageFuncs,
}

#[repr(C)]
#[allow(dead_code)]
struct XWindowAttributes {
    x: c_int,
    y: c_int,
    width: c_int,
    height: c_int,
    border_width: c_int,
    depth: c_int,
    visual: *mut c_void,
    root: c_ulong,
    class: c_int,
    bit_gravity: c_int,
    win_gravity: c_int,
    backing_store: c_int,
    backing_planes: c_ulong,
    backing_pixel: c_ulong,
    save_under: c_int,
    colormap: c_ulong,
    map_installed: c_int,
    map_state: c_int,
    all_event_masks: c_long,
    your_event_mask: c_long,
    do_not_propagate_mask: c_long,
    override_redirect: c_int,
    screen: *mut c_void,
}

const Z_PIXMAP: c_int = 2;
const ALL_PLANES: c_ulong = !0;
const IS_VIEWABLE: c_int = 2;
const ANY_PROPERTY_TYPE: c_ulong = 0;

#[link(name = "X11")]
extern "C" {
    fn XOpenDisplay(display_name: *const c_char) -> *mut c_void;
    fn XCloseDisplay(display: *mut c_void) -> c_int;
    fn XDefaultRootWindow(display: *mut c_void) -> c_ulong;
    fn XSync(display: *mut c_void, discard: c_int) -> c_int;
    fn XGetImage(
        display: *mut c_void,
        drawable: c_ulong,
        x: c_int,
        y: c_int,
        width: c_uint,
        height: c_uint,
        plane_mask: c_ulong,
        format: c_int,
    ) -> *mut XImage;
    fn XInternAtom(
        display: *mut c_void,
        atom_name: *const c_char,
        only_if_exists: c_int,
    ) -> c_ulong;
    fn XGetWindowProperty(
        display: *mut c_void,
        window: c_ulong,
        property: c_ulong,
        long_offset: c_long,
        long_length: c_long,
        delete: c_int,
        req_type: c_ulong,
        actual_type_return: *mut c_ulong,
        actual_format_return: *mut c_int,
        nitems_return: *mut c_ulong,
        bytes_after_return: *mut c_ulong,
        prop_return: *mut *mut c_uchar,
    ) -> c_int;
    fn XGetWindowAttributes(
        display: *mut c_void,
        window: c_ulong,
        attrs: *mut XWindowAttributes,
    ) -> c_int;
    fn XTranslateCoordinates(
        display: *mut c_void,
        src_w: c_ulong,
        dest_w: c_ulong,
        src_x: c_int,
        src_y: c_int,
        dest_x_return: *mut c_int,
        dest_y_return: *mut c_int,
        child_return: *mut c_ulong,
    ) -> c_int;
    fn XFree(data: *mut c_void) -> c_int;
}

struct X11Display(*mut c_void);

impl Drop for X11Display {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                XCloseDisplay(self.0);
            }
        }
    }
}

fn capture_x11_blocking(
    geometries: Vec<X11MonitorGeometry>,
    cursor_monitor_id: String,
) -> Result<DesktopSnapshot, String> {
    unsafe {
        let raw_display = XOpenDisplay(ptr::null());
        if raw_display.is_null() {
            return Err("Could not open X11 display for screenshot capture.".into());
        }
        let display = X11Display(raw_display);
        XSync(display.0, 0);
        let root = XDefaultRootWindow(display.0);

        let mut monitors = Vec::with_capacity(geometries.len());
        for geom in geometries {
            let d = &geom.descriptor;
            let ximg = XGetImage(
                display.0, root, d.x, d.y, d.width, d.height, ALL_PLANES, Z_PIXMAP,
            );
            if ximg.is_null() {
                return Err(format!("X11 XGetImage failed for {}", d.name));
            }
            let rgba = ximage_to_rgba(&*ximg);
            if let Some(destroy) = (*ximg).f.destroy_image {
                destroy(ximg);
            }
            monitors.push(CapturedMonitor {
                descriptor: geom.descriptor,
                rgba,
                overlay_logical_rect: Some(geom.logical_rect),
            });
        }

        let windows = enumerate_x11_windows(display.0, root);

        Ok(DesktopSnapshot {
            monitors,
            windows,
            cursor_monitor_id,
        })
    }
}

fn mask_shift(mask: c_ulong) -> u32 {
    if mask == 0 {
        0
    } else {
        mask.trailing_zeros()
    }
}

fn ximage_to_rgba(img: &XImage) -> Vec<u8> {
    let w = img.width.max(0) as usize;
    let h = img.height.max(0) as usize;
    let bpp = (img.bits_per_pixel.max(8) / 8) as usize;
    let stride = img.bytes_per_line.max(0) as usize;
    let r_mask = img.red_mask;
    let g_mask = img.green_mask;
    let b_mask = img.blue_mask;
    let r_shift = mask_shift(r_mask);
    let g_shift = mask_shift(g_mask);
    let b_shift = mask_shift(b_mask);
    let mut out = vec![0u8; w * h * 4];
    let Some(row_len) = w.checked_mul(bpp) else {
        return out;
    };
    if img.data.is_null() || stride < row_len {
        return out;
    }

    let base = img.data as *const u8;
    for y in 0..h {
        let row = unsafe { std::slice::from_raw_parts(base.add(y * stride), row_len) };
        for x in 0..w {
            let offset = x * bpp;
            let pixel: c_ulong = if bpp >= 4 {
                u32::from_ne_bytes([
                    row[offset],
                    row[offset + 1],
                    row[offset + 2],
                    row[offset + 3],
                ]) as c_ulong
            } else if bpp == 3 {
                (row[offset] as c_ulong)
                    | ((row[offset + 1] as c_ulong) << 8)
                    | ((row[offset + 2] as c_ulong) << 16)
            } else {
                0
            };
            let dst = (y * w + x) * 4;
            out[dst] = ((pixel & r_mask) >> r_shift) as u8;
            out[dst + 1] = ((pixel & g_mask) >> g_shift) as u8;
            out[dst + 2] = ((pixel & b_mask) >> b_shift) as u8;
            out[dst + 3] = 255;
        }
    }
    out
}

unsafe fn intern_atom(display: *mut c_void, name: &str) -> c_ulong {
    let Ok(cstr) = CString::new(name) else {
        return 0;
    };
    XInternAtom(display, cstr.as_ptr(), 0)
}

unsafe fn read_window_title(
    display: *mut c_void,
    win: c_ulong,
    net_wm_name: c_ulong,
    wm_name: c_ulong,
) -> String {
    for atom in [net_wm_name, wm_name] {
        if atom == 0 {
            continue;
        }
        let mut actual_type = 0;
        let mut actual_format = 0;
        let mut nitems = 0;
        let mut bytes_after = 0;
        let mut prop: *mut c_uchar = ptr::null_mut();
        let status = XGetWindowProperty(
            display,
            win,
            atom,
            0,
            256,
            0,
            ANY_PROPERTY_TYPE,
            &mut actual_type,
            &mut actual_format,
            &mut nitems,
            &mut bytes_after,
            &mut prop,
        );
        if status == 0 && !prop.is_null() {
            let title = if actual_format == 8 && nitems > 0 {
                let bytes = std::slice::from_raw_parts(prop, nitems as usize);
                let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
                String::from_utf8_lossy(&bytes[..end]).into_owned()
            } else {
                String::new()
            };
            XFree(prop.cast());
            if !title.is_empty() {
                return title;
            }
        }
    }
    String::new()
}

unsafe fn read_window_pid(display: *mut c_void, win: c_ulong, net_wm_pid: c_ulong) -> Option<u32> {
    if net_wm_pid == 0 {
        return None;
    }
    let mut actual_type = 0;
    let mut actual_format = 0;
    let mut nitems = 0;
    let mut bytes_after = 0;
    let mut prop: *mut c_uchar = ptr::null_mut();
    let status = XGetWindowProperty(
        display,
        win,
        net_wm_pid,
        0,
        1,
        0,
        ANY_PROPERTY_TYPE,
        &mut actual_type,
        &mut actual_format,
        &mut nitems,
        &mut bytes_after,
        &mut prop,
    );
    if status == 0 && !prop.is_null() {
        let pid = if actual_format == 32 && nitems > 0 {
            Some(*(prop.cast::<c_ulong>()) as u32)
        } else {
            None
        };
        XFree(prop.cast());
        return pid;
    }
    None
}

unsafe fn enumerate_x11_windows(display: *mut c_void, root: c_ulong) -> Vec<WindowCandidate> {
    let stacking_atom = intern_atom(display, "_NET_CLIENT_LIST_STACKING");
    let net_wm_name = intern_atom(display, "_NET_WM_NAME");
    let wm_name = intern_atom(display, "WM_NAME");
    let net_wm_pid = intern_atom(display, "_NET_WM_PID");
    if stacking_atom == 0 {
        return Vec::new();
    }

    let mut actual_type = 0;
    let mut actual_format = 0;
    let mut nitems = 0;
    let mut bytes_after = 0;
    let mut prop: *mut c_uchar = ptr::null_mut();
    let status = XGetWindowProperty(
        display,
        root,
        stacking_atom,
        0,
        4096,
        0,
        ANY_PROPERTY_TYPE,
        &mut actual_type,
        &mut actual_format,
        &mut nitems,
        &mut bytes_after,
        &mut prop,
    );
    if status != 0 || prop.is_null() || actual_format != 32 || nitems == 0 {
        if !prop.is_null() {
            XFree(prop.cast());
        }
        return Vec::new();
    }

    let raw_windows = std::slice::from_raw_parts(prop.cast::<c_ulong>(), nitems as usize).to_vec();
    XFree(prop.cast());

    let self_pid = std::process::id();
    let mut out = Vec::new();
    // _NET_CLIENT_LIST_STACKING is bottom-to-top; reverse for front-to-back Z-order.
    for win in raw_windows.into_iter().rev() {
        let mut attrs: XWindowAttributes = std::mem::zeroed();
        if XGetWindowAttributes(display, win, &mut attrs) == 0 || attrs.map_state != IS_VIEWABLE {
            continue;
        }
        if attrs.width < 32 || attrs.height < 32 {
            continue;
        }
        let title = read_window_title(display, win, net_wm_name, wm_name);
        if title.is_empty() || title == "Domios Screenshot" {
            continue;
        }
        let mut rx = 0;
        let mut ry = 0;
        let mut child = 0;
        if XTranslateCoordinates(display, win, root, 0, 0, &mut rx, &mut ry, &mut child) == 0 {
            continue;
        }
        let pid = read_window_pid(display, win, net_wm_pid).unwrap_or(0);
        out.push(WindowCandidate {
            id: format!("x11-{win}"),
            title,
            x: rx,
            y: ry,
            width: attrs.width as u32,
            height: attrs.height as u32,
            is_domios: pid == self_pid,
        });
    }
    out
}

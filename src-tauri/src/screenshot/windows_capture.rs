use std::collections::HashMap;
use std::ffi::c_void;
use std::mem::size_of;

use windows::core::{Interface, BOOL};
use windows::Win32::Devices::Display::{
    DisplayConfigGetDeviceInfo, GetDisplayConfigBufferSizes, QueryDisplayConfig,
    DISPLAYCONFIG_DEVICE_INFO_GET_ADVANCED_COLOR_INFO,
    DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL, DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME,
    DISPLAYCONFIG_DEVICE_INFO_HEADER, DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO,
    DISPLAYCONFIG_MODE_INFO, DISPLAYCONFIG_PATH_INFO, DISPLAYCONFIG_SDR_WHITE_LEVEL,
    DISPLAYCONFIG_SOURCE_DEVICE_NAME, QDC_ONLY_ACTIVE_PATHS,
};
use windows::Win32::Foundation::{ERROR_SUCCESS, HMODULE, HWND, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_CPU_ACCESS_READ,
    D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ, D3D11_SDK_VERSION,
    D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dwm::{
    DwmFlush, DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_R16G16B16A16_FLOAT, DXGI_FORMAT_R8G8B8A8_UNORM,
    DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIFactory1, IDXGIOutput1, IDXGIOutput5, IDXGIResource,
    DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject,
    EnumDisplayMonitors, GetDC, GetDIBits, GetMonitorInfoW, ReleaseDC, SelectObject, BITMAPINFO,
    BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HDC, HGDIOBJ, HMONITOR, MONITORINFO, MONITORINFOEXW,
    SRCCOPY,
};
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetCursorPos, GetWindowLongW, GetWindowRect, GetWindowTextW,
    GetWindowThreadProcessId, IsIconic, IsWindowVisible, SetWindowDisplayAffinity, GWL_EXSTYLE,
    MONITORINFOF_PRIMARY, WDA_EXCLUDEFROMCAPTURE, WDA_NONE, WS_EX_TOOLWINDOW,
};

use super::types::{
    f16_to_f32, tonemap_scrgb_pixel, CapturedMonitor, DesktopSnapshot, MonitorDescriptor,
    WindowCandidate,
};

struct RawMonitor {
    hmonitor: HMONITOR,
    device_name: String,
    descriptor: MonitorDescriptor,
}

/// Excludes or restores a top-level HWND from Windows DWM capture without hiding it on screen.
/// Requires Windows 10 2004+ (`WDA_EXCLUDEFROMCAPTURE`); returns `false` on unsupported systems.
pub(crate) fn set_window_excluded_from_capture(hwnd: HWND, exclude: bool) -> bool {
    let affinity = if exclude {
        WDA_EXCLUDEFROMCAPTURE
    } else {
        WDA_NONE
    };
    let ok = unsafe { SetWindowDisplayAffinity(hwnd, affinity) }.is_ok();
    if ok && exclude {
        unsafe {
            let _ = DwmFlush();
        }
    }
    ok
}

pub(crate) fn flush_compositor() {
    unsafe {
        let _ = DwmFlush();
    }
}

struct DisplayColorInfo {
    hdr_enabled: bool,
    sdr_white_scale: f32,
}

pub(crate) fn capture_desktop_snapshot() -> Result<DesktopSnapshot, String> {
    let raw_monitors = enumerate_monitors()?;
    if raw_monitors.is_empty() {
        return Err("No active display found.".into());
    }
    let color_info = query_display_color_info();
    let hdr_monitors: Vec<&RawMonitor> = raw_monitors
        .iter()
        .filter(|m| {
            color_info
                .get(&m.device_name)
                .is_some_and(|info| info.hdr_enabled)
        })
        .collect();
    let dxgi_frames = if hdr_monitors.is_empty() {
        HashMap::new()
    } else {
        capture_hdr_dxgi(&hdr_monitors, &color_info)
    };
    let cursor_monitor_id = find_cursor_monitor_id(&raw_monitors);
    let windows = enumerate_windows();

    let mut captured: Vec<Result<CapturedMonitor, String>> = if raw_monitors.len() > 1 {
        std::thread::scope(|scope| {
            let handles: Vec<_> = raw_monitors
                .into_iter()
                .map(|raw| {
                    let pre_dxgi = dxgi_frames.get(&raw.descriptor.id).cloned();
                    scope.spawn(move || {
                        let rgba = match pre_dxgi {
                            Some(buf) => buf,
                            None => capture_monitor_gdi(&raw.descriptor)?,
                        };
                        Ok(CapturedMonitor {
                            descriptor: raw.descriptor,
                            rgba,
                            overlay_logical_rect: None,
                        })
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|h| {
                    h.join()
                        .unwrap_or_else(|_| Err("Monitor capture thread panicked".into()))
                })
                .collect()
        })
    } else {
        raw_monitors
            .into_iter()
            .map(|raw| {
                let rgba = match dxgi_frames.get(&raw.descriptor.id) {
                    Some(buf) => buf.clone(),
                    None => capture_monitor_gdi(&raw.descriptor)?,
                };
                Ok(CapturedMonitor {
                    descriptor: raw.descriptor,
                    rgba,
                    overlay_logical_rect: None,
                })
            })
            .collect()
    };

    let mut monitors = Vec::with_capacity(captured.len());
    for item in captured.drain(..) {
        monitors.push(item?);
    }

    Ok(DesktopSnapshot {
        monitors,
        windows,
        cursor_monitor_id,
    })
}

fn wide_slice_to_string(slice: &[u16]) -> String {
    let len = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
    String::from_utf16_lossy(&slice[..len])
}

fn enumerate_monitors() -> Result<Vec<RawMonitor>, String> {
    unsafe extern "system" fn enum_proc(
        hmonitor: HMONITOR,
        _hdc: HDC,
        _rect: *mut RECT,
        data: LPARAM,
    ) -> BOOL {
        let list = &mut *(data.0 as *mut Vec<RawMonitor>);
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
        if GetMonitorInfoW(hmonitor, (&mut info.monitorInfo) as *mut MONITORINFO).as_bool() {
            let rect = info.monitorInfo.rcMonitor;
            let width = (rect.right - rect.left).max(0) as u32;
            let height = (rect.bottom - rect.top).max(0) as u32;
            if width > 0 && height > 0 {
                let mut dpi_x = 96u32;
                let mut dpi_y = 96u32;
                let scale_factor = if GetDpiForMonitor(
                    hmonitor,
                    MDT_EFFECTIVE_DPI,
                    &mut dpi_x,
                    &mut dpi_y,
                )
                .is_ok()
                    && dpi_x > 0
                {
                    dpi_x as f64 / 96.0
                } else {
                    1.0
                };
                let device_name = wide_slice_to_string(&info.szDevice);
                let index = list.len();
                let is_primary = (info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY) != 0;
                list.push(RawMonitor {
                    hmonitor,
                    device_name: device_name.clone(),
                    descriptor: MonitorDescriptor {
                        id: format!("monitor-{index}"),
                        name: if device_name.is_empty() {
                            format!("Display {}", index + 1)
                        } else {
                            device_name
                        },
                        x: rect.left,
                        y: rect.top,
                        width,
                        height,
                        scale_factor,
                        is_primary,
                    },
                });
            }
        }
        BOOL(1)
    }

    let mut monitors: Vec<RawMonitor> = Vec::new();
    unsafe {
        let ok = EnumDisplayMonitors(
            None,
            None,
            Some(enum_proc),
            LPARAM((&mut monitors as *mut Vec<RawMonitor>) as isize),
        );
        if !ok.as_bool() && monitors.is_empty() {
            return Err("Could not enumerate Windows displays.".into());
        }
    }
    Ok(monitors)
}

fn find_cursor_monitor_id(monitors: &[RawMonitor]) -> String {
    let mut pt = POINT::default();
    if unsafe { GetCursorPos(&mut pt) }.is_ok() {
        for raw in monitors {
            let d = &raw.descriptor;
            let right = d.x.saturating_add(d.width as i32);
            let bottom = d.y.saturating_add(d.height as i32);
            if pt.x >= d.x && pt.x < right && pt.y >= d.y && pt.y < bottom {
                return d.id.clone();
            }
        }
    }
    monitors
        .iter()
        .find(|m| m.descriptor.is_primary)
        .or_else(|| monitors.first())
        .map(|m| m.descriptor.id.clone())
        .unwrap_or_else(|| "monitor-0".to_owned())
}

/// Reads each active display's HDR enabled flag and SDR content brightness scale (`white_level / 1000.0`).
fn query_display_color_info() -> HashMap<String, DisplayColorInfo> {
    let mut result = HashMap::new();
    unsafe {
        let mut path_count = 0u32;
        let mut mode_count = 0u32;
        if GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut path_count, &mut mode_count)
            != ERROR_SUCCESS
        {
            return result;
        }
        let mut paths = vec![DISPLAYCONFIG_PATH_INFO::default(); path_count as usize];
        let mut modes = vec![DISPLAYCONFIG_MODE_INFO::default(); mode_count as usize];
        if QueryDisplayConfig(
            QDC_ONLY_ACTIVE_PATHS,
            &mut path_count,
            paths.as_mut_ptr(),
            &mut mode_count,
            modes.as_mut_ptr(),
            None,
        ) != ERROR_SUCCESS
        {
            return result;
        }
        for path in paths.iter().take(path_count as usize) {
            let mut src_name = DISPLAYCONFIG_SOURCE_DEVICE_NAME {
                header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                    r#type: DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME,
                    size: size_of::<DISPLAYCONFIG_SOURCE_DEVICE_NAME>() as u32,
                    adapterId: path.sourceInfo.adapterId,
                    id: path.sourceInfo.id,
                },
                ..Default::default()
            };
            if DisplayConfigGetDeviceInfo(&mut src_name.header) != 0 {
                continue;
            }
            let mut adv = DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO {
                header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                    r#type: DISPLAYCONFIG_DEVICE_INFO_GET_ADVANCED_COLOR_INFO,
                    size: size_of::<DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO>() as u32,
                    adapterId: path.targetInfo.adapterId,
                    id: path.targetInfo.id,
                },
                ..Default::default()
            };
            // Bit 1 of DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO is `advancedColorEnabled` (Windows HDR).
            let hdr_enabled = DisplayConfigGetDeviceInfo(&mut adv.header) == 0
                && (adv.Anonymous.value & 0x2) != 0;

            let mut white = DISPLAYCONFIG_SDR_WHITE_LEVEL {
                header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                    r#type: DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL,
                    size: size_of::<DISPLAYCONFIG_SDR_WHITE_LEVEL>() as u32,
                    adapterId: path.targetInfo.adapterId,
                    id: path.targetInfo.id,
                },
                SDRWhiteLevel: 1000,
            };
            let sdr_white_scale =
                if DisplayConfigGetDeviceInfo(&mut white.header) == 0 && white.SDRWhiteLevel > 0 {
                    white.SDRWhiteLevel as f32 / 1000.0
                } else {
                    1.0
                };
            let device_name = wide_slice_to_string(&src_name.viewGdiDeviceName);
            result.insert(
                device_name,
                DisplayColorInfo {
                    hdr_enabled,
                    sdr_white_scale,
                },
            );
        }
    }
    result
}

/// Captures HDR-enabled monitors via DXGI Desktop Duplication with FP16 scRGB tone-mapping.
/// SDR monitors bypass DXGI and capture directly via GDI BitBlt in ~10ms.
fn capture_hdr_dxgi(
    monitors: &[&RawMonitor],
    color_info: &HashMap<String, DisplayColorInfo>,
) -> HashMap<String, Vec<u8>> {
    let mut captured = HashMap::new();
    let Ok(factory) = (unsafe { CreateDXGIFactory1::<IDXGIFactory1>() }) else {
        return captured;
    };

    let mut adapter_idx = 0u32;
    while let Ok(adapter) = unsafe { factory.EnumAdapters1(adapter_idx) } {
        adapter_idx += 1;

        let mut matching: Vec<(&RawMonitor, windows::Win32::Graphics::Dxgi::IDXGIOutput)> =
            Vec::new();
        let mut output_idx = 0u32;
        while let Ok(output) = unsafe { adapter.EnumOutputs(output_idx) } {
            output_idx += 1;
            let Ok(desc) = (unsafe { output.GetDesc() }) else {
                continue;
            };
            if !desc.AttachedToDesktop.as_bool() {
                continue;
            }
            if let Some(&raw) = monitors.iter().find(|m| m.hmonitor == desc.Monitor) {
                matching.push((raw, output));
            }
        }
        if matching.is_empty() {
            continue;
        }

        let mut device: Option<ID3D11Device> = None;
        let mut context: Option<ID3D11DeviceContext> = None;
        let created = unsafe {
            D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
        };
        let (Some(device), Some(context)) = (created.ok().and(device), context) else {
            continue;
        };

        for (raw, output) in matching {
            let sdr_white_scale = color_info
                .get(&raw.device_name)
                .map(|c| c.sdr_white_scale)
                .unwrap_or(1.0);
            if let Ok(rgba) =
                capture_output_dxgi(&device, &context, &output, &raw.descriptor, sdr_white_scale)
            {
                captured.insert(raw.descriptor.id.clone(), rgba);
            }
        }
    }

    captured
}

fn capture_output_dxgi(
    device: &ID3D11Device,
    context: &ID3D11DeviceContext,
    output: &windows::Win32::Graphics::Dxgi::IDXGIOutput,
    descriptor: &MonitorDescriptor,
    sdr_white_scale: f32,
) -> Result<Vec<u8>, String> {
    let supported = [
        DXGI_FORMAT_R16G16B16A16_FLOAT,
        DXGI_FORMAT_B8G8R8A8_UNORM,
        DXGI_FORMAT_R8G8B8A8_UNORM,
    ];
    let duplication = if let Ok(output5) = output.cast::<IDXGIOutput5>() {
        unsafe { output5.DuplicateOutput1(device, 0, &supported) }
            .or_else(|_| {
                output
                    .cast::<IDXGIOutput1>()
                    .and_then(|o1| unsafe { o1.DuplicateOutput(device) })
            })
            .map_err(|err| format!("DXGI DuplicateOutput failed: {err}"))?
    } else {
        let output1 = output
            .cast::<IDXGIOutput1>()
            .map_err(|err| format!("IDXGIOutput1 unavailable: {err}"))?;
        unsafe { output1.DuplicateOutput(device) }
            .map_err(|err| format!("DXGI DuplicateOutput failed: {err}"))?
    };

    // Initial AcquireNextFrame can yield a zero-update metadata frame before the desktop texture arrives.
    let mut resource: Option<IDXGIResource> = None;
    for attempt in 0..2 {
        let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut desktop_res: Option<IDXGIResource> = None;
        let status = unsafe { duplication.AcquireNextFrame(25, &mut frame_info, &mut desktop_res) };
        match status {
            Ok(()) => {
                let has_image = frame_info.LastPresentTime != 0
                    || frame_info.AccumulatedFrames > 0
                    || attempt == 1;
                if has_image && desktop_res.is_some() {
                    resource = desktop_res;
                    break;
                }
                let _ = unsafe { duplication.ReleaseFrame() };
            }
            Err(err) if err.code() == DXGI_ERROR_WAIT_TIMEOUT => continue,
            Err(err) => return Err(format!("DXGI AcquireNextFrame failed: {err}")),
        }
    }

    let Some(desktop_res) = resource else {
        return Err("DXGI did not produce a desktop frame".into());
    };

    let result = (|| -> Result<Vec<u8>, String> {
        let tex: ID3D11Texture2D = desktop_res
            .cast()
            .map_err(|err| format!("DXGI desktop resource cast failed: {err}"))?;
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { tex.GetDesc(&mut desc) };
        if desc.Width != descriptor.width || desc.Height != descriptor.height {
            return Err("DXGI surface size did not match monitor dimensions".into());
        }
        let staging_desc = D3D11_TEXTURE2D_DESC {
            Width: desc.Width,
            Height: desc.Height,
            MipLevels: 1,
            ArraySize: 1,
            Format: desc.Format,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_STAGING,
            BindFlags: 0,
            CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
            MiscFlags: 0,
        };
        let mut staging: Option<ID3D11Texture2D> = None;
        unsafe { device.CreateTexture2D(&staging_desc, None, Some(&mut staging)) }
            .map_err(|err| format!("CreateTexture2D staging failed: {err}"))?;
        let staging = staging.ok_or_else(|| "Staging texture missing".to_string())?;
        unsafe { context.CopyResource(&staging, &tex) };

        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        unsafe { context.Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped)) }
            .map_err(|err| format!("D3D11 Map failed: {err}"))?;

        let read_result = decode_mapped_surface(
            &mapped,
            desc.Width,
            desc.Height,
            desc.Format,
            sdr_white_scale,
        );
        unsafe { context.Unmap(&staging, 0) };
        read_result
    })();

    let _ = unsafe { duplication.ReleaseFrame() };
    result
}

fn decode_mapped_surface(
    mapped: &D3D11_MAPPED_SUBRESOURCE,
    width: u32,
    height: u32,
    format: windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT,
    sdr_white_scale: f32,
) -> Result<Vec<u8>, String> {
    if mapped.pData.is_null() {
        return Err("Mapped DXGI texture pointer was null".into());
    }
    let w = width as usize;
    let h = height as usize;
    let pitch = mapped.RowPitch as usize;
    let mut out = vec![0u8; w * h * 4];
    let base = mapped.pData as *const u8;

    if format == DXGI_FORMAT_R16G16B16A16_FLOAT {
        let row_len = w
            .checked_mul(8)
            .ok_or_else(|| "DXGI FP16 surface row length overflow".to_string())?;
        if pitch < row_len {
            return Err("DXGI FP16 surface row pitch smaller than width".into());
        }
        for y in 0..h {
            let row_ptr = unsafe { base.add(y * pitch) };
            let row_bytes = unsafe { std::slice::from_raw_parts(row_ptr, row_len) };
            for x in 0..w {
                let s = x * 8;
                let r = f16_to_f32(u16::from_le_bytes([row_bytes[s], row_bytes[s + 1]]));
                let g = f16_to_f32(u16::from_le_bytes([row_bytes[s + 2], row_bytes[s + 3]]));
                let b = f16_to_f32(u16::from_le_bytes([row_bytes[s + 4], row_bytes[s + 5]]));
                let px = tonemap_scrgb_pixel(r, g, b, sdr_white_scale);
                let d = (y * w + x) * 4;
                out[d..d + 4].copy_from_slice(&px);
            }
        }
        return Ok(out);
    }

    if format == DXGI_FORMAT_B8G8R8A8_UNORM {
        let row_len = w
            .checked_mul(4)
            .ok_or_else(|| "DXGI BGRA surface row length overflow".to_string())?;
        if pitch < row_len {
            return Err("DXGI BGRA surface row pitch smaller than width".into());
        }
        for y in 0..h {
            let row_ptr = unsafe { base.add(y * pitch) };
            let row_bytes = unsafe { std::slice::from_raw_parts(row_ptr, row_len) };
            for x in 0..w {
                let s = x * 4;
                let d = (y * w + x) * 4;
                out[d] = row_bytes[s + 2];
                out[d + 1] = row_bytes[s + 1];
                out[d + 2] = row_bytes[s];
                out[d + 3] = 255;
            }
        }
        return Ok(out);
    }

    if format == DXGI_FORMAT_R8G8B8A8_UNORM {
        let row_len = w
            .checked_mul(4)
            .ok_or_else(|| "DXGI RGBA surface row length overflow".to_string())?;
        if pitch < row_len {
            return Err("DXGI RGBA surface row pitch smaller than width".into());
        }
        for y in 0..h {
            let row_ptr = unsafe { base.add(y * pitch) };
            let row_bytes = unsafe { std::slice::from_raw_parts(row_ptr, row_len) };
            for x in 0..w {
                let s = x * 4;
                let d = (y * w + x) * 4;
                out[d] = row_bytes[s];
                out[d + 1] = row_bytes[s + 1];
                out[d + 2] = row_bytes[s + 2];
                out[d + 3] = 255;
            }
        }
        return Ok(out);
    }

    Err(format!("Unsupported DXGI capture format: {}", format.0))
}

fn capture_monitor_gdi(monitor: &MonitorDescriptor) -> Result<Vec<u8>, String> {
    let w = monitor.width as i32;
    let h = monitor.height as i32;
    unsafe {
        let screen_dc = GetDC(None);
        if screen_dc.is_invalid() {
            return Err("GetDC failed".into());
        }
        let mem_dc = CreateCompatibleDC(Some(screen_dc));
        if mem_dc.is_invalid() {
            let _ = ReleaseDC(None, screen_dc);
            return Err("CreateCompatibleDC failed".into());
        }
        let bitmap = CreateCompatibleBitmap(screen_dc, w, h);
        if bitmap.is_invalid() {
            let _ = DeleteDC(mem_dc);
            let _ = ReleaseDC(None, screen_dc);
            return Err("CreateCompatibleBitmap failed".into());
        }
        let old = SelectObject(mem_dc, HGDIOBJ(bitmap.0));
        // Plain SRCCOPY captures DWM composition cleanly and respects WDA_EXCLUDEFROMCAPTURE without black boxes.
        let blt = BitBlt(
            mem_dc,
            0,
            0,
            w,
            h,
            Some(screen_dc),
            monitor.x,
            monitor.y,
            SRCCOPY,
        );

        let mut rgba = vec![0u8; (monitor.width as usize) * (monitor.height as usize) * 4];
        let copy_ok = if blt.is_ok() {
            let mut bmi = BITMAPINFO::default();
            bmi.bmiHeader = BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                // Negative height requests top-down scanlines matching PNG row order.
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            };
            let lines = GetDIBits(
                mem_dc,
                bitmap,
                0,
                monitor.height,
                Some(rgba.as_mut_ptr() as *mut c_void),
                &mut bmi,
                DIB_RGB_COLORS,
            );
            lines > 0
        } else {
            false
        };

        let _ = SelectObject(mem_dc, old);
        let _ = DeleteObject(HGDIOBJ(bitmap.0));
        let _ = DeleteDC(mem_dc);
        let _ = ReleaseDC(None, screen_dc);

        if !copy_ok {
            return Err("GDI screen capture failed".into());
        }

        // Convert BGRA to RGBA with opaque alpha.
        for chunk in rgba.chunks_exact_mut(4) {
            chunk.swap(0, 2);
            chunk[3] = 255;
        }
        Ok(rgba)
    }
}

fn enumerate_windows() -> Vec<WindowCandidate> {
    struct State {
        self_pid: u32,
        out: Vec<WindowCandidate>,
    }

    unsafe extern "system" fn enum_window(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = &mut *(lparam.0 as *mut State);
        if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
            return BOOL(1);
        }
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if (ex_style & WS_EX_TOOLWINDOW.0) != 0 {
            return BOOL(1);
        }
        let mut cloaked = 0u32;
        if DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32) as *mut c_void,
            size_of::<u32>() as u32,
        )
        .is_ok()
            && cloaked != 0
        {
            return BOOL(1);
        }

        let mut title_buf = [0u16; 256];
        let title_len = GetWindowTextW(hwnd, &mut title_buf);
        let title = if title_len > 0 {
            String::from_utf16_lossy(&title_buf[..title_len as usize])
        } else {
            String::new()
        };
        if title.is_empty() || title == "Domios Screenshot" || title == "Program Manager" {
            return BOOL(1);
        }

        let mut rect = RECT::default();
        let got_rect = DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut rect as *mut RECT) as *mut c_void,
            size_of::<RECT>() as u32,
        )
        .is_ok()
            || GetWindowRect(hwnd, &mut rect).is_ok();
        if !got_rect {
            return BOOL(1);
        }
        let width = (rect.right - rect.left).max(0) as u32;
        let height = (rect.bottom - rect.top).max(0) as u32;
        if width < 32 || height < 32 {
            return BOOL(1);
        }

        let mut pid = 0u32;
        let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
        let id = format!("win-{}", hwnd.0 as usize);
        state.out.push(WindowCandidate {
            id,
            title,
            x: rect.left,
            y: rect.top,
            width,
            height,
            is_domios: pid == state.self_pid,
        });
        BOOL(1)
    }

    let mut state = State {
        self_pid: std::process::id(),
        out: Vec::new(),
    };
    unsafe {
        let _ = EnumWindows(
            Some(enum_window),
            LPARAM((&mut state as *mut State) as isize),
        );
    }
    state.out
}

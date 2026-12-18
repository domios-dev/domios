//! Pure sizing and placement decisions for one screen recording.

/// Longest recording; at `BITRATE` a clip stays inside the 48 MB preview limit.
pub(crate) const MAX_SECONDS: u32 = 180;
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub(crate) const FRAME_RATE: u32 = 30;
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub(crate) const BITRATE: u32 = 2_000_000;
const MAX_WIDTH: u32 = 2560;
const MAX_HEIGHT: u32 = 1440;
/// The smallest side the H.264 encoders accept reliably.
const MIN_SIDE: u32 = 64;

/// A rectangle in physical pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

fn fit_axis(start: u32, length: u32, limit: u32) -> Option<(u32, u32)> {
    let limit_even = limit & !1;
    if limit_even < MIN_SIDE {
        return None;
    }
    let length = length.clamp(MIN_SIDE, limit_even) & !1;
    Some((start.min(limit - length), length))
}

/// Keeps a monitor-local selection on its monitor, with the even sides H.264 requires.
pub(crate) fn capture_rect(
    monitor_width: u32,
    monitor_height: u32,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
) -> Option<Rect> {
    if width == 0 || height == 0 {
        return None;
    }
    let (x, width) = fit_axis(x, width, monitor_width)?;
    let (y, height) = fit_axis(y, height, monitor_height)?;
    Some(Rect {
        x: x as i32,
        y: y as i32,
        width,
        height,
    })
}

/// Encoded size: the region itself, scaled down proportionally when it exceeds 2560x1440.
pub(crate) fn output_size(width: u32, height: u32) -> (u32, u32) {
    if width <= MAX_WIDTH && height <= MAX_HEIGHT {
        return (width & !1, height & !1);
    }
    let scale = f64::min(
        f64::from(MAX_WIDTH) / f64::from(width),
        f64::from(MAX_HEIGHT) / f64::from(height),
    );
    let side = |value: u32| (((f64::from(value) * scale).round() as u32) & !1).max(2);
    (side(width), side(height))
}

/// Monitor-local origin of the stop control: under the region, else above it, else inside its bottom edge.
pub(crate) fn control_origin(
    monitor_width: u32,
    monitor_height: u32,
    region: Rect,
    control_width: u32,
    control_height: u32,
) -> (i32, i32) {
    const GAP: i32 = 12;
    let (monitor_width, monitor_height) = (monitor_width as i32, monitor_height as i32);
    let (width, height) = (control_width as i32, control_height as i32);
    let x = (region.x + (region.width as i32 - width) / 2).clamp(0, (monitor_width - width).max(0));
    let below = region.y + region.height as i32 + GAP;
    let above = region.y - GAP - height;
    let y = if below + height <= monitor_height {
        below
    } else if above >= 0 {
        above
    } else {
        // Leaves room for a taskbar or dock under a full-screen recording.
        (region.y + region.height as i32 - height - GAP * 6).max(0)
    };
    (x, y)
}

#[cfg(test)]
mod tests;

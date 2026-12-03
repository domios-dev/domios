use serde_json::Value;

use super::storage::{CanvasBoardError, CanvasRegion};

pub const DEFAULT_REGION_W: f64 = 960.0;
pub const DEFAULT_REGION_H: f64 = 640.0;
pub const REGION_GAP: f64 = 80.0;
const REGION_COLUMNS: usize = 3;
const POSITION_LIMIT: f64 = 1_000_000.0;
const SIZE_LIMIT: f64 = 100_000.0;
const REGION_PADDING: f64 = 24.0;
const REGION_HEADER_OFFSET: f64 = 48.0;
const ITEM_GAP: f64 = 24.0;

pub fn validate_region_bounds(x: f64, y: f64, w: f64, h: f64) -> Result<(), CanvasBoardError> {
    if !x.is_finite() || !y.is_finite() || x.abs() > POSITION_LIMIT || y.abs() > POSITION_LIMIT {
        return Err(CanvasBoardError::BadRequest(
            "Region coordinates x and y must be finite numbers within [-1000000, 1000000]".into(),
        ));
    }
    if !w.is_finite() || !h.is_finite() || w <= 0.0 || h <= 0.0 || w > SIZE_LIMIT || h > SIZE_LIMIT
    {
        return Err(CanvasBoardError::BadRequest(
            "Region size w and h must be positive numbers up to 100000".into(),
        ));
    }
    Ok(())
}

pub fn rect_overlaps(
    ax: f64,
    ay: f64,
    aw: f64,
    ah: f64,
    bx: f64,
    by: f64,
    bw: f64,
    bh: f64,
) -> bool {
    ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by
}

pub fn regions_overlap(a: &CanvasRegion, b: &CanvasRegion) -> bool {
    rect_overlaps(a.x, a.y, a.w, a.h, b.x, b.y, b.w, b.h)
}

fn collides_with_any(existing: &[CanvasRegion], x: f64, y: f64, w: f64, h: f64) -> bool {
    existing
        .iter()
        .any(|r| rect_overlaps(x, y, w, h, r.x, r.y, r.w, r.h))
}

/// Deterministic non-overlapping placement for a new region frame.
pub fn auto_place_region(existing: &[CanvasRegion], w: f64, h: f64) -> (f64, f64) {
    if existing.is_empty() {
        return (0.0, 0.0);
    }
    let step_x = existing.iter().map(|r| r.w).fold(w, f64::max) + REGION_GAP;
    let step_y = existing.iter().map(|r| r.h).fold(h, f64::max) + REGION_GAP;

    for row in 0..16 {
        for col in 0..REGION_COLUMNS {
            let cx = (col as f64) * step_x;
            let cy = (row as f64) * step_y;
            if !collides_with_any(existing, cx, cy, w, h) {
                return (cx, cy);
            }
        }
    }

    let max_right = existing.iter().map(|r| r.x + r.w).fold(0.0_f64, f64::max);
    (max_right + REGION_GAP, 0.0)
}

/// Places an item inside its owning region when the caller omits explicit x/y coordinates.
pub fn auto_place_item_in_region(
    region: &CanvasRegion,
    items: &[Value],
    item_w: f64,
    item_h: f64,
) -> (f64, f64) {
    let in_region: Vec<(f64, f64, f64, f64)> = items
        .iter()
        .filter(|item| item.get("region").and_then(Value::as_str) == Some(region.id.as_str()))
        .filter_map(|item| {
            let x = item.get("x").and_then(Value::as_f64)?;
            let y = item.get("y").and_then(Value::as_f64)?;
            let w = item.get("w").and_then(Value::as_f64).unwrap_or(320.0);
            let h = item.get("h").and_then(Value::as_f64).unwrap_or(200.0);
            Some((x, y, w, h))
        })
        .collect();

    let start_x = region.x + REGION_PADDING;
    let start_y = region.y + REGION_HEADER_OFFSET;
    let inner_right = (region.x + region.w - REGION_PADDING).max(start_x + item_w);

    let mut cx = start_x;
    let mut cy = start_y;
    for _ in 0..64 {
        let overlaps = in_region
            .iter()
            .any(|&(ox, oy, ow, oh)| rect_overlaps(cx, cy, item_w, item_h, ox, oy, ow, oh));
        if !overlaps {
            return (cx, cy);
        }
        cx += item_w + ITEM_GAP;
        if cx + item_w > inner_right {
            cx = start_x;
            cy += item_h + ITEM_GAP;
        }
    }
    (start_x, cy)
}

pub fn sanitize_region_id(seed: &str) -> String {
    let mut out = String::new();
    for ch in seed.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch.to_ascii_lowercase());
        } else if ch.is_whitespace() && !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
        if out.len() >= 48 {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "region".to_string()
    } else {
        trimmed
    }
}

pub fn generate_region_id(existing: &[CanvasRegion], seed: &str) -> String {
    let base = sanitize_region_id(seed);
    if !existing.iter().any(|r| r.id == base) {
        return base;
    }
    for n in 2..=128 {
        let candidate = format!("{base}-{n}");
        if !existing.iter().any(|r| r.id == candidate) {
            return candidate;
        }
    }
    format!("region-{}", &uuid::Uuid::new_v4().simple().to_string()[..8])
}

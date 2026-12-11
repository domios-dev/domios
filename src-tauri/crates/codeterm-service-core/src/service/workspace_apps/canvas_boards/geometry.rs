use serde_json::Value;

use super::storage::CanvasBoardDocument;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct ItemFrame {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

pub(super) fn default_item_size(kind: &str) -> (f64, f64) {
    match kind {
        "image" => (480.0, 320.0),
        "html" => (480.0, 360.0),
        "page" => (640.0, 480.0),
        "document" => (480.0, 400.0),
        "note" => (320.0, 180.0),
        "audio" => (420.0, 110.0),
        "video" => (520.0, 340.0),
        "model3d" => (480.0, 360.0),
        "compare" => (520.0, 360.0),
        _ => (320.0, 200.0),
    }
}

pub(super) fn effective_height(item: &Value) -> f64 {
    item.get("h").and_then(Value::as_f64).unwrap_or_else(|| {
        default_item_size(item.get("kind").and_then(Value::as_str).unwrap_or("")).1
    })
}

pub(super) fn resolved_items(doc: &CanvasBoardDocument) -> Vec<ItemFrame> {
    let mut frames = Vec::with_capacity(doc.items.len());
    let mut left = f64::INFINITY;
    let mut bottom = f64::NEG_INFINITY;
    for item in &doc.items {
        let kind = item.get("kind").and_then(Value::as_str).unwrap_or("");
        let (default_w, default_h) = default_item_size(kind);
        let w = item.get("w").and_then(Value::as_f64).unwrap_or(default_w);
        let h = item.get("h").and_then(Value::as_f64).unwrap_or(default_h);
        let x = item.get("x").and_then(Value::as_f64);
        let y = item.get("y").and_then(Value::as_f64);
        if let (Some(x), Some(y)) = (x, y) {
            left = left.min(x);
            bottom = bottom.max(y + h);
            frames.push(Some(ItemFrame { x, y, w, h }));
        } else {
            frames.push(None);
        }
    }
    let flow_left = if left.is_finite() { left } else { 0.0 };
    let mut x = flow_left;
    let mut y = if bottom.is_finite() {
        bottom + 40.0
    } else {
        0.0
    };
    let mut row_height: f64 = 0.0;
    doc.items
        .iter()
        .zip(frames)
        .map(|(item, placed)| {
            if let Some(frame) = placed {
                return frame;
            }
            let kind = item.get("kind").and_then(Value::as_str).unwrap_or("");
            let (default_w, default_h) = default_item_size(kind);
            let w = item.get("w").and_then(Value::as_f64).unwrap_or(default_w);
            let h = item.get("h").and_then(Value::as_f64).unwrap_or(default_h);
            if x > flow_left && x - flow_left + w > 1600.0 {
                x = flow_left;
                y += row_height + 40.0;
                row_height = 0.0;
            }
            let frame = ItemFrame { x, y, w, h };
            x += w + 40.0;
            row_height = row_height.max(h);
            frame
        })
        .collect()
}

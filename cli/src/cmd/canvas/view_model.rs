use std::cmp::Ordering;
use std::collections::HashMap;

use serde_json::{json, Value};

use crate::cmd::print::CliError;

pub const CANVAS_OLD_FORMAT_NOTICE: &str = "This board uses an old format and cannot be shown.";

const POSITION_LIMIT: f64 = 1_000_000.0;
const SIZE_LIMIT: f64 = 100_000.0;
const OFF_BOARD_MARGIN: f64 = 2_000.0;
const UNREGIONED_BOARD_LIMIT: f64 = 10_000.0;
const FLOW_GAP: f64 = 40.0;
const FLOW_ROW_WIDTH: f64 = 1_600.0;
const EPS: f64 = 1e-6;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Rect {
    pub fn new(x: f64, y: f64, w: f64, h: f64) -> Self {
        Self { x, y, w, h }
    }

    pub fn right(self) -> f64 {
        self.x + self.w
    }

    pub fn bottom(self) -> f64 {
        self.y + self.h
    }

    pub fn cx(self) -> f64 {
        self.x + self.w * 0.5
    }

    pub fn cy(self) -> f64 {
        self.y + self.h * 0.5
    }

    pub fn strictly_overlaps(self, other: Rect) -> Option<Rect> {
        let x1 = self.x.max(other.x);
        let y1 = self.y.max(other.y);
        let x2 = self.right().min(other.right());
        let y2 = self.bottom().min(other.bottom());
        if x2 - x1 > EPS && y2 - y1 > EPS {
            Some(Rect::new(x1, y1, x2 - x1, y2 - y1))
        } else {
            None
        }
    }

    pub fn contains_rect(self, inner: Rect) -> bool {
        inner.x >= self.x - EPS
            && inner.y >= self.y - EPS
            && inner.right() <= self.right() + EPS
            && inner.bottom() <= self.bottom() + EPS
    }

    pub fn union_all(rects: &[Rect]) -> Rect {
        let Some(first) = rects.first().copied() else {
            return Rect::new(0.0, 0.0, 800.0, 600.0);
        };
        let mut min_x = first.x;
        let mut min_y = first.y;
        let mut max_r = first.right();
        let mut max_b = first.bottom();
        for r in rects.iter().skip(1) {
            min_x = min_x.min(r.x);
            min_y = min_y.min(r.y);
            max_r = max_r.max(r.right());
            max_b = max_b.max(r.bottom());
        }
        Rect::new(
            min_x,
            min_y,
            (max_r - min_x).max(1.0),
            (max_b - min_y).max(1.0),
        )
    }

    pub fn padded(self, margin: f64) -> Rect {
        Rect::new(
            self.x - margin,
            self.y - margin,
            (self.w + margin * 2.0).max(1.0),
            (self.h + margin * 2.0).max(1.0),
        )
    }

    pub fn to_json(self) -> Value {
        json!({ "x": self.x, "y": self.y, "w": self.w, "h": self.h })
    }

    pub fn fmt_compact(self) -> String {
        format!("{:.0},{:.0} {:.0}x{:.0}", self.x, self.y, self.w, self.h)
    }

    pub fn fmt_rect_arg(self) -> String {
        format!("{:.0},{:.0},{:.0},{:.0}", self.x, self.y, self.w, self.h)
    }
}

#[derive(Clone, Debug)]
pub struct NormalizedRegion {
    pub id: String,
    pub name: String,
    pub owner_tab_id: Option<String>,
    pub owner_label: String,
    pub bounds: Rect,
    pub color: Option<String>,
    pub item_count: usize,
    pub layout: Option<Value>,
}

#[derive(Clone, Debug)]
pub struct NormalizedView {
    pub name: String,
    pub bounds: Rect,
}

#[derive(Clone, Debug)]
pub struct NormalizedItem {
    pub id: String,
    pub kind: String,
    pub kind_tag: String,
    pub title: String,
    pub summary: String,
    pub bounds: Rect,
    pub unplaced: bool,
    pub invalid_geometry: bool,
    pub z: usize,
    pub region: Option<String>,
    pub author_label: String,
    pub author_tab_id: Option<String>,
    pub updated_by: Option<String>,
    pub item_revision: Option<u64>,
    pub owner_label: String,
    pub owner_tab_id: Option<String>,
}

impl NormalizedItem {
    pub fn owner_access(&self, viewer_tab_id: Option<&str>) -> String {
        match viewer_tab_id {
            Some(tid) if self.owner_tab_id.as_deref() == Some(tid) => "mine".to_string(),
            Some(_) => format!("ro:{}", self.owner_label),
            None => self.owner_label.clone(),
        }
    }

    pub fn effective_author(&self) -> &str {
        self.updated_by.as_deref().unwrap_or(&self.author_label)
    }

    pub fn effective_revision(&self, board_revision: u64) -> u64 {
        self.item_revision.unwrap_or(board_revision)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum ProblemKind {
    Overlap,
    RegionOverlap,
    ForeignRegion,
    OutsideRegion,
    OffBoard,
}

impl ProblemKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Overlap => "overlap",
            Self::RegionOverlap => "region_overlap",
            Self::ForeignRegion => "foreign_region",
            Self::OutsideRegion => "outside_region",
            Self::OffBoard => "off_board",
        }
    }
}

#[derive(Clone, Debug)]
pub struct BoardProblem {
    pub kind: ProblemKind,
    pub item_ids: Vec<String>,
    pub region_ids: Vec<String>,
    pub message: String,
    pub detail: Value,
}

impl BoardProblem {
    pub fn to_json(&self) -> Value {
        json!({
            "kind": self.kind.as_str(),
            "item_ids": self.item_ids,
            "region_ids": self.region_ids,
            "message": self.message,
            "detail": self.detail,
        })
    }
}

#[derive(Clone, Debug)]
pub struct NormalizedBoard {
    pub board_id: String,
    pub title: String,
    pub revision: u64,
    pub scope_json: Value,
    pub scope_label: String,
    pub regions: Vec<NormalizedRegion>,
    pub items: Vec<NormalizedItem>,
    pub views: Vec<NormalizedView>,
    pub all_bounds: Rect,
    pub problems: Vec<BoardProblem>,
    pub layout: Option<Value>,
}

pub fn default_item_size(kind: &str) -> (f64, f64) {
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

pub fn kind_tag(kind: &str) -> String {
    match kind {
        "image" => "img".to_string(),
        "document" => "doc".to_string(),
        "model3d" => "3d".to_string(),
        "compare" => "cmp".to_string(),
        other => other.to_string(),
    }
}

pub fn supported_v2_format(format: &str) -> bool {
    let Some(version) = format.strip_prefix("domios.canvas/") else {
        return false;
    };
    let (major, minor) = version.split_once('.').unwrap_or((version, "0"));
    major == "2" && !minor.is_empty() && minor.bytes().all(|b| b.is_ascii_digit())
}

fn str_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn format_scope(scope: Option<&Value>) -> String {
    let Some(scope) = scope else {
        return "-".to_string();
    };
    match str_field(scope, "kind") {
        Some("tab") => match str_field(scope, "tab_id") {
            Some(id) => format!("tab:{id}"),
            None => "tab".to_string(),
        },
        Some("team") => match str_field(scope, "team_id") {
            Some(id) => format!("team:{id}"),
            None => "team".to_string(),
        },
        Some("general") => "general".to_string(),
        _ => "-".to_string(),
    }
}

fn basename(path: &str) -> &str {
    path.rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(path)
}

fn file_extension(path: &str) -> Option<&str> {
    let name = basename(path);
    let (_, ext) = name.rsplit_once('.')?;
    (!ext.is_empty() && ext.len() <= 12).then_some(ext)
}

pub fn truncate_chars(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    if max_chars <= 1 {
        return text.chars().take(max_chars).collect();
    }
    let prefix: String = text.chars().take(max_chars - 1).collect();
    format!("{}…", prefix.trim_end())
}

fn strip_markdown_prefix(line: &str) -> String {
    let mut s = line.trim();
    loop {
        let trimmed = s.trim_start_matches('#');
        if trimmed.len() != s.len() && trimmed.starts_with(char::is_whitespace) {
            s = trimmed.trim_start();
            continue;
        }
        if let Some(rest) = s
            .strip_prefix("- ")
            .or_else(|| s.strip_prefix("* "))
            .or_else(|| s.strip_prefix("+ "))
            .or_else(|| s.strip_prefix("> "))
        {
            s = rest.trim_start();
            continue;
        }
        let digits = s.bytes().take_while(|b| b.is_ascii_digit()).count();
        if digits > 0 {
            let after = &s[digits..];
            if let Some(rest) = after
                .strip_prefix(". ")
                .or_else(|| after.strip_prefix(") "))
            {
                s = rest.trim_start();
                continue;
            }
        }
        break;
    }
    s.chars()
        .filter(|c| !matches!(c, '*' | '_' | '`' | '~'))
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn first_note_line(markdown: &str) -> (String, usize) {
    let non_empty: Vec<String> = markdown
        .lines()
        .map(strip_markdown_prefix)
        .filter(|l| !l.is_empty())
        .collect();
    let count = non_empty.len();
    let first = non_empty
        .into_iter()
        .next()
        .unwrap_or_else(|| "Note".to_string());
    (first, count)
}

fn extract_tag_text(html: &str, tag: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let start = lower.find(&open)?;
    let gt = lower[start..].find('>')? + start + 1;
    let end = lower[gt..].find(&close)? + gt;
    let text = strip_html_tags(&html[gt..end]);
    (!text.is_empty()).then_some(text)
}

fn strip_html_tags(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_tag = false;
    for ch in raw.chars() {
        match ch {
            '<' => {
                in_tag = true;
                out.push(' ');
            }
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn html_snippet(html: &str) -> String {
    extract_tag_text(html, "title")
        .or_else(|| extract_tag_text(html, "h1"))
        .or_else(|| extract_tag_text(html, "h2"))
        .or_else(|| {
            let text = strip_html_tags(html);
            (!text.is_empty()).then_some(text)
        })
        .unwrap_or_else(|| "HTML".to_string())
}

fn item_title(item: &Value, kind: &str) -> String {
    if let Some(t) = str_field(item, "title") {
        return truncate_chars(t, 40);
    }
    if let Some(l) = str_field(item, "label") {
        return truncate_chars(l, 40);
    }
    match kind {
        "note" => {
            let md = item.get("markdown").and_then(Value::as_str).unwrap_or("");
            truncate_chars(&first_note_line(md).0, 40)
        }
        "html" => {
            let html = item.get("html").and_then(Value::as_str).unwrap_or("");
            truncate_chars(&html_snippet(html), 40)
        }
        "compare" => {
            let before = str_field(item, "before").map(basename).unwrap_or("before");
            let after = str_field(item, "after").map(basename).unwrap_or("after");
            truncate_chars(&format!("{before} vs {after}"), 40)
        }
        _ => {
            if let Some(src) = str_field(item, "src") {
                truncate_chars(basename(src), 40)
            } else if let Some(md) = str_field(item, "markdown") {
                truncate_chars(&first_note_line(md).0, 40)
            } else {
                "-".to_string()
            }
        }
    }
}

fn append_optional_media_fields(item: &Value, parts: &mut Vec<String>) {
    if let Some(meta) = str_field(item, "meta") {
        parts.push(format!("meta:{}", truncate_chars(meta, 32)));
    }
    if let Some(clip) = str_field(item, "clip") {
        parts.push(format!("clip:{}", truncate_chars(clip, 24)));
    }
    if let Some(poster) = str_field(item, "poster") {
        parts.push(format!("poster:{}", basename(poster)));
    }
    if let Some(label) = str_field(item, "label") {
        parts.push(format!("label:\"{}\"", truncate_chars(label, 28)));
    }
    if let Some(caption) = str_field(item, "caption") {
        parts.push(format!("caption:\"{}\"", truncate_chars(caption, 32)));
    }
    if let Some(pick) = item.get("pick") {
        match pick {
            Value::Bool(true) => parts.push("pick:yes".to_string()),
            Value::String(s) if !s.trim().is_empty() => {
                parts.push(format!("pick:{}", truncate_chars(s.trim(), 20)));
            }
            _ => {}
        }
    }
}

fn item_summary(item: &Value, kind: &str, bounds: Rect) -> String {
    let mut parts = Vec::new();
    match kind {
        "note" => {
            let md = item.get("markdown").and_then(Value::as_str).unwrap_or("");
            let (first, lines) = first_note_line(md);
            let snippet = truncate_chars(&first, 80);
            if lines > 1 {
                parts.push(format!("\"{snippet}\" ({lines} lines)"));
            } else {
                parts.push(format!("\"{snippet}\""));
            }
        }
        "image" => {
            let src = str_field(item, "src").unwrap_or("-");
            parts.push(basename(src).to_string());
            parts.push(format!("{:.0}x{:.0}", bounds.w, bounds.h));
            if let Some(t) = str_field(item, "title") {
                parts.push(format!("alt:\"{}\"", truncate_chars(t, 32)));
            }
            if src != "-" {
                parts.push(format!("src:{}", truncate_chars(src, 48)));
            }
        }
        "html" => {
            let html = item.get("html").and_then(Value::as_str).unwrap_or("");
            parts.push(format!("\"{}\"", truncate_chars(&html_snippet(html), 80)));
            parts.push(format!("({} B)", html.len()));
        }
        "page" => {
            let src = str_field(item, "src").unwrap_or("-");
            parts.push(basename(src).to_string());
            if let Some(t) = str_field(item, "title") {
                parts.push(format!("title:\"{}\"", truncate_chars(t, 32)));
            }
            if src != "-" {
                parts.push(format!("src:{}", truncate_chars(src, 48)));
            }
        }
        "document" => {
            let src = str_field(item, "src").unwrap_or("-");
            parts.push(basename(src).to_string());
            if let Some(ext) = file_extension(src) {
                parts.push(format!("type:{ext}"));
            }
            if let Some(t) = str_field(item, "title") {
                parts.push(format!("title:\"{}\"", truncate_chars(t, 32)));
            }
            if src != "-" {
                parts.push(format!("src:{}", truncate_chars(src, 48)));
            }
        }
        "audio" | "video" | "model3d" => {
            let src = str_field(item, "src").unwrap_or("-");
            parts.push(basename(src).to_string());
            append_optional_media_fields(item, &mut parts);
        }
        "compare" => {
            let before = str_field(item, "before").map(basename).unwrap_or("-");
            let after = str_field(item, "after").map(basename).unwrap_or("-");
            parts.push(format!("{before} vs {after}"));
            append_optional_media_fields(item, &mut parts);
        }
        other => {
            parts.push(format!("kind:{other}"));
            if let Some(t) = str_field(item, "title")
                .or_else(|| str_field(item, "label"))
                .or_else(|| str_field(item, "src"))
                .or_else(|| str_field(item, "markdown"))
            {
                parts.push(truncate_chars(t, 60));
            }
        }
    }
    parts.join(" ")
}

pub fn normalize_board(envelope: &Value) -> Result<NormalizedBoard, CliError> {
    let board = envelope.get("board").unwrap_or(envelope);
    let Some(board_obj) = board.as_object() else {
        return Err(CliError::new(CANVAS_OLD_FORMAT_NOTICE));
    };
    if let Some(fmt) = board_obj.get("format").and_then(Value::as_str) {
        if !supported_v2_format(fmt) {
            return Err(CliError::new(CANVAS_OLD_FORMAT_NOTICE));
        }
    } else {
        return Err(CliError::new(CANVAS_OLD_FORMAT_NOTICE));
    }

    let board_id = str_field(envelope, "id")
        .or_else(|| str_field(board, "id"))
        .unwrap_or("board")
        .to_string();
    let title = str_field(board, "title")
        .unwrap_or("(untitled)")
        .to_string();
    let revision = envelope
        .get("revision")
        .and_then(Value::as_u64)
        .or_else(|| board.get("revision").and_then(Value::as_u64))
        .unwrap_or(0);
    let scope_json = envelope.get("scope").cloned().unwrap_or(Value::Null);
    let scope_label = format_scope(envelope.get("scope"));

    let mut regions = Vec::new();
    let mut region_map: HashMap<String, usize> = HashMap::new();
    if let Some(raw_regions) = board.get("regions").and_then(Value::as_array) {
        for r in raw_regions {
            let Some(id) = str_field(r, "id") else {
                continue;
            };
            let name = str_field(r, "name").unwrap_or(id).to_string();
            let owner_tab_id = str_field(r, "owner_tab_id").map(str::to_owned);
            let owner_label = str_field(r, "owner_label")
                .or(owner_tab_id.as_deref())
                .unwrap_or("Owner")
                .to_string();
            let x = r.get("x").and_then(Value::as_f64).unwrap_or(0.0);
            let y = r.get("y").and_then(Value::as_f64).unwrap_or(0.0);
            let w = r.get("w").and_then(Value::as_f64).unwrap_or(960.0).max(1.0);
            let h = r.get("h").and_then(Value::as_f64).unwrap_or(640.0).max(1.0);
            let color = str_field(r, "color").map(str::to_owned);
            region_map.insert(id.to_string(), regions.len());
            regions.push(NormalizedRegion {
                id: id.to_string(),
                name,
                owner_tab_id,
                owner_label,
                bounds: Rect::new(x, y, w, h),
                color,
                item_count: 0,
                layout: r.get("layout").filter(|v| !v.is_null()).cloned(),
            });
        }
    }

    let mut views = Vec::new();
    if let Some(raw_views) = board.get("views").and_then(Value::as_array) {
        for v in raw_views {
            let Some(name) = str_field(v, "name") else {
                continue;
            };
            let x = v.get("x").and_then(Value::as_f64).unwrap_or(0.0);
            let y = v.get("y").and_then(Value::as_f64).unwrap_or(0.0);
            let w = v.get("w").and_then(Value::as_f64).unwrap_or(800.0).max(1.0);
            let h = v.get("h").and_then(Value::as_f64).unwrap_or(600.0).max(1.0);
            views.push(NormalizedView {
                name: name.to_string(),
                bounds: Rect::new(x, y, w, h),
            });
        }
    }

    let raw_items = board
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    // First pass: resolve fixed vs unplaced items so flow-layout mirrors canvasBlockModel.ts.
    let mut fixed_rects = Vec::new();
    let mut raw_dims = Vec::with_capacity(raw_items.len());
    for raw in &raw_items {
        let kind = str_field(raw, "kind").unwrap_or("unknown");
        let (def_w, def_h) = default_item_size(kind);
        let raw_x = raw.get("x").and_then(Value::as_f64);
        let raw_y = raw.get("y").and_then(Value::as_f64);
        let raw_w = raw.get("w").and_then(Value::as_f64);
        let raw_h = raw.get("h").and_then(Value::as_f64);
        let w = raw_w.filter(|n| n.is_finite() && *n > 0.0).unwrap_or(def_w);
        let h = raw_h.filter(|n| n.is_finite() && *n > 0.0).unwrap_or(def_h);
        let invalid_geo = raw_x.is_some_and(|n| !n.is_finite() || n.abs() > POSITION_LIMIT)
            || raw_y.is_some_and(|n| !n.is_finite() || n.abs() > POSITION_LIMIT)
            || raw_w.is_some_and(|n| !n.is_finite() || n <= 0.0 || n > SIZE_LIMIT)
            || raw_h.is_some_and(|n| !n.is_finite() || n <= 0.0 || n > SIZE_LIMIT);
        let unplaced = raw_x.is_none() || raw_y.is_none();
        if let (Some(x), Some(y)) = (raw_x, raw_y) {
            if x.is_finite() && y.is_finite() {
                fixed_rects.push(Rect::new(x, y, w, h));
            }
        }
        raw_dims.push((raw_x, raw_y, w, h, unplaced, invalid_geo));
    }

    let fixed_bounds = if fixed_rects.is_empty() {
        None
    } else {
        Some(Rect::union_all(&fixed_rects))
    };
    let flow_left = fixed_bounds.map_or(0.0, |b| b.x);
    let mut flow_x = flow_left;
    let mut flow_y = fixed_bounds.map_or(0.0, |b| b.bottom() + FLOW_GAP);
    let mut row_h: f64 = 0.0;

    let mut items = Vec::with_capacity(raw_items.len());
    for (z, (raw, (raw_x, raw_y, w, h, unplaced, invalid_geometry))) in
        raw_items.iter().zip(raw_dims.into_iter()).enumerate()
    {
        let kind = str_field(raw, "kind").unwrap_or("unknown").to_string();
        let id = str_field(raw, "id")
            .map(str::to_owned)
            .unwrap_or_else(|| format!("item-{}", z + 1));
        let (x, y) = match (raw_x, raw_y) {
            (Some(x), Some(y)) if x.is_finite() && y.is_finite() => (x, y),
            _ => {
                if flow_x > flow_left && flow_x - flow_left + w > FLOW_ROW_WIDTH {
                    flow_x = flow_left;
                    flow_y += row_h + FLOW_GAP;
                    row_h = 0.0;
                }
                let placed = (flow_x, flow_y);
                flow_x += w + FLOW_GAP;
                row_h = row_h.max(h);
                placed
            }
        };
        let bounds = Rect::new(x, y, w, h);
        let region_id = str_field(raw, "region").map(str::to_owned);
        if let Some(rid) = region_id.as_deref() {
            if let Some(&r_idx) = region_map.get(rid) {
                regions[r_idx].item_count += 1;
            }
        }
        let author_tab_id = raw
            .get("author")
            .and_then(|a| str_field(a, "tab_id"))
            .map(str::to_owned);
        let author_label = raw
            .get("author")
            .and_then(|a| str_field(a, "label").or_else(|| str_field(a, "tab_id")))
            .unwrap_or("Owner")
            .to_string();
        let updated_by = raw
            .get("updated_by")
            .and_then(|u| {
                u.as_str()
                    .or_else(|| str_field(u, "label").or_else(|| str_field(u, "tab_id")))
            })
            .map(str::to_owned);
        let item_revision = raw
            .get("updated_revision")
            .or_else(|| raw.get("revision"))
            .and_then(Value::as_u64);

        let (owner_label, owner_tab_id) = region_id
            .as_deref()
            .and_then(|rid| region_map.get(rid))
            .map(|&idx| {
                (
                    regions[idx].owner_label.clone(),
                    regions[idx].owner_tab_id.clone(),
                )
            })
            .unwrap_or_else(|| (author_label.clone(), author_tab_id.clone()));

        items.push(NormalizedItem {
            id,
            kind_tag: kind_tag(&kind),
            title: item_title(raw, &kind),
            summary: item_summary(raw, &kind, bounds),
            kind,
            bounds,
            unplaced,
            invalid_geometry,
            z,
            region: region_id,
            author_label,
            author_tab_id,
            updated_by,
            item_revision,
            owner_label,
            owner_tab_id,
        });
    }

    let mut all_rects: Vec<Rect> = regions.iter().map(|r| r.bounds).collect();
    all_rects.extend(
        items
            .iter()
            .filter(|i| !i.invalid_geometry)
            .map(|i| i.bounds),
    );
    let all_bounds = Rect::union_all(&all_rects);
    let problems = detect_problems(&regions, &region_map, &items);

    Ok(NormalizedBoard {
        board_id,
        title,
        revision,
        scope_json,
        scope_label,
        regions,
        items,
        views,
        all_bounds,
        problems,
        layout: board.get("layout").filter(|v| !v.is_null()).cloned(),
    })
}

fn detect_problems(
    regions: &[NormalizedRegion],
    region_map: &HashMap<String, usize>,
    items: &[NormalizedItem],
) -> Vec<BoardProblem> {
    let mut problems = Vec::new();

    // 1. Item-item overlaps (higher z sits on top of lower z).
    for i in 0..items.len() {
        for j in (i + 1)..items.len() {
            let a = &items[i];
            let b = &items[j];
            if let Some(inter) = a.bounds.strictly_overlaps(b.bounds) {
                let (top, bottom) = if b.z >= a.z { (b, a) } else { (a, b) };
                problems.push(BoardProblem {
                    kind: ProblemKind::Overlap,
                    item_ids: vec![top.id.clone(), bottom.id.clone()],
                    region_ids: Vec::new(),
                    message: format!(
                        "overlap: {} (z={}) over {} (z={}) by {:.0}x{:.0} at {:.0},{:.0}",
                        top.id, top.z, bottom.id, bottom.z, inter.w, inter.h, inter.x, inter.y
                    ),
                    detail: json!({
                        "top_id": top.id,
                        "top_z": top.z,
                        "bottom_id": bottom.id,
                        "bottom_z": bottom.z,
                        "intersection": inter.to_json(),
                    }),
                });
            }
        }
    }

    // 2. Region-region overlaps.
    for i in 0..regions.len() {
        for j in (i + 1)..regions.len() {
            let a = &regions[i];
            let b = &regions[j];
            if let Some(inter) = a.bounds.strictly_overlaps(b.bounds) {
                problems.push(BoardProblem {
                    kind: ProblemKind::RegionOverlap,
                    item_ids: Vec::new(),
                    region_ids: vec![a.id.clone(), b.id.clone()],
                    message: format!(
                        "region_overlap: '{}' and '{}' overlap by {:.0}x{:.0} at {:.0},{:.0}",
                        a.id, b.id, inter.w, inter.h, inter.x, inter.y
                    ),
                    detail: json!({
                        "region_a": a.id,
                        "region_b": b.id,
                        "intersection": inter.to_json(),
                    }),
                });
            }
        }
    }

    let region_envelope = if regions.is_empty() {
        None
    } else {
        let rects: Vec<Rect> = regions.iter().map(|r| r.bounds).collect();
        Some(Rect::union_all(&rects))
    };

    // 3. Per-item region ownership, containment, and off-board checks.
    for item in items {
        if let Some(rid) = item.region.as_deref() {
            if let Some(&idx) = region_map.get(rid) {
                let reg = &regions[idx];
                if reg.owner_tab_id.is_some()
                    && item.author_tab_id.is_some()
                    && reg.owner_tab_id != item.author_tab_id
                {
                    problems.push(BoardProblem {
                        kind: ProblemKind::ForeignRegion,
                        item_ids: vec![item.id.clone()],
                        region_ids: vec![reg.id.clone()],
                        message: format!(
                            "foreign_region: {} (by {}) assigned to region '{}' (owned by {})",
                            item.id, item.author_label, reg.id, reg.owner_label
                        ),
                        detail: json!({
                            "item_id": item.id,
                            "author": item.author_label,
                            "region_id": reg.id,
                            "region_owner": reg.owner_label,
                        }),
                    });
                }
                if !reg.bounds.contains_rect(item.bounds) {
                    problems.push(BoardProblem {
                        kind: ProblemKind::OutsideRegion,
                        item_ids: vec![item.id.clone()],
                        region_ids: vec![reg.id.clone()],
                        message: format!(
                            "outside_region: {} extends outside its region '{}' ({})",
                            item.id,
                            reg.id,
                            reg.bounds.fmt_compact()
                        ),
                        detail: json!({
                            "item_id": item.id,
                            "region_id": reg.id,
                            "item_bounds": item.bounds.to_json(),
                            "region_bounds": reg.bounds.to_json(),
                        }),
                    });
                }
            } else {
                problems.push(BoardProblem {
                    kind: ProblemKind::OutsideRegion,
                    item_ids: vec![item.id.clone()],
                    region_ids: vec![rid.to_string()],
                    message: format!(
                        "outside_region: {} references missing region '{}'",
                        item.id, rid
                    ),
                    detail: json!({ "item_id": item.id, "missing_region": rid }),
                });
            }
        } else if !regions.is_empty()
            && !regions.iter().any(|r| r.bounds.contains_rect(item.bounds))
        {
            problems.push(BoardProblem {
                kind: ProblemKind::OutsideRegion,
                item_ids: vec![item.id.clone()],
                region_ids: Vec::new(),
                message: format!(
                    "outside_region: {} at {:.0},{:.0} is outside every region",
                    item.id, item.bounds.x, item.bounds.y
                ),
                detail: json!({
                    "item_id": item.id,
                    "bounds": item.bounds.to_json(),
                }),
            });
        }

        // Spatial intrusion into another tab's region.
        for reg in regions {
            if item.region.as_deref() == Some(reg.id.as_str()) {
                continue;
            }
            if item.bounds.strictly_overlaps(reg.bounds).is_some()
                && reg.owner_tab_id.is_some()
                && reg.owner_tab_id != item.author_tab_id
            {
                problems.push(BoardProblem {
                    kind: ProblemKind::ForeignRegion,
                    item_ids: vec![item.id.clone()],
                    region_ids: vec![reg.id.clone()],
                    message: format!(
                        "foreign_region: {} (by {}) intrudes into region '{}' (owned by {})",
                        item.id, item.author_label, reg.id, reg.owner_label
                    ),
                    detail: json!({
                        "item_id": item.id,
                        "author": item.author_label,
                        "region_id": reg.id,
                        "region_owner": reg.owner_label,
                    }),
                });
            }
        }

        // Off-board checks.
        if item.invalid_geometry {
            problems.push(BoardProblem {
                kind: ProblemKind::OffBoard,
                item_ids: vec![item.id.clone()],
                region_ids: Vec::new(),
                message: format!(
                    "off_board: {} has out-of-range or invalid coordinates",
                    item.id
                ),
                detail: json!({ "item_id": item.id, "reason": "invalid_geometry" }),
            });
        } else if item.unplaced {
            problems.push(BoardProblem {
                kind: ProblemKind::OffBoard,
                item_ids: vec![item.id.clone()],
                region_ids: Vec::new(),
                message: format!(
                    "off_board: {} has no explicit x/y coordinates (flow fallback {})",
                    item.id,
                    item.bounds.fmt_compact()
                ),
                detail: json!({ "item_id": item.id, "reason": "unplaced" }),
            });
        } else if let Some(env) = region_envelope {
            if item.bounds.x < env.x - OFF_BOARD_MARGIN
                || item.bounds.y < env.y - OFF_BOARD_MARGIN
                || item.bounds.right() > env.right() + OFF_BOARD_MARGIN
                || item.bounds.bottom() > env.bottom() + OFF_BOARD_MARGIN
            {
                problems.push(BoardProblem {
                    kind: ProblemKind::OffBoard,
                    item_ids: vec![item.id.clone()],
                    region_ids: Vec::new(),
                    message: format!(
                        "off_board: {} at {:.0},{:.0} is >{:.0}px outside board regions",
                        item.id, item.bounds.x, item.bounds.y, OFF_BOARD_MARGIN
                    ),
                    detail: json!({
                        "item_id": item.id,
                        "reason": "far_outlier",
                        "bounds": item.bounds.to_json(),
                    }),
                });
            }
        } else if item.bounds.x < 0.0
            || item.bounds.y < 0.0
            || item.bounds.right() > UNREGIONED_BOARD_LIMIT
            || item.bounds.bottom() > UNREGIONED_BOARD_LIMIT
        {
            problems.push(BoardProblem {
                kind: ProblemKind::OffBoard,
                item_ids: vec![item.id.clone()],
                region_ids: Vec::new(),
                message: format!(
                    "off_board: {} at {:.0},{:.0} is outside board origin bounds",
                    item.id, item.bounds.x, item.bounds.y
                ),
                detail: json!({
                    "item_id": item.id,
                    "reason": "outside_origin",
                    "bounds": item.bounds.to_json(),
                }),
            });
        }
    }

    problems.sort_by(|a, b| {
        a.kind
            .cmp(&b.kind)
            .then_with(|| a.item_ids.cmp(&b.item_ids))
            .then_with(|| a.region_ids.cmp(&b.region_ids))
            .then_with(|| a.message.cmp(&b.message))
    });
    problems
}

pub fn cmp_f64(a: f64, b: f64) -> Ordering {
    a.total_cmp(&b)
}

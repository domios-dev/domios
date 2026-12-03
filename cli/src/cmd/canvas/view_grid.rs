use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::{json, Value};

use super::view_model::{cmp_f64, NormalizedItem, NormalizedRegion, Rect};

pub const GRID_COLS: usize = 64;

#[derive(Clone, Debug)]
pub struct ItemCluster {
    pub id: String,
    pub bounds: Rect,
    pub item_ids: Vec<String>,
    pub kind_counts: BTreeMap<String, usize>,
}

impl ItemCluster {
    pub fn count(&self) -> usize {
        self.item_ids.len()
    }

    pub fn kinds_summary(&self) -> String {
        self.kind_counts
            .iter()
            .map(|(k, n)| format!("{n} {k}"))
            .collect::<Vec<_>>()
            .join(", ")
    }

    pub fn to_json(&self, board_id: &str) -> Value {
        json!({
            "cluster_id": self.id,
            "count": self.count(),
            "kinds": self.kind_counts,
            "bounds": self.bounds.to_json(),
            "item_ids": self.item_ids,
            "expand_cmd": format!("domios canvas view {board_id} --expand {}", self.id),
            "rect_cmd": format!("domios canvas view {board_id} --rect {}", self.bounds.fmt_rect_arg()),
        })
    }
}

pub struct ClusterPartition<'a> {
    pub singletons: Vec<&'a NormalizedItem>,
    pub clusters: Vec<ItemCluster>,
}

/// Deterministically groups spatially close items into clusters so `singletons + clusters <= max_entries`.
pub fn build_clusters<'a>(
    items: &[&'a NormalizedItem],
    window: Rect,
    max_entries: usize,
) -> ClusterPartition<'a> {
    let budget = max_entries.max(1);
    if items.len() <= budget {
        return ClusterPartition {
            singletons: items.to_vec(),
            clusters: Vec::new(),
        };
    }

    const CANDIDATE_GRIDS: &[(usize, usize)] = &[
        (8, 5),
        (6, 4),
        (5, 3),
        (4, 3),
        (3, 2),
        (2, 2),
        (2, 1),
        (1, 1),
    ];

    let mut chosen_buckets: BTreeMap<(usize, usize), Vec<&'a NormalizedItem>> = BTreeMap::new();
    for &(nx, ny) in CANDIDATE_GRIDS {
        let mut buckets: BTreeMap<(usize, usize), Vec<&'a NormalizedItem>> = BTreeMap::new();
        for &item in items {
            let fx = ((item.bounds.cx() - window.x) / window.w.max(1.0)).clamp(0.0, 0.999_999);
            let fy = ((item.bounds.cy() - window.y) / window.h.max(1.0)).clamp(0.0, 0.999_999);
            let bx = ((fx * nx as f64).floor() as usize).min(nx - 1);
            let by = ((fy * ny as f64).floor() as usize).min(ny - 1);
            buckets.entry((by, bx)).or_default().push(item);
        }
        if buckets.len() <= budget || (nx == 1 && ny == 1) {
            chosen_buckets = buckets;
            break;
        }
    }

    let mut singletons = Vec::new();
    let mut raw_clusters = Vec::new();
    for (_, mut group) in chosen_buckets {
        if group.len() == 1 {
            singletons.push(group[0]);
        } else {
            group.sort_by(|a, b| a.id.cmp(&b.id));
            let rects: Vec<Rect> = group.iter().map(|i| i.bounds).collect();
            let bounds = Rect::union_all(&rects);
            let item_ids: Vec<String> = group.iter().map(|i| i.id.clone()).collect();
            let mut kind_counts: BTreeMap<String, usize> = BTreeMap::new();
            for item in &group {
                *kind_counts.entry(item.kind_tag.clone()).or_insert(0) += 1;
            }
            raw_clusters.push((bounds, item_ids, kind_counts));
        }
    }

    raw_clusters.sort_by(|a, b| {
        cmp_f64(a.0.y, b.0.y)
            .then_with(|| cmp_f64(a.0.x, b.0.x))
            .then_with(|| a.1.first().cmp(&b.1.first()))
    });

    let clusters = raw_clusters
        .into_iter()
        .enumerate()
        .map(|(idx, (bounds, item_ids, kind_counts))| ItemCluster {
            id: format!("c{}", idx + 1),
            bounds,
            item_ids,
            kind_counts,
        })
        .collect();

    singletons.sort_by(|a, b| {
        cmp_f64(a.bounds.y, b.bounds.y)
            .then_with(|| cmp_f64(a.bounds.x, b.bounds.x))
            .then_with(|| a.id.cmp(&b.id))
    });

    ClusterPartition {
        singletons,
        clusters,
    }
}

pub fn recommended_grid_rows(window: Rect, max_rows: usize) -> usize {
    if max_rows == 0 {
        return 0;
    }
    let aspect = (window.h.max(1.0) / window.w.max(1.0)) * (GRID_COLS as f64) * 0.45;
    let natural = aspect.round() as usize;
    let floor = max_rows.min(6);
    natural.clamp(floor, max_rows)
}

struct CharCanvas {
    cols: usize,
    rows: usize,
    cells: Vec<Vec<char>>,
}

impl CharCanvas {
    fn new(cols: usize, rows: usize) -> Self {
        Self {
            cols,
            rows,
            cells: vec![vec![' '; cols]; rows],
        }
    }

    fn set(&mut self, r: usize, c: usize, ch: char) {
        if r < self.rows && c < self.cols {
            self.cells[r][c] = ch;
        }
    }

    fn write_str(&mut self, r: usize, start_c: usize, max_c: usize, text: &str) {
        if r >= self.rows || start_c >= self.cols {
            return;
        }
        let limit = max_c.min(self.cols - 1);
        for (i, ch) in text.chars().enumerate() {
            let c = start_c + i;
            if c > limit {
                break;
            }
            self.cells[r][c] = ch;
        }
    }

    fn draw_box(&mut self, c0: usize, r0: usize, c1: usize, r1: usize, h: char, v: char) {
        let c0 = c0.min(self.cols - 1);
        let c1 = c1.min(self.cols - 1).max(c0);
        let r0 = r0.min(self.rows - 1);
        let r1 = r1.min(self.rows - 1).max(r0);

        for c in c0..=c1 {
            self.set(r0, c, h);
            self.set(r1, c, h);
        }
        for r in r0..=r1 {
            self.set(r, c0, v);
            self.set(r, c1, v);
        }
        self.set(r0, c0, '+');
        self.set(r0, c1, '+');
        self.set(r1, c0, '+');
        self.set(r1, c1, '+');
    }

    fn clear_interior(&mut self, c0: usize, r0: usize, c1: usize, r1: usize) {
        if c1 > c0 + 1 && r1 > r0 + 1 {
            for r in (r0 + 1)..r1 {
                for c in (c0 + 1)..c1 {
                    self.set(r, c, ' ');
                }
            }
        }
    }

    fn into_lines(self) -> Vec<String> {
        self.cells
            .into_iter()
            .map(|row| row.into_iter().collect::<String>().trim_end().to_string())
            .collect()
    }
}

fn project_rect(
    rect: Rect,
    window: Rect,
    cols: usize,
    rows: usize,
) -> Option<(usize, usize, usize, usize)> {
    if rect.right() <= window.x
        || rect.x >= window.right()
        || rect.bottom() <= window.y
        || rect.y >= window.bottom()
    {
        return None;
    }
    let w = window.w.max(1.0);
    let h = window.h.max(1.0);
    let x0 = ((rect.x.max(window.x) - window.x) / w * (cols - 1) as f64)
        .floor()
        .clamp(0.0, (cols - 1) as f64) as usize;
    let x1 = ((rect.right().min(window.right()) - window.x) / w * (cols - 1) as f64)
        .ceil()
        .clamp(0.0, (cols - 1) as f64) as usize;
    let y0 = ((rect.y.max(window.y) - window.y) / h * (rows - 1) as f64)
        .floor()
        .clamp(0.0, (rows - 1) as f64) as usize;
    let y1 = ((rect.bottom().min(window.bottom()) - window.y) / h * (rows - 1) as f64)
        .ceil()
        .clamp(0.0, (rows - 1) as f64) as usize;
    Some((x0, y0, x1.max(x0), y1.max(y0)))
}

/// Renders the coarse `overview` character grid with region boxes and unregioned cluster markers.
pub fn render_overview_grid(
    window: Rect,
    regions: &[NormalizedRegion],
    unregioned_clusters: &[ItemCluster],
    unregioned_singletons: &[&NormalizedItem],
    rows: usize,
) -> Vec<String> {
    let rows = rows.max(3);
    let mut canvas = CharCanvas::new(GRID_COLS, rows);
    if regions.is_empty() && unregioned_clusters.is_empty() && unregioned_singletons.is_empty() {
        canvas.draw_box(0, 0, GRID_COLS - 1, rows - 1, '-', '|');
        let msg = "(empty board)";
        let start = (GRID_COLS.saturating_sub(msg.len())) / 2;
        canvas.write_str(rows / 2, start, GRID_COLS - 2, msg);
        return canvas.into_lines();
    }

    for region in regions {
        let Some((c0, r0, c1, r1)) = project_rect(region.bounds, window, GRID_COLS, rows) else {
            continue;
        };
        let box_c1 = (c0 + 2).max(c1).min(GRID_COLS - 1);
        let box_r1 = (r0 + 2).max(r1).min(rows - 1);
        canvas.draw_box(c0, r0, box_c1, box_r1, '-', '|');
        canvas.clear_interior(c0, r0, box_c1, box_r1);
        let label = format!("{} ({})", region.id, region.item_count);
        let text_row = if box_r1 > r0 + 1 { r0 + 1 } else { r0 };
        let start_c = if box_c1 > c0 + 1 { c0 + 1 } else { c0 };
        let max_c = if box_c1 > c0 + 1 { box_c1 - 1 } else { box_c1 };
        canvas.write_str(text_row, start_c, max_c, &label);
    }

    for cluster in unregioned_clusters {
        let Some((c0, r0, _c1, r1)) = project_rect(cluster.bounds, window, GRID_COLS, rows) else {
            continue;
        };
        let label = format!("[{}:{}]", cluster.id, cluster.count());
        let row = (r0 + r1) / 2;
        let col = c0.min(GRID_COLS.saturating_sub(label.len()));
        canvas.write_str(row, col, GRID_COLS - 1, &label);
    }

    for item in unregioned_singletons {
        let Some((c0, r0, _, _)) = project_rect(item.bounds, window, GRID_COLS, rows) else {
            continue;
        };
        let label = format!("[{}]", short_marker(&item.id, 8));
        let col = c0.min(GRID_COLS.saturating_sub(label.len()));
        canvas.write_str(r0, col, GRID_COLS - 1, &label);
    }

    canvas.into_lines()
}

fn short_marker(id: &str, max_len: usize) -> String {
    if id.chars().count() <= max_len {
        return id.to_string();
    }
    let keep = max_len.saturating_sub(1).max(1);
    let prefix: String = id.chars().take(keep).collect();
    format!("{prefix}~")
}

fn assign_grid_tags(
    items: &[&NormalizedItem],
    box_widths: &HashMap<String, usize>,
) -> HashMap<String, String> {
    let mut used: HashSet<String> = HashSet::new();
    let mut tags: HashMap<String, String> = HashMap::new();
    let mut sorted: Vec<&NormalizedItem> = items.to_vec();
    sorted.sort_by(|a, b| a.id.cmp(&b.id));

    for item in sorted {
        let max_w = box_widths.get(&item.id).copied().unwrap_or(10).clamp(4, 14);
        if item.id.chars().count() <= max_w && used.insert(item.id.clone()) {
            continue;
        }
        let base_keep = max_w.saturating_sub(1).clamp(2, 10);
        let prefix: String = item.id.chars().take(base_keep).collect();
        let mut candidate = format!("{prefix}~");
        if !used.insert(candidate.clone()) {
            let mut n = 1usize;
            loop {
                let suffix = format!("~{n}");
                let keep = max_w.saturating_sub(suffix.len()).max(1);
                let p: String = item.id.chars().take(keep).collect();
                let alt = format!("{p}{suffix}");
                if used.insert(alt.clone()) {
                    candidate = alt;
                    break;
                }
                n += 1;
            }
        }
        tags.insert(item.id.clone(), candidate);
    }
    tags
}

pub struct LayoutGridRender {
    pub lines: Vec<String>,
    /// Maps `item_id -> abbreviated_grid_tag` only for items whose id had to be shortened on the grid.
    pub abbreviated_tags: HashMap<String, String>,
}

/// Renders the `layout` / `full` grid with light region frames, z-ordered items, overlap `*`, and clusters.
pub fn render_layout_grid(
    window: Rect,
    regions: &[NormalizedRegion],
    items: &[&NormalizedItem],
    clusters: &[ItemCluster],
    rows: usize,
) -> LayoutGridRender {
    let rows = rows.max(4);
    let mut canvas = CharCanvas::new(GRID_COLS, rows);

    // 1. Light region outlines.
    for region in regions {
        let Some((c0, r0, c1, r1)) = project_rect(region.bounds, window, GRID_COLS, rows) else {
            continue;
        };
        let box_c1 = (c0 + 2).max(c1).min(GRID_COLS - 1);
        let box_r1 = (r0 + 2).max(r1).min(rows - 1);
        canvas.draw_box(c0, r0, box_c1, box_r1, '.', ':');
        let tag = format!("[{}]", region.id);
        if box_c1 > c0 + 1 {
            canvas.write_str(r0, c0 + 1, box_c1 - 1, &tag);
        }
    }

    // 2. Compute projected boxes & cell occupancy for z-ordered items.
    let mut z_sorted: Vec<&NormalizedItem> = items.to_vec();
    z_sorted.sort_by_key(|i| i.z);

    let mut projected: Vec<(&NormalizedItem, usize, usize, usize, usize)> = Vec::new();
    let mut box_widths: HashMap<String, usize> = HashMap::new();
    let mut occ = vec![vec![0u16; GRID_COLS]; rows];

    for item in z_sorted {
        let Some((c0, r0, c1, r1)) = project_rect(item.bounds, window, GRID_COLS, rows) else {
            continue;
        };
        let inner_w = if c1 >= c0 + 2 && r1 >= r0 + 2 {
            (c1 - c0 - 1).saturating_sub(1).max(4)
        } else {
            10
        };
        box_widths.insert(item.id.clone(), inner_w);
        for row in occ.iter_mut().take(r1 + 1).skip(r0) {
            for cell in row.iter_mut().take(c1 + 1).skip(c0) {
                *cell = cell.saturating_add(1);
            }
        }
        projected.push((item, c0, r0, c1, r1));
    }

    let abbreviated_tags = assign_grid_tags(items, &box_widths);

    // 3. Paint items back-to-front so higher z sits on top; mark colliding items with `*`.
    for (item, c0, r0, c1, r1) in projected {
        let mut has_collision = false;
        'outer: for row in occ.iter().take(r1 + 1).skip(r0) {
            for &count in row.iter().take(c1 + 1).skip(c0) {
                if count > 1 {
                    has_collision = true;
                    break 'outer;
                }
            }
        }
        let base = abbreviated_tags
            .get(&item.id)
            .map(String::as_str)
            .unwrap_or(&item.id);
        let label = if has_collision {
            format!("{base}*")
        } else {
            base.to_string()
        };

        if c1 >= c0 + 3 && r1 >= r0 + 2 {
            canvas.draw_box(c0, r0, c1, r1, '-', '|');
            canvas.clear_interior(c0, r0, c1, r1);
            let label_row = r0 + 1;
            canvas.write_str(label_row, c0 + 1, c1 - 1, &label);
        } else {
            let stamp = format!("[{label}]");
            let start_c = c0.min(GRID_COLS.saturating_sub(stamp.len()));
            canvas.write_str(r0, start_c, GRID_COLS - 1, &stamp);
        }
    }

    // 4. Paint clusters as `[c1:N]` markers.
    for cluster in clusters {
        let Some((c0, r0, _c1, r1)) = project_rect(cluster.bounds, window, GRID_COLS, rows) else {
            continue;
        };
        let label = format!("[{}:{}]", cluster.id, cluster.count());
        let row = (r0 + r1) / 2;
        let col = c0.min(GRID_COLS.saturating_sub(label.len()));
        canvas.write_str(row, col, GRID_COLS - 1, &label);
    }

    LayoutGridRender {
        lines: canvas.into_lines(),
        abbreviated_tags,
    }
}

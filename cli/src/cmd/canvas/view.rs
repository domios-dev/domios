use std::collections::HashSet;

use serde_json::Value;

use crate::args::canvas::{CanvasAction, CanvasViewDetailArg};
use crate::cmd::error_contract::ErrorCode;
use crate::cmd::print::CliError;

use super::view_grid::{build_clusters, recommended_grid_rows};
use super::view_model::{
    cmp_f64, normalize_board, NormalizedBoard, NormalizedItem, NormalizedRegion, Rect,
};
use super::view_render::{filter_problems, render_items_view, render_overview};

pub const DEFAULT_MAX_LINES: usize = 60;
pub const MIN_MAX_LINES: usize = 12;
pub const DEFAULT_AROUND_RADIUS: f64 = 800.0;

#[derive(Clone, Debug)]
pub struct ViewOptions {
    pub detail: CanvasViewDetailArg,
    pub region: Option<String>,
    pub around: Option<String>,
    pub radius: Option<f64>,
    pub rect: Option<String>,
    pub expand: Option<String>,
    pub page: Option<usize>,
    pub max_lines: usize,
    pub viewer_tab_id: Option<String>,
}

impl Default for ViewOptions {
    fn default() -> Self {
        Self {
            detail: CanvasViewDetailArg::Layout,
            region: None,
            around: None,
            radius: None,
            rect: None,
            expand: None,
            page: None,
            max_lines: DEFAULT_MAX_LINES,
            viewer_tab_id: None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct ViewRendered {
    pub lines: Vec<String>,
    pub json: Value,
}

pub(super) struct ActiveWindow<'a> {
    pub mode_label: String,
    pub window_flags: String,
    pub bounds: Rect,
    pub items: Vec<&'a NormalizedItem>,
    pub regions: Vec<NormalizedRegion>,
    pub allow_clustering: bool,
}

pub(super) fn invalid_arg(message: impl Into<String>) -> CliError {
    let raw = message.into();
    let trimmed = raw.trim();
    let msg = if trimmed.ends_with(['.', '!', '?']) {
        trimmed.to_string()
    } else {
        format!("{trimmed}.")
    };
    CliError::typed(ErrorCode::InvalidArgument, msg)
}

pub fn parse_rect(raw: &str) -> Result<Rect, CliError> {
    let parts: Vec<&str> = raw.split(',').map(str::trim).collect();
    if parts.len() != 4 {
        return Err(invalid_arg(
            "--rect must be four comma-separated numbers: X,Y,W,H.",
        ));
    }
    let nums: Result<Vec<f64>, _> = parts.iter().map(|s| s.parse::<f64>()).collect();
    let Ok(nums) = nums else {
        return Err(invalid_arg(
            "--rect coordinates must be valid numbers: X,Y,W,H.",
        ));
    };
    let (x, y, w, h) = (nums[0], nums[1], nums[2], nums[3]);
    if !x.is_finite() || !y.is_finite() || !w.is_finite() || !h.is_finite() {
        return Err(invalid_arg("--rect values must be finite numbers."));
    }
    if w <= 0.0 || h <= 0.0 {
        return Err(invalid_arg("--rect width and height must be positive."));
    }
    Ok(Rect::new(x, y, w, h))
}

pub fn validate_view_options(opts: &ViewOptions) -> Result<(), CliError> {
    if opts.max_lines < MIN_MAX_LINES {
        return Err(invalid_arg(format!(
            "--max-lines must be at least {MIN_MAX_LINES}."
        )));
    }
    if opts.page == Some(0) {
        return Err(invalid_arg("--page must be 1 or greater."));
    }
    if let Some(radius) = opts.radius {
        if opts.around.is_none() {
            return Err(invalid_arg("--radius requires --around <ITEM_ID>."));
        }
        if !radius.is_finite() || radius <= 0.0 {
            return Err(invalid_arg("--radius must be a positive number."));
        }
    }
    if let Some(raw_rect) = opts.rect.as_deref() {
        parse_rect(raw_rect)?;
    }
    Ok(())
}

pub fn options_from_action(
    action: &CanvasAction,
    viewer_tab_id: Option<String>,
) -> Result<ViewOptions, CliError> {
    let CanvasAction::View {
        detail,
        region,
        around,
        radius,
        rect,
        expand,
        page,
        max_lines,
        ..
    } = action
    else {
        return Err(invalid_arg("Expected canvas view action."));
    };
    let opts = ViewOptions {
        detail: *detail,
        region: region.clone(),
        around: around.clone(),
        radius: *radius,
        rect: rect.clone(),
        expand: expand.clone(),
        page: *page,
        max_lines: *max_lines,
        viewer_tab_id,
    };
    validate_view_options(&opts)?;
    Ok(opts)
}

fn select_base_window<'a>(
    board: &'a NormalizedBoard,
    opts: &ViewOptions,
) -> Result<ActiveWindow<'a>, CliError> {
    if let Some(reg_query) = opts
        .region
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let found = board
            .regions
            .iter()
            .find(|r| r.id == reg_query)
            .or_else(|| {
                board
                    .regions
                    .iter()
                    .find(|r| r.name.eq_ignore_ascii_case(reg_query))
            })
            .ok_or_else(|| {
                let avail: Vec<&str> = board.regions.iter().map(|r| r.id.as_str()).collect();
                if avail.is_empty() {
                    invalid_arg(format!(
                        "Region '{reg_query}' not found (this board has no regions)."
                    ))
                } else {
                    invalid_arg(format!(
                        "Region '{reg_query}' not found (available: {}).",
                        avail.join(", ")
                    ))
                }
            })?;
        let items: Vec<&NormalizedItem> = board
            .items
            .iter()
            .filter(|i| {
                i.region.as_deref() == Some(found.id.as_str())
                    || i.bounds.strictly_overlaps(found.bounds).is_some()
            })
            .collect();
        return Ok(ActiveWindow {
            mode_label: format!("region:{}", found.id),
            window_flags: format!("--region {}", found.id),
            bounds: found.bounds,
            items,
            regions: vec![found.clone()],
            allow_clustering: true,
        });
    }

    if let Some(around_id) = opts
        .around
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let target = board
            .items
            .iter()
            .find(|i| i.id == around_id)
            .ok_or_else(|| {
                invalid_arg(format!(
                    "Item '{around_id}' not found on board '{}'.",
                    board.board_id
                ))
            })?;
        let radius = opts.radius.unwrap_or(DEFAULT_AROUND_RADIUS);
        let bounds = Rect::new(
            target.bounds.cx() - radius,
            target.bounds.cy() - radius,
            radius * 2.0,
            radius * 2.0,
        );
        let items: Vec<&NormalizedItem> = board
            .items
            .iter()
            .filter(|i| i.bounds.strictly_overlaps(bounds).is_some() || i.id == target.id)
            .collect();
        let regions: Vec<NormalizedRegion> = board
            .regions
            .iter()
            .filter(|r| r.bounds.strictly_overlaps(bounds).is_some())
            .cloned()
            .collect();
        return Ok(ActiveWindow {
            mode_label: format!("around:{} r={:.0}", target.id, radius),
            window_flags: format!("--around {} --radius {:.0}", target.id, radius),
            bounds,
            items,
            regions,
            allow_clustering: true,
        });
    }

    if let Some(raw_rect) = opts.rect.as_deref() {
        let bounds = parse_rect(raw_rect)?;
        let items: Vec<&NormalizedItem> = board
            .items
            .iter()
            .filter(|i| i.bounds.strictly_overlaps(bounds).is_some())
            .collect();
        let regions: Vec<NormalizedRegion> = board
            .regions
            .iter()
            .filter(|r| r.bounds.strictly_overlaps(bounds).is_some())
            .cloned()
            .collect();
        return Ok(ActiveWindow {
            mode_label: "rect".to_string(),
            window_flags: format!("--rect {}", bounds.fmt_rect_arg()),
            bounds,
            items,
            regions,
            allow_clustering: true,
        });
    }

    Ok(ActiveWindow {
        mode_label: "all".to_string(),
        window_flags: String::new(),
        bounds: board.all_bounds,
        items: board.items.iter().collect(),
        regions: board.regions.clone(),
        allow_clustering: true,
    })
}

fn layout_cluster_budget(max_lines: usize, has_views: bool, has_regions: bool) -> usize {
    let overhead = 3 + usize::from(has_views) + usize::from(has_regions) + 1 + 2;
    let min_grid = if max_lines <= 14 { 0 } else { 6 };
    max_lines.saturating_sub(overhead + min_grid).max(2)
}

fn apply_expand<'a>(
    board: &'a NormalizedBoard,
    base: ActiveWindow<'a>,
    opts: &ViewOptions,
) -> Result<ActiveWindow<'a>, CliError> {
    let Some(cluster_query) = opts
        .expand
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(base);
    };
    let cluster_budget = layout_cluster_budget(
        opts.max_lines,
        !board.views.is_empty(),
        !base.regions.is_empty(),
    );
    let partition = build_clusters(&base.items, base.bounds, cluster_budget);
    let target = partition
        .clusters
        .iter()
        .find(|c| c.id.eq_ignore_ascii_case(cluster_query))
        .ok_or_else(|| {
            let avail: Vec<&str> = partition.clusters.iter().map(|c| c.id.as_str()).collect();
            if avail.is_empty() {
                invalid_arg(format!(
                    "Cluster '{cluster_query}' not found (no merged clusters in this window)."
                ))
            } else {
                invalid_arg(format!(
                    "Cluster '{cluster_query}' not found (available: {}).",
                    avail.join(", ")
                ))
            }
        })?;
    let member_set: HashSet<&str> = target.item_ids.iter().map(String::as_str).collect();
    let items: Vec<&NormalizedItem> = base
        .items
        .into_iter()
        .filter(|i| member_set.contains(i.id.as_str()))
        .collect();
    let bounds = target.bounds.padded(24.0);
    let regions: Vec<NormalizedRegion> = board
        .regions
        .iter()
        .filter(|r| r.bounds.strictly_overlaps(bounds).is_some())
        .cloned()
        .collect();
    let window_flags = if base.window_flags.is_empty() {
        format!("--expand {}", target.id)
    } else {
        format!("{} --expand {}", base.window_flags, target.id)
    };
    Ok(ActiveWindow {
        mode_label: format!("cluster:{}", target.id),
        window_flags,
        bounds,
        items,
        regions,
        allow_clustering: false,
    })
}

/// Exact disjoint spatial BSP partition: every item appears in exactly one page, each `<= cap`.
pub fn partition_bsp<'a>(items: &[&'a NormalizedItem], cap: usize) -> Vec<Vec<&'a NormalizedItem>> {
    let cap = cap.max(1);
    if items.is_empty() {
        return vec![Vec::new()];
    }
    let mut leaves = Vec::new();
    bsp_split(items.to_vec(), cap, &mut leaves);

    leaves.sort_by(|a, b| {
        let ra = page_items_bounds(a);
        let rb = page_items_bounds(b);
        cmp_f64(ra.y, rb.y)
            .then_with(|| cmp_f64(ra.x, rb.x))
            .then_with(|| {
                a.first()
                    .map(|i| i.id.as_str())
                    .cmp(&b.first().map(|i| i.id.as_str()))
            })
    });
    leaves
}

fn page_items_bounds(items: &[&NormalizedItem]) -> Rect {
    let rects: Vec<Rect> = items.iter().map(|i| i.bounds).collect();
    Rect::union_all(&rects)
}

fn bsp_split<'a>(
    mut slice: Vec<&'a NormalizedItem>,
    cap: usize,
    out: &mut Vec<Vec<&'a NormalizedItem>>,
) {
    if slice.len() <= cap {
        slice.sort_by(|a, b| {
            cmp_f64(a.bounds.y, b.bounds.y)
                .then_with(|| cmp_f64(a.bounds.x, b.bounds.x))
                .then_with(|| a.id.cmp(&b.id))
        });
        out.push(slice);
        return;
    }

    let mut min_x = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for item in &slice {
        let cx = item.bounds.cx();
        let cy = item.bounds.cy();
        min_x = min_x.min(cx);
        max_x = max_x.max(cx);
        min_y = min_y.min(cy);
        max_y = max_y.max(cy);
    }

    let split_x = (max_x - min_x) >= (max_y - min_y);
    if split_x {
        slice.sort_by(|a, b| {
            cmp_f64(a.bounds.cx(), b.bounds.cx())
                .then_with(|| cmp_f64(a.bounds.cy(), b.bounds.cy()))
                .then_with(|| a.id.cmp(&b.id))
        });
    } else {
        slice.sort_by(|a, b| {
            cmp_f64(a.bounds.cy(), b.bounds.cy())
                .then_with(|| cmp_f64(a.bounds.cx(), b.bounds.cx()))
                .then_with(|| a.id.cmp(&b.id))
        });
    }

    let total_pages = slice.len().div_ceil(cap);
    let left_pages = (total_pages / 2).max(1);
    let split_idx = (left_pages * cap).min(slice.len() - 1);
    let right = slice.split_off(split_idx);
    bsp_split(slice, cap, out);
    bsp_split(right, cap, out);
}

fn item_page_capacity(
    detail: CanvasViewDetailArg,
    max_lines: usize,
    has_views: bool,
    has_regions: bool,
    has_problems: bool,
) -> (usize, usize) {
    let lines_per_item = match detail {
        CanvasViewDetailArg::Full => 2,
        CanvasViewDetailArg::Layout | CanvasViewDetailArg::Overview => 1,
    };
    let legend_hdr = usize::from(detail == CanvasViewDetailArg::Layout);
    let fixed_overhead = 3
        + usize::from(has_views)
        + usize::from(has_regions)
        + legend_hdr
        + if has_problems { 2 } else { 1 };
    let grid_rows = if max_lines <= fixed_overhead + lines_per_item + 3 {
        0
    } else {
        let avail_after_min_items = max_lines.saturating_sub(fixed_overhead + lines_per_item * 3);
        if avail_after_min_items >= 6 {
            avail_after_min_items.min(10)
        } else if max_lines >= fixed_overhead + lines_per_item + 4 {
            4
        } else {
            0
        }
    };
    let item_lines = max_lines.saturating_sub(fixed_overhead + grid_rows);
    let cap = (item_lines / lines_per_item).max(1);
    (cap, grid_rows)
}

/// Pure, deterministic board view renderer.
pub fn render_board_view(envelope: &Value, opts: &ViewOptions) -> Result<ViewRendered, CliError> {
    validate_view_options(opts)?;
    let board = normalize_board(envelope)?;
    let base = select_base_window(&board, opts)?;
    let window = apply_expand(&board, base, opts)?;

    let has_views = !board.views.is_empty();
    let has_regions = !window.regions.is_empty();
    let is_whole_board = window.window_flags.is_empty();
    let window_problems = filter_problems(&board, &window.items, &window.regions, is_whole_board);
    let has_problems = !window_problems.is_empty();

    if let Some(page) = opts.page {
        if opts.detail == CanvasViewDetailArg::Overview {
            return render_overview(&board, &window, opts, None, Some(page));
        }
        let (cap, grid_rows) = item_page_capacity(
            opts.detail,
            opts.max_lines,
            has_views,
            has_regions,
            has_problems,
        );
        let pages = partition_bsp(&window.items, cap);
        let total_pages = pages.len();
        if page > total_pages {
            return Err(invalid_arg(format!(
                "Page {page} is out of range (board window has {total_pages} page(s))."
            )));
        }
        let page_items = &pages[page - 1];
        let page_bounds = if page_items.is_empty() {
            window.bounds
        } else {
            page_items_bounds(page_items).padded(24.0)
        };
        let eff_grid_rows = if grid_rows > 0 {
            recommended_grid_rows(page_bounds, grid_rows)
        } else {
            0
        };
        return Ok(render_items_view(
            &board,
            &window,
            opts,
            opts.detail,
            None,
            page_items,
            &[],
            page,
            total_pages,
            page_bounds,
            eff_grid_rows,
            is_whole_board && total_pages == 1,
        ));
    }

    if opts.detail == CanvasViewDetailArg::Overview {
        return render_overview(&board, &window, opts, None, None);
    }

    let (full_cap, full_grid) = item_page_capacity(
        CanvasViewDetailArg::Full,
        opts.max_lines,
        has_views,
        has_regions,
        has_problems,
    );
    let (layout_cap, layout_grid) = item_page_capacity(
        CanvasViewDetailArg::Layout,
        opts.max_lines,
        has_views,
        has_regions,
        has_problems,
    );

    if opts.detail == CanvasViewDetailArg::Full && window.items.len() <= full_cap {
        let grid_rows = if full_grid > 0 {
            let extra = opts.max_lines.saturating_sub(
                3 + usize::from(has_views)
                    + usize::from(has_regions)
                    + window.items.len() * 2
                    + 1
                    + window_problems.len().min(4),
            );
            recommended_grid_rows(window.bounds, extra.clamp(full_grid, 14))
        } else {
            0
        };
        let mut sorted = window.items.clone();
        sorted.sort_by(|a, b| {
            cmp_f64(a.bounds.y, b.bounds.y)
                .then_with(|| cmp_f64(a.bounds.x, b.bounds.x))
                .then_with(|| a.id.cmp(&b.id))
        });
        return Ok(render_items_view(
            &board,
            &window,
            opts,
            CanvasViewDetailArg::Full,
            None,
            &sorted,
            &[],
            1,
            1,
            window.bounds,
            grid_rows,
            is_whole_board,
        ));
    }

    let degraded_from = (opts.detail != CanvasViewDetailArg::Layout).then_some(opts.detail);

    if window.items.len() <= layout_cap {
        let grid_rows = if layout_grid > 0 {
            let extra = opts.max_lines.saturating_sub(
                3 + usize::from(has_views)
                    + usize::from(has_regions)
                    + 1
                    + window.items.len()
                    + 1
                    + window_problems.len().min(6),
            );
            recommended_grid_rows(window.bounds, extra.clamp(layout_grid, 14))
        } else {
            0
        };
        let mut sorted = window.items.clone();
        sorted.sort_by(|a, b| {
            cmp_f64(a.bounds.y, b.bounds.y)
                .then_with(|| cmp_f64(a.bounds.x, b.bounds.x))
                .then_with(|| a.id.cmp(&b.id))
        });
        return Ok(render_items_view(
            &board,
            &window,
            opts,
            CanvasViewDetailArg::Layout,
            degraded_from,
            &sorted,
            &[],
            1,
            1,
            window.bounds,
            grid_rows,
            is_whole_board,
        ));
    }

    let cluster_budget = layout_cluster_budget(opts.max_lines, has_views, has_regions);
    let cluster_limit = cluster_budget.saturating_mul(6).max(60);
    if window.allow_clustering && window.items.len() <= cluster_limit && layout_grid > 0 {
        let partition = build_clusters(&window.items, window.bounds, cluster_budget);
        let entry_count = partition.singletons.len() + partition.clusters.len();
        if entry_count <= layout_cap {
            let grid_rows = recommended_grid_rows(window.bounds, layout_grid.min(12));
            return Ok(render_items_view(
                &board,
                &window,
                opts,
                CanvasViewDetailArg::Layout,
                degraded_from,
                &partition.singletons,
                &partition.clusters,
                1,
                1,
                window.bounds,
                grid_rows,
                is_whole_board,
            ));
        }
    }

    render_overview(&board, &window, opts, Some(opts.detail), None)
}

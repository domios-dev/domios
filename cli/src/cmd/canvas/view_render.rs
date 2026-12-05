use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::{json, Value};

use crate::args::canvas::CanvasViewDetailArg;
use crate::cmd::print::CliError;

use super::view::{invalid_arg, ActiveWindow, ViewOptions, ViewRendered};
use super::view_grid::{
    build_clusters, recommended_grid_rows, render_layout_grid, render_overview_grid, ItemCluster,
    LayoutGridRender, GRID_COLS,
};
use super::view_model::{
    truncate_chars, BoardProblem, NormalizedBoard, NormalizedItem, NormalizedRegion, ProblemKind,
    Rect,
};

pub(super) fn filter_problems<'a>(
    board: &'a NormalizedBoard,
    shown_items: &[&NormalizedItem],
    shown_regions: &[NormalizedRegion],
    is_whole_board: bool,
) -> Vec<&'a BoardProblem> {
    if is_whole_board {
        return board.problems.iter().collect();
    }
    let item_set: HashSet<&str> = shown_items.iter().map(|i| i.id.as_str()).collect();
    let region_set: HashSet<&str> = shown_regions.iter().map(|r| r.id.as_str()).collect();
    board
        .problems
        .iter()
        .filter(|p| {
            p.item_ids.iter().any(|id| item_set.contains(id.as_str()))
                || p.region_ids
                    .iter()
                    .any(|rid| region_set.contains(rid.as_str()))
        })
        .collect()
}

fn problem_summary_line(problems: &[&BoardProblem]) -> String {
    if problems.is_empty() {
        return "PROBLEMS: none".to_string();
    }
    let mut counts: BTreeMap<ProblemKind, usize> = BTreeMap::new();
    for p in problems {
        *counts.entry(p.kind).or_insert(0) += 1;
    }
    let breakdown = counts
        .into_iter()
        .map(|(k, n)| format!("{n} {}", k.as_str()))
        .collect::<Vec<_>>()
        .join(", ");
    format!("PROBLEMS ({}): {breakdown}", problems.len())
}

fn append_problems(
    lines: &mut Vec<String>,
    problems: &[&BoardProblem],
    remaining: usize,
    board_id: &str,
) {
    if remaining == 0 {
        return;
    }
    lines.push(problem_summary_line(problems));
    let avail = remaining.saturating_sub(1);
    if problems.is_empty() || avail == 0 {
        return;
    }
    if problems.len() <= avail {
        for p in problems {
            lines.push(format!("- {}", p.message));
        }
    } else if avail == 1 {
        lines.push(format!(
            "... +{} more problems (use `domios canvas view {board_id} --json`)",
            problems.len()
        ));
    } else {
        let show = avail - 1;
        for p in problems.iter().take(show) {
            lines.push(format!("- {}", p.message));
        }
        lines.push(format!(
            "... +{} more problems (use --region or --json)",
            problems.len() - show
        ));
    }
}

fn format_views_line(board: &NormalizedBoard) -> Option<String> {
    if board.views.is_empty() {
        return None;
    }
    let rendered = board
        .views
        .iter()
        .map(|v| format!("{} ({})", v.name, v.bounds.fmt_compact()))
        .collect::<Vec<_>>()
        .join(", ");
    Some(format!("VIEWS: {}", truncate_chars(&rendered, 110)))
}

fn format_saved_layouts(board: &NormalizedBoard, regions: &[NormalizedRegion]) -> String {
    let mut layouts = serde_json::Map::new();
    if let Some(layout) = &board.layout {
        layouts.insert("board".to_string(), layout.clone());
    }
    let region_layouts: serde_json::Map<String, Value> = regions
        .iter()
        .filter_map(|r| {
            r.layout
                .as_ref()
                .map(|layout| (r.id.clone(), layout.clone()))
        })
        .collect();
    if !region_layouts.is_empty() {
        layouts.insert("regions".to_string(), Value::Object(region_layouts));
    }
    if layouts.is_empty() {
        String::new()
    } else {
        format!(" | saved layouts: {}", Value::Object(layouts))
    }
}

fn format_regions_compact_line(regions: &[NormalizedRegion]) -> Option<String> {
    if regions.is_empty() {
        return None;
    }
    let rendered = regions
        .iter()
        .map(|r| {
            format!(
                "{} ({}, {}, {})",
                r.id,
                r.owner_label,
                r.bounds.fmt_compact(),
                r.item_count
            )
        })
        .collect::<Vec<_>>()
        .join(" | ");
    Some(format!("REGIONS: {}", truncate_chars(&rendered, 115)))
}

#[allow(clippy::too_many_arguments)]
fn build_shift_hints(
    board: &NormalizedBoard,
    window_flags: &str,
    actual_detail: CanvasViewDetailArg,
    requested_detail: CanvasViewDetailArg,
    page: usize,
    total_pages: usize,
    clusters: &[ItemCluster],
    window_bounds: Rect,
) -> (String, Value) {
    let mut hints = Vec::new();
    let mut next_page_cmd = None;
    let mut prev_page_cmd = None;
    let prefix = if window_flags.is_empty() {
        format!("domios canvas view {}", board.board_id)
    } else {
        format!("domios canvas view {} {window_flags}", board.board_id)
    };

    if page > 1 {
        let cmd = format!(
            "{prefix} --detail {} --page {}",
            actual_detail.as_str(),
            page - 1
        );
        prev_page_cmd = Some(cmd);
        hints.push(format!("prev: --page {}", page - 1));
    }
    if page < total_pages {
        let cmd = format!(
            "{prefix} --detail {} --page {}",
            actual_detail.as_str(),
            page + 1
        );
        next_page_cmd = Some(cmd);
        hints.push(format!("next: --page {}", page + 1));
    } else if total_pages == 1 && actual_detail != requested_detail {
        hints.push(format!(
            "page: --detail {} --page 1",
            requested_detail.as_str()
        ));
    }

    if let Some(first_cluster) = clusters.first() {
        hints.push(format!("expand: --expand {}", first_cluster.id));
    }

    let mut region_cmds = Vec::new();
    if window_flags.is_empty() {
        for r in board.regions.iter().take(2) {
            region_cmds.push(format!(
                "domios canvas view {} --region {}",
                board.board_id, r.id
            ));
            hints.push(format!("--region {}", r.id));
        }
    }

    if hints.is_empty() {
        match actual_detail {
            CanvasViewDetailArg::Overview => hints.push("--detail layout".to_string()),
            CanvasViewDetailArg::Layout => hints.push("--detail full".to_string()),
            CanvasViewDetailArg::Full => {
                let pan_right = Rect::new(
                    window_bounds.x + (window_bounds.w * 0.5).round(),
                    window_bounds.y,
                    window_bounds.w,
                    window_bounds.h,
                );
                hints.push(format!("pan: --rect {}", pan_right.fmt_rect_arg()));
            }
        }
    }

    let shift_line = format!("SHIFT: {}", hints.join(" | "));
    let expand_cmds: Vec<String> = clusters
        .iter()
        .map(|c| format!("domios canvas view {} --expand {}", board.board_id, c.id))
        .collect();
    let shift_json = json!({
        "prev_page": prev_page_cmd,
        "next_page": next_page_cmd,
        "regions": region_cmds,
        "expand": expand_cmds,
    });
    (shift_line, shift_json)
}

pub(super) fn render_overview(
    board: &NormalizedBoard,
    window: &ActiveWindow<'_>,
    opts: &ViewOptions,
    degraded_from: Option<CanvasViewDetailArg>,
    page_override: Option<usize>,
) -> Result<ViewRendered, CliError> {
    let has_views = !board.views.is_empty();
    let is_whole_board = window.window_flags.is_empty();
    let problems = filter_problems(board, &window.items, &window.regions, is_whole_board);

    let known_regions: HashSet<&str> = board.regions.iter().map(|r| r.id.as_str()).collect();
    let unregioned: Vec<&NormalizedItem> = window
        .items
        .iter()
        .copied()
        .filter(|i| {
            i.region
                .as_deref()
                .is_none_or(|rid| !known_regions.contains(rid))
        })
        .collect();
    let unreg_part = build_clusters(&unregioned, window.bounds, 6);

    let unreg_line_needed = usize::from(!unregioned.is_empty());
    let reg_hdr_needed = usize::from(!window.regions.is_empty());
    let min_region_row = usize::from(!window.regions.is_empty());
    let min_non_grid = 3 + usize::from(has_views) + reg_hdr_needed + min_region_row + 1;
    let max_grid_budget = opts.max_lines.saturating_sub(min_non_grid);

    let base_overhead = 3 + usize::from(has_views) + reg_hdr_needed + unreg_line_needed + 1;
    let max_grid_if_all_regions = opts
        .max_lines
        .saturating_sub(base_overhead + window.regions.len() + usize::from(!problems.is_empty()));
    let grid_rows = if max_grid_if_all_regions >= 6 {
        recommended_grid_rows(
            window.bounds,
            max_grid_if_all_regions.min(14).min(max_grid_budget),
        )
    } else if max_grid_budget >= 6 {
        6
    } else if max_grid_budget >= 3 {
        3
    } else {
        0
    };

    let problem_reserve = if problems.is_empty() { 1 } else { 2 };
    let reg_rows_avail = opts.max_lines.saturating_sub(
        3 + usize::from(has_views)
            + grid_rows
            + reg_hdr_needed
            + unreg_line_needed
            + problem_reserve,
    );

    let regions_per_page = reg_rows_avail.max(1);
    let total_pages = if window.regions.is_empty() {
        1
    } else {
        window.regions.len().div_ceil(regions_per_page)
    };
    let page = page_override.unwrap_or(1);
    if page > total_pages {
        return Err(invalid_arg(format!(
            "Page {page} is out of range (overview has {total_pages} page(s))."
        )));
    }
    let reg_start = (page - 1) * regions_per_page;
    let reg_end = (reg_start + regions_per_page).min(window.regions.len());
    let page_regions = if window.regions.is_empty() {
        &[][..]
    } else {
        &window.regions[reg_start..reg_end]
    };

    let grid_lines = if grid_rows > 0 {
        render_overview_grid(
            window.bounds,
            &window.regions,
            &unreg_part.clusters,
            &unreg_part.singletons,
            grid_rows,
        )
    } else {
        Vec::new()
    };

    let (shift_line, shift_json) = build_shift_hints(
        board,
        &window.window_flags,
        CanvasViewDetailArg::Overview,
        opts.detail,
        page,
        total_pages,
        &unreg_part.clusters,
        window.bounds,
    );

    let mut lines = Vec::with_capacity(opts.max_lines);
    lines.push(format!(
        "BOARD {} \"{}\" | rev {} | scope {} | regions {} | items {} | views {}{}",
        board.board_id,
        board.title,
        board.revision,
        board.scope_label,
        board.regions.len(),
        board.items.len(),
        board.views.len(),
        format_saved_layouts(board, &window.regions),
    ));
    let window_line_idx = lines.len();
    lines.push(String::new());
    lines.push(shift_line);

    let reg_block_lines = reg_hdr_needed + page_regions.len();
    if let Some(views_line) = format_views_line(board) {
        if lines.len() + 1 + grid_lines.len() + reg_block_lines + 1 <= opts.max_lines {
            lines.push(views_line);
        }
    }
    lines.extend(grid_lines.iter().cloned());

    if !window.regions.is_empty() {
        lines.push("REGION\tNAME\tOWNER\tBOUNDS\tITEMS".to_string());
        for r in page_regions {
            let owner = match r.owner_tab_id.as_deref() {
                Some(tid) => format!("{} ({tid})", r.owner_label),
                None => r.owner_label.clone(),
            };
            lines.push(format!(
                "{}\t{}\t{}\t{}\t{}",
                r.id,
                truncate_chars(&r.name, 20),
                truncate_chars(&owner, 22),
                r.bounds.fmt_compact(),
                r.item_count
            ));
        }
        if total_pages > 1 && lines.len() + 2 <= opts.max_lines {
            lines.push(format!(
                "regions page {page}/{total_pages} (showing {}-{}/{})",
                reg_start + 1,
                reg_end,
                window.regions.len()
            ));
        }
    }
    if !unregioned.is_empty() && lines.len() + 2 <= opts.max_lines {
        let cluster_note = if unreg_part.clusters.is_empty() {
            String::new()
        } else {
            format!(" ({} clusters on grid)", unreg_part.clusters.len())
        };
        lines.push(format!(
            "UNREGIONED: {} item(s) outside named regions{cluster_note}",
            unregioned.len()
        ));
    }

    let remaining_for_problems = opts.max_lines.saturating_sub(lines.len());
    append_problems(
        &mut lines,
        &problems,
        remaining_for_problems,
        &board.board_id,
    );

    let degraded_note = degraded_from.map(|req| {
        format!(
            " (degraded from {} to fit {}-line budget)",
            req.as_str(),
            opts.max_lines
        )
    });
    let page_tag = if total_pages > 1 {
        format!(" page {page}/{total_pages}")
    } else {
        String::new()
    };
    lines[window_line_idx] = format!(
        "WINDOW {}{page_tag} {} | showing {}/{} items | detail overview{} | budget {}/{} lines",
        window.mode_label,
        window.bounds.fmt_compact(),
        window.items.len(),
        board.items.len(),
        degraded_note.as_deref().unwrap_or(""),
        lines.len(),
        opts.max_lines,
    );
    debug_assert!(lines.len() <= opts.max_lines);

    let json_val = build_json_payload(
        board,
        opts,
        CanvasViewDetailArg::Overview,
        degraded_from,
        window,
        page,
        total_pages,
        window.items.len(),
        &lines,
        &grid_lines,
        page_regions,
        &[],
        &unreg_part.clusters,
        &HashMap::new(),
        &problems,
        shift_json,
    );

    Ok(ViewRendered {
        lines,
        json: json_val,
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) fn render_items_view(
    board: &NormalizedBoard,
    window: &ActiveWindow<'_>,
    opts: &ViewOptions,
    actual_detail: CanvasViewDetailArg,
    degraded_from: Option<CanvasViewDetailArg>,
    items_to_show: &[&NormalizedItem],
    clusters: &[ItemCluster],
    page: usize,
    total_pages: usize,
    grid_bounds: Rect,
    grid_rows: usize,
    is_whole_board: bool,
) -> ViewRendered {
    let has_views = !board.views.is_empty();
    let has_regions = !window.regions.is_empty();
    let problems = filter_problems(board, items_to_show, &window.regions, is_whole_board);

    let grid_render = if grid_rows > 0 {
        render_layout_grid(
            grid_bounds,
            &window.regions,
            items_to_show,
            clusters,
            grid_rows,
        )
    } else {
        LayoutGridRender {
            lines: Vec::new(),
            abbreviated_tags: HashMap::new(),
        }
    };

    let (shift_line, shift_json) = build_shift_hints(
        board,
        &window.window_flags,
        actual_detail,
        opts.detail,
        page,
        total_pages,
        clusters,
        grid_bounds,
    );

    let mut lines = Vec::with_capacity(opts.max_lines);
    lines.push(format!(
        "BOARD {} \"{}\" | rev {} | scope {} | regions {} | items {} | views {}{}",
        board.board_id,
        board.title,
        board.revision,
        board.scope_label,
        board.regions.len(),
        board.items.len(),
        board.views.len(),
        format_saved_layouts(board, &window.regions),
    ));
    let window_line_idx = lines.len();
    lines.push(String::new());
    lines.push(shift_line);

    let lines_per_item = if actual_detail == CanvasViewDetailArg::Full {
        2
    } else {
        1
    };
    let legend_hdr_lines = usize::from(actual_detail == CanvasViewDetailArg::Layout);
    let body_lines = items_to_show.len() * lines_per_item + clusters.len();
    let needed_after_opt = grid_render.lines.len() + legend_hdr_lines + body_lines + 1;

    if has_views && lines.len() + 1 + usize::from(has_regions) + needed_after_opt <= opts.max_lines
    {
        if let Some(vl) = format_views_line(board) {
            lines.push(vl);
        }
    }
    lines.extend(grid_render.lines.iter().cloned());

    if has_regions && lines.len() + 1 + legend_hdr_lines + body_lines + 1 <= opts.max_lines {
        if let Some(rl) = format_regions_compact_line(&window.regions) {
            lines.push(rl);
        }
    }

    let viewer = opts.viewer_tab_id.as_deref();
    match actual_detail {
        CanvasViewDetailArg::Layout => {
            lines.push("ID\tKIND\tTITLE\tBOUNDS\tZ\tREGION\tOWNER".to_string());
            for item in items_to_show {
                let id_col = match grid_render.abbreviated_tags.get(&item.id) {
                    Some(tag) => format!("[{tag}] {}", item.id),
                    None => item.id.clone(),
                };
                let reg = item.region.as_deref().unwrap_or("-");
                lines.push(format!(
                    "{id_col}\t{}\t{}\t{}\t{}\t{reg}\t{}",
                    item.kind_tag,
                    truncate_chars(&item.title, 28),
                    item.bounds.fmt_compact(),
                    item.z,
                    item.owner_access(viewer),
                ));
            }
            for c in clusters {
                lines.push(format!(
                    "{}\tcluster\t{} items ({})\t{}\t-\t-\texpand: --expand {}",
                    c.id,
                    c.count(),
                    c.kinds_summary(),
                    c.bounds.fmt_compact(),
                    c.id,
                ));
            }
        }
        CanvasViewDetailArg::Full => {
            for item in items_to_show {
                let id_col = match grid_render.abbreviated_tags.get(&item.id) {
                    Some(tag) => format!("[{tag}] {}", item.id),
                    None => item.id.clone(),
                };
                let reg = item.region.as_deref().unwrap_or("-");
                lines.push(format!(
                    "{id_col}  {}  \"{}\"  {}  z={}  reg={}",
                    item.kind_tag,
                    truncate_chars(&item.title, 32),
                    item.bounds.fmt_compact(),
                    item.z,
                    reg,
                ));
                let owner_detail = match item.owner_tab_id.as_deref() {
                    Some(tid) => {
                        format!(
                            "{} ({tid}, {})",
                            item.owner_label,
                            item.owner_access(viewer)
                        )
                    }
                    None => format!("{} ({})", item.owner_label, item.owner_access(viewer)),
                };
                lines.push(format!(
                    "  {} | owner: {} | author: {} | rev: r{}",
                    truncate_chars(&item.summary, 90),
                    owner_detail,
                    item.effective_author(),
                    item.effective_revision(board.revision),
                ));
            }
            for c in clusters {
                lines.push(format!(
                    "{}  cluster  {} items ({})  {}  expand: --expand {}",
                    c.id,
                    c.count(),
                    c.kinds_summary(),
                    c.bounds.fmt_compact(),
                    c.id,
                ));
            }
        }
        CanvasViewDetailArg::Overview => unreachable!("overview uses render_overview"),
    }

    let remaining_for_problems = opts.max_lines.saturating_sub(lines.len());
    append_problems(
        &mut lines,
        &problems,
        remaining_for_problems,
        &board.board_id,
    );

    let degraded_note = degraded_from.map(|req| {
        format!(
            " (degraded from {} to fit {}-line budget)",
            req.as_str(),
            opts.max_lines
        )
    });
    let cluster_note = if clusters.is_empty() {
        String::new()
    } else {
        format!(" | clusters {} merged", clusters.len())
    };
    let page_tag = if total_pages > 1 {
        format!(" page {page}/{total_pages}")
    } else {
        String::new()
    };
    let shown_count = items_to_show.len() + clusters.iter().map(ItemCluster::count).sum::<usize>();
    lines[window_line_idx] = format!(
        "WINDOW {}{page_tag} {} | showing {}/{} items | detail {}{}{} | budget {}/{} lines",
        window.mode_label,
        grid_bounds.fmt_compact(),
        shown_count,
        board.items.len(),
        actual_detail.as_str(),
        degraded_note.as_deref().unwrap_or(""),
        cluster_note,
        lines.len(),
        opts.max_lines,
    );
    debug_assert!(lines.len() <= opts.max_lines);

    let json_val = build_json_payload(
        board,
        opts,
        actual_detail,
        degraded_from,
        window,
        page,
        total_pages,
        shown_count,
        &lines,
        &grid_render.lines,
        &window.regions,
        items_to_show,
        clusters,
        &grid_render.abbreviated_tags,
        &problems,
        shift_json,
    );

    ViewRendered {
        lines,
        json: json_val,
    }
}

#[allow(clippy::too_many_arguments)]
fn build_json_payload(
    board: &NormalizedBoard,
    opts: &ViewOptions,
    actual_detail: CanvasViewDetailArg,
    degraded_from: Option<CanvasViewDetailArg>,
    window: &ActiveWindow<'_>,
    page: usize,
    total_pages: usize,
    shown_items: usize,
    lines: &[String],
    grid_lines: &[String],
    regions: &[NormalizedRegion],
    items: &[&NormalizedItem],
    clusters: &[ItemCluster],
    abbreviated_tags: &HashMap<String, String>,
    problems: &[&BoardProblem],
    shift_json: Value,
) -> Value {
    let viewer = opts.viewer_tab_id.as_deref();
    let regions_json: Vec<Value> = regions
        .iter()
        .map(|r| {
            let mut obj = json!({
                "id": r.id,
                "name": r.name,
                "owner_label": r.owner_label,
                "owner_tab_id": r.owner_tab_id,
                "bounds": r.bounds.to_json(),
                "item_count": r.item_count,
            });
            if let Some(layout) = &r.layout {
                obj["layout"] = layout.clone();
            }
            if let Some(color) = r.color.as_deref() {
                obj["color"] = json!(color);
            }
            obj
        })
        .collect();
    let items_json: Vec<Value> = items
        .iter()
        .map(|i| {
            let mut obj = json!({
                "id": i.id,
                "kind": i.kind,
                "kind_tag": i.kind_tag,
                "title": i.title,
                "bounds": i.bounds.to_json(),
                "z": i.z,
                "region": i.region,
                "owner": {
                    "label": i.owner_label,
                    "tab_id": i.owner_tab_id,
                    "access": i.owner_access(viewer),
                },
                "author": {
                    "label": i.effective_author(),
                    "tab_id": i.author_tab_id,
                },
                "revision": i.effective_revision(board.revision),
            });
            if actual_detail == CanvasViewDetailArg::Full {
                obj["summary"] = json!(i.summary);
            }
            if let Some(tag) = abbreviated_tags.get(&i.id) {
                obj["grid_tag"] = json!(tag);
            }
            obj
        })
        .collect();
    let clusters_json: Vec<Value> = clusters
        .iter()
        .map(|c| c.to_json(&board.board_id))
        .collect();
    let views_json: Vec<Value> = board
        .views
        .iter()
        .map(|v| json!({ "name": v.name, "bounds": v.bounds.to_json() }))
        .collect();
    let problems_json: Vec<Value> = problems.iter().map(|p| p.to_json()).collect();

    let mut result = json!({
        "board_id": board.board_id,
        "title": board.title,
        "revision": board.revision,
        "scope": board.scope_json,
        "detail": {
            "requested": opts.detail.as_str(),
            "actual": actual_detail.as_str(),
            "degraded": degraded_from.is_some(),
            "reason": degraded_from.map(|_| format!("fit {}-line budget", opts.max_lines)),
        },
        "budget": {
            "max_lines": opts.max_lines,
            "rendered_lines": lines.len(),
        },
        "window": {
            "mode": window.mode_label,
            "bounds": window.bounds.to_json(),
            "page": page,
            "total_pages": total_pages,
            "shown_items": shown_items,
            "total_items": board.items.len(),
            "shift": shift_json,
        },
        "totals": {
            "regions": board.regions.len(),
            "items": board.items.len(),
            "views": board.views.len(),
            "clusters": clusters.len(),
            "problems": problems.len(),
        },
        "grid": {
            "cols": GRID_COLS,
            "rows": grid_lines.len(),
            "lines": grid_lines,
        },
        "regions": regions_json,
        "items": items_json,
        "clusters": clusters_json,
        "views": views_json,
        "problems": problems_json,
    });
    if let Some(layout) = &board.layout {
        result["layout"] = layout.clone();
    }
    result
}

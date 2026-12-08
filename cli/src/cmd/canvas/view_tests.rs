use std::collections::{HashMap, HashSet};

use clap::Parser;
use serde_json::{json, Value};

use super::view::{render_board_view, ViewOptions};
use super::view_model::CANVAS_OLD_FORMAT_NOTICE;
use super::*;
use crate::args::canvas::{CanvasAction, CanvasViewDetailArg};
use crate::{Cli, Commands};

fn parse_canvas(args: &[&str]) -> CanvasAction {
    let cli = Cli::try_parse_from(args).expect("parse domios canvas view");
    match cli.command {
        Commands::Canvas { action } => action,
        _ => panic!("expected Commands::Canvas"),
    }
}

fn generate_300_item_board() -> Value {
    let mut regions = Vec::new();
    let mut items = Vec::new();
    let kinds = ["note", "image", "html", "document", "video", "model3d"];
    for r in 0..10 {
        let rx = (r % 5) as f64 * 1100.0;
        let ry = (r / 5) as f64 * 900.0;
        let rid = format!("reg-{r}");
        regions.push(json!({
            "id": rid,
            "name": format!("Region {r}"),
            "owner_tab_id": format!("tab_{r}"),
            "owner_label": format!("Agent{r}"),
            "x": rx,
            "y": ry,
            "w": 1000.0,
            "h": 800.0,
        }));
        for i in 0..30 {
            let idx = r * 30 + i;
            let ix = rx + 20.0 + (i % 6) as f64 * 150.0;
            let iy = ry + 40.0 + (i / 6) as f64 * 140.0;
            let kind = kinds[idx % kinds.len()];
            let id = format!("it-{idx:03}");
            let mut item = json!({
                "id": id,
                "kind": kind,
                "title": format!("Card {idx}"),
                "region": rid,
                "x": ix,
                "y": iy,
                "w": 130.0,
                "h": 110.0,
                "author": { "tab_id": format!("tab_{r}"), "label": format!("Agent{r}") },
            });
            match kind {
                "note" => {
                    item["markdown"] = json!(format!("# Note {idx}\nSecond line of note {idx}"));
                }
                "html" => {
                    item["html"] = json!(format!("<title>Widget {idx}</title><p>Body</p>"));
                }
                _ => {
                    item["src"] = json!(format!("/abs/asset-{idx}.dat"));
                    if kind == "video" {
                        item["meta"] = json!("0:42 1080p");
                    }
                    if kind == "model3d" {
                        item["clip"] = json!("Idle");
                    }
                }
            }
            items.push(item);
        }
    }
    json!({
        "id": "brd_big300",
        "scope": { "kind": "team", "team_id": "team_scale" },
        "revision": 42,
        "board": {
            "format": "domios.canvas/2",
            "title": "Scale 300",
            "revision": 42,
            "regions": regions,
            "items": items,
            "views": [
                { "name": "top-left", "x": 0.0, "y": 0.0, "w": 2200.0, "h": 900.0 }
            ]
        }
    })
}

fn all_kinds_board() -> Value {
    json!({
        "id": "brd_kinds",
        "scope": { "kind": "team", "team_id": "team_1" },
        "revision": 7,
        "board": {
            "format": "domios.canvas/2",
            "title": "All Kinds Board",
            "revision": 7,
            "regions": [
                {
                    "id": "backend",
                    "name": "Backend",
                    "owner_tab_id": "tab_nora",
                    "owner_label": "Nora",
                    "x": 0.0, "y": 0.0, "w": 1400.0, "h": 900.0
                },
                {
                    "id": "ui",
                    "name": "UI Design",
                    "owner_tab_id": "tab_milo",
                    "owner_label": "Milo",
                    "x": 1500.0, "y": 0.0, "w": 1400.0, "h": 900.0
                }
            ],
            "items": [
                { "id": "n1", "kind": "note", "markdown": "# **Release Checklist**\nLine two", "region": "backend", "x": 20.0, "y": 40.0, "w": 300.0, "h": 160.0, "author": { "tab_id": "tab_nora", "label": "Nora" } },
                { "id": "i1", "kind": "image", "title": "Hero Shot", "src": "/abs/hero.png", "region": "backend", "x": 360.0, "y": 40.0, "w": 400.0, "h": 260.0, "author": { "tab_id": "tab_nora", "label": "Nora" } },
                { "id": "h1", "kind": "html", "html": "<title>Metrics Card</title><div>99.9%</div>", "region": "backend", "x": 800.0, "y": 40.0, "w": 400.0, "h": 260.0, "author": { "tab_id": "tab_nora", "label": "Nora" } },
                { "id": "p1", "kind": "page", "title": "Preview", "src": "/abs/landing.html", "region": "backend", "x": 20.0, "y": 340.0, "w": 400.0, "h": 260.0, "author": { "tab_id": "tab_nora", "label": "Nora" } },
                { "id": "d1", "kind": "document", "title": "Spec", "src": "/abs/rfc.pdf", "region": "backend", "x": 460.0, "y": 340.0, "w": 400.0, "h": 260.0, "author": { "tab_id": "tab_nora", "label": "Nora" } },
                { "id": "a1", "kind": "audio", "src": "/abs/clip.mp3", "meta": "1:15", "label": "Voiceover", "region": "ui", "x": 1520.0, "y": 40.0, "w": 380.0, "h": 110.0, "author": { "tab_id": "tab_milo", "label": "Milo" } },
                { "id": "v1", "kind": "video", "src": "/abs/demo.mp4", "poster": "/abs/demo.png", "meta": "0:38 4k", "region": "ui", "x": 1940.0, "y": 40.0, "w": 420.0, "h": 260.0, "author": { "tab_id": "tab_milo", "label": "Milo" } },
                { "id": "m1", "kind": "model3d", "src": "/abs/bot.glb", "clip": "Wave", "poster": "/abs/bot.png", "region": "ui", "x": 1520.0, "y": 340.0, "w": 400.0, "h": 260.0, "author": { "tab_id": "tab_milo", "label": "Milo" } },
                { "id": "c1", "kind": "compare", "before": "/abs/v1.png", "after": "/abs/v2.png", "label": "V1 vs V2", "region": "ui", "x": 1960.0, "y": 340.0, "w": 400.0, "h": 260.0, "author": { "tab_id": "tab_milo", "label": "Milo" } },
                { "id": "x1", "kind": "future_widget", "title": "Future", "region": "ui", "x": 2400.0, "y": 340.0, "w": 240.0, "h": 180.0, "author": { "tab_id": "tab_milo", "label": "Milo" } }
            ],
            "views": [
                { "name": "hero-compare", "x": 1500.0, "y": 0.0, "w": 1400.0, "h": 900.0 }
            ]
        }
    })
}

#[test]
fn deterministic_output_across_repeated_runs_and_detail_levels() {
    let env = all_kinds_board();
    for detail in [
        CanvasViewDetailArg::Overview,
        CanvasViewDetailArg::Layout,
        CanvasViewDetailArg::Full,
    ] {
        let opts = ViewOptions {
            detail,
            viewer_tab_id: Some("tab_nora".to_string()),
            ..Default::default()
        };
        let a = render_board_view(&env, &opts).expect("first render");
        let b = render_board_view(&env, &opts).expect("second render");
        assert_eq!(a.lines, b.lines, "human lines must be deterministic");
        assert_eq!(a.json, b.json, "json output must be deterministic");
        assert!(a.lines.len() <= opts.max_lines);
        assert_eq!(a.json["budget"]["rendered_lines"], a.lines.len());
    }
}

#[test]
fn all_nine_v2_kinds_views_ownership_and_calm_old_format_notice() {
    let env = all_kinds_board();
    let rendered = render_board_view(
        &env,
        &ViewOptions {
            detail: CanvasViewDetailArg::Full,
            max_lines: 60,
            viewer_tab_id: Some("tab_nora".to_string()),
            ..Default::default()
        },
    )
    .expect("full render");
    let text = rendered.lines.join("\n");
    assert!(text.contains("BOARD brd_kinds \"All Kinds Board\" | rev 7"));
    assert!(text.contains("VIEWS: hero-compare"));
    assert!(text.contains("Release Checklist\" (2 lines)"));
    assert!(text.contains("hero.png 400x260"));
    assert!(text.contains("Metrics Card"));
    assert!(text.contains("landing.html"));
    assert!(text.contains("rfc.pdf type:pdf"));
    assert!(text.contains("clip.mp3 meta:1:15"));
    assert!(text.contains("demo.mp4 meta:0:38 4k poster:demo.png"));
    assert!(text.contains("bot.glb clip:Wave poster:bot.png"));
    assert!(text.contains("v1.png vs v2.png"));
    assert!(text.contains("kind:future_widget"));
    // Ownership reflects viewer tab: Nora owns backend (`mine`), Milo owns ui (`ro:Milo`).
    assert!(text.contains("Nora (tab_nora, mine)"), "{text}");
    assert!(text.contains("Milo (tab_milo, ro:Milo)"), "{text}");
    assert!(text.contains("rev: r7"), "{text}");
    assert!(text.contains("PROBLEMS: none"), "{text}");

    // Old format v1 and missing format return the exact calm notice.
    for bad in [
        json!({ "id": "old", "board": { "format": "domios.canvas/1", "items": [] } }),
        json!({ "id": "bad", "board": { "title": "No format", "items": [] } }),
    ] {
        let err = render_board_view(&bad, &ViewOptions::default()).expect_err("old format refused");
        assert_eq!(err.message, CANVAS_OLD_FORMAT_NOTICE);
    }
}

#[test]
fn three_hundred_item_board_fits_budget_at_all_detail_levels_with_explicit_degradation() {
    let env = generate_300_item_board();
    for max_lines in [60usize, 24, 12] {
        for detail in [
            CanvasViewDetailArg::Overview,
            CanvasViewDetailArg::Layout,
            CanvasViewDetailArg::Full,
        ] {
            let rendered = render_board_view(
                &env,
                &ViewOptions {
                    detail,
                    max_lines,
                    ..Default::default()
                },
            )
            .unwrap_or_else(|e| {
                panic!(
                    "300-item {detail:?} max_lines={max_lines} failed: {}",
                    e.message
                )
            });

            assert!(
                rendered.lines.len() <= max_lines,
                "{detail:?} exceeded max_lines={max_lines}: got {} lines\n{}",
                rendered.lines.len(),
                rendered.lines.join("\n")
            );
            assert_eq!(
                rendered.json["budget"]["rendered_lines"],
                rendered.lines.len()
            );
            let header_window = &rendered.lines[1];
            assert!(
                header_window.contains(&format!(
                    "budget {}/{max_lines} lines",
                    rendered.lines.len()
                )),
                "exact budget missing in header: {header_window}"
            );

            if detail != CanvasViewDetailArg::Overview {
                assert_eq!(
                    rendered.json["detail"]["degraded"],
                    json!(true),
                    "300-item unpaged {detail:?} must explicitly record degradation"
                );
                assert!(
                    header_window.contains(&format!("degraded from {}", detail.as_str())),
                    "header must state degradation explicitly: {header_window}"
                );
            }
        }
    }
}

#[test]
fn exact_disjoint_paging_covers_all_300_items_exactly_once() {
    let env = generate_300_item_board();
    for (detail, max_lines) in [
        (CanvasViewDetailArg::Layout, 60usize),
        (CanvasViewDetailArg::Full, 60usize),
        (CanvasViewDetailArg::Layout, 24usize),
        (CanvasViewDetailArg::Full, 24usize),
    ] {
        let first = render_board_view(
            &env,
            &ViewOptions {
                detail,
                page: Some(1),
                max_lines,
                ..Default::default()
            },
        )
        .expect("page 1");
        let total_pages = first.json["window"]["total_pages"].as_u64().unwrap() as usize;
        assert!(total_pages > 1, "300 items must span multiple pages");

        let mut seen: HashMap<String, usize> = HashMap::new();
        for p in 1..=total_pages {
            let rendered = render_board_view(
                &env,
                &ViewOptions {
                    detail,
                    page: Some(p),
                    max_lines,
                    ..Default::default()
                },
            )
            .unwrap_or_else(|e| panic!("page {p}/{total_pages} failed: {}", e.message));

            assert!(
                rendered.lines.len() <= max_lines,
                "{detail:?} page {p}/{total_pages} exceeded {max_lines}: {}",
                rendered.lines.len()
            );
            assert_eq!(rendered.json["detail"]["actual"], detail.as_str());
            assert_eq!(rendered.json["detail"]["degraded"], false);
            assert_eq!(rendered.json["window"]["page"], p);
            for item in rendered.json["items"].as_array().unwrap() {
                let id = item["id"].as_str().unwrap().to_string();
                *seen.entry(id).or_insert(0) += 1;
            }
        }

        assert_eq!(
            seen.len(),
            300,
            "{detail:?} max_lines={max_lines}: every one of 300 items must appear"
        );
        for (id, count) in &seen {
            assert_eq!(
                *count, 1,
                "{detail:?} max_lines={max_lines}: item {id} appeared {count} times instead of once"
            );
        }

        // Page past the end fails cleanly.
        let oob = render_board_view(
            &env,
            &ViewOptions {
                detail,
                page: Some(total_pages + 1),
                max_lines,
                ..Default::default()
            },
        )
        .expect_err("out of range page");
        assert!(oob.message.contains("out of range"), "{}", oob.message);
    }
}

#[test]
fn dense_cluster_merging_and_expand_round_trip() {
    let mut items = Vec::new();
    // 4 tight pockets of 10 items each = 40 items.
    let pockets = [
        (100.0, 100.0),
        (1600.0, 100.0),
        (100.0, 1200.0),
        (1600.0, 1200.0),
    ];
    for (p_idx, (px, py)) in pockets.iter().enumerate() {
        for i in 0..10 {
            items.push(json!({
                "id": format!("p{p_idx}-i{i}"),
                "kind": if i % 2 == 0 { "note" } else { "image" },
                "title": format!("Item {p_idx}.{i}"),
                "markdown": "hello",
                "src": "/abs/a.png",
                "x": px + (i % 5) as f64 * 25.0,
                "y": py + (i / 5) as f64 * 25.0,
                "w": 60.0,
                "h": 40.0,
                "author": { "label": "Nora" }
            }));
        }
    }
    let env = json!({
        "id": "brd_dense",
        "scope": { "kind": "general" },
        "revision": 3,
        "board": {
            "format": "domios.canvas/2",
            "title": "Dense Pockets",
            "revision": 3,
            "regions": [],
            "items": items,
            "views": []
        }
    });

    let clustered = render_board_view(
        &env,
        &ViewOptions {
            detail: CanvasViewDetailArg::Layout,
            max_lines: 30,
            ..Default::default()
        },
    )
    .expect("clustered layout");
    assert!(clustered.lines.len() <= 30);
    assert_eq!(clustered.json["detail"]["actual"], "layout");
    let clusters = clustered.json["clusters"].as_array().unwrap();
    assert!(!clusters.is_empty(), "dense items must merge into clusters");
    let first_cid = clusters[0]["cluster_id"].as_str().unwrap().to_string();
    let expected_members: HashSet<String> = clusters[0]["item_ids"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    assert!(expected_members.len() >= 2);
    assert!(clustered
        .lines
        .join("\n")
        .contains(&format!("--expand {first_cid}")));

    // Expanding that cluster shows every member individually with stable ids.
    let expanded = render_board_view(
        &env,
        &ViewOptions {
            detail: CanvasViewDetailArg::Layout,
            expand: Some(first_cid),
            max_lines: 30,
            ..Default::default()
        },
    )
    .expect("expanded cluster");
    assert!(expanded.lines.len() <= 30);
    assert!(expanded.json["clusters"].as_array().unwrap().is_empty());
    let shown_ids: HashSet<String> = expanded.json["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(shown_ids, expected_members);
}

#[test]
fn windowing_supports_region_name_around_radius_and_negative_rect() {
    let env = all_kinds_board();

    // Match region by case-insensitive name ("ui design").
    let by_name = render_board_view(
        &env,
        &ViewOptions {
            region: Some("ui design".to_string()),
            ..Default::default()
        },
    )
    .expect("region by name");
    assert!(by_name.lines[1].contains("region:ui"));
    let ids: Vec<&str> = by_name.json["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["id"].as_str().unwrap())
        .collect();
    assert!(ids.contains(&"a1") && ids.contains(&"v1") && !ids.contains(&"n1"));

    // Around item with small radius.
    let around = render_board_view(
        &env,
        &ViewOptions {
            around: Some("n1".to_string()),
            radius: Some(250.0),
            ..Default::default()
        },
    )
    .expect("around n1");
    assert!(around.lines[1].contains("around:n1 r=250"));
    let around_ids: Vec<&str> = around.json["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["id"].as_str().unwrap())
        .collect();
    assert!(around_ids.contains(&"n1"));
    assert!(!around_ids.contains(&"a1"));

    // Negative --rect parses cleanly through clap (`allow_hyphen_values = true`).
    let action = parse_canvas(&[
        "domios",
        "canvas",
        "view",
        "brd_kinds",
        "--rect",
        "-200,-100,900,500",
        "--max-lines",
        "35",
    ]);
    let rendered = render_view_envelope(&action, &env, None).expect("negative rect");
    assert!(rendered.lines.len() <= 35);
    assert!(rendered.lines[1].contains("-200,-100 900x500"));
    let rect_ids: Vec<&str> = rendered.json["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["id"].as_str().unwrap())
        .collect();
    assert!(rect_ids.contains(&"n1") && rect_ids.contains(&"i1") && !rect_ids.contains(&"a1"));
}

#[test]
fn detects_overlaps_region_overlaps_outside_foreign_and_off_board_without_false_edge_touch() {
    let env = json!({
        "id": "brd_probs",
        "scope": { "kind": "team", "team_id": "t1" },
        "revision": 5,
        "board": {
            "format": "domios.canvas/2",
            "title": "Problems Check",
            "revision": 5,
            "regions": [
                { "id": "alpha", "name": "Alpha", "owner_tab_id": "tab_a", "owner_label": "Alice", "x": 0.0, "y": 0.0, "w": 800.0, "h": 600.0 },
                { "id": "beta", "name": "Beta", "owner_tab_id": "tab_b", "owner_label": "Bob", "x": 750.0, "y": 0.0, "w": 800.0, "h": 600.0 }
            ],
            "items": [
                // Exact touching edge: a1 right=300, a2 x=300 -> NO overlap!
                { "id": "a1", "kind": "note", "markdown": "A1", "region": "alpha", "x": 100.0, "y": 50.0, "w": 200.0, "h": 150.0, "author": { "tab_id": "tab_a", "label": "Alice" } },
                { "id": "a2", "kind": "note", "markdown": "A2", "region": "alpha", "x": 300.0, "y": 50.0, "w": 200.0, "h": 150.0, "author": { "tab_id": "tab_a", "label": "Alice" } },
                // Overlaps a2 by 100x80 at 400,120.
                { "id": "a3", "kind": "note", "markdown": "A3", "region": "alpha", "x": 400.0, "y": 120.0, "w": 200.0, "h": 150.0, "author": { "tab_id": "tab_a", "label": "Alice" } },
                // Extends outside alpha AND intrudes into beta (foreign_region).
                { "id": "intruder", "kind": "note", "markdown": "Spill", "region": "alpha", "x": 700.0, "y": 300.0, "w": 250.0, "h": 150.0, "author": { "tab_id": "tab_a", "label": "Alice" } },
                // Unregioned item outside all regions AND far outlier (>2000px) -> outside_region + off_board.
                { "id": "far", "kind": "note", "markdown": "Lost", "x": 5000.0, "y": 5000.0, "w": 200.0, "h": 100.0, "author": { "tab_id": "tab_a", "label": "Alice" } },
                // Unplaced item (missing x/y) -> off_board.
                { "id": "unplaced", "kind": "note", "markdown": "No coords", "author": { "tab_id": "tab_a", "label": "Alice" } }
            ],
            "views": []
        }
    });

    let rendered = render_board_view(&env, &ViewOptions::default()).expect("problems render");
    let problems = rendered.json["problems"].as_array().unwrap();
    let kinds: HashSet<&str> = problems
        .iter()
        .map(|p| p["kind"].as_str().unwrap())
        .collect();
    assert!(kinds.contains("overlap"), "{problems:?}");
    assert!(kinds.contains("region_overlap"), "{problems:?}");
    assert!(kinds.contains("foreign_region"), "{problems:?}");
    assert!(kinds.contains("outside_region"), "{problems:?}");
    assert!(kinds.contains("off_board"), "{problems:?}");

    // Touching pair (a1, a2) must NOT produce an overlap.
    assert!(
        !problems.iter().any(|p| {
            p["kind"] == "overlap" && p["item_ids"].as_array().unwrap().iter().any(|v| v == "a1")
        }),
        "touching edge a1/a2 should not be flagged as overlap: {problems:?}"
    );
    // Overlapping pair (a3 over a2) IS reported with z-order.
    assert!(problems.iter().any(|p| {
        p["kind"] == "overlap" && p["detail"]["top_id"] == "a3" && p["detail"]["bottom_id"] == "a2"
    }));
}

#[test]
fn long_ids_abbreviate_on_grid_with_stable_id_legend_and_mesh_mapping_is_read_only() {
    let long_id = "very-long-stable-item-identifier-alpha-42";
    let env = json!({
        "id": "brd_ids",
        "scope": { "kind": "general" },
        "revision": 2,
        "board": {
            "format": "domios.canvas/2",
            "title": "IDs",
            "revision": 2,
            "regions": [],
            "items": [
                { "id": long_id, "kind": "note", "markdown": "Long", "x": 100.0, "y": 100.0, "w": 320.0, "h": 180.0, "author": { "label": "Owner" } },
                { "id": "note-1", "kind": "note", "markdown": "Short", "x": 600.0, "y": 100.0, "w": 320.0, "h": 180.0, "author": { "label": "Owner" } }
            ],
            "views": []
        }
    });

    let rendered = render_board_view(&env, &ViewOptions::default()).expect("long id render");
    let text = rendered.lines.join("\n");
    assert!(
        text.contains(long_id),
        "exact stable id must appear in legend"
    );
    assert!(text.contains("note-1"), "short id must appear verbatim");
    let long_item = rendered.json["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["id"] == long_id)
        .expect("long item in json");
    assert!(
        long_item.get("grid_tag").and_then(Value::as_str).is_some(),
        "long id should expose grid_tag mapping in json"
    );

    // Mesh api_map routes `canvas view` as a read-only GET /api/canvas/boards/{id}.
    let cli = Cli::try_parse_from(["domios", "canvas", "view", "brd_ids"]).unwrap();
    let (method, path, body) = crate::mesh_cli::api_map::cli_command_to_api(&cli.command);
    assert_eq!(method, "GET");
    assert_eq!(path, "/api/canvas/boards/brd_ids");
    assert!(body.is_none());
}

#[test]
fn view_action_is_strictly_read_only_and_surfaces_calm_old_format_http_error() {
    struct OneShotApi {
        status: u16,
        body: String,
        methods: std::cell::RefCell<Vec<(String, String)>>,
    }
    impl CanvasApiTransport for OneShotApi {
        fn send(
            &self,
            method: &'static str,
            path: &str,
            _body: Option<&Value>,
        ) -> Result<CanvasHttpResponse, String> {
            self.methods
                .borrow_mut()
                .push((method.to_string(), path.to_string()));
            Ok(CanvasHttpResponse {
                status: self.status,
                body: self.body.clone(),
            })
        }
    }

    let ok_api = OneShotApi {
        status: 200,
        body: all_kinds_board().to_string(),
        methods: std::cell::RefCell::new(Vec::new()),
    };
    let action = parse_canvas(&[
        "domios",
        "canvas",
        "view",
        "brd_kinds",
        "--detail",
        "overview",
    ]);
    let rendered = execute_view_action(&ok_api, &action, None).expect("read-only view succeeds");
    assert_eq!(
        *ok_api.methods.borrow(),
        vec![(
            "GET".to_string(),
            "/api/canvas/boards/brd_kinds".to_string()
        )]
    );
    assert_eq!(rendered.json["detail"]["actual"], "overview");

    let old_api = OneShotApi {
        status: 422,
        body: json!({ "error": "old_format", "message": CANVAS_OLD_FORMAT_NOTICE }).to_string(),
        methods: std::cell::RefCell::new(Vec::new()),
    };
    let err = execute_view_action(&old_api, &action, None)
        .expect_err("422 old_format returns calm notice");
    assert_eq!(err.message, CANVAS_OLD_FORMAT_NOTICE);
}

#[test]
fn view_exposes_saved_board_and_region_layout_with_override_state() {
    let mut envelope = all_kinds_board();
    let layout = json!({"sources":[{"label":"--line 1","line":1,"text":"H:|-[a]"}],"default_gap":24,"distribute_equal":false,"overridden":true});
    envelope["board"]["layout"] = layout.clone();
    envelope["board"]["regions"][0]["layout"] = layout.clone();
    let rendered = render_board_view(&envelope, &ViewOptions::default()).unwrap();
    assert_eq!(rendered.json["layout"], layout);
    assert_eq!(rendered.json["regions"][0]["layout"]["overridden"], true);
    assert!(rendered
        .lines
        .iter()
        .any(|line| line.contains("saved layouts:") && line.contains("overridden")));
    assert!(rendered.lines.len() <= ViewOptions::default().max_lines);
}

#[test]
fn canvas_view_matches_shared_default_and_flow_geometry_fixture() {
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../src-tauri/crates/codeterm-service-core/src/service/workspace_apps/canvas_boards/layout_service/geometry_fixture.json"
    )))
    .expect("shared canvas geometry fixture");
    let envelope = json!({
        "id": "brd_geometry_fixture",
        "scope": {"kind": "team", "team_id": "team_geometry"},
        "revision": 0,
        "board": fixture["board"],
    });
    let options = ViewOptions {
        max_lines: 200,
        ..ViewOptions::default()
    };
    let rendered = render_board_view(&envelope, &options).expect("render shared geometry board");
    let items = rendered.json["items"].as_array().expect("view items");
    let expected = fixture["expected"].as_array().expect("expected geometry");
    assert_eq!(items.len(), expected.len());
    for frame in expected {
        let id = frame["id"].as_str().expect("fixture id");
        let item = items
            .iter()
            .find(|item| item["id"] == id)
            .unwrap_or_else(|| panic!("missing item {id}"));
        assert_eq!(
            item["bounds"],
            json!({"x":frame["x"], "y":frame["y"], "w":frame["w"], "h":frame["h"]}),
            "item {id}"
        );
    }
}

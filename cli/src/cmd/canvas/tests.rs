use std::cell::RefCell;
use std::collections::VecDeque;

use clap::{CommandFactory, Parser};
use serde_json::{json, Value};

use super::*;
use crate::args::canvas::CanvasAction;
use crate::cmd::error_contract::{classify, ErrorCode};
use crate::cmd::print::write_cli_error;
use crate::{Cli, Commands};

#[derive(Debug, Clone)]
struct RecordedRequest {
    method: String,
    path: String,
    body: Option<Value>,
}

struct MockApi {
    responses: RefCell<VecDeque<CanvasHttpResponse>>,
    requests: RefCell<Vec<RecordedRequest>>,
}

impl MockApi {
    fn with_responses(responses: Vec<(u16, Value)>) -> Self {
        let queue = responses
            .into_iter()
            .map(|(status, body)| CanvasHttpResponse {
                status,
                body: body.to_string(),
            })
            .collect();
        Self {
            responses: RefCell::new(queue),
            requests: RefCell::new(Vec::new()),
        }
    }

    fn with_raw(responses: Vec<(u16, String)>) -> Self {
        let queue = responses
            .into_iter()
            .map(|(status, body)| CanvasHttpResponse { status, body })
            .collect();
        Self {
            responses: RefCell::new(queue),
            requests: RefCell::new(Vec::new()),
        }
    }

    fn requests(&self) -> Vec<RecordedRequest> {
        self.requests.borrow().clone()
    }
}

impl CanvasApiTransport for MockApi {
    fn send(
        &self,
        method: &'static str,
        path: &str,
        body: Option<&Value>,
    ) -> Result<CanvasHttpResponse, String> {
        self.requests.borrow_mut().push(RecordedRequest {
            method: method.to_string(),
            path: path.to_string(),
            body: body.cloned(),
        });
        self.responses
            .borrow_mut()
            .pop_front()
            .ok_or_else(|| format!("Unexpected request: {method} {path}"))
    }
}

fn parse_canvas(args: &[&str]) -> CanvasAction {
    let cli = Cli::try_parse_from(args).expect("parse domios canvas command");
    match cli.command {
        Commands::Canvas { action } => action,
        _ => panic!("expected Commands::Canvas"),
    }
}

fn sample_envelope(revision: u64, items: Value) -> Value {
    json!({
        "id": "brd_a1b2c3d4",
        "scope": { "kind": "team", "team_id": "team_1" },
        "revision": revision,
        "board": {
            "format": "domios.canvas/2",
            "title": "Design review",
            "revision": revision,
            "regions": [
                {
                    "id": "backend",
                    "name": "Backend",
                    "owner_tab_id": "tab_1",
                    "owner_label": "Nora",
                    "x": 0.0,
                    "y": 0.0,
                    "w": 960.0,
                    "h": 640.0
                }
            ],
            "items": items,
            "views": []
        }
    })
}

#[test]
fn preserves_existing_canvas_focus_and_filter_subcommands_verbatim() {
    match parse_canvas(&["domios", "canvas", "focus", "--task", "task_42"]) {
        CanvasAction::Focus { task, tab, plan } => {
            assert_eq!(task.as_deref(), Some("task_42"));
            assert!(tab.is_none());
            assert!(plan.is_none());
        }
        _ => panic!("expected Focus"),
    }
    match parse_canvas(&["domios", "canvas", "filter", "--facet", "area:layout"]) {
        CanvasAction::Filter { facet } => assert_eq!(facet, "area:layout"),
        _ => panic!("expected Filter"),
    }
    assert!(
        Cli::try_parse_from(["domios", "canvas", "focus", "--task", "t1", "--tab", "tab1"])
            .is_err()
    );
}

#[test]
fn create_with_open_posts_board_then_launches_and_focuses_canvas_app() {
    let action = parse_canvas(&[
        "domios",
        "canvas",
        "create",
        "--title",
        "Design review",
        "--scope",
        "team",
        "--team",
        "team_1",
        "--open",
    ]);
    let api = MockApi::with_responses(vec![
        (201, sample_envelope(0, json!([]))),
        (
            200,
            json!({
                "app_id": "app_11223344",
                "reused": false,
                "instance": {
                    "scope": { "kind": "team", "team_id": "team_1" },
                    "serve_url": "http://127.0.0.1:49001/apps/app_11223344/index.html"
                }
            }),
        ),
    ]);

    let result = execute_board_action(&api, &action).expect("create --open succeeds");
    let reqs = api.requests();
    assert_eq!(reqs.len(), 2);
    assert_eq!(reqs[0].method, "POST");
    assert_eq!(reqs[0].path, "/api/canvas/boards");
    assert_eq!(
        reqs[0].body,
        Some(json!({
            "title": "Design review",
            "scope": { "kind": "team", "team_id": "team_1" }
        }))
    );
    assert_eq!(reqs[1].path, "/api/apps/open-link");
    assert_eq!(
        reqs[1].body,
        Some(json!({
            "slug": "canvas",
            "object": "brd_a1b2c3d4",
            "scope": { "kind": "team", "team_id": "team_1" }
        }))
    );

    let human = render_human(&action, &result).join("\n");
    assert!(human.contains("board_id: brd_a1b2c3d4"), "{human}");
    assert!(human.contains("revision: 0"), "{human}");
    assert!(human.contains("app_id: app_11223344"), "{human}");

    let encoded: Value =
        serde_json::from_str(&crate::cmd::output::encode(&result).unwrap()).unwrap();
    assert_eq!(encoded["result"]["id"], "brd_a1b2c3d4");
    assert_eq!(encoded["result"]["app_id"], "app_11223344");
}

#[test]
fn open_reuses_already_running_canvas_app_and_focuses_requested_board() {
    let action = parse_canvas(&["domios", "canvas", "open", "brd_a1b2c3d4"]);
    let api = MockApi::with_responses(vec![
        (200, sample_envelope(3, json!([]))),
        (200, json!({ "app_id": "app_existing1", "reused": true })),
    ]);

    let result = execute_board_action(&api, &action).expect("open reuses existing app");
    assert_eq!(result["app_id"], "app_existing1");
    assert_eq!(result["board_id"], "brd_a1b2c3d4");
    assert_eq!(result["reused"], true);

    let human = render_human(&action, &result).join("\n");
    assert!(human.contains("app_id: app_existing1"), "{human}");
    assert!(human.contains("board_id: brd_a1b2c3d4"), "{human}");
    assert!(human.contains("revision: 3"), "{human}");
}

#[test]
fn boards_lists_visible_boards_with_scope_filters_and_readable_table() {
    let action = parse_canvas(&[
        "domios", "canvas", "boards", "--scope", "team", "--team", "team_1",
    ]);
    let api = MockApi::with_responses(vec![(
        200,
        json!({
            "boards": [
                {
                    "id": "brd_a1b2c3d4",
                    "title": "Design review",
                    "scope": { "kind": "team", "team_id": "team_1" },
                    "revision": 4,
                    "item_count": 3,
                    "region_count": 2,
                    "updated_at": 100
                }
            ]
        }),
    )]);

    let result = execute_board_action(&api, &action).expect("boards succeeds");
    assert_eq!(
        api.requests()[0].path,
        "/api/canvas/boards?scope=team&team_id=team_1"
    );
    let human = render_human(&action, &result).join("\n");
    assert!(human.contains("BOARD_ID"), "{human}");
    assert!(human.contains("brd_a1b2c3d4"), "{human}");
    assert!(human.contains("team:team_1"), "{human}");
    assert!(human.contains("r4"), "{human}");
    assert!(human.contains("Design review"), "{human}");
}

#[test]
fn region_claims_named_frame_and_prints_region_and_author() {
    let action = parse_canvas(&[
        "domios",
        "canvas",
        "region",
        "brd_a1b2c3d4",
        "--name",
        "Backend",
        "--x",
        "-120",
        "--y",
        "40",
        "--w",
        "960",
        "--h",
        "640",
    ]);
    let api = MockApi::with_responses(vec![(
        200,
        json!({
            "id": "brd_a1b2c3d4",
            "scope": { "kind": "team", "team_id": "team_1" },
            "revision": 2,
            "region": {
                "id": "backend",
                "name": "Backend",
                "owner_tab_id": "tab_1",
                "owner_label": "Nora",
                "x": -120.0,
                "y": 40.0,
                "w": 960.0,
                "h": 640.0
            },
            "board": sample_envelope(2, json!([]))["board"]
        }),
    )]);

    let result = execute_board_action(&api, &action).expect("region succeeds");
    let req = &api.requests()[0];
    assert_eq!(req.method, "POST");
    assert_eq!(req.path, "/api/canvas/boards/brd_a1b2c3d4/regions/claim");
    assert_eq!(
        req.body,
        Some(json!({ "name": "Backend", "x": -120.0, "y": 40.0, "w": 960.0, "h": 640.0 }))
    );

    let human = render_human(&action, &result).join("\n");
    assert!(human.contains("board_id: brd_a1b2c3d4"), "{human}");
    assert!(human.contains("revision: 2"), "{human}");
    assert!(human.contains("region: backend (Backend)"), "{human}");
    assert!(human.contains("author: Nora"), "{human}");
}

#[test]
fn add_fetches_revision_when_omitted_and_supports_all_item_kinds() {
    let note_action = parse_canvas(&[
        "domios",
        "canvas",
        "add",
        "brd_a1b2c3d4",
        "--kind",
        "note",
        "--id",
        "note-1",
        "--title",
        "Summary",
        "--region",
        "backend",
        "--markdown",
        "**Done**",
    ]);
    let added_env = sample_envelope(
        5,
        json!([{
            "id": "note-1",
            "kind": "note",
            "title": "Summary",
            "markdown": "**Done**",
            "region": "backend",
            "author": { "tab_id": "tab_1", "label": "Nora" }
        }]),
    );
    let api = MockApi::with_responses(vec![(200, sample_envelope(4, json!([]))), (200, added_env)]);

    let result = execute_board_action(&api, &note_action).expect("add note succeeds");
    let reqs = api.requests();
    assert_eq!(reqs.len(), 2);
    assert_eq!(reqs[0].method, "GET");
    assert_eq!(reqs[0].path, "/api/canvas/boards/brd_a1b2c3d4");
    assert_eq!(reqs[1].method, "POST");
    assert_eq!(reqs[1].path, "/api/canvas/boards/brd_a1b2c3d4/ops");
    assert_eq!(reqs[1].body.as_ref().unwrap()["expected_revision"], 4);
    assert_eq!(reqs[1].body.as_ref().unwrap()["ops"][0]["op"], "add_item");
    assert_eq!(
        reqs[1].body.as_ref().unwrap()["ops"][0]["region"],
        "backend"
    );

    let human = render_human(&note_action, &result).join("\n");
    for token in [
        "board_id: brd_a1b2c3d4",
        "revision: 5",
        "item_id: note-1",
        "region: backend",
        "author: Nora",
    ] {
        assert!(human.contains(token), "missing {token} in {human}");
    }

    // Explicit --revision skips GET and covers compare + model3d media flags.
    let compare_action = parse_canvas(&[
        "domios",
        "canvas",
        "add",
        "brd_a1b2c3d4",
        "--kind",
        "compare",
        "--before",
        "/abs/a.png",
        "--after",
        "/abs/b.png",
        "--label",
        "V1 vs V2",
        "--meta",
        "1280x720",
        "--revision",
        "5",
    ]);
    let api2 = MockApi::with_responses(vec![(200, sample_envelope(6, json!([])))]);
    execute_board_action(&api2, &compare_action).expect("compare add succeeds");
    assert_eq!(api2.requests().len(), 1);
    assert_eq!(
        api2.requests()[0].body.as_ref().unwrap()["expected_revision"],
        5
    );
    assert_eq!(
        api2.requests()[0].body.as_ref().unwrap()["ops"][0]["item"]["kind"],
        "compare"
    );

    let model_action = parse_canvas(&[
        "domios",
        "canvas",
        "add",
        "brd_a1b2c3d4",
        "--kind",
        "model3d",
        "--src",
        "/abs/hero.glb",
        "--poster",
        "/abs/hero.png",
        "--clip",
        "Idle",
        "--revision",
        "6",
    ]);
    let api3 = MockApi::with_responses(vec![(200, sample_envelope(7, json!([])))]);
    execute_board_action(&api3, &model_action).expect("model3d add succeeds");
    let reqs3 = api3.requests();
    let item = &reqs3[0].body.as_ref().unwrap()["ops"][0]["item"];
    assert_eq!(item["kind"], "model3d");
    assert_eq!(item["poster"], "/abs/hero.png");
    assert_eq!(item["clip"], "Idle");
}

#[test]
fn move_update_remove_list_and_export_round_trip() {
    // Move with explicit revision.
    let move_action = parse_canvas(&[
        "domios",
        "canvas",
        "move",
        "brd_a1b2c3d4",
        "item-1",
        "--x",
        "120",
        "--y",
        "80",
        "--w",
        "640",
        "--h",
        "400",
        "--revision",
        "3",
    ]);
    let moved_env = sample_envelope(
        4,
        json!([{
            "id": "item-1",
            "kind": "image",
            "src": "/abs/a.png",
            "region": "backend",
            "author": { "label": "Nora" }
        }]),
    );
    let api = MockApi::with_responses(vec![(200, moved_env.clone())]);
    let moved = execute_board_action(&api, &move_action).expect("move succeeds");
    assert_eq!(
        api.requests()[0].body,
        Some(json!({
            "expected_revision": 3,
            "ops": [{ "op": "move_item", "id": "item-1", "x": 120.0, "y": 80.0, "w": 640.0, "h": 400.0 }]
        }))
    );
    let move_human = render_human(&move_action, &moved).join("\n");
    assert!(move_human.contains("moved") && move_human.contains("item_id: item-1"));

    // Update with --src and --title.
    let update_action = parse_canvas(&[
        "domios",
        "canvas",
        "update",
        "brd_a1b2c3d4",
        "item-1",
        "--title",
        "Hero v2",
        "--src",
        "/abs/v2.png",
        "--revision",
        "4",
    ]);
    let api_upd = MockApi::with_responses(vec![(
        200,
        sample_envelope(5, moved_env["board"]["items"].clone()),
    )]);
    let updated = execute_board_action(&api_upd, &update_action).expect("update succeeds");
    assert_eq!(
        api_upd.requests()[0].body,
        Some(json!({
            "expected_revision": 4,
            "ops": [{ "op": "update_item", "id": "item-1", "title": "Hero v2", "src": "/abs/v2.png" }]
        }))
    );
    let upd_human = render_human(&update_action, &updated).join("\n");
    assert!(upd_human.contains("updated") && upd_human.contains("revision: 5"));

    // Remove.
    let remove_action = parse_canvas(&[
        "domios",
        "canvas",
        "remove",
        "brd_a1b2c3d4",
        "item-1",
        "--revision",
        "5",
    ]);
    let api_rm = MockApi::with_responses(vec![(200, sample_envelope(6, json!([])))]);
    let removed = execute_board_action(&api_rm, &remove_action).expect("remove succeeds");
    let rm_human = render_human(&remove_action, &removed).join("\n");
    assert!(rm_human.contains("removed") && rm_human.contains("item_id: item-1"));

    // List with --region filter.
    let list_action = parse_canvas(&[
        "domios",
        "canvas",
        "list",
        "brd_a1b2c3d4",
        "--region",
        "backend",
    ]);
    let api_list = MockApi::with_responses(vec![(
        200,
        sample_envelope(
            6,
            json!([
                { "id": "item-1", "kind": "image", "title": "Hero", "region": "backend", "author": { "label": "Nora" } },
                { "id": "item-2", "kind": "note", "title": "Other", "region": "ui", "author": { "label": "Milo" } }
            ]),
        ),
    )]);
    let listed = execute_board_action(&api_list, &list_action).expect("list succeeds");
    assert_eq!(listed["board"]["items"].as_array().unwrap().len(), 1);
    assert_eq!(listed["board"]["items"][0]["id"], "item-1");
    let list_human = render_human(&list_action, &listed).join("\n");
    assert!(list_human.contains("item-1") && !list_human.contains("item-2"));
    assert!(list_human.contains("Nora"));

    // Export writes standalone domios.canvas/2 JSON to --out.
    let dir = tempfile::tempdir().expect("tempdir");
    let out_path = dir.path().join("snapshot.canvas.json");
    let out_str = out_path.to_string_lossy().to_string();
    let export_action = parse_canvas(&[
        "domios",
        "canvas",
        "export",
        "brd_a1b2c3d4",
        "--out",
        &out_str,
    ]);
    let raw_v2 = "{\n  \"format\": \"domios.canvas/2\",\n  \"revision\": 6,\n  \"items\": []\n}";
    let api_exp = MockApi::with_raw(vec![(200, raw_v2.to_string())]);
    let exported = execute_board_action(&api_exp, &export_action).expect("export succeeds");
    assert_eq!(std::fs::read_to_string(&out_path).unwrap(), raw_v2);
    assert_eq!(exported["revision"], 6);
    let exp_human = render_human(&export_action, &exported).join("\n");
    assert!(exp_human.contains("exported") && exp_human.contains("revision: 6"));
}

#[test]
fn http_400_403_404_409_produce_single_sentence_errors_and_typed_json_envelopes() {
    // 409 revision conflict names current revision.
    let conflict = format_canvas_http_error(
        409,
        r#"{"error":"revision_conflict","current_revision":9,"message":"Board is at revision 9, not 4."}"#,
        Some("brd_a1b2c3d4"),
        Some(4),
    );
    assert_eq!(conflict.message.lines().count(), 1, "{}", conflict.message);
    assert!(conflict.message.contains("9"), "{}", conflict.message);
    assert!(conflict.message.contains("4"), "{}", conflict.message);
    assert_eq!(
        classify(&conflict.message, conflict.code, conflict.data.as_ref()),
        ErrorCode::Conflict
    );

    // 403 region owned by another tab.
    let region_forbidden = format_canvas_http_error(
        403,
        r#"{"error":"region_owned_by_another_tab","owner_label":"Milo","message":"Region 'UI' is owned by Milo and cannot be modified by another tab."}"#,
        Some("brd_a1b2c3d4"),
        None,
    );
    assert_eq!(region_forbidden.message.lines().count(), 1);
    assert!(region_forbidden.message.contains("Milo"));
    assert_eq!(
        classify(
            &region_forbidden.message,
            region_forbidden.code,
            region_forbidden.data.as_ref()
        ),
        ErrorCode::Refused
    );

    // 404 board not found.
    let not_found = format_canvas_http_error(
        404,
        r#"{"error":"not_found","message":"Canvas board 'brd_missing' not found"}"#,
        Some("brd_missing"),
        None,
    );
    assert_eq!(not_found.message.lines().count(), 1);
    assert!(not_found.message.ends_with('.'));
    assert_eq!(
        classify(&not_found.message, not_found.code, not_found.data.as_ref()),
        ErrorCode::NotFound
    );

    // 400 bad request.
    let bad = format_canvas_http_error(
        400,
        r#"{"error":"invalid_request","message":"Item requires a kind"}"#,
        Some("brd_a1b2c3d4"),
        None,
    );
    assert_eq!(bad.message.lines().count(), 1);
    assert_eq!(
        classify(&bad.message, bad.code, bad.data.as_ref()),
        ErrorCode::InvalidArgument
    );

    // Verify --json error envelope renders cleanly on stdout with empty stderr.
    let mut out = Vec::new();
    let mut err = Vec::new();
    write_cli_error(true, &conflict, &mut out, &mut err);
    assert!(err.is_empty());
    let envelope: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(envelope["ok"], false);
    assert_eq!(envelope["error"]["code"], "conflict");
    assert!(envelope["error"]["message"].as_str().unwrap().contains("9"));
    assert!(envelope["error"]["hint"]
        .as_str()
        .unwrap()
        .contains("--revision 9"));
}

#[test]
fn layout_error_renders_affected_ids_and_positions_without_changing_json() {
    let body = json!({
        "error": "unsatisfiable",
        "message": "required constraints conflict",
        "positions": [
            {"source": "rules.vfl", "line": 3, "column": 7},
            {"source": "--line 2", "line": 1, "column": 4}
        ],
        "item_ids": ["note-2", "note-1"]
    });
    let original = format_canvas_http_error(400, &body.to_string(), Some("board"), None);
    let mut out = Vec::new();
    let mut stderr = Vec::new();
    let human = prepare_canvas_error(false, original.clone());
    write_cli_error(false, &human, &mut out, &mut stderr);
    assert!(out.is_empty());
    assert_eq!(String::from_utf8(stderr).unwrap(), "Error: required constraints conflict. (rules.vfl:3:7, --line 2:1:4) (items: note-2, note-1)\n");

    let mut expected_json = Vec::new();
    let mut stderr = Vec::new();
    write_cli_error(true, &original, &mut expected_json, &mut stderr);
    let mut actual_json = Vec::new();
    write_cli_error(
        true,
        &prepare_canvas_error(true, original.clone()),
        &mut actual_json,
        &mut stderr,
    );
    assert!(stderr.is_empty());
    assert_eq!(actual_json, expected_json);
    let envelope: Value = serde_json::from_slice(&actual_json).unwrap();
    assert_eq!(envelope["result"]["positions"], body["positions"]);
    assert_eq!(envelope["result"]["item_ids"], body["item_ids"]);

    let empty = format_canvas_http_error(
        400,
        r#"{"error":"unsatisfiable","message":"conflict","positions":[],"item_ids":[]}"#,
        None,
        None,
    );
    assert_eq!(prepare_canvas_error(false, empty).message, "conflict.");

    let ids_only = format_canvas_http_error(
        400,
        r#"{"error":"unsatisfiable","message":"conflict","positions":[],"item_ids":["a"]}"#,
        None,
        None,
    );
    assert_eq!(
        prepare_canvas_error(false, ids_only).message,
        "conflict. (items: a)"
    );
    let positions_only = format_canvas_http_error(
        400,
        r#"{"error":"unsatisfiable","message":"conflict","positions":[{"source":"rules","line":1,"column":2}],"item_ids":[]}"#,
        None,
        None,
    );
    assert_eq!(
        prepare_canvas_error(false, positions_only).message,
        "conflict. (rules:1:2)"
    );
}

#[test]
fn cli_validation_rejects_missing_kind_payloads_and_bad_export_paths_in_one_sentence() {
    let api = MockApi::with_responses(vec![]);
    let missing_md = parse_canvas(&["domios", "canvas", "add", "brd_1", "--kind", "note"]);
    let err = execute_board_action(&api, &missing_md).unwrap_err();
    assert_eq!(err.message.lines().count(), 1);
    assert!(err.message.contains("--markdown"));

    let rel_src = parse_canvas(&[
        "domios",
        "canvas",
        "add",
        "brd_1",
        "--kind",
        "image",
        "--src",
        "rel/pic.png",
    ]);
    let err = execute_board_action(&api, &rel_src).unwrap_err();
    assert!(err.message.contains("absolute"));

    let empty_update = parse_canvas(&["domios", "canvas", "update", "brd_1", "item-1"]);
    let err = execute_board_action(&api, &empty_update).unwrap_err();
    assert!(err.message.contains("--title"));

    let bad_export = parse_canvas(&[
        "domios",
        "canvas",
        "export",
        "brd_1",
        "--out",
        "/abs/board.json",
    ]);
    let err = execute_board_action(&api, &bad_export).unwrap_err();
    assert!(err.message.contains(".canvas.json"));
}

#[test]
fn canvas_help_contains_concrete_examples_for_every_board_verb() {
    let root = Cli::command();
    let canvas_cmd = root
        .get_subcommands()
        .find(|c| c.get_name() == "canvas")
        .expect("canvas subcommand exists");
    let top_help = canvas_cmd.clone().render_long_help().to_string();
    assert!(top_help.contains("domios canvas create"), "{top_help}");
    assert!(top_help.contains("focus"), "{top_help}");
    assert!(top_help.contains("filter"), "{top_help}");

    for verb in [
        "create", "open", "boards", "region", "add", "move", "update", "remove", "list", "view",
        "export",
    ] {
        let sub = canvas_cmd
            .get_subcommands()
            .find(|c| c.get_name() == verb)
            .unwrap_or_else(|| panic!("missing canvas subcommand {verb}"));
        let help = sub.clone().render_long_help().to_string();
        assert!(
            help.contains(&format!("domios canvas {verb}")),
            "canvas {verb} --help missing concrete example:\n{help}"
        );
    }
}

#[test]
fn canvas_core_app_manifest_declares_registry_metadata_and_projects_in_capabilities() {
    let manifest_path = std::path::PathBuf::from(crate::test_support::fixture_manifest_dir())
        .join("../apps/canvas/domios-app.json");
    let raw = std::fs::read_to_string(&manifest_path).expect("read apps/canvas/domios-app.json");
    let manifest: Value = serde_json::from_str(&raw).expect("valid JSON manifest");

    assert_eq!(manifest["slug"], "canvas");
    assert_eq!(manifest["audience"], "managers");
    assert_eq!(manifest["cli"]["command"], "domios canvas");
    assert_eq!(manifest["cli"]["help"], "domios canvas --help");
    assert_eq!(manifest["skill"], "canvas");
    let when = manifest["when"].as_array().expect("when array");
    assert!(!when.is_empty(), "when triggers must be populated");
    assert!(
        manifest["description"]
            .as_str()
            .expect("description")
            .chars()
            .count()
            <= 67,
        "description fits untruncated inside the 200-char manager prompt line"
    );

    let capabilities = crate::cmd::capabilities::render(&json!({
        "methods": ["system.identify"],
        "plugins": [],
        "apps": [{
            "slug": manifest["slug"],
            "title": manifest["title"],
            "description": manifest["description"],
            "core": true,
            "audience": manifest["audience"],
            "when": manifest["when"],
            "installed_scopes": ["general"],
            "running": [],
            "cli": manifest["cli"],
            "skill": manifest["skill"],
            "editable": false,
            "fork_hint": "domios app fork canvas",
            "launch": "domios app launch canvas --scope team|general|tab"
        }]
    }));
    let line = capabilities
        .lines()
        .find(|l| l.starts_with("app canvas (Canvas)"))
        .expect("canvas projected in capabilities");
    assert!(
        line.contains("core (fork to modify: `domios app fork canvas`)"),
        "{line}"
    );
    assert!(line.contains("when: "), "{line}");
    assert!(
        line.contains("cli: `domios canvas` (help: `domios canvas --help`)"),
        "{line}"
    );
    assert!(line.contains("skill: canvas"), "{line}");
}

#[test]
fn canvas_skill_md_follows_eight_section_shape_and_every_named_verb_exists() {
    let manifest_dir = std::path::PathBuf::from(crate::test_support::fixture_manifest_dir());
    let skill_text = std::fs::read_to_string(manifest_dir.join("../apps/canvas/SKILL.md"))
        .expect("read apps/canvas/SKILL.md");
    let manifest_raw = std::fs::read_to_string(manifest_dir.join("../apps/canvas/domios-app.json"))
        .expect("read apps/canvas/domios-app.json");
    let manifest: Value = serde_json::from_str(&manifest_raw).expect("valid manifest JSON");

    for heading in [
        "## 1.", "## 2.", "## 3.", "## 4.", "## 5.", "## 6.", "## 7.", "## 8.",
    ] {
        assert!(
            skill_text.contains(heading),
            "apps/canvas/SKILL.md missing section {heading}"
        );
    }
    for phrase in manifest["when"]
        .as_array()
        .expect("when array")
        .iter()
        .filter_map(Value::as_str)
    {
        assert!(
            skill_text.contains(phrase),
            "apps/canvas/SKILL.md section 2 missing manifest when trigger: {phrase}"
        );
    }

    let root = Cli::command();
    let canvas_cmd = root
        .get_subcommands()
        .find(|c| c.get_name() == "canvas")
        .expect("canvas command");
    let live_verbs: std::collections::HashSet<&str> = canvas_cmd
        .get_subcommands()
        .filter(|c| c.get_name() != "help")
        .map(|c| c.get_name())
        .collect();

    let re = regex::Regex::new(r"\bdomios canvas ([a-z][a-z0-9-]*)").unwrap();
    let mut named_verbs = std::collections::HashSet::new();
    for cap in re.captures_iter(&skill_text) {
        let verb = cap.get(1).unwrap().as_str();
        assert!(
            live_verbs.contains(verb),
            "apps/canvas/SKILL.md references unknown `domios canvas {verb}` verb (live: {live_verbs:?})"
        );
        named_verbs.insert(verb.to_string());
    }
    for required in [
        "create", "open", "boards", "region", "add", "move", "update", "remove", "list", "view",
        "export", "focus", "filter",
    ] {
        assert!(
            named_verbs.contains(required),
            "apps/canvas/SKILL.md must document `domios canvas {required}`"
        );
    }
}

#[test]
fn app_docs_verb_parses_cleanly() {
    let cli = Cli::try_parse_from(["domios", "app", "docs", "canvas"]).expect("parse app docs");
    match cli.command {
        Commands::App {
            action: crate::args::app::AppAction::Docs { slug },
        } => assert_eq!(slug, "canvas"),
        _ => panic!("expected Commands::App(AppAction::Docs)"),
    }
}

#[test]
fn layout_sources_keep_interleaved_order_and_preview_service_documents() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("layout.txt");
    std::fs::write(&path, "V:|-[a]\n\nV:|-[b]\n").unwrap();
    let path_text = path.to_str().unwrap();
    let args = vec![
        "domios",
        "canvas",
        "layout",
        "brd_a1b2c3d4",
        "--region",
        "backend",
        "--line",
        "H:|-[a]",
        "--file",
        path_text,
        "--line",
        "H:|-[b]",
        "--dry-run",
        "--expect-rev",
        "4",
    ];
    let action = parse_canvas(&args);
    let before = sample_envelope(4, json!([]));
    let after = sample_envelope(5, json!([]));
    let api = MockApi::with_responses(vec![(
        200,
        json!({"id":"brd_a1b2c3d4", "scope":before["scope"], "revision":5, "before":before["board"], "board":after["board"], "ops":[]}),
    )]);
    let argv: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
    let result = layout::execute_layout(&api, &action, &argv).unwrap();
    let requests = api.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].path, "/api/canvas/boards/brd_a1b2c3d4/layout");
    assert_eq!(
        requests[0].body.as_ref().unwrap()["sources"],
        json!([
            {"label":"--line 1","line":1,"text":"H:|-[a]"},
            {"label":path_text,"line":1,"text":"V:|-[a]"},
            {"label":path_text,"line":2,"text":""},
            {"label":path_text,"line":3,"text":"V:|-[b]"},
            {"label":"--line 2","line":1,"text":"H:|-[b]"}
        ])
    );
    assert!(result["before_view"]["lines"].is_array());
    assert!(result["after_view"]["lines"].is_array());
    let human = render_human(&action, &result).join("\n");
    assert!(
        human.contains("BEFORE:") && human.contains("AFTER:") && human.contains("PROPOSED OPS:")
    );
}

#[test]
fn region_create_retries_only_revision_conflicts_and_preserves_placement() {
    let action = parse_canvas(&[
        "domios",
        "canvas",
        "region",
        "brd_a1b2c3d4",
        "--create",
        "media",
        "--place",
        "right-of:design gap:80",
    ]);
    let api = MockApi::with_responses(vec![
        (200, sample_envelope(4, json!([]))),
        (
            409,
            json!({"error":"revision_conflict","current_revision":5}),
        ),
        (200, sample_envelope(5, json!([]))),
        (
            200,
            json!({"id":"brd_a1b2c3d4","revision":6,"region":{"id":"media"}}),
        ),
    ]);
    execute_board_action(&api, &action).unwrap();
    let requests = api.requests();
    assert_eq!(requests.len(), 4);
    assert_eq!(
        requests[1].body.as_ref().unwrap()["place"],
        json!({"relation":"right_of","region_id":"design","gap":80.0})
    );
    assert_eq!(requests[1].body.as_ref().unwrap()["expected_revision"], 4);
    assert_eq!(requests[3].body.as_ref().unwrap()["expected_revision"], 5);
}

#[test]
fn baseline_set_and_clear_are_sent_in_the_same_item_operation() {
    for (args, expected) in [
        (
            vec![
                "domios",
                "canvas",
                "add",
                "brd_a1b2c3d4",
                "--kind",
                "note",
                "--markdown",
                "text",
                "--baseline",
                "24",
                "--revision",
                "4",
            ],
            json!(24.0),
        ),
        (
            vec![
                "domios",
                "canvas",
                "move",
                "brd_a1b2c3d4",
                "note-1",
                "--x",
                "0",
                "--y",
                "0",
                "--h",
                "10",
                "--clear-baseline",
                "--revision",
                "4",
            ],
            Value::Null,
        ),
        (
            vec![
                "domios",
                "canvas",
                "update",
                "brd_a1b2c3d4",
                "note-1",
                "--baseline",
                "12",
                "--revision",
                "4",
            ],
            json!(12.0),
        ),
    ] {
        let action = parse_canvas(&args);
        let api = MockApi::with_responses(vec![(200, sample_envelope(5, json!([])))]);
        execute_board_action(&api, &action).unwrap();
        let body = api.requests()[0].body.clone().unwrap();
        let op = &body["ops"][0];
        let actual = if op["op"] == "add_item" {
            &op["item"]["baseline"]
        } else {
            &op["baseline"]
        };
        assert_eq!(actual, &expected);
    }
}

#[test]
fn layout_reapply_omits_saved_settings_and_preserves_positioned_errors() {
    let args = vec![
        "domios",
        "canvas",
        "layout",
        "brd_a1b2c3d4",
        "--region",
        "backend",
        "--reapply",
        "--force",
        "--expect-rev",
        "4",
    ];
    let action = parse_canvas(&args);
    let api = MockApi::with_responses(vec![(
        422,
        json!({"error":"ambiguous", "message":"Unresolved geometry", "positions":[{"source":"rules.vfl", "line":3, "column":7}], "item_ids":["note-1"]}),
    )]);
    let argv: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
    let error = layout::execute_layout(&api, &action, &argv).unwrap_err();
    assert!(error.message.contains("rules.vfl:3:7"));
    assert_eq!(error.data.unwrap()["item_ids"], json!(["note-1"]));
    let body = api.requests()[0].body.clone().unwrap();
    assert_eq!(body["reapply"], true);
    assert_eq!(body["force"], true);
    for key in ["sources", "frame", "default_gap", "distribute_equal"] {
        assert!(body.get(key).is_none(), "unexpected reapply field {key}");
    }
}

#[test]
fn region_create_with_explicit_revision_never_retries_conflict() {
    let action = parse_canvas(&[
        "domios",
        "canvas",
        "region",
        "brd_a1b2c3d4",
        "--create",
        "media",
        "--revision",
        "4",
    ]);
    let api = MockApi::with_responses(vec![(
        409,
        json!({"error":"revision_conflict", "current_revision":5}),
    )]);
    assert!(execute_board_action(&api, &action).is_err());
    assert_eq!(api.requests().len(), 1);
}

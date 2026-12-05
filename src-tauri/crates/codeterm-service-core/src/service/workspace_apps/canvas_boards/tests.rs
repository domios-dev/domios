use std::fs;
use std::sync::Arc;

use axum::body::to_bytes;
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use codeterm_local_preview::artifact_directive::CANVAS_OLD_FORMAT_MESSAGE;
use codeterm_types::team::Team;
use serde_json::json;

use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::test_fixture::ServiceFixture;

struct TestEnv {
    fixture: ServiceFixture,
    general_tab: String,
    team_a_id: String,
    tab_a1: String,
    tab_a2: String,
    tab_b1: String,
}

fn setup_env() -> TestEnv {
    let mut mux = MultiplexerState::empty();
    let gen_ws = mux.create_workspace("General".into(), None);
    mux.set_workspace_protected(&gen_ws.id, true);
    let general_tab = mux.create_tab(&gen_ws.id).expect("general tab");
    if let Some(t) = mux.get_tab_mut(&general_tab) {
        t.title = "GeneralAgent".into();
    }

    let ws_a = mux.create_workspace("Alpha".into(), None);
    let team_a = Team::new(&ws_a.id, 1);
    let team_a_id = team_a.id.clone();
    mux.upsert_team(team_a);
    let tab_a1 = mux.create_tab(&ws_a.id).expect("tab a1");
    let tab_a2 = mux.create_tab(&ws_a.id).expect("tab a2");
    if let Some(t) = mux.get_tab_mut(&tab_a1) {
        t.title = "Alice".into();
        t.team_id = Some(team_a_id.clone());
    }
    if let Some(t) = mux.get_tab_mut(&tab_a2) {
        t.title = "Bob".into();
        t.team_id = Some(team_a_id.clone());
    }

    let ws_b = mux.create_workspace("Beta".into(), None);
    let team_b = Team::new(&ws_b.id, 2);
    let team_b_id = team_b.id.clone();
    mux.upsert_team(team_b);
    let tab_b1 = mux.create_tab(&ws_b.id).expect("tab b1");
    if let Some(t) = mux.get_tab_mut(&tab_b1) {
        t.title = "Mallory".into();
        t.team_id = Some(team_b_id);
    }

    let fixture = ServiceFixture::new(mux);
    TestEnv {
        fixture,
        general_tab,
        team_a_id,
        tab_a1,
        tab_a2,
        tab_b1,
    }
}

#[test]
fn refuses_legacy_v1_unknown_version_missing_format_and_malformed_json_calmly() {
    let env = setup_env();
    let svc = &env.fixture.service;
    let dir = storage::scope_storage_dir(&svc.agent_pad_data_dir, &AppScope::General).unwrap();
    fs::create_dir_all(&dir).unwrap();

    let bad_cases = [
        (
            "legacy-v1",
            r#"{"format":"domios.canvas/1","title":"Old","items":[{"kind":"note","markdown":"hi"}]}"#,
        ),
        (
            "unknown-v99",
            r#"{"format":"domios.canvas/99","items":[{"kind":"note","markdown":"hi"}]}"#,
        ),
        (
            "missing-format",
            r#"{"title":"No header","items":[{"kind":"note","markdown":"hi"}]}"#,
        ),
        ("malformed-json", r#"{"format":"domios.canvas/2","items":["#),
    ];

    for (id, payload) in bad_cases {
        fs::write(dir.join(format!("{id}.canvas.json")), payload).unwrap();
        let err = svc
            .canvas_boards()
            .get_board(svc, &CanvasCaller::Owner, id, Some(&AppScope::General))
            .expect_err(id);
        match err {
            CanvasBoardError::OldFormat(msg) => assert_eq!(msg, CANVAS_OLD_FORMAT_MESSAGE, "{id}"),
            other => panic!("expected OldFormat for {id}, got {other:?}"),
        }
    }

    // Listing never crashes when unreadable/v1 files sit in storage.
    let list = svc
        .canvas_boards()
        .list_boards_for_scope(svc, &AppScope::General)
        .expect("list survives unreadable boards");
    assert_eq!(list.len(), 4);
    assert!(list.iter().all(|b| b.unreadable));
}

#[test]
fn stale_revision_returns_409_with_latest_board_and_zero_partial_writes() {
    let env = setup_env();
    let svc = &env.fixture.service;
    let alice = CanvasBoardsService::resolve_caller(svc, Some(&env.tab_a1)).unwrap();

    let created = svc
        .canvas_boards()
        .create_board(
            svc,
            &alice,
            CreateBoardRequest {
                id: Some("sprint".into()),
                title: Some("Sprint".into()),
                scope: Some(AppScope::Team {
                    team_id: env.team_a_id.clone(),
                }),
            },
        )
        .expect("create");
    assert_eq!(created.revision, 0);

    // Concurrent-style test: two threads race to write at revision 0; exactly one wins and the other gets 409.
    let svc_arc = svc.weak_self().upgrade().expect("live service arc");
    let svc_a = Arc::clone(&svc_arc);
    let svc_b = Arc::clone(&svc_arc);
    let bob = CanvasBoardsService::resolve_caller(svc, Some(&env.tab_a2)).unwrap();
    let alice_clone = alice.clone();
    let bob_clone = bob.clone();

    let t1 = std::thread::spawn(move || {
        svc_a.canvas_boards().apply_ops(
            &svc_a,
            &alice_clone,
            "sprint",
            None,
            None,
            ApplyOpsRequest {
                expected_revision: Some(0),
                ops: vec![CanvasBoardOp::AddItem {
                    item: json!({ "id": "a-note", "kind": "note", "markdown": "from Alice" }),
                    index: None,
                    region: None,
                }],
            },
        )
    });
    let t2 = std::thread::spawn(move || {
        svc_b.canvas_boards().apply_ops(
            &svc_b,
            &bob_clone,
            "sprint",
            None,
            None,
            ApplyOpsRequest {
                expected_revision: Some(0),
                ops: vec![CanvasBoardOp::AddItem {
                    item: json!({ "id": "b-note", "kind": "note", "markdown": "from Bob" }),
                    index: None,
                    region: None,
                }],
            },
        )
    });

    let r1 = t1.join().unwrap();
    let r2 = t2.join().unwrap();
    let (ok, conflict) = match (r1, r2) {
        (Ok(ok), Err(err)) | (Err(err), Ok(ok)) => (ok, err),
        other => panic!("expected one winner and one 409 conflict, got {other:?}"),
    };
    assert_eq!(ok.revision, 1);
    assert_eq!(ok.board.items.len(), 1);
    match conflict {
        CanvasBoardError::RevisionConflict {
            current_revision,
            board,
            ..
        } => {
            assert_eq!(current_revision, 1);
            assert_eq!(board.revision, 1);
            assert_eq!(board.items.len(), 1);
        }
        other => panic!("expected RevisionConflict, got {other:?}"),
    }

    // Multi-op batch where second op fails must leave revision & disk state untouched (zero partial writes).
    let batch_err = svc
        .canvas_boards()
        .apply_ops(
            svc,
            &alice,
            "sprint",
            None,
            None,
            ApplyOpsRequest {
                expected_revision: Some(1),
                ops: vec![
                    CanvasBoardOp::SetTitle {
                        title: Some("Should Not Persist".into()),
                    },
                    CanvasBoardOp::RemoveItem {
                        id: "nonexistent".into(),
                    },
                ],
            },
        )
        .expect_err("batch must fail");
    assert!(matches!(batch_err, CanvasBoardError::NotFound(_)));
    let after = svc
        .canvas_boards()
        .get_board(svc, &alice, "sprint", None)
        .unwrap();
    assert_eq!(after.revision, 1);
    assert_eq!(after.board.title.as_deref(), Some("Sprint"));
}

#[test]
fn enforces_authenticated_attribution_cross_agent_403_owner_override_and_auto_placement() {
    let env = setup_env();
    let svc = &env.fixture.service;
    let alice = CanvasBoardsService::resolve_caller(svc, Some(&env.tab_a1)).unwrap();
    let bob = CanvasBoardsService::resolve_caller(svc, Some(&env.tab_a2)).unwrap();
    let mallory = CanvasBoardsService::resolve_caller(svc, Some(&env.tab_b1)).unwrap();
    let general = CanvasBoardsService::resolve_caller(svc, Some(&env.general_tab)).unwrap();

    svc.canvas_boards()
        .create_board(
            svc,
            &alice,
            CreateBoardRequest {
                id: Some("collab".into()),
                title: Some("Collab".into()),
                scope: Some(AppScope::Team {
                    team_id: env.team_a_id.clone(),
                }),
            },
        )
        .unwrap();

    // Alice adds an item with a spoofed author -> daemon must overwrite author with Alice's authenticated identity
    // and auto-claim Alice's region.
    let r1 = svc
        .canvas_boards()
        .apply_ops(
            svc,
            &alice,
            "collab",
            None,
            None,
            ApplyOpsRequest {
                expected_revision: Some(0),
                ops: vec![CanvasBoardOp::AddItem {
                    item: json!({
                        "id": "n1",
                        "kind": "note",
                        "markdown": "Alice note",
                        "author": { "tab_id": "spoofed", "label": "Owner" }
                    }),
                    index: None,
                    region: None,
                }],
            },
        )
        .unwrap();
    assert_eq!(r1.board.regions.len(), 1);
    let alice_region = &r1.board.regions[0];
    assert_eq!(
        alice_region.owner_tab_id.as_deref(),
        Some(env.tab_a1.as_str())
    );
    assert_eq!(alice_region.owner_label.as_deref(), Some("Alice"));
    assert_eq!(r1.board.items[0]["author"]["tab_id"], json!(env.tab_a1));
    assert_eq!(r1.board.items[0]["author"]["label"], json!("Alice"));
    assert_eq!(r1.board.items[0]["region"], json!(alice_region.id));

    // Bob claims a region without coordinates -> auto-placed without overlapping Alice's region.
    let claimed = svc
        .canvas_boards()
        .claim_region(
            svc,
            &bob,
            "collab",
            None,
            None,
            ClaimRegionRequest {
                id: None,
                name: Some("Bob area".into()),
                x: None,
                y: None,
                w: None,
                h: None,
                color: None,
                expected_revision: Some(1),
            },
        )
        .unwrap();
    assert_eq!(claimed.revision, 2);
    assert!(!regions::regions_overlap(alice_region, &claimed.region));

    // Bob tries to mutate Alice's item -> 403 region_owned_by_another_tab naming Alice.
    let err = svc
        .canvas_boards()
        .apply_ops(
            svc,
            &bob,
            "collab",
            None,
            None,
            ApplyOpsRequest {
                expected_revision: Some(2),
                ops: vec![CanvasBoardOp::UpdateItem {
                    id: "n1".into(),
                    markdown: Some("hijack".into()),
                    html: None,
                    src: None,
                    title: None,
                    label: None,
                    meta: None,
                    region: None,
                    baseline: None,
                }],
            },
        )
        .expect_err("cross-agent write must be 403");
    match err {
        CanvasBoardError::RegionOwnedByAnotherTab {
            owner_label,
            message,
            ..
        } => {
            assert_eq!(owner_label, "Alice");
            assert!(message.contains("Alice"), "{message}");
        }
        other => panic!("expected RegionOwnedByAnotherTab, got {other:?}"),
    }

    // Bob tries to remove Alice's region -> 403 region_owned_by_another_tab.
    let rm_reg_err = svc
        .canvas_boards()
        .apply_ops(
            svc,
            &bob,
            "collab",
            None,
            None,
            ApplyOpsRequest {
                expected_revision: Some(2),
                ops: vec![CanvasBoardOp::RemoveRegion {
                    id: alice_region.id.clone(),
                }],
            },
        )
        .expect_err("cross-agent region removal must be 403");
    assert!(matches!(
        rm_reg_err,
        CanvasBoardError::RegionOwnedByAnotherTab { .. }
    ));

    // Owner UI overrides and updates Alice's item cleanly.
    let owner_edit = svc
        .canvas_boards()
        .apply_ops(
            svc,
            &CanvasCaller::Owner,
            "collab",
            None,
            None,
            ApplyOpsRequest {
                expected_revision: Some(2),
                ops: vec![CanvasBoardOp::UpdateItem {
                    id: "n1".into(),
                    markdown: Some("Owner refined".into()),
                    html: None,
                    src: None,
                    title: None,
                    label: None,
                    meta: None,
                    region: None,
                    baseline: None,
                }],
            },
        )
        .expect("owner override must succeed");
    assert_eq!(owner_edit.revision, 3);
    assert_eq!(
        owner_edit.board.items[0]["markdown"],
        json!("Owner refined")
    );

    // Foreign scope callers (Mallory in Team B, General tab) get 403 Forbidden.
    for foreign in [&mallory, &general] {
        let get_err = svc
            .canvas_boards()
            .get_board(svc, foreign, "collab", None)
            .expect_err("foreign scope read must be 403");
        assert!(matches!(get_err, CanvasBoardError::Forbidden(_)));
    }
}

#[tokio::test]
async fn board_media_streams_range_and_refuses_unreferenced_secret_and_html_svg() {
    let env = setup_env();
    let svc = env
        .fixture
        .service
        .weak_self()
        .upgrade()
        .expect("live service arc");
    let tmp = tempfile::tempdir().unwrap();

    let clip_path = tmp.path().join("demo.mp4");
    fs::write(&clip_path, b"0123456789abcdef").unwrap();
    let unreferenced_path = tmp.path().join("other.mp4");
    fs::write(&unreferenced_path, b"secret-other").unwrap();
    let secret_path = tmp.path().join("api_token.mp4");
    fs::write(&secret_path, b"top-secret").unwrap();
    let html_path = tmp.path().join("page.html");
    fs::write(&html_path, b"<h1>Hello</h1>").unwrap();
    let svg_path = tmp.path().join("icon.svg");
    fs::write(&svg_path, b"<svg></svg>").unwrap();

    let scope = AppScope::General;
    svc.canvas_boards()
        .create_board(
            &svc,
            &CanvasCaller::Owner,
            CreateBoardRequest {
                id: Some("media".into()),
                title: Some("Media".into()),
                scope: Some(scope.clone()),
            },
        )
        .unwrap();

    let mut rx = svc.canvas_boards().subscribe(&scope, "media");
    svc.canvas_boards()
        .apply_ops(
            &svc,
            &CanvasCaller::Owner,
            "media",
            Some(&scope),
            None,
            ApplyOpsRequest {
                expected_revision: Some(0),
                ops: vec![
                    CanvasBoardOp::AddItem {
                        item: json!({ "id": "v1", "kind": "video", "src": clip_path.to_string_lossy() }),
                        index: None,
                        region: None,
                    },
                    CanvasBoardOp::AddItem {
                        item: json!({ "id": "sec", "kind": "video", "src": secret_path.to_string_lossy() }),
                        index: None,
                        region: None,
                    },
                    CanvasBoardOp::AddItem {
                        item: json!({ "id": "p1", "kind": "page", "src": html_path.to_string_lossy() }),
                        index: None,
                        region: None,
                    },
                    CanvasBoardOp::AddItem {
                        item: json!({ "id": "i1", "kind": "image", "src": svg_path.to_string_lossy() }),
                        index: None,
                        region: None,
                    },
                ],
            },
        )
        .unwrap();

    // SSE channel received the live update immediately.
    let sse_evt = rx.try_recv().expect("SSE update pushed immediately");
    assert_eq!(sse_evt.revision, 1);
    assert_eq!(sse_evt.board.items.len(), 4);

    // 206 Partial Content HTTP Range streaming on referenced video.
    let mut range_headers = HeaderMap::new();
    range_headers.insert(header::RANGE, HeaderValue::from_static("bytes=4-7"));
    let resp = media::serve_board_media(
        Arc::clone(&svc),
        scope.clone(),
        "media".into(),
        clip_path.to_string_lossy().into_owned(),
        Method::GET,
        range_headers,
    )
    .await;
    assert_eq!(resp.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        resp.headers()
            .get(header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok()),
        Some("bytes 4-7/16")
    );
    let body = to_bytes(resp.into_body(), 1024).await.unwrap();
    assert_eq!(&body[..], b"4567");

    // 416 Range Not Satisfiable on out-of-bounds range.
    let mut bad_range = HeaderMap::new();
    bad_range.insert(header::RANGE, HeaderValue::from_static("bytes=99-120"));
    let r416 = media::serve_board_media(
        Arc::clone(&svc),
        scope.clone(),
        "media".into(),
        clip_path.to_string_lossy().into_owned(),
        Method::GET,
        bad_range,
    )
    .await;
    assert_eq!(r416.status(), StatusCode::RANGE_NOT_SATISFIABLE);

    // Unreferenced path refused.
    let unref = media::serve_board_media(
        Arc::clone(&svc),
        scope.clone(),
        "media".into(),
        unreferenced_path.to_string_lossy().into_owned(),
        Method::GET,
        HeaderMap::new(),
    )
    .await;
    assert_eq!(unref.status(), StatusCode::NOT_FOUND);

    // Secret-name path refused even when referenced on the board.
    let sec = media::serve_board_media(
        Arc::clone(&svc),
        scope.clone(),
        "media".into(),
        secret_path.to_string_lossy().into_owned(),
        Method::GET,
        HeaderMap::new(),
    )
    .await;
    assert_eq!(sec.status(), StatusCode::NOT_FOUND);

    // HTML and SVG refused on passive media endpoint (415 Unsupported Media Type).
    for passive_forbidden in [&html_path, &svg_path] {
        let res = media::serve_board_media(
            Arc::clone(&svc),
            scope.clone(),
            "media".into(),
            passive_forbidden.to_string_lossy().into_owned(),
            Method::GET,
            HeaderMap::new(),
        )
        .await;
        assert_eq!(res.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }

    // HTML page serves via dedicated /html endpoint with sandboxed CSP.
    let html_resp = media::serve_board_html(
        Arc::clone(&svc),
        scope.clone(),
        "media".into(),
        html_path.to_string_lossy().into_owned(),
    )
    .await;
    assert_eq!(html_resp.status(), StatusCode::OK);
    assert!(html_resp
        .headers()
        .get(header::CONTENT_SECURITY_POLICY)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.contains("sandbox")));
}

#[test]
fn update_item_accepts_src_for_src_backed_items_and_refuses_note() {
    let env = setup_env();
    let svc = &env.fixture.service;
    svc.canvas_boards()
        .create_board(
            svc,
            &CanvasCaller::Owner,
            CreateBoardRequest {
                id: Some("srcupd".into()),
                title: Some("Src Update".into()),
                scope: Some(AppScope::General),
            },
        )
        .expect("create board");
    svc.canvas_boards()
        .apply_ops(
            svc,
            &CanvasCaller::Owner,
            "srcupd",
            None,
            None,
            ApplyOpsRequest {
                expected_revision: Some(0),
                ops: vec![
                    CanvasBoardOp::AddItem {
                        item: json!({ "id": "img-1", "kind": "image", "src": "/abs/a.png" }),
                        index: None,
                        region: None,
                    },
                    CanvasBoardOp::AddItem {
                        item: json!({ "id": "note-1", "kind": "note", "markdown": "hi" }),
                        index: None,
                        region: None,
                    },
                ],
            },
        )
        .expect("seed items");

    let updated = svc
        .canvas_boards()
        .apply_ops(
            svc,
            &CanvasCaller::Owner,
            "srcupd",
            None,
            None,
            ApplyOpsRequest {
                expected_revision: Some(1),
                ops: vec![CanvasBoardOp::UpdateItem {
                    id: "img-1".into(),
                    markdown: None,
                    html: None,
                    src: Some("/abs/b.png".into()),
                    title: Some(Some("Updated".into())),
                    label: None,
                    meta: None,
                    region: None,
                    baseline: None,
                }],
            },
        )
        .expect("update image src");
    assert_eq!(updated.board.items[0]["src"], "/abs/b.png");
    assert_eq!(updated.board.items[0]["title"], "Updated");

    let err = svc
        .canvas_boards()
        .apply_ops(
            svc,
            &CanvasCaller::Owner,
            "srcupd",
            None,
            None,
            ApplyOpsRequest {
                expected_revision: Some(2),
                ops: vec![CanvasBoardOp::UpdateItem {
                    id: "note-1".into(),
                    markdown: None,
                    html: None,
                    src: Some("/abs/b.png".into()),
                    title: None,
                    label: None,
                    meta: None,
                    region: None,
                    baseline: None,
                }],
            },
        )
        .expect_err("note refuses src update");
    assert!(matches!(err, CanvasBoardError::BadRequest(_)));
}

#[test]
fn a_new_region_name_adds_a_group_and_items_target_it_by_name() {
    let caller = CanvasCaller::Tab {
        tab_id: "tab".into(),
        label: "Alice".into(),
    };
    let claim = |doc: &CanvasBoardDocument, name: &str, w: f64| {
        let req = ClaimRegionRequest {
            id: None,
            name: Some(name.into()),
            x: None,
            y: None,
            w: Some(w),
            h: None,
            color: None,
            expected_revision: None,
        };
        claim_region_on_document(doc, &caller, req).unwrap()
    };
    let (doc, first) = claim(&CanvasBoardDocument::empty(None), "Plan", 600.0);
    let (doc, second) = claim(&doc, "Подготовка", 600.0);
    let (doc, resized) = claim(&doc, "plan", 900.0);
    assert_ne!(first.id, second.id);
    assert_eq!((resized.id, doc.regions.len()), (first.id, 2));

    let add = CanvasBoardOp::AddItem {
        item: json!({"kind": "note", "markdown": "x"}),
        index: None,
        region: Some("подготовка".into()),
    };
    let doc = apply_ops_to_document(&doc, &caller, &[add]).unwrap();
    assert_eq!(doc.items[0]["region"], json!(second.id));
}

#[test]
fn delete_board_requires_owner_scope_or_owner() {
    let env = setup_env();
    let svc = &env.fixture.service;
    let alice = CanvasBoardsService::resolve_caller(svc, Some(&env.tab_a1)).unwrap();
    let bob = CanvasBoardsService::resolve_caller(svc, Some(&env.tab_a2)).unwrap();
    let mallory = CanvasBoardsService::resolve_caller(svc, Some(&env.tab_b1)).unwrap();
    let boards = svc.canvas_boards();
    boards
        .create_board(
            svc,
            &alice,
            CreateBoardRequest {
                id: Some("team-delete".into()),
                scope: Some(AppScope::Team {
                    team_id: env.team_a_id.clone(),
                }),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(matches!(
        boards.delete_board(svc, &mallory, "team-delete", None),
        Err(CanvasBoardError::Forbidden(_))
    ));
    assert!(boards.get_board(svc, &alice, "team-delete", None).is_ok());
    boards.delete_board(svc, &bob, "team-delete", None).unwrap();
    assert!(matches!(
        boards.get_board(svc, &alice, "team-delete", None),
        Err(CanvasBoardError::NotFound(_))
    ));
    boards
        .create_board(
            svc,
            &alice,
            CreateBoardRequest {
                id: Some("tab-delete".into()),
                scope: Some(AppScope::Tab {
                    tab_id: env.tab_a1.clone(),
                }),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(matches!(
        boards.delete_board(svc, &bob, "tab-delete", None),
        Err(CanvasBoardError::Forbidden(_))
    ));
    boards
        .delete_board(svc, &CanvasCaller::Owner, "tab-delete", None)
        .unwrap();
}

#[tokio::test]
async fn an_instance_cannot_reach_another_scopes_board_whatever_its_query_says() {
    let env = setup_env();
    let svc = env
        .fixture
        .service
        .weak_self()
        .upgrade()
        .expect("live service arc");
    svc.canvas_boards()
        .create_board(
            &svc,
            &CanvasCaller::Owner,
            CreateBoardRequest {
                id: Some("tab-embed".into()),
                scope: Some(AppScope::Tab {
                    tab_id: env.tab_a1.clone(),
                }),
                ..Default::default()
            },
        )
        .unwrap();
    let query = format!("board_scope=owner&scope=tab&tab_id={}", env.tab_a1);
    for (method, path) in [
        (Method::GET, "boards/tab-embed"),
        (Method::GET, "boards/tab-embed/export"),
        (Method::POST, "boards/tab-embed/ops"),
    ] {
        let resp = handle_app_api_request(
            Arc::clone(&svc),
            AppScope::General,
            path,
            Some(&query),
            method,
            HeaderMap::new(),
            axum::body::Body::from(r#"{"expected_revision":0,"ops":[]}"#),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::NOT_FOUND, "{path}");
    }
}

#[test]
fn baseline_persists_and_resize_requires_valid_replacement() {
    let mut board = CanvasBoardDocument::empty(None);
    board.items.push(json!({"id":"n", "kind":"note", "markdown":"text", "x":0, "y":0, "w":100, "h":100, "baseline":75}));
    let original = board.clone();
    let move_op: CanvasBoardOp =
        serde_json::from_value(json!({"op":"move_item", "id":"n", "x":20})).unwrap();
    let moved = apply_ops_to_document(&board, &CanvasCaller::Owner, &[move_op]).unwrap();
    assert_eq!(moved.items[0]["baseline"], json!(75));
    let resize: CanvasBoardOp =
        serde_json::from_value(json!({"op":"move_item", "id":"n", "h":50})).unwrap();
    assert!(apply_ops_to_document(&board, &CanvasCaller::Owner, &[resize]).is_err());
    assert_eq!(board, original);
    let resize_and_clear: CanvasBoardOp =
        serde_json::from_value(json!({"op":"move_item", "id":"n", "h":50, "baseline":null}))
            .unwrap();
    let next = apply_ops_to_document(&board, &CanvasCaller::Owner, &[resize_and_clear]).unwrap();
    assert_eq!(next.revision, 1);
    assert!(next.items[0].get("baseline").is_none());
    let resize_and_replace: CanvasBoardOp =
        serde_json::from_value(json!({"op":"move_item", "id":"n", "h":50, "baseline":25.5}))
            .unwrap();
    let next = apply_ops_to_document(&board, &CanvasCaller::Owner, &[resize_and_replace]).unwrap();
    assert_eq!(next.items[0]["baseline"], json!(25.5));
    let raw = storage::serialize_board_v2(&original).unwrap();
    assert_eq!(storage::parse_board_v2(&raw).unwrap(), original);
    for value in [json!(-1), json!(100.5), json!(0.0001)] {
        let op: CanvasBoardOp =
            serde_json::from_value(json!({"op":"update_item", "id":"n", "baseline":value}))
                .unwrap();
        assert!(apply_ops_to_document(&board, &CanvasCaller::Owner, &[op]).is_err());
    }
}

#[test]
fn layout_dry_run_stale_revision_and_region_placement_are_atomic() {
    let env = setup_env();
    let svc = &env.fixture.service;
    let alice = CanvasBoardsService::resolve_caller(svc, Some(&env.tab_a1)).unwrap();
    let bob = CanvasBoardsService::resolve_caller(svc, Some(&env.tab_a2)).unwrap();
    svc.canvas_boards()
        .create_board(
            svc,
            &alice,
            CreateBoardRequest {
                id: Some("layout-test".into()),
                title: None,
                scope: Some(AppScope::Team {
                    team_id: env.team_a_id.clone(),
                }),
            },
        )
        .unwrap();
    let create: PlaceRegionRequest =
        serde_json::from_value(json!({"expected_revision":0,"id":"r","name":"R","w":500,"h":400}))
            .unwrap();
    let placed = svc
        .canvas_boards()
        .place_region(svc, &alice, "layout-test", None, None, create.clone())
        .unwrap();
    assert_eq!(placed.revision, 1);
    assert!(matches!(
        svc.canvas_boards()
            .place_region(svc, &alice, "layout-test", None, None, create),
        Err(CanvasBoardError::RevisionConflict {
            current_revision: 1,
            ..
        })
    ));
    let added = svc.canvas_boards().apply_ops(svc, &alice, "layout-test", None, None, ApplyOpsRequest { expected_revision: Some(1), ops: vec![CanvasBoardOp::AddItem { item: json!({"id":"a","kind":"note","markdown":"a","x":10,"y":10,"w":100,"h":100}), index: None, region: Some("r".into()) }] }).unwrap();
    let mut req: LayoutRequest = serde_json::from_value(json!({"expected_revision":2,"region_id":"r","dry_run":true,"sources":[{"label":"h","line":1,"text":"H:|-24-[a(100)]"},{"label":"v","line":1,"text":"V:|-24-[a]"}]})).unwrap();
    assert!(svc
        .canvas_boards()
        .apply_layout(svc, &bob, "layout-test", None, None, req.clone())
        .is_err());
    let preview = svc
        .canvas_boards()
        .apply_layout(svc, &alice, "layout-test", None, None, req.clone())
        .unwrap();
    assert_eq!(preview.before, added.board);
    assert_eq!(preview.revision, 3);
    assert_eq!(
        svc.canvas_boards()
            .get_board(svc, &alice, "layout-test", None)
            .unwrap()
            .board,
        added.board
    );
    req.dry_run = false;
    let applied = svc
        .canvas_boards()
        .apply_layout(svc, &alice, "layout-test", None, None, req.clone())
        .unwrap();
    assert_eq!(applied.board, preview.board);
    assert_eq!(
        svc.canvas_boards()
            .get_board(svc, &alice, "layout-test", None)
            .unwrap()
            .board,
        applied.board
    );
    assert!(matches!(
        svc.canvas_boards()
            .apply_layout(svc, &alice, "layout-test", None, None, req),
        Err(CanvasBoardError::RevisionConflict {
            current_revision: 3,
            ..
        })
    ));
    let board_req: LayoutRequest = serde_json::from_value(json!({"expected_revision":3,"dry_run":true,"frame":{"x":0,"y":0,"w":1000,"h":1000},"sources":[{"label":"h","line":1,"text":"H:|-10-[r(500)]"},{"label":"v","line":1,"text":"V:|-10-[r]"}]})).unwrap();
    assert!(matches!(
        svc.canvas_boards()
            .apply_layout(svc, &bob, "layout-test", None, None, board_req.clone()),
        Err(CanvasBoardError::Forbidden(_))
    ));
    {
        let mut mux = svc.mux.write();
        let tab = mux.get_tab_mut(&env.tab_a2).unwrap();
        tab.role = Some(crate::multiplexer::types::AgentRole::Manager);
        tab.role_profile = Some("orchestrator".into());
    }
    let preview = svc
        .canvas_boards()
        .apply_layout(svc, &bob, "layout-test", None, None, board_req)
        .unwrap();
    assert_eq!(preview.before.items, preview.board.items);
    assert_eq!(
        preview.board.regions[0].owner_tab_id.as_deref(),
        Some(env.tab_a1.as_str())
    );
    let source_create: PlaceRegionRequest = serde_json::from_value(json!({"expected_revision":3,"id":"new","name":"New","source":{"label":"--line 1","line":1,"text":"H:[r]-80-[new]"}})).unwrap();
    let created = svc
        .canvas_boards()
        .place_region(svc, &bob, "layout-test", None, None, source_create)
        .unwrap();
    assert_eq!(created.region.x, 580.0);
    assert_eq!(created.board.regions[0], applied.board.regions[0]);
    assert_eq!(created.board.items, applied.board.items);
}

#[test]
fn concurrent_region_placement_conflicts_then_replans_without_overlap() {
    let env = setup_env();
    let svc = &env.fixture.service;
    let alice = CanvasBoardsService::resolve_caller(svc, Some(&env.tab_a1)).unwrap();
    let bob = CanvasBoardsService::resolve_caller(svc, Some(&env.tab_a2)).unwrap();
    svc.canvas_boards()
        .create_board(
            svc,
            &alice,
            CreateBoardRequest {
                id: Some("place-race".into()),
                title: None,
                scope: Some(AppScope::Team {
                    team_id: env.team_a_id.clone(),
                }),
            },
        )
        .unwrap();
    let svc_a = svc.weak_self().upgrade().unwrap();
    let svc_b = Arc::clone(&svc_a);
    let first = std::thread::spawn(move || {
        let req: PlaceRegionRequest =
            serde_json::from_value(json!({"expected_revision":0,"name":"A"})).unwrap();
        svc_a
            .canvas_boards()
            .place_region(&svc_a, &alice, "place-race", None, None, req)
    });
    let second = std::thread::spawn(move || {
        let req: PlaceRegionRequest =
            serde_json::from_value(json!({"expected_revision":0,"name":"B"})).unwrap();
        svc_b
            .canvas_boards()
            .place_region(&svc_b, &bob, "place-race", None, None, req)
    });
    let results = [first.join().unwrap(), second.join().unwrap()];
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(
        results
            .iter()
            .filter(|r| matches!(
                r,
                Err(CanvasBoardError::RevisionConflict {
                    current_revision: 1,
                    ..
                })
            ))
            .count(),
        1
    );
    let retry_caller = CanvasBoardsService::resolve_caller(
        svc,
        Some(if results[0].is_err() {
            &env.tab_a1
        } else {
            &env.tab_a2
        }),
    )
    .unwrap();
    let retry: PlaceRegionRequest =
        serde_json::from_value(json!({"expected_revision":1,"name":"retry"})).unwrap();
    let placed = svc
        .canvas_boards()
        .place_region(svc, &retry_caller, "place-race", None, None, retry)
        .unwrap();
    assert_eq!(placed.revision, 2);
    assert_eq!(placed.board.regions.len(), 2);
    assert!(!regions::regions_overlap(
        &placed.board.regions[0],
        &placed.board.regions[1]
    ));
}

#[test]
fn owner_board_layout_preview_and_commit_translate_default_items_once() {
    let env = setup_env();
    let svc = &env.fixture.service;
    svc.canvas_boards()
        .create_board(
            svc,
            &CanvasCaller::Owner,
            CreateBoardRequest {
                id: Some("owner-translation".into()),
                title: None,
                scope: None,
            },
        )
        .unwrap();
    let place: PlaceRegionRequest =
        serde_json::from_value(json!({"expected_revision":0,"id":"r","name":"R","w":500,"h":400}))
            .unwrap();
    svc.canvas_boards()
        .place_region(
            svc,
            &CanvasCaller::Owner,
            "owner-translation",
            None,
            None,
            place,
        )
        .unwrap();
    let add = CanvasBoardOp::AddItem {
        item: json!({"id":"a","kind":"note","markdown":"text","x":10,"y":10,"baseline":24}),
        index: None,
        region: Some("r".into()),
    };
    let before = svc
        .canvas_boards()
        .apply_ops(
            svc,
            &CanvasCaller::Owner,
            "owner-translation",
            None,
            None,
            ApplyOpsRequest {
                expected_revision: Some(1),
                ops: vec![add],
            },
        )
        .unwrap();
    let mut req: LayoutRequest = serde_json::from_value(json!({"expected_revision":2,"dry_run":true,"frame":{"x":0,"y":0,"w":2000,"h":2000},"sources":[
        {"label":"h","line":1,"text":"H:|-100-[r(500)]"}, {"label":"v","line":1,"text":"V:|-100-[r]"}
    ]})).unwrap();
    let preview = svc
        .canvas_boards()
        .apply_layout(
            svc,
            &CanvasCaller::Owner,
            "owner-translation",
            None,
            None,
            req.clone(),
        )
        .unwrap();
    assert_eq!(preview.before, before.board);
    assert_eq!(
        svc.canvas_boards()
            .get_board(svc, &CanvasCaller::Owner, "owner-translation", None)
            .unwrap()
            .board,
        before.board
    );
    assert_eq!(preview.board.items[0]["x"], json!(110.0));
    assert!(preview
        .ops
        .iter()
        .any(|op| op["op"] == "move_item" && op["id"] == "a"));
    req.dry_run = false;
    let applied = svc
        .canvas_boards()
        .apply_layout(
            svc,
            &CanvasCaller::Owner,
            "owner-translation",
            None,
            None,
            req.clone(),
        )
        .unwrap();
    assert_eq!(applied.board, preview.board);
    assert_eq!(applied.ops, preview.ops);
    assert_eq!(applied.revision, 3);
    assert_eq!(
        applied.board.items[0]["author"],
        before.board.items[0]["author"]
    );
    assert!(applied.board.items[0].get("h").is_none());
    assert!(matches!(
        svc.canvas_boards().apply_layout(
            svc,
            &CanvasCaller::Owner,
            "owner-translation",
            None,
            None,
            req
        ),
        Err(CanvasBoardError::RevisionConflict {
            current_revision: 3,
            ..
        })
    ));
}

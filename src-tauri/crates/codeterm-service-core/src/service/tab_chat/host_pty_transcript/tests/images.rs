use super::*;
use codeterm_types::host_transcript::{HostTranscriptPageResult, HostTranscriptTarget};

fn image(record: u64, mib: usize) -> RichMessage {
    RichMessage {
        role: "assistant".into(),
        record_start: Some(record),
        blocks: vec![crate::agent::chat_types::MessageBlock {
            kind: "image".into(),
            data: serde_json::json!({"source":{"data":"A".repeat(mib * 1024 * 1024),"media_type":"image/png"}}),
        }],
        ..Default::default()
    }
}

#[test]
fn oversized_terminal_images_open_as_placeholders_with_their_exact_identity() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().session_binding_nonce = None;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let initial = seed_sourced(
        &fixture.service,
        &tab,
        "own-session",
        None,
        &[image(0, 20)],
        &range("file", 0, 10),
        HostTranscriptOlder::Complete,
        &cut(&fixture.service, &tab),
    )
    .unwrap();
    assert_eq!(initial.rows.len(), 1);
    assert_eq!(initial.rows[0].seq, 0);
    assert!(initial.rows[0]
        .image_data
        .as_ref()
        .unwrap()
        .starts_with("[image omitted:"));
    let HostTranscriptRead::Page { page } = read(&fixture.service, &tab, None, None).unwrap()
    else {
        panic!("authoritative image page expected")
    };
    assert_eq!(page.rows[0], initial.rows[0]);
    assert_eq!(page.epoch, initial.epoch);
    assert_eq!(page.revision, initial.revision);
    assert!(
        super::super::super::host_page_edge::row_bytes(&page.rows[0]).unwrap() <= MAX_RECORD_BYTES
    );
    let result = RichMessage {
        role: "assistant".into(),
        record_start: Some(20),
        blocks: vec![crate::agent::chat_types::MessageBlock {
            kind: "tool_result".into(),
            data: serde_json::json!({"tool_use_id":"exact-large-tool","content":"x".repeat(20 * 1024 * 1024)}),
        }],
        ..Default::default()
    };
    publish_sourced(
        &fixture.service,
        &tab,
        "own-session",
        None,
        &[result],
        &range("file", 10, 30),
    )
    .unwrap();
    let call = RichMessage {
        role: "assistant".into(),
        record_start: Some(10),
        blocks: vec![crate::agent::chat_types::MessageBlock {
            kind: "tool_use".into(),
            data: serde_json::json!({"id":"exact-large-tool","name":"opaque-tool","input":{}}),
        }],
        ..Default::default()
    };
    let completed = backfill_sourced_at_cut(
        &fixture.service,
        &tab,
        "own-session",
        None,
        &initial.epoch,
        &[call],
        &range("file", 10, 20),
        HostTranscriptOlder::Complete,
        &cut(&fixture.service, &tab),
        None,
    )
    .unwrap();
    assert_eq!(completed.rows.len(), 1);
    assert_eq!(completed.rows[0].tool_status.as_deref(), Some("completed"));
    assert!(completed.rows[0]
        .tool_result
        .as_ref()
        .unwrap()
        .contains("[content truncated:"));
}

#[test]
fn images_remain_readable_at_the_tail_before_after_around_and_in_live_changes() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().session_binding_nonce = None;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let session = "own-session";
    let answer = RichMessage {
        role: "assistant".into(),
        record_start: Some(0),
        blocks: vec![crate::agent::chat_types::MessageBlock {
            kind: "text".into(),
            data: serde_json::json!({"text":"recent answer"}),
        }],
        ..Default::default()
    };
    let messages = vec![answer, image(10, 3), image(20, 3)];
    let initial = seed_sourced(
        &fixture.service,
        &tab,
        session,
        None,
        &messages,
        &range("file", 0, 30),
        HostTranscriptOlder::Complete,
        &cut(&fixture.service, &tab),
    )
    .unwrap();
    assert_eq!(initial.rows.len(), 1);
    assert_eq!(
        initial.rows[0].image_data.as_ref().unwrap().len(),
        3 * 1024 * 1024
    );
    let expected = file::rows(
        &fixture.service,
        &tab,
        session,
        &messages,
        &range("file", 0, 30),
    )
    .unwrap();
    assert_eq!(expected.len(), 3);
    let mut backward = vec![initial.rows[0].id.clone()];
    let mut anchor = initial.rows[0].clone();
    for _ in 0..2 {
        let captured = cut(&fixture.service, &tab);
        let page = backfill_sourced_at_cut(
            &fixture.service,
            &tab,
            session,
            None,
            &initial.epoch,
            &messages,
            &range("file", 0, 30),
            HostTranscriptOlder::Complete,
            &captured,
            Some(anchor.seq),
        )
        .unwrap();
        assert_eq!(page.rows.len(), 1);
        anchor = page.rows[0].clone();
        backward.push(anchor.id.clone());
    }
    backward.reverse();
    assert_eq!(
        backward,
        expected
            .iter()
            .map(|row| row.id.clone())
            .collect::<Vec<_>>()
    );
    assert_eq!(anchor.content, "recent answer");
    let mut forward = vec![expected[0].id.clone()];
    for index in 0..2 {
        let HostTranscriptPageResult::Page { page } = reader::page(
            &fixture.service,
            &tab,
            session,
            None,
            &initial.epoch,
            &HostTranscriptTarget::After {
                id: expected[index].id.clone(),
            },
        )
        .unwrap() else {
            panic!("forward image page expected")
        };
        assert_eq!(page.rows.len(), 1);
        forward.push(page.rows[0].id.clone());
    }
    assert_eq!(forward, backward);
    let HostTranscriptPageResult::Page { page } = reader::page(
        &fixture.service,
        &tab,
        session,
        None,
        &initial.epoch,
        &HostTranscriptTarget::Around {
            id: expected[1].id.clone(),
        },
    )
    .unwrap() else {
        panic!("image target page expected")
    };
    assert_eq!(page.rows, vec![expected[1].clone()]);
    let events = Arc::new(Mutex::new(Vec::new()));
    let observed = events.clone();
    let listener = fixture
        .ui
        .listen(&format!("tab-chat-msg-{tab}"), move |payload| {
            observed.lock().push(payload["transcript_change"].clone());
        });
    let before = cut(&fixture.service, &tab);
    publish_sourced(
        &fixture.service,
        &tab,
        session,
        None,
        &[image(30, 5)],
        &range("file", 30, 40),
    )
    .unwrap();
    let held = events.lock();
    assert_eq!(held.len(), 1);
    assert_eq!(held[0]["revision"], before.revision + 1);
    assert_eq!(
        held[0]["upserts"][0]["imageData"].as_str().unwrap().len(),
        5 * 1024 * 1024
    );
    drop(held);
    let Some(HostTranscriptRead::Page { page }) =
        reader::read(&fixture.service, &tab, session, None, None).unwrap()
    else {
        panic!("readable live image tail expected")
    };
    assert_eq!(page.rows.len(), 1);
    assert_eq!(
        page.rows[0].image_data.as_ref().unwrap().len(),
        5 * 1024 * 1024
    );
    fixture.ui.unlisten(listener);
}

#[test]
fn seeded_directional_pages_keep_the_forward_prefix_and_exact_image_target() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().session_binding_nonce = None;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let mut picture = row("picture", 2, "image");
    picture.image_data = Some("A".repeat(3 * 1024 * 1024));
    let rows = vec![
        row("first", 1, "assistant"),
        picture.clone(),
        row("last", 3, "assistant"),
    ];
    let initial = reader::seed_rows(
        &fixture.service,
        &tab,
        "own-session",
        None,
        "cold-source",
        rows.clone(),
        HostTranscriptOlder::Complete,
        &cut(&fixture.service, &tab),
    )
    .unwrap();
    for (target, seq, expected) in [
        (
            HostTranscriptTarget::After { id: "first".into() },
            1,
            "picture",
        ),
        (
            HostTranscriptTarget::Around {
                id: "picture".into(),
            },
            2,
            "picture",
        ),
        (
            HostTranscriptTarget::Before { id: "last".into() },
            3,
            "picture",
        ),
    ] {
        let page = reader::seed_rows_at(
            &fixture.service,
            &tab,
            "own-session",
            None,
            "cold-source",
            rows.clone(),
            HostTranscriptOlder::Complete,
            &cut(&fixture.service, &tab),
            Some((&target, seq)),
        )
        .unwrap();
        assert_eq!(page.epoch, initial.epoch);
        assert_eq!(page.rows.len(), 1);
        assert_eq!(page.rows[0].id, expected);
    }
}

#[test]
fn the_history_callback_publishes_one_large_image_with_its_exact_removal() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().session_binding_nonce = None;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let initial = reader::seed_rows(
        &fixture.service,
        &tab,
        "own-session",
        None,
        "current-source",
        vec![row("current", 1, "assistant")],
        HostTranscriptOlder::Complete,
        &cut(&fixture.service, &tab),
    )
    .unwrap();
    let mut picture = row("archived-picture", -2, "image");
    picture.image_data = Some("A".repeat(3 * 1024 * 1024));
    let result = commit_history(
        &fixture.service,
        &tab,
        "own-session",
        None,
        &initial.epoch,
        &[picture],
        &["exact-orphan".into()],
        -100..0,
    )
    .unwrap();
    let Some(HostTranscriptRead::Changes { changes, .. }) = read(
        &fixture.service,
        &tab,
        Some(&initial.epoch),
        Some(initial.revision),
    ) else {
        panic!("replayable history image change expected")
    };
    assert_eq!(changes.len(), 2);
    assert_eq!(changes[0].removals, ["exact-orphan"]);
    assert_eq!(
        changes[1].upserts[0].image_data.as_ref().unwrap().len(),
        3 * 1024 * 1024
    );
    assert_eq!(result.revision, initial.revision + 2);
    let batch: Vec<_> = [-3, -4]
        .into_iter()
        .map(|seq| {
            let mut row = row(&format!("history-image-{seq}"), seq, "image");
            row.image_data = Some("A".repeat(3 * 1024 * 1024));
            row
        })
        .collect();
    let current = commit_history(
        &fixture.service,
        &tab,
        "own-session",
        None,
        &initial.epoch,
        &batch,
        &[],
        -100..0,
    )
    .unwrap();
    assert!(current.revision > result.revision + 2);
    let authoritative = reader::current_cut(&fixture.service, &tab, "own-session", None).unwrap();
    assert_eq!(authoritative.epoch, current.epoch);
    assert_eq!(authoritative.revision, current.revision);
}

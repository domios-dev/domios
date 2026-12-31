use super::*;
use source::Fetched;

fn row(id: &str, kind: &str) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        kind: kind.into(),
        ..Default::default()
    }
}

fn visit_source(epoch: &str) -> Source {
    let (mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    Source::new(
        &tab,
        &HostTranscriptCut {
            epoch: epoch.into(),
            revision: 0,
        },
        -(1_i64 << 40),
        "binding".into(),
        mux.get_tab(&tab).unwrap(),
    )
}

fn ingest(source: &mut Source, rows: Vec<ChatMsg>, lost: bool) {
    let staged = source
        .stage(Fetched {
            rows,
            next: None,
            lost,
        })
        .unwrap();
    source.accept(staged);
}

fn page(source: &Source, target: Option<&HostTranscriptTarget>) -> HostTranscriptPage {
    let HostTranscriptPageResult::Page { page } = source
        .select(
            target,
            &HostTranscriptCut {
                epoch: source.epoch.clone(),
                revision: 7,
            },
        )
        .unwrap()
    else {
        panic!("expected a history page")
    };
    page
}

#[test]
fn archived_images_open_and_page_in_both_directions_without_losing_the_answer() {
    let mut source = visit_source("image-visit");
    let mut first = row("visit:image-1", "image");
    first.image_data = Some("a".repeat(3 * 1024 * 1024));
    let mut last = row("visit:image-2", "image");
    last.image_data = Some("b".repeat(3 * 1024 * 1024));
    ingest(
        &mut source,
        vec![row("visit:answer", "assistant"), first, last],
        false,
    );
    let tail = page(&source, None);
    assert_eq!(
        tail.rows
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        ["visit:image-2"]
    );
    assert_eq!(
        tail.rows[0].image_data.as_ref().unwrap().len(),
        3 * 1024 * 1024
    );
    let mut up = tail.rows;
    for _ in 0..3 {
        if up[0].id == "visit:answer" {
            break;
        }
        let older = page(
            &source,
            Some(&HostTranscriptTarget::Before {
                id: up[0].id.clone(),
            }),
        );
        assert!(!older.rows.is_empty());
        up.splice(0..0, older.rows);
    }
    let expected = ["visit:answer", "visit:image-1", "visit:image-2"];
    assert_eq!(
        up.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        expected
    );
    let mut down = vec!["visit:answer".to_owned()];
    for _ in 0..4 {
        let newer = page(
            &source,
            Some(&HostTranscriptTarget::After {
                id: down.last().unwrap().clone(),
            }),
        );
        if newer.rows.is_empty() {
            break;
        }
        down.extend(newer.rows.into_iter().map(|row| row.id));
    }
    assert_eq!(down, expected);
    for id in expected {
        let around = page(
            &source,
            Some(&HostTranscriptTarget::Around { id: id.into() }),
        );
        assert!(around.rows.iter().any(|row| row.id == id));
    }
}

#[test]
fn an_oversized_archived_image_keeps_its_identity_and_order_with_an_omitted_body() {
    let mut source = visit_source("oversized-image-visit");
    let mut image = row("visit:oversized-image", "image");
    image.image_data = Some("x".repeat(20 * 1024 * 1024));
    ingest(
        &mut source,
        vec![row("visit:reply", "assistant"), image],
        false,
    );
    let page = page(&source, None);
    assert_eq!(
        page.rows
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        ["visit:reply", "visit:oversized-image"]
    );
    assert!(page.rows[0].seq < page.rows[1].seq);
    assert!(page.rows[1]
        .image_data
        .as_deref()
        .unwrap()
        .starts_with("[image omitted:"));
}

#[test]
fn archived_identity_budget_refusal_preserves_the_prior_source() {
    let mut source = visit_source("identity-bound");
    ingest(&mut source, vec![row("visit:kept", "assistant")], false);
    let before = page(&source, None);
    assert!(source
        .stage(Fetched {
            rows: vec![row(&"x".repeat(4 * 1024 * 1024 + 1), "assistant")],
            next: None,
            lost: false,
        })
        .is_err());
    assert_eq!(page(&source, None).rows, before.rows);
}

#[test]
fn historic_sequences_and_scoped_ids_survive_older_reads_without_reordering_the_tail() {
    let mut source = visit_source("second-A-visit");
    ingest(
        &mut source,
        vec![
            row("visit:B:user", "user"),
            row("visit:B:answer", "assistant"),
        ],
        false,
    );
    let tail = page(&source, None);
    ingest(
        &mut source,
        vec![
            row("visit:first-A:user", "user"),
            row("visit:first-A:answer", "assistant"),
        ],
        false,
    );
    let newer = page(
        &source,
        Some(&HostTranscriptTarget::After {
            id: "visit:first-A:answer".into(),
        }),
    );
    assert_eq!(newer.rows, tail.rows);
    assert!(page(&source, None)
        .rows
        .iter()
        .all(|row| row.seq < -(1_i64 << 40) && row.seq >= MIN_SEQUENCE));
    assert_eq!(tail.start, encoded(tail.rows[0].seq));
    assert_eq!(tail.end, encoded(tail.rows.last().unwrap().seq + 1));
    let another_visit = visit_source("third-A-visit");
    assert_ne!(source.epoch, another_visit.epoch);
}

#[test]
fn a_changed_scope_cannot_claim_a_changed_epoch_when_the_owner_keeps_it() {
    let (mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let cut = HostTranscriptCut {
        epoch: "unchanged-owner".into(),
        revision: 1,
    };
    let mut source = Source::new(
        &tab,
        &cut,
        -(1_i64 << 40),
        "previous-scope".into(),
        fixture.service.mux.read().get_tab(&tab).unwrap(),
    );
    ingest(
        &mut source,
        vec![row("visit:already-served", "assistant")],
        false,
    );
    let served = page(&source, None).rows;
    *slot(&fixture.service, &tab).lock() = Some(source);
    let result = tail(
        &fixture.service,
        &tab,
        &cut,
        -(1_i64 << 40),
        || Some(cut.clone()),
        |_, _, _| panic!("a foreign scope must not change the owner journal"),
    )
    .unwrap();
    assert!(matches!(
        result,
        HostTranscriptPageResult::Unavailable {
            reason: HostTranscriptUnavailable::HistoryUnavailable
        }
    ));
    let owner = slot(&fixture.service, &tab);
    let retained = owner.lock();
    assert_eq!(page(retained.as_ref().unwrap(), None).rows, served);
}

#[test]
fn fork_history_keeps_effective_store_provenance_but_ignores_access_stamps() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    let target = mux.get_tab_mut(&tab).unwrap();
    target.agent_type = Some("owned-provider".into());
    target.agent_session_id = Some("own-child".into());
    target.fork_source_session_id = Some("own-parent".into());
    target.restorable_launch.session_store = Some(
        serde_json::from_value(serde_json::json!({"provider":"owned-provider","entries":[{
            "variable":"OWNED_STORE","value":"first-root","resolved_path":"first-root"
        }]}))
        .unwrap(),
    );
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let initial = binding(&fixture.service, &tab).unwrap().1;
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .restorable_launch
        .session_store
        .as_mut()
        .unwrap()
        .entries[0]
        .existed_at_bind = true;
    assert_eq!(binding(&fixture.service, &tab).unwrap().1, initial);
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .restorable_launch
        .session_store
        .as_mut()
        .unwrap()
        .provider = "foreign-provider".into();
    assert_ne!(binding(&fixture.service, &tab).unwrap().1, initial);
    {
        let mut mux = fixture.service.mux.write();
        let store = mux
            .get_tab_mut(&tab)
            .unwrap()
            .restorable_launch
            .session_store
            .as_mut()
            .unwrap();
        store.provider = "owned-provider".into();
        store.entries[0].value = Some("another-root".into());
        store.entries[0].resolved_path = Some("another-root".into());
    }
    assert_ne!(binding(&fixture.service, &tab).unwrap().1, initial);
}

#[test]
fn older_call_replacement_is_a_scoped_owner_journal_mutation_for_both_readers() {
    let mut source = visit_source("own-epoch");
    let mut result = row("visit:first-A:result", "tool_result");
    result.tool_id = Some("visit:first-A:exact-tool".into());
    result.tool_result = Some("opaque result".into());
    result.tool_completed_at_ms = Some(21);
    ingest(&mut source, vec![result], false);
    let mut call = row("visit:first-A:call", "tool_call");
    call.tool_id = Some("visit:first-A:exact-tool".into());
    let staged = source
        .stage(Fetched {
            rows: vec![call],
            next: None,
            lost: false,
        })
        .unwrap();
    assert_eq!(staged.removals, ["visit:first-A:result"]);
    assert_eq!(staged.upserts[0].tool_completed_at_ms, Some(21));
    let mut journal = super::super::host_changes::HostChangeLog::default();
    journal.invalidate("own-epoch", 0);
    source
        .commit(staged, |upserts, removals, epoch| {
            journal.remove(epoch, 1, &removals[0]);
            let mut completed = upserts[0].clone();
            journal.upsert(epoch, 2, &mut completed);
            Ok(HostTranscriptCut {
                epoch: epoch.into(),
                revision: 2,
            })
        })
        .unwrap();
    for _reader in 0..2 {
        let changes = journal.since("own-epoch", 0, 2).unwrap();
        assert_eq!(changes[0].removals, ["visit:first-A:result"]);
        assert_eq!(
            changes[1].upserts[0].tool_result.as_deref(),
            Some("opaque result")
        );
    }
    assert_eq!(page(&source, None).rows.len(), 1);
    // An overlapping physical reread cannot restore an already removed orphan.
    ingest(
        &mut source,
        vec![row("visit:first-A:result", "tool_result")],
        false,
    );
    assert_eq!(page(&source, None).rows.len(), 1);
}

#[test]
fn a_failed_owner_commit_keeps_the_orphan_and_can_reconcile_the_same_call_again() {
    let mut source = visit_source("own-epoch");
    let mut result = row("visit:first-A:result", "tool_result");
    result.tool_id = Some("visit:first-A:exact".into());
    result.tool_result = Some("opaque result".into());
    ingest(&mut source, vec![result], false);
    let mut call = row("visit:first-A:call", "tool_call");
    call.tool_id = Some("visit:first-A:exact".into());
    let staged = source
        .stage(Fetched {
            rows: vec![call.clone()],
            next: None,
            lost: false,
        })
        .unwrap();
    assert!(source
        .commit(staged, |_, _, _| Err("owner rejected a stale cut".into()))
        .is_err());
    assert_eq!(page(&source, None).rows[0].id, "visit:first-A:result");
    let retry = source
        .stage(Fetched {
            rows: vec![call],
            next: None,
            lost: false,
        })
        .unwrap();
    assert_eq!(retry.removals, ["visit:first-A:result"]);
    assert_eq!(
        retry.upserts[0].tool_result.as_deref(),
        Some("opaque result")
    );
}

#[test]
fn missing_coverage_is_lost_and_an_empty_interval_keeps_a_finite_anchor() {
    let mut source = visit_source("own-epoch");
    ingest(
        &mut source,
        vec![row("inherited:own-binding:parent:user", "user")],
        true,
    );
    let before = page(
        &source,
        Some(&HostTranscriptTarget::Before {
            id: "inherited:own-binding:parent:user".into(),
        }),
    );
    assert!(before.rows.is_empty());
    assert_eq!(before.start, before.end);
    assert_eq!(before.older, HostTranscriptOlder::Lost);
}

#[test]
fn an_old_request_cannot_replace_the_adopted_new_epoch() {
    let (mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    *slot(&fixture.service, &tab).lock() = Some(visit_source("new-epoch"));
    let result = tail(
        &fixture.service,
        &tab,
        &HostTranscriptCut {
            epoch: "old-epoch".into(),
            revision: 0,
        },
        -(1_i64 << 40),
        || {
            Some(HostTranscriptCut {
                epoch: "new-epoch".into(),
                revision: 3,
            })
        },
        |_, _, _| panic!("a stale request must not publish history"),
    )
    .unwrap();
    assert!(matches!(
        result,
        HostTranscriptPageResult::Unavailable {
            reason: HostTranscriptUnavailable::EpochChanged
        }
    ));
    assert_eq!(
        slot(&fixture.service, &tab).lock().as_ref().unwrap().epoch,
        "new-epoch"
    );
}

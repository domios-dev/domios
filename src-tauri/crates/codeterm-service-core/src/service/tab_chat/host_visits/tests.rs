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

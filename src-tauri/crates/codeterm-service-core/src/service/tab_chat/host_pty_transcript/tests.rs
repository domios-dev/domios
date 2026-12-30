use super::*;

fn row(id: &str, seq: i64, kind: &str) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        seq,
        kind: kind.into(),
        ..Default::default()
    }
}

#[test]
fn a_page_and_resume_changes_use_one_committed_revision() {
    let mut source = Source::new("own-file".into(), HostTranscriptOlder::Complete, true);
    source
        .ingest(vec![row("first", 1024, "user")], false)
        .unwrap();
    let page = source.page();
    let mut changed = row("first", 0, "user");
    changed.content = "opaque update".into();
    source.ingest(vec![changed], false).unwrap();
    let changes = source.changes(page.revision).unwrap();
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0].revision, source.page().revision);
    assert_eq!(source.page().rows[0].seq, 1024);
    source.ingest(page.rows, true).unwrap();
    assert_eq!(source.page().rows[0].content, "opaque update");
}

#[test]
fn older_call_replaces_served_orphan_with_exact_completed_call() {
    let mut source = Source::new("own-file".into(), HostTranscriptOlder::Available, true);
    let mut result = row("result", 2048, "tool_result");
    result.tool_id = Some("exact".into());
    result.tool_result = Some("opaque result".into());
    source.ingest(vec![result], false).unwrap();
    let before = source.revision;
    let mut call = row("call", 1024, "tool_call");
    call.tool_id = Some("exact".into());
    source.ingest(vec![call], true).unwrap();
    let page = source.page();
    assert_eq!(page.rows.len(), 1);
    assert_eq!(page.rows[0].id, "call");
    assert_eq!(page.rows[0].tool_result.as_deref(), Some("opaque result"));
    assert!(source
        .changes(before)
        .unwrap()
        .iter()
        .any(|change| change.removals == vec!["result"]));
}

#[test]
fn a_new_source_cut_cannot_resume_a_previous_visit() {
    let mut a = Source::new("A".into(), HostTranscriptOlder::Complete, true);
    a.ingest(vec![row("first", 1, "user")], false).unwrap();
    let previous = a.page();
    let b = Source::new("B".into(), HostTranscriptOlder::Complete, true);
    let again = Source::new("A".into(), HostTranscriptOlder::Complete, true);
    assert_ne!(previous.epoch, b.epoch);
    assert_ne!(previous.epoch, again.epoch);
    assert!(again
        .journal
        .since(&previous.epoch, previous.revision, again.revision)
        .is_none());
}

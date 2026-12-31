use super::*;

fn row(id: &str, kind: &str, tool: Option<&str>) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        kind: kind.into(),
        tool_id: tool.map(str::to_owned),
        ..Default::default()
    }
}

#[test]
fn page_extends_to_a_real_user_input_inside_the_bounded_window() {
    let mut rows = vec![
        row("first", "user", None),
        row("tool", "tool_result", Some("exact")),
        row("joined", "user", None),
        row("answer", "assistant", None),
    ];
    rows[2].input_mid_turn = Some(true);
    assert_eq!(turn_start(&rows, 3), Some(0));
    assert_eq!(turn_start(&rows[1..], 2), None);
}

#[test]
fn older_call_joins_only_the_exact_result_and_removes_its_served_identity() {
    let mut retained = ToolResults::default();
    let mut result = row("exact:result", "tool_result", Some("exact"));
    result.tool_result = Some("opaque result".into());
    result.tool_error = Some(false);
    result.tool_completed_at_ms = Some(42);
    retained.retain(&[result], 4, 4096).unwrap();
    let mut calls = vec![
        row("other", "tool_call", Some("other")),
        row("call", "tool_call", Some("exact")),
    ];
    calls[1].seq = 17;
    calls[1].tool_started_at_ms = Some(12);
    assert_eq!(retained.reconcile(&mut calls), vec!["exact:result"]);
    assert!(calls[0].tool_result.is_none());
    assert_eq!(calls[1].tool_result.as_deref(), Some("opaque result"));
    assert_eq!(calls[1].tool_status.as_deref(), Some("completed"));
    assert_eq!(calls[1].tool_started_at_ms, Some(12));
    assert_eq!(calls[1].tool_completed_at_ms, Some(42));
    assert_eq!((&calls[1].id, calls[1].seq), (&"call".to_owned(), 17));
    assert!(retained.reconcile(&mut calls).is_empty());
    assert!(ToolResults::default().reconcile(&mut calls).is_empty());
}

#[test]
fn capacity_refusal_preserves_retained_results() {
    let mut retained = ToolResults::default();
    retained
        .retain(&[row("a:result", "tool_result", Some("a"))], 1, 4096)
        .unwrap();
    assert!(retained
        .retain(&[row("b:result", "tool_result", Some("b"))], 1, 4096)
        .is_err());
    assert!(retained
        .retain(&[row("b:result", "tool_result", Some("b"))], 4, 0)
        .is_err());
    let mut calls = vec![
        row("a", "tool_call", Some("a")),
        row("b", "tool_call", Some("b")),
    ];
    assert_eq!(retained.reconcile(&mut calls), vec!["a:result"]);
}

#[test]
fn one_accepted_large_result_record_keeps_its_payload_and_other_exact_carry() {
    let mut retained = ToolResults::default();
    let mut small = row("small:result", "tool_result", Some("small"));
    small.tool_result = Some("small result".into());
    retained.retain(&[small], 1024, 4 * 1024 * 1024).unwrap();
    let mut large = row("large:result", "tool_result", Some("large"));
    large.tool_result = Some("A".repeat(5 * 1024 * 1024));
    retained.retain(&[large], 1024, 4 * 1024 * 1024).unwrap();
    let staged = retained.clone();
    assert!(
        Arc::ptr_eq(
            retained.results.get("large").unwrap(),
            staged.results.get("large").unwrap()
        ),
        "transaction staging shares accepted result bodies"
    );
    drop(staged);
    let mut calls = vec![
        row("large", "tool_call", Some("large")),
        row("small", "tool_call", Some("small")),
    ];
    assert_eq!(
        retained.reconcile(&mut calls),
        vec!["large:result", "small:result"]
    );
    assert_eq!(
        calls[0].tool_result.as_ref().unwrap().len(),
        5 * 1024 * 1024
    );
    assert_eq!(calls[1].tool_result.as_deref(), Some("small result"));
}

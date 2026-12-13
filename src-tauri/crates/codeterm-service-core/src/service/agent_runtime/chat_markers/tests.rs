use super::*;

fn row(kind: &str, subtype: Option<&str>, turn: Option<&str>) -> ChatMsg {
    ChatMsg {
        kind: kind.into(),
        system_subtype: subtype.map(str::to_owned),
        tool_flow_id: turn.map(str::to_owned),
        ..ChatMsg::default()
    }
}

fn mark(history: &mut Vec<ChatMsg>, marker: Marker<'_>) -> bool {
    let Some(row) = marker_row(history.iter(), &marker, 7) else {
        return false;
    };
    history.push(row);
    true
}

#[test]
fn host_and_provider_evidence_of_one_interrupt_mark_once() {
    let interrupted = Marker::Interrupted { turn: Some("one") };
    let mut bare = vec![row("user", None, None), row("assistant", None, Some("one"))];
    assert!(mark(&mut bare, interrupted.clone()));
    assert!(!mark(&mut bare, interrupted.clone()));
    assert!(!mark(&mut bare, Marker::Interrupted { turn: None }));
    for subtype in [INTERRUPTED, ABORTED] {
        for turn in [Some("one"), None] {
            let mut recorded = vec![row("user", None, None), row("system", Some(subtype), turn)];
            assert!(!mark(&mut recorded, interrupted.clone()));
        }
    }
    bare.push(row("user", None, None));
    assert!(mark(&mut bare, Marker::Interrupted { turn: Some("two") }));
}

#[test]
fn each_model_change_marks_once() {
    let first = Marker::ModelSwitch { model: "opaque-a" };
    let second = Marker::ModelSwitch { model: "opaque-b" };
    let mut history = vec![row("user", None, None)];
    assert!(mark(&mut history, first.clone()));
    assert!(!mark(&mut history, first.clone()));
    assert!(mark(&mut history, second.clone()));
    assert!(mark(&mut history, first.clone()));
    history.push(row("user", None, None));
    assert!(mark(&mut history, first));
}

#[test]
fn alias_resolution_is_not_a_model_switch_but_family_and_version_changes_are() {
    let registry = crate::agent::registry::AgentRegistry::new();
    assert!(same_model_for_marker(
        &registry,
        "claude",
        "haiku",
        "claude-haiku-5-5"
    ));
    assert!(same_model_for_marker(
        &registry,
        "claude",
        "claude-haiku-5-5",
        "haiku"
    ));
    assert!(!same_model_for_marker(
        &registry,
        "claude",
        "haiku",
        "claude-sonnet-5-5"
    ));
    assert!(!same_model_for_marker(
        &registry,
        "claude",
        "claude-haiku-4-5",
        "claude-haiku-5-5"
    ));
    assert!(!same_model_for_marker(
        &registry,
        "claude",
        "opus",
        "claude-opus-5-5[1m]"
    ));
}

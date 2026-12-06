use super::*;
use crate::agent::chat_types::{InteractiveElement, InteractiveOption, InteractiveQuestion};

#[test]
fn visit_range_excludes_prior_and_later_session_rows() {
    use codeterm_types::agent::delivery::SourceRecord;
    let record = |id: &str| SourceRecord::Structured {
        thread_id: "session".into(),
        item_id: id.into(),
    };
    let rows = ["old", "first", "last", "later"]
        .into_iter()
        .map(|id| ChatMsg {
            id: id.into(),
            kind: "user".into(),
            source_record: Some(record(id)),
            ..Default::default()
        })
        .collect();
    let archive = ContextEpochArchive {
        provider: "provider".into(),
        cwd: "cwd".into(),
        session_id: "session".into(),
        transport: ContextEpochTransport::ChatBackend,
        boundary: ContextEpochBoundary::ProviderHandoff,
        visit: Some(crate::multiplexer::types::ProviderSessionVisit {
            id: "visit".into(),
            tab_id: "tab".into(),
            account_id: None,
            account_namespace: None,
            launch_profile: None,
            model: None,
            session_name: None,
            last_used_ms: 0,
            start_after: Some(record("old")),
            end_at: Some(record("last")),
            end_offset: None,
            start_digest: None,
            end_digest: None,
            source_identity: None,
        }),
    };
    let selected = visit_messages(&archive, rows).unwrap();
    assert_eq!(
        selected
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        ["first", "last"]
    );
    assert!(visit_messages(
        &archive,
        vec![ChatMsg {
            source_record: Some(record("last")),
            ..Default::default()
        }]
    )
    .is_err());
}

fn interactive() -> Vec<InteractiveElement> {
    vec![InteractiveElement::Question(InteractiveQuestion {
        id: "question-1".into(),
        tool_use_id: "tool-1".into(),
        prompt: "Choose one".into(),
        header: None,
        options: vec![InteractiveOption {
            value: Some("one".into()),
            label: "One".into(),
            description: None,
        }],
        multi_select: false,
    })]
}

#[test]
fn provider_handoff_projects_previous_and_current_sessions_in_order() {
    let rows = project_timeline(vec![
        TimelineSegment {
            session_id: "previous-session".into(),
            boundary_before: None,
            read_only: true,
            messages: vec![ChatMsg {
                id: "previous-user".into(),
                kind: "user".into(),
                content: "earlier question".into(),
                interactive: interactive(),
                ..Default::default()
            }],
        },
        TimelineSegment {
            session_id: "current-session".into(),
            boundary_before: Some(ContextEpochBoundary::ProviderHandoff),
            read_only: false,
            messages: vec![
                ChatMsg {
                    id: "handoff-user".into(),
                    kind: "user".into(),
                    content: "Previous conversation handoff".into(),
                    interactive: interactive(),
                    ..Default::default()
                },
                ChatMsg {
                    id: "current-reply".into(),
                    kind: "assistant".into(),
                    content: "continued".into(),
                    ..Default::default()
                },
            ],
        },
    ]);

    assert_eq!(
        rows.iter()
            .map(|row| row.content.as_str())
            .collect::<Vec<_>>(),
        [
            "earlier question",
            "Provider handoff. Earlier conversation remains archived above.",
            "Previous conversation handoff",
            "continued",
        ]
    );
    assert!(rows[0].id.starts_with("provider-session:previous-session:"));
    assert!(rows[0].interactive.is_empty());
    assert_eq!(rows[1].system_subtype.as_deref(), Some("provider_handoff"));
    assert_eq!(rows[2].interactive.len(), 1);
    assert_eq!(
        rows.iter().map(|row| row.seq).collect::<Vec<_>>(),
        [0, 1, 2, 3]
    );
}

#[test]
fn a_tool_kept_running_in_an_archived_session_reads_as_interrupted() {
    let tool = || ChatMsg {
        id: "tool".into(),
        kind: "tool_call".into(),
        tool_status: Some("running".into()),
        ..Default::default()
    };
    let rows = project_timeline(vec![
        TimelineSegment {
            session_id: "previous-session".into(),
            boundary_before: None,
            read_only: true,
            messages: vec![tool()],
        },
        TimelineSegment {
            session_id: "current-session".into(),
            boundary_before: Some(ContextEpochBoundary::ContextReset),
            read_only: false,
            messages: vec![tool()],
        },
    ]);
    assert_eq!(rows[0].tool_status.as_deref(), Some("interrupted"));
    assert_eq!(rows[0].tool_interrupted, Some(true));
    assert_eq!(rows[2].tool_status.as_deref(), Some("running"));
}

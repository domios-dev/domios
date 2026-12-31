use super::*;
use crate::multiplexer::{
    state::MultiplexerState,
    types::{ContextEpochArchive, ContextEpochTransport},
};
use codeterm_types::agent::delivery::SourceRecord;
use std::collections::BTreeSet;

fn register(fixture: &ServiceFixture, path: &std::path::Path) {
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(Provider {
            path: path.into(),
            stored: false,
            structured: true,
            records: None,
        }));
}

fn messages() -> Vec<ChatMsg> {
    (0..401)
        .map(|index| ChatMsg {
            id: format!("mutable-{index}"),
            kind: "user".into(),
            content: format!("opaque-{index}"),
            source_record: Some(SourceRecord::Structured {
                thread_id: "own-session".into(),
                item_id: format!("mutable-{index}"),
            }),
            ..Default::default()
        })
        .collect()
}

fn attach(fixture: &ServiceFixture, tab: &str) -> HostTranscriptPage {
    let HostTranscriptRead::Page { page } =
        read(&fixture.service, tab, "restart-proof", false, None).unwrap()
    else {
        panic!("expected a reconstructed owning page")
    };
    page
}

fn all_pages(fixture: &ServiceFixture, tab: &str, mut current: HostTranscriptPage) -> Vec<ChatMsg> {
    let epoch = current.epoch.clone();
    let mut result = current.rows.clone();
    for _ in 0..16 {
        if current.older == HostTranscriptOlder::Complete {
            return result;
        }
        assert_eq!(current.older, HostTranscriptOlder::Available);
        let HostTranscriptPageResult::Page { page: older } = page(
            &fixture.service,
            tab,
            &epoch,
            &HostTranscriptTarget::Before {
                id: current.rows.first().unwrap().id.clone(),
            },
        )
        .unwrap() else {
            panic!("expected the next canonical older page")
        };
        assert_eq!(older.epoch, epoch);
        assert!(!older.rows.is_empty());
        assert!(older.rows.last().unwrap().seq < current.rows[0].seq);
        result.splice(0..0, older.rows.iter().cloned());
        current = older;
    }
    panic!("bounded reconstruction never reached the first row")
}

fn user_contents(rows: &[ChatMsg]) -> BTreeSet<String> {
    let contents: Vec<_> = rows
        .iter()
        .filter(|row| row.kind == "user")
        .map(|row| row.content.clone())
        .collect();
    let unique: BTreeSet<_> = contents.iter().cloned().collect();
    assert_eq!(unique.len(), contents.len(), "no duplicate restored input");
    unique
}

#[test]
fn physical_store_removal_survives_restart_first_older_and_archived_visit_reads() {
    let durable = tempfile::tempdir().unwrap();
    let path = durable.path().join("mutable-store.json");
    let mut original = messages();
    std::fs::write(
        &path,
        serde_json::to_vec(&serde_json::json!({"own-session":original})).unwrap(),
    )
    .unwrap();
    let (mut mux, tab) = MultiplexerState::new();
    let target = mux.get_tab_mut(&tab).unwrap();
    target.agent_type = Some("page-fixture".into());
    target.agent_session_id = Some("own-session".into());
    let before = ServiceFixture::new(mux);
    register(&before, &path);
    let initial = attach(&before, &tab);
    let initial_epoch = initial.epoch.clone();
    assert!(all_pages(&before, &tab, initial)
        .iter()
        .any(|row| row.id == "mutable-300"));
    let persisted = serde_json::to_vec(&before.service.mux.read().to_session_snapshot()).unwrap();
    drop(before);

    original.retain(|row| row.id != "mutable-300");
    std::fs::write(
        &path,
        serde_json::to_vec(&serde_json::json!({
            "own-session": original,
            "next-session": [ChatMsg {
                id: "next-input".into(),
                kind: "user".into(),
                content: "opaque-next".into(),
                ..Default::default()
            }]
        }))
        .unwrap(),
    )
    .unwrap();
    let snapshot = serde_json::from_slice(&persisted).unwrap();
    let restarted = ServiceFixture::new(MultiplexerState::from_session_snapshot(&snapshot));
    register(&restarted, &path);
    let first = attach(&restarted, &tab);
    assert_ne!(first.epoch, initial_epoch);
    let restarted_epoch = first.epoch.clone();
    assert!(first.rows.iter().all(|row| row.id != "mutable-300"));
    let expected = user_contents(&original);
    let rebuilt = all_pages(&restarted, &tab, first);
    assert_eq!(user_contents(&rebuilt), expected);
    assert_eq!(rebuilt.len(), original.len());
    assert!(matches!(
        page(
            &restarted.service,
            &tab,
            &restarted_epoch,
            &HostTranscriptTarget::Around {
                id: "mutable-300".into()
            }
        )
        .unwrap(),
        HostTranscriptPageResult::Unavailable { .. }
    ));

    {
        let mut mux = restarted.service.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.agent_session_id = Some("next-session".into());
        target.context_epoch_archives.push(ContextEpochArchive {
            provider: "page-fixture".into(),
            cwd: String::new(),
            session_id: "own-session".into(),
            transport: ContextEpochTransport::AgentProvider,
            boundary: Default::default(),
            visit: Some(crate::multiplexer::types::ProviderSessionVisit {
                id: "mutable-visit".into(),
                tab_id: tab.clone(),
                account_id: None,
                account_namespace: None,
                launch_profile: None,
                model: None,
                session_name: None,
                last_used_ms: 0,
                start_after: None,
                end_at: Some(SourceRecord::Structured {
                    thread_id: "own-session".into(),
                    item_id: "mutable-400".into(),
                }),
                end_offset: None,
                start_digest: None,
                end_digest: None,
                source_identity: Some("structured:own-session".into()),
            }),
            empty: false,
            cut_off_user: None,
            cut_off_answer: None,
        });
    }
    let current = attach(&restarted, &tab);
    let visits = all_pages(&restarted, &tab, current);
    let mut with_next = expected;
    with_next.insert("opaque-next".into());
    assert_eq!(user_contents(&visits), with_next);
    assert!(engine::for_tab(&tab).is_none());
}

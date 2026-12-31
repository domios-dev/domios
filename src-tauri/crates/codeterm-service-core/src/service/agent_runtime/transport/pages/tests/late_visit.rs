use super::*;
use crate::multiplexer::types::{
    ContextEpochArchive, ContextEpochBoundary, ContextEpochTransport, ProviderSessionVisit,
    SessionStoreBinding, SessionStoreEntry, SessionStoreRootRole,
};
use crate::service::agent_runtime::session_store;
use std::collections::BTreeMap;

fn launch(
    fixture: &ServiceFixture,
    tab: &str,
    provider: &str,
    thread: &str,
    nonce: &str,
) -> test_support::LiveRuntime {
    let target = {
        let mut mux = fixture.service.mux.write();
        let target = mux.get_tab_mut(tab).unwrap();
        target.agent_type = Some(provider.into());
        target.agent_session_id = Some(thread.into());
        target.session_binding_nonce = Some(nonce.into());
        target.reported_session_binding_nonce = Some(nonce.into());
        target.backing = TabBacking::ChatBackend {
            plugin_id: provider.into(),
            session_id: thread.into(),
        };
        target.clone()
    };
    test_support::loaded_runtime(
        &target,
        fixture.service.agent_registry.provider_arc(provider),
    )
}

fn archive(fixture: &ServiceFixture, tab: &str, provider: &str, thread: &str, visit: &str) {
    let session = engine::for_tab(tab).unwrap();
    let rows = session.cache.lock().snapshot();
    ChatBackendHistory::open_at(runtime_path(provider, thread))
        .try_upsert(&rows)
        .unwrap();
    let mut mux = fixture.service.mux.write();
    mux.get_tab_mut(tab)
        .unwrap()
        .context_epoch_archives
        .push(ContextEpochArchive {
            provider: provider.into(),
            cwd: String::new(),
            session_id: thread.into(),
            transport: ContextEpochTransport::ChatBackend,
            boundary: ContextEpochBoundary::ProviderHandoff,
            visit: Some(ProviderSessionVisit {
                id: visit.into(),
                tab_id: tab.into(),
                account_id: None,
                account_namespace: None,
                launch_profile: None,
                model: None,
                session_name: None,
                last_used_ms: 0,
                start_after: None,
                end_at: None,
                end_offset: None,
                start_digest: None,
                end_digest: None,
                source_identity: Some(format!("retained:{thread}")),
            }),
            empty: false,
            cut_off_user: None,
            cut_off_answer: None,
        });
}

fn rows(tab: &str, prefix: &str, count: usize) {
    let session = engine::for_tab(tab).unwrap();
    let mut cache = session.cache.lock();
    for index in 0..count {
        cache.reconcile_live(
            msg(&format!("{prefix}:{index}"), &format!("{prefix}:{index}")),
            index as u64,
        );
    }
}

fn before(fixture: &ServiceFixture, tab: &str, epoch: &str, id: &str) -> HostTranscriptPage {
    let HostTranscriptPageResult::Page { page } = host_page_at(
        &fixture.service,
        tab,
        epoch,
        &HostTranscriptTarget::Before { id: id.into() },
    )
    .unwrap() else {
        panic!("a late current-store write must not reject an unchanged history epoch")
    };
    assert_eq!(page.epoch, epoch);
    page
}

#[test]
fn a_b_a_history_keeps_issued_ids_and_sequences_across_late_store_finalization() {
    for deferred in [false, true] {
        let (mux, tab) = MultiplexerState::new();
        let fixture = ServiceFixture::new(mux);
        let provider_a = format!("late-A-{}", uuid::Uuid::new_v4());
        let provider_b = format!("late-B-{}", uuid::Uuid::new_v4());
        for provider in [&provider_a, &provider_b] {
            fixture
                .service
                .agent_registry
                .register_provider(Box::new(LoggedFixtureProvider {
                    id: provider.to_string(),
                }));
        }
        let first = launch(&fixture, &tab, &provider_a, "A", "first-A");
        rows(&tab, "first-A", 260);
        archive(&fixture, &tab, &provider_a, "A", "first-A-visit");
        drop(first);
        let second = launch(&fixture, &tab, &provider_b, "B", "B");
        rows(&tab, "B", 260);
        archive(&fixture, &tab, &provider_b, "B", "B-visit");
        drop(second);
        let _returned = launch(&fixture, &tab, &provider_a, "A", "returned-A");
        rows(&tab, "returned-A", 4);

        let path = fixture.temp.path().join("late-store");
        let binding = SessionStoreBinding {
            provider: provider_a.clone(),
            profile: None,
            entries: vec![SessionStoreEntry {
                variable: "OWNED_HISTORY_FIXTURE_HOME".into(),
                role: SessionStoreRootRole::Data,
                value: Some(path.to_string_lossy().into_owned()),
                resolved_path: Some(path.to_string_lossy().into_owned()),
                existed_at_bind: false,
                required: false,
                is_file: false,
            }],
        };
        if !deferred {
            fixture
                .service
                .mux
                .write()
                .get_tab_mut(&tab)
                .unwrap()
                .restorable_launch
                .session_store = Some(binding.clone());
        }
        let HostTranscriptRead::Page { page: current } =
            host_read(&fixture.service, &tab, None).unwrap()
        else {
            panic!("expected current A visit")
        };
        let early = before(&fixture, &tab, &current.epoch, &current.rows[0].id);
        assert_eq!(early.older, HostTranscriptOlder::Available);
        let known: BTreeMap<_, _> = early
            .rows
            .iter()
            .chain(&current.rows)
            .map(|row| (row.id.clone(), row.seq))
            .collect();

        std::fs::create_dir(&path).unwrap();
        session_store::finalize_bound_tab(
            &fixture.service,
            &tab,
            "returned-A",
            deferred.then_some(binding),
        );
        {
            let mut mux = fixture.service.mux.write();
            let target = mux.get_tab_mut(&tab).unwrap();
            target.restorable_launch.account_id = Some("default".into());
            for archive in &mut target.context_epoch_archives {
                let visit = archive.visit.as_mut().unwrap();
                visit.last_used_ms = 10_000;
                visit.model = Some("late-model-label".into());
                visit.session_name = Some("late-session-label".into());
            }
        }
        assert!(
            fixture
                .service
                .mux
                .read()
                .get_tab(&tab)
                .unwrap()
                .restorable_launch
                .session_store
                .as_ref()
                .unwrap()
                .entries[0]
                .existed_at_bind
        );
        let HostTranscriptRead::Page { page: reattached } =
            host_read(&fixture.service, &tab, None).unwrap()
        else {
            panic!("expected the unchanged current epoch after finalization")
        };
        assert_eq!(reattached.epoch, current.epoch);
        assert_eq!(reattached.rows, current.rows);
        let repeated = before(&fixture, &tab, &current.epoch, &current.rows[0].id);
        assert_eq!(repeated.rows, early.rows);

        let mut complete = early.rows.clone();
        complete.extend(current.rows);
        let mut oldest = early;
        for _ in 0..8 {
            if oldest.older == HostTranscriptOlder::Complete {
                break;
            }
            assert_eq!(oldest.older, HostTranscriptOlder::Available);
            let older = before(&fixture, &tab, &oldest.epoch, &oldest.rows[0].id);
            assert!(!older.rows.is_empty());
            assert!(older.rows.last().unwrap().seq < oldest.rows[0].seq);
            complete.splice(0..0, older.rows.iter().cloned());
            oldest = older;
        }
        assert_eq!(oldest.older, HostTranscriptOlder::Complete);
        let ids: HashSet<_> = complete.iter().map(|row| &row.id).collect();
        assert_eq!(ids.len(), complete.len());
        assert!(complete.windows(2).all(|pair| pair[0].seq < pair[1].seq));
        for (id, seq) in known {
            assert_eq!(complete.iter().find(|row| row.id == id).unwrap().seq, seq);
        }
        let expected: Vec<_> = [260, 260, 4]
            .into_iter()
            .zip(["first-A", "B", "returned-A"])
            .flat_map(|(count, prefix)| (0..count).map(move |index| format!("{prefix}:{index}")))
            .collect();
        assert_eq!(
            complete
                .iter()
                .filter(|row| row.kind == "assistant")
                .map(|row| row.content.clone())
                .collect::<Vec<_>>(),
            expected
        );
    }
}

use super::*;

mod paging;

#[test]
fn reader_admission_is_shared_across_tabs_and_a_worker_scope_reuses_its_permit() {
    let (mut mux, first) = crate::multiplexer::state::MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&first).unwrap();
    let second = mux.create_tab(&workspace).unwrap();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let mut held: Vec<_> = (0..4)
        .map(|_| try_admit_read(&fixture.service).unwrap())
        .collect();
    for tab in [&first, &second] {
        assert!(is_busy_error(
            &read(&fixture.service, tab, "reader", false, None)
                .err()
                .unwrap()
        ));
        assert!(is_busy_error(
            &page(
                &fixture.service,
                tab,
                "unknown",
                &HostTranscriptTarget::Around {
                    id: "opaque".into()
                }
            )
            .err()
            .unwrap()
        ));
        assert!(host::cut(&fixture.service, tab).epoch.is_none());
    }
    let admitted = held.pop().unwrap();
    assert!(matches!(
        admitted
            .run(|| read(&fixture.service, &first, "reader", false, None))
            .unwrap(),
        HostTranscriptRead::Page { .. }
    ));
    drop(held);
    assert!(read(&fixture.service, &second, "reader", false, None).is_ok());
}

#[test]
fn a_bootstrap_attach_and_resume_use_one_owner_without_creating_a_runtime() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().pending_greeting = Some("opaque greeting".into());
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let HostTranscriptRead::Page { page } =
        read(&fixture.service, &tab, "reader-A", true, None).unwrap()
    else {
        panic!("expected owning page")
    };
    assert!(page.rows.is_empty());
    assert_eq!(page.older, HostTranscriptOlder::Complete);
    let known = HostTranscriptCut {
        epoch: page.epoch,
        revision: page.revision,
    };
    assert!(
        matches!(read(&fixture.service, &tab, "reader-B", false, Some(&known)).unwrap(), HostTranscriptRead::Page { page } if page.rows.is_empty() && page.epoch == known.epoch)
    );
    assert!(engine::for_tab(&tab).is_none());
}

#[test]
fn a_binding_replacement_rejects_an_old_exact_target_instead_of_reusing_its_position() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().pending_greeting = Some("opaque greeting".into());
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let HostTranscriptRead::Page { page: old } =
        read(&fixture.service, &tab, "old-reader", false, None).unwrap()
    else {
        panic!("expected owning page")
    };
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .session_binding_nonce = Some("replacement".into());
    let HostTranscriptRead::Page { page: current } =
        read(&fixture.service, &tab, "new-reader", false, None).unwrap()
    else {
        panic!("expected replacement page")
    };
    assert_ne!(old.epoch, current.epoch);
    assert!(matches!(
        page(
            &fixture.service,
            &tab,
            &old.epoch,
            &HostTranscriptTarget::Around {
                id: "old-unbound-target".into()
            }
        )
        .unwrap(),
        HostTranscriptPageResult::Unavailable {
            reason: HostTranscriptUnavailable::EpochChanged
        }
    ));
}

#[test]
fn a_removed_bound_provider_returns_a_typed_source_notice_for_read_and_exact_page() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    let target = mux.get_tab_mut(&tab).unwrap();
    target.agent_type = Some("removed-provider".into());
    target.agent_session_id = Some("bound-session".into());
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    assert!(
        matches!(read(&fixture.service, &tab, "own-reader", false, None).unwrap(), HostTranscriptRead::Unavailable { reason: HostTranscriptSourceUnavailable::ProviderRemoved, detail: Some(detail) } if detail.contains("removed-provider"))
    );
    assert!(
        matches!(page(&fixture.service, &tab, "old-epoch", &HostTranscriptTarget::Around { id: "old-row".into() }).unwrap(), HostTranscriptPageResult::SourceUnavailable { reason: HostTranscriptSourceUnavailable::ProviderRemoved, detail: Some(detail) } if detail.contains("removed-provider"))
    );
    assert!(engine::for_tab(&tab).is_none());
}

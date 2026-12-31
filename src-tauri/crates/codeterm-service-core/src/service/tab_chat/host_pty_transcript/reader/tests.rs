use super::*;

fn row(id: &str, seq: i64) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        seq,
        kind: "user".into(),
        ..Default::default()
    }
}

#[test]
fn owner_reads_replay_the_same_cut_and_bound_exact_pages_without_reminting_positions() {
    let (mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let nonce = fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .session_binding_nonce
        .clone();
    let cut = super::super::cut(&fixture.service, &tab);
    seed_rows(
        &fixture.service,
        &tab,
        "",
        nonce.as_deref(),
        "cold-owner",
        (0..250)
            .map(|seq| row(&format!("input-{seq}"), seq))
            .collect(),
        HostTranscriptOlder::Complete,
        &cut,
    )
    .unwrap();
    let HostTranscriptRead::Page { page: initial } =
        read(&fixture.service, &tab, "", nonce.as_deref(), None)
            .unwrap()
            .unwrap()
    else {
        panic!("expected a page")
    };
    assert_eq!(initial.rows.len(), 200);
    assert_eq!(initial.rows[0].seq, 50);
    let cut = HostTranscriptCut {
        epoch: initial.epoch.clone(),
        revision: initial.revision,
    };
    assert!(
        matches!(read(&fixture.service, &tab, "", nonce.as_deref(), Some(&cut)).unwrap(), Some(HostTranscriptRead::Changes { changes, .. }) if changes.is_empty())
    );
    let HostTranscriptPageResult::Page { page: older } = page(
        &fixture.service,
        &tab,
        "",
        nonce.as_deref(),
        &cut.epoch,
        &HostTranscriptTarget::Before {
            id: "input-50".into(),
        },
    )
    .unwrap() else {
        panic!("expected an exact page")
    };
    assert_eq!(older.rows.len(), 50);
    assert_eq!(older.rows[49].seq, 49);
    assert_eq!(older.revision, cut.revision);
    let HostTranscriptPageResult::Page { page: newer } = page(
        &fixture.service,
        &tab,
        "",
        nonce.as_deref(),
        &cut.epoch,
        &HostTranscriptTarget::After {
            id: "input-200".into(),
        },
    )
    .unwrap() else {
        panic!("expected exact adjacent page")
    };
    assert_eq!(newer.rows.len(), 49);
    assert_eq!(newer.rows.first().unwrap().seq, 201);
    assert_eq!(newer.rows.last().unwrap().seq, 249);
}

#[test]
fn old_source_initialization_cannot_replace_a_newly_published_source() {
    let (mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let nonce = fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .session_binding_nonce
        .clone();
    let captured = super::super::cut(&fixture.service, &tab);
    seed_rows(
        &fixture.service,
        &tab,
        "",
        nonce.as_deref(),
        "new-file",
        vec![row("new", 0)],
        HostTranscriptOlder::Complete,
        &captured,
    )
    .unwrap();
    assert!(seed_rows(
        &fixture.service,
        &tab,
        "",
        nonce.as_deref(),
        "old-file",
        vec![row("old", 0)],
        HostTranscriptOlder::Complete,
        &captured
    )
    .is_err());
    let HostTranscriptRead::Page { page } =
        read(&fixture.service, &tab, "", nonce.as_deref(), None)
            .unwrap()
            .unwrap()
    else {
        panic!("expected new source")
    };
    assert_eq!(page.rows[0].id, "new");
}

#[test]
fn a_quiet_session_binding_announces_replacement_of_the_unbound_owner_once() {
    let (mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let nonce = fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .session_binding_nonce
        .clone();
    let cut = super::super::cut(&fixture.service, &tab);
    let old = seed_rows(
        &fixture.service,
        &tab,
        "",
        nonce.as_deref(),
        "unbound",
        Vec::new(),
        HostTranscriptOlder::Complete,
        &cut,
    )
    .unwrap();
    let observed = Arc::new(Mutex::new(Vec::new()));
    let capture = observed.clone();
    let listener = fixture
        .ui
        .listen(&format!("tab-chat-msg-{tab}"), move |payload| {
            capture.lock().push(payload.clone());
        });
    {
        let mut mux = fixture.service.mux.write();
        let current = mux.get_tab_mut(&tab).unwrap();
        current.agent_type = Some("opaque-provider".into());
        current.agent_session_id = Some("quiet-session".into());
    }
    binding_changed(&fixture.service, &tab);
    binding_changed(&fixture.service, &tab);
    let changes = observed.lock();
    assert_eq!(changes.len(), 1);
    assert_ne!(changes[0]["transcript_change"]["epoch"], old.epoch);
    assert!(changes[0]["transcript_change"]["upserts"]
        .as_array()
        .unwrap()
        .is_empty());
    fixture.ui.unlisten(listener);
}

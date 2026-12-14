use super::*;

#[test]
fn clear_starts_fresh_again_and_again_but_never_under_running_work() {
    let fixture = RuntimeFixture::new();
    let thread = || {
        let mux = fixture.service.mux.read();
        mux.get_tab(&fixture.tab).unwrap().agent_session_id.clone()
    };
    let with_tab = |edit: &dyn Fn(&mut crate::multiplexer::types::Tab)| {
        edit(
            fixture
                .service
                .mux
                .write()
                .get_tab_mut(&fixture.tab)
                .unwrap(),
        );
    };
    let refused = || {
        let (before, requests) = (thread(), fixture.requests());
        let reason = fixture
            .service
            .clear_conversation(&fixture.tab)
            .unwrap_err();
        assert_eq!(reason, agent_runtime::clear::WORKING);
        assert_eq!((thread(), fixture.requests()), (before, requests));
    };

    let session = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
    session.context.lock().active_turn_id = Some("turn".into());
    refused();
    session.context.lock().active_turn_id = None;
    with_tab(&|tab| {
        let background = &mut tab.provider_signals.background;
        background.running.insert("task".into(), "build".into());
    });
    refused();
    with_tab(&|tab| {
        tab.provider_signals.background.running.clear();
        // A chat reopened from the closed list.
        tab.close_restore = Some(crate::multiplexer::types::CloseRestoreTabState {
            exact_session: true,
            ..Default::default()
        });
    });

    for _ in 0..2 {
        let before = thread();
        fixture.service.clear_conversation(&fixture.tab).unwrap();
        assert_ne!(thread(), before);
    }
    let requests = fixture.requests();
    let opened = requests
        .iter()
        .rfind(|request| request["method"] == "openThread")
        .unwrap();
    assert_eq!(opened["params"]["settings"]["model"], "supplied-model");
    let mux = fixture.service.mux.read();
    assert_eq!(
        mux.get_tab(&fixture.tab)
            .unwrap()
            .context_epoch_archives
            .len(),
        2
    );
}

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
    let refused = |named: Option<String>| {
        let state = || {
            let mux = fixture.service.mux.read();
            let tab = mux.get_tab(&fixture.tab).unwrap();
            let exact = tab.close_restore.as_ref().unwrap().exact_session;
            (tab.session_binding_nonce.clone(), exact)
        };
        let (before, requests) = ((thread(), state()), fixture.requests());
        let reason = fixture
            .service
            .clear_conversation(&fixture.tab, named.as_deref())
            .unwrap_err();
        assert_eq!(
            ((thread(), state()), fixture.requests()),
            (before, requests)
        );
        reason
    };
    with_tab(&|tab| {
        // A chat reopened from the closed list.
        tab.close_restore = Some(crate::multiplexer::types::CloseRestoreTabState {
            exact_session: true,
            ..Default::default()
        });
    });

    let session = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
    session.context.lock().active_turn_id = Some("turn".into());
    let working = refused(thread());
    assert_eq!(working, agent_runtime::clear::WORKING);
    assert_eq!(
        agent_runtime::clear::refusal_code(&working),
        Some("clear_agent_working")
    );
    session.context.lock().active_turn_id = None;
    with_tab(&|tab| {
        let background = &mut tab.provider_signals.background;
        background.running.insert("task".into(), "build".into());
    });
    let background = refused(thread());
    assert_eq!(background, agent_runtime::clear::BACKGROUND_WORK);
    assert_eq!(
        agent_runtime::clear::refusal_code(&background),
        Some("clear_background_work")
    );
    with_tab(&|tab| tab.provider_signals.background.running.clear());

    for _ in 0..2 {
        let before = thread();
        fixture
            .service
            .clear_conversation(&fixture.tab, before.as_deref())
            .unwrap();
        assert_ne!(thread(), before);
        // A second window still shows the conversation that was just left.
        with_tab(&|tab| tab.close_restore = Some(Default::default()));
        let moved = refused(before);
        assert_eq!(moved, agent_runtime::clear::MOVED);
        assert_eq!(
            agent_runtime::clear::refusal_code(&moved),
            Some("clear_conversation_moved")
        );
    }
    fixture
        .service
        .chat_send_ledger
        .try_start(&fixture.tab, "opaque input", None)
        .unwrap();
    let in_flight = refused(thread());
    assert_eq!(in_flight, agent_runtime::clear::MESSAGE);
    assert_eq!(
        agent_runtime::clear::refusal_code(&in_flight),
        Some("clear_message_in_flight")
    );
    let requests = fixture.requests();
    let opened = requests
        .iter()
        .rfind(|request| request["method"] == "openThread")
        .unwrap();
    assert_eq!(opened["params"]["settings"]["model"], "supplied-model");
    let mux = fixture.service.mux.read();
    let archives = &mux.get_tab(&fixture.tab).unwrap().context_epoch_archives;
    assert_eq!(archives.len(), 2);
    // The shared fixture returns a history message for every opened thread, so neither epoch is empty.
    assert!(!archives[0].empty);
    assert!(!archives[1].empty);
}

#[test]
fn clear_twice_marks_only_the_empty_second_session_as_empty() {
    const EMPTY_AFTER_CLEAR_SOURCE: &str = r#"
module.exports = {
  runtimePlan(ctx, op) {
    const method = op.kind === 'control' && op.action === 'restoreContext' ? 'thread/inject_items' : op.kind;
    return {action:{kind:'request',call:{method,params:op}},state:null};
  },
  runtimeResponse(ctx, op, state, reply) {
    let result = {kind:'done'};
    if (op.kind === 'initialize') result = {kind:'initialized',binaryVersion:'fixture-runtime'};
    if (op.kind === 'resumeThread' || op.kind === 'openThread')
      result = {kind:'threadLoaded',threadId:op.threadId || ctx.bindingNonce,settings:op.settings};
    if (op.kind === 'readHistory') {
      const items = op.threadId === 'own-thread'
        ? [{id:op.threadId+'-history',seq:0,type:'assistant',content:op.threadId+' history'}]
        : [];
      result = {kind:'historyPage',threadId:op.threadId,items,openItems:[]};
    }
    return {kind:'complete',result};
  },
  runtimeReduce(ctx, state, frames) { return {state:null,events:[]}; }
};
"#;
    let fixture = RuntimeFixture::with_source(EMPTY_AFTER_CLEAR_SOURCE);
    let thread = || {
        let mux = fixture.service.mux.read();
        mux.get_tab(&fixture.tab).unwrap().agent_session_id.clone()
    };

    for _ in 0..2 {
        let before = thread();
        fixture
            .service
            .clear_conversation(&fixture.tab, before.as_deref())
            .unwrap();
        assert_ne!(thread(), before);
    }

    let mux = fixture.service.mux.read();
    let archives = &mux.get_tab(&fixture.tab).unwrap().context_epoch_archives;
    assert_eq!(archives.len(), 2);
    assert!(!archives[0].empty);
    assert!(archives[1].empty);
}

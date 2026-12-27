use super::*;
use crate::multiplexer::state::MultiplexerState;

#[test]
fn restored_shell_uses_live_pty_admission_without_prompt_markers_and_agent_still_requires_ready() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.restored_from_snapshot = true;
    let pty = Some("replacement-pty");
    for (stage, tab_pty, live_pty, expected) in [
        (None, None, None, [false, false]),
        (Some(BootStage::PtyStarting), None, None, [false, false]),
        (Some(BootStage::PtyStarting), pty, None, [false, false]),
        (Some(BootStage::ReaderReady), pty, None, [false, false]),
        (Some(BootStage::PtyReattached), pty, None, [false, false]),
        (None, pty, pty, [true, false]),
        (Some(BootStage::PtyReattached), pty, pty, [true, false]),
        (Some(BootStage::ShellReady), pty, pty, [true, false]),
        (Some(BootStage::AgentReady), pty, pty, [true, true]),
        (Some(BootStage::SpawnFailed), None, None, [false, false]),
        (
            Some(BootStage::PtyReattached),
            pty,
            Some("old-pty"),
            [false, false],
        ),
    ] {
        for (agent, expected) in expected.into_iter().enumerate() {
            tab.agent_type = (agent == 1).then(|| "opaque-provider".into());
            tab.pty_id = tab_pty.map(str::to_owned);
            tab.boot_stage = stage;
            assert_eq!(
                recipient_ready(tab, live_pty),
                expected,
                "agent={agent} stage={stage:?} tab_pty={tab_pty:?} live_pty={live_pty:?}"
            );
        }
    }
}

#[test]
fn restored_never_woken_chat_delivers_once_through_gateway_and_settles_reminder() {
    use crate::delayed_send::{DelayedSendQueue, ReminderCreator};
    use crate::service::agent_runtime::{engine, model::RuntimePhase};
    use std::{pin::Pin, sync::atomic::Ordering, task::Poll};
    use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader, ReadBuf};

    const PAYLOAD: &str = "opaque-delayed-cold-chat";
    let (fixture, tab_id, peer, _cleanup) =
        engine::sync_fixture::runtime_fixture_without_remote_history(
            engine::sync_fixture::RUNTIME_FIXTURE_SOURCE,
        );
    let session = engine::for_tab(&tab_id).unwrap();
    session.thread_loaded.store(false, Ordering::Release);
    session.state.lock().phase = RuntimePhase::Loading;
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.restored_from_snapshot = true;
        tab.agent_booting = true;
        tab.boot_stage = Some(BootStage::AgentLaunching);
        tab.agent_runtime_config = Some(serde_json::json!({"unusedThreadId":"own-thread"}));
        assert!(tab.pty_id.is_none());
        assert!(recipient_ready(tab, None));
    }
    let _storage = fixture.install_seeded_storage_desk();
    let queue = fixture.service.ext::<DelayedSendQueue>();
    let reminder = queue
        .enqueue(
            tab_id.clone(),
            None,
            Some("own-thread".into()),
            PAYLOAD.into(),
            Some(100),
            ReminderCreator::default(),
        )
        .unwrap();
    let claimed = queue.claim_due(100).unwrap().pop().unwrap();
    assert_eq!(claimed.id, reminder.id);
    let peer = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        for method in ["fixture/initialize", "fixture/resume", "fixture/submit"] {
            let mut line = String::new();
            tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
                .await
                .unwrap()
                .unwrap();
            let request: serde_json::Value = serde_json::from_str(&line).unwrap();
            assert_eq!(request["method"], method);
            if method == "fixture/submit" {
                assert_eq!(request["params"]["threadId"], "own-thread");
                assert_eq!(
                    request["params"]["input"]["text"]
                        .as_str()
                        .unwrap()
                        .matches(PAYLOAD)
                        .count(),
                    1
                );
            }
            let reply = serde_json::json!({
                "jsonrpc":"2.0", "id":request["id"],
                "result":{"turnId":"delayed-turn"}
            });
            peer.get_mut()
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
        }
        peer
    });
    let service = std::sync::Arc::new(fixture.service.clone());
    let mut peer = crate::async_runtime::block_on(async {
        tokio::time::timeout(
            Duration::from_secs(5),
            super::super::deliver_claimed(&service, claimed),
        )
        .await
        .unwrap()
        .unwrap();
        peer.await.unwrap()
    });
    crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab_id);
    assert!(session.thread_loaded.load(Ordering::Acquire));
    assert!(queue.list(Some(&tab_id)).is_empty());
    assert!(queue.claim_due(u64::MAX).unwrap().is_empty());
    crate::async_runtime::block_on(std::future::poll_fn(|cx| {
        let mut bytes = [0; 1];
        let mut buffer = ReadBuf::new(&mut bytes);
        assert!(Pin::new(&mut peer).poll_read(cx, &mut buffer).is_pending());
        Poll::Ready(())
    }));
    engine::test_support::stop_test(&tab_id);
}

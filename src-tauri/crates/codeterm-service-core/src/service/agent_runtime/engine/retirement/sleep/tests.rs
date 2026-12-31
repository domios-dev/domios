use super::*;
use crate::service::agent_runtime::{authority, engine, process::test_ports};
use std::sync::atomic::Ordering;

fn stop_error(_svc: &ServiceContext, tab: &str) -> Result<(), String> {
    let process = engine::for_tab(tab)
        .unwrap()
        .process
        .lock()
        .clone()
        .unwrap();
    let _ = crate::async_runtime::block_on(process.finish());
    Err("injected owned cleanup error".into())
}

async fn failed_cleanup(
    svc: &ServiceContext,
    tab: &str,
    session: &Arc<Session>,
    process: &Arc<Process>,
) {
    let mut completion = closed::retire(svc.clone(), tab.into(), session.clone(), process.clone());
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if completion
                .borrow_and_update()
                .as_ref()
                .is_some_and(Result::is_err)
            {
                break;
            }
            completion.changed().await.unwrap();
        }
    })
    .await
    .unwrap();
}

#[test]
fn failed_sleep_restores_after_confirmed_cleanup_and_delivers_preconfirmation_input_once() {
    use codeterm_types::agent::delivery::ChatSendState;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let (fixture, tab, _old_peer, _cleanup) = engine::sync_fixture::runtime_fixture();
    let session = engine::for_tab(&tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let (_retained, exited) = test_ports::retain_child(&process);
    let (done, result) = std::sync::mpsc::channel();
    fixture.service.ext_or_init(|| RecoveryDone(done));
    fixture
        .service
        .register_host_extension(Arc::new(crate::service::tab::RuntimeStopOverride(
            stop_error,
        )))
        .unwrap_or_else(|_| panic!("duplicate stop override"));
    let owner = fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .tab(&tab);
    owner.running.store(true, Ordering::Release);
    assert!(fixture.service.sleep_tab(&tab).is_err());
    crate::async_runtime::block_on(failed_cleanup(&fixture.service, &tab, &session, &process));
    let reservation = fixture
        .service
        .reserve_user_send_with_replay_only(&tab, Some("sleep-held-input".into()), false)
        .unwrap();
    fixture
        .service
        .prepare_and_admit_user_send(
            reservation,
            crate::service::messenger::HumanInput::composer("opaque held input"),
            false,
        )
        .unwrap();
    let queued = fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .queued(&tab)
        .unwrap();
    assert_eq!(queued.len(), 1);
    let id = queued[0].send_id.clone();
    assert!(!fixture
        .service
        .chat_send_ledger
        .user_payload_may_have_been_written(&id));
    assert!(
        !fixture
            .service
            .mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .restored_from_snapshot
    );
    assert!(engine::require_launch_authority(&fixture.service, &tab).is_err());
    let wake = owner.wake_generation.load(Ordering::Acquire);
    exited.send_replace(true);
    assert!(result.recv_timeout(Duration::from_secs(5)).unwrap());
    let snapshot = fixture.service.mux.read().get_tab(&tab).unwrap().clone();
    assert!(!snapshot.frozen);
    assert!(snapshot.restored_from_snapshot);
    assert!(owner.wake_generation.load(Ordering::Acquire) > wake);
    engine::require_launch_authority(&fixture.service, &tab).unwrap();
    assert!(authority::verifies(
        &fixture.service,
        &tab,
        &session.provider,
        snapshot.session_binding_nonce.as_deref().unwrap()
    ));
    let (peer, _restarted) = engine::sync_fixture::attach_runtime_peer(&fixture, &tab);
    let expected = id.clone();
    let reply = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        let mut line = String::new();
        tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        let request: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(request["method"], "fixture/submit");
        assert_eq!(request["params"]["sendId"], expected);
        assert_eq!(request["params"]["input"]["text"], "opaque held input");
        peer.get_mut()
            .write_all(
                format!(
                    "{}\n",
                    serde_json::json!({"id":request["id"],"result":{"turnId":"accepted"}})
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        peer
    });
    fixture.service.drain_user_owner(&tab).unwrap();
    let mut peer = crate::async_runtime::block_on(reply).unwrap();
    assert_eq!(
        fixture.service.chat_send_ledger.status(&id).unwrap().state,
        ChatSendState::Written
    );
    fixture.service.drain_user_owner(&tab).unwrap();
    use std::{
        pin::Pin,
        task::{Context, Poll, Waker},
    };
    use tokio::io::AsyncBufRead;
    assert!(matches!(
        Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
        Poll::Pending
    ));
    let nonce = snapshot.session_binding_nonce.unwrap();
    authority::rotate_restart(&fixture.service, &tab, &session.provider, &nonce).unwrap();
}

#[test]
fn unconfirmed_sleep_stays_unrestored_and_a_replaced_binding_is_not_marked_after_exit() {
    for quiet in [false, true] {
        let (fixture, tab, _peer, _cleanup) = engine::sync_fixture::runtime_fixture();
        let session = engine::for_tab(&tab).unwrap();
        let process = session.process.lock().clone().unwrap();
        let (_retained, exited) = test_ports::retain_child(&process);
        let (done, result) = std::sync::mpsc::channel();
        fixture.service.ext_or_init(|| RecoveryDone(done));
        fixture
            .service
            .register_host_extension(Arc::new(crate::service::tab::RuntimeStopOverride(
                stop_error,
            )))
            .unwrap_or_else(|_| panic!("duplicate stop override"));
        assert!(fixture.service.sleep_tab(&tab).is_err());
        crate::async_runtime::block_on(failed_cleanup(&fixture.service, &tab, &session, &process));
        assert!(
            !fixture
                .service
                .mux
                .read()
                .get_tab(&tab)
                .unwrap()
                .restored_from_snapshot
        );
        assert!(engine::require_launch_authority(&fixture.service, &tab).is_err());
        assert!(result.try_recv().is_err());
        let owner = fixture
            .service
            .pending_delivery_payloads
            .user_sends
            .tab(&tab);
        owner.running.store(true, Ordering::Release);
        if quiet {
            let reservation = fixture
                .service
                .reserve_user_send_with_replay_only(&tab, Some("before-person-stop".into()), false)
                .unwrap();
            fixture
                .service
                .prepare_and_admit_user_send(
                    reservation,
                    crate::service::messenger::HumanInput::composer("held before stop"),
                    false,
                )
                .unwrap();
            session.recovery.cancel_for_stop();
            session.recovery.mark_quiet_stop_if_current();
            assert!(session.recovery.quiet_stop());
        } else {
            fixture
                .service
                .mux
                .write()
                .get_tab_mut(&tab)
                .unwrap()
                .session_binding_nonce = Some("replacement".into());
        }
        let wake = owner.wake_generation.load(Ordering::Acquire);
        exited.send_replace(true);
        assert_eq!(result.recv_timeout(Duration::from_secs(5)).unwrap(), quiet);
        assert_eq!(
            fixture
                .service
                .mux
                .read()
                .get_tab(&tab)
                .unwrap()
                .restored_from_snapshot,
            quiet
        );
        assert_eq!(owner.wake_generation.load(Ordering::Acquire), wake);
        if quiet {
            assert!(engine::for_tab(&tab).is_none());
            engine::require_launch_authority(&fixture.service, &tab).unwrap();
            let reservation = fixture
                .service
                .reserve_user_send_with_replay_only(&tab, Some("person-after-stop".into()), false)
                .unwrap();
            assert!(
                fixture
                    .service
                    .mux
                    .read()
                    .get_tab(&tab)
                    .unwrap()
                    .agent_booting,
                "RestoreRuntime materializes the explicit person's send"
            );
            fixture
                .service
                .prepare_and_admit_user_send(
                    reservation,
                    crate::service::messenger::HumanInput::composer("person wakes restored chat"),
                    false,
                )
                .unwrap();
            let queue = fixture
                .service
                .pending_delivery_payloads
                .user_sends
                .queued(&tab)
                .unwrap();
            assert_eq!(queue.len(), 2);
            assert!(queue.iter().all(|record| !fixture
                .service
                .chat_send_ledger
                .user_payload_may_have_been_written(&record.send_id)));
        }
    }
}

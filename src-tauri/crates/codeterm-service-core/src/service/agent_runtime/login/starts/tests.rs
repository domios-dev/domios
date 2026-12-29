use super::*;
use std::sync::{atomic::AtomicUsize, mpsc};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

const PROVIDER: &str = r#"module.exports = {
  runtimePlan(ctx,op) { return {action:{kind:'request',call:{method:'fixture/control',params:op}},state:null}; },
  runtimeResponse(ctx,op,state,reply) { return {kind:'complete',result:{kind:'done'},events:[
    {kind:'authLogin',login:{status:'pending',method:'browser',loginId:'provider-B',url:'https://example.test/fixture-B',codeInput:true}}
  ]}; },
  runtimeReduce(ctx,state,frames) { return {state:null,events:[]}; }
};"#;

fn call(svc: &ServiceContext, tab: &str, request: Value) -> Result<Value, String> {
    crate::async_runtime::block_on(super::super::operate(
        svc,
        tab,
        serde_json::from_value(request).unwrap(),
    ))
}

#[test]
fn cli_first_start_can_end_before_its_challenge_and_never_touches_the_new_start() {
    exercise(false, false);
    exercise(false, true);
}

#[test]
fn native_first_start_can_end_before_its_challenge_and_never_touches_the_new_start() {
    exercise(true, false);
}

#[test]
fn first_cli_signin_from_an_empty_view_uses_the_restarted_runtime_binding() {
    let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let session = engine::for_tab(&tab).unwrap();
    *session.auth.lock() = RuntimeAuthState::SignedOut;
    session.context.lock().epoch = 3;
    session.state.lock().epoch = 3;
    cli::tests::register_cli_login_provider_for(&fixture, &session.provider);
    let mut binding = session_login_binding(&fixture.service, &tab, &session);
    binding.epoch = 0;
    let writes = Arc::new(AtomicUsize::new(0));
    let observed = writes.clone();
    let (started, ready) = mpsc::sync_channel(0);
    let (release, released) = mpsc::sync_channel(0);
    let released = Mutex::new(released);
    fixture.service.ext_or_init(|| {
        cli::StartPort(Arc::new(move |svc, tab, id| {
            observed.fetch_add(1, Ordering::SeqCst);
            cli::observe_for_start_test(
                svc,
                tab,
                id,
                "https://example.test/first-after-restart".into(),
            );
            started.send(()).unwrap();
            released
                .lock()
                .recv_timeout(Duration::from_secs(10))
                .unwrap();
            Err("Sign-in canceled".into())
        }))
    });
    let id = uuid::Uuid::new_v4().to_string();
    let pending = call(
        &fixture.service,
        &tab,
        json!({"method":"browser","ownerConfirmed":true,"startId":id,"binding":binding}),
    )
    .unwrap();
    ready.recv_timeout(Duration::from_secs(10)).unwrap();
    assert_eq!(pending["loginBinding"]["epoch"], 3);
    let shown = super::super::show(&fixture.service, &tab).unwrap();
    assert_eq!(
        shown["login"]["url"],
        "https://example.test/first-after-restart"
    );
    assert_eq!(writes.load(Ordering::SeqCst), 1);
    call(
        &fixture.service,
        &tab,
        json!({"action":"cancel","startId":id,"loginId":shown["login"]["loginId"]}),
    )
    .unwrap();
    release.send(()).unwrap();
    fixture
        .service
        .ready_user_send_tasks
        .wait(&tab, Duration::from_secs(10));
    cli::close(&tab);
}

fn exercise(native: bool, replacing: bool) {
    let (fixture, tab, peer, _cleanup) = if native {
        let (fixture, tab, peer, cleanup) = engine::test_support::runtime_fixture_with(PROVIDER);
        *engine::for_tab(&tab).unwrap().auth.lock() = RuntimeAuthState::SignedOut;
        (fixture, tab, Some(peer), Some(cleanup))
    } else {
        let (fixture, tab, _stopping) = cli::tests::pending();
        cli::close(&tab);
        cli::tests::register_cli_login_provider(&fixture);
        (fixture, tab, None, None)
    };
    let provider = fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .agent_type
        .clone()
        .unwrap_or_else(|| "fixture".into());
    let writes = Arc::new(AtomicUsize::new(0));
    let observed = writes.clone();
    let (finish_wire, finished_wire) = tokio::sync::oneshot::channel();
    let wire = peer.map(|peer| {
        crate::async_runtime::spawn(async move {
            let mut peer = BufReader::new(peer);
            let mut line = String::new();
            assert!(peer.read_line(&mut line).await.unwrap() > 0);
            let request: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(request["method"], "fixture/control");
            assert_eq!(request["params"]["kind"], "control");
            assert_eq!(request["params"]["value"]["action"], "start");
            observed.fetch_add(1, Ordering::SeqCst);
            let reply = json!({"id":request["id"],"result":{}});
            peer.get_mut()
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
            let _ = finished_wire.await;
        })
    });
    let (process_ready, process_started) = mpsc::sync_channel(0);
    let (release_process, process_released) = mpsc::sync_channel(0);
    if !native {
        let observed = writes.clone();
        let process_released = Mutex::new(process_released);
        fixture.service.ext_or_init(|| {
            cli::StartPort(Arc::new(move |svc, tab, id| {
                observed.fetch_add(1, Ordering::SeqCst);
                cli::observe_for_start_test(svc, tab, id, "https://example.test/fixture-B".into());
                process_ready.send(()).unwrap();
                process_released
                    .lock()
                    .recv_timeout(Duration::from_secs(10))
                    .unwrap();
                Err("Sign-in canceled".into())
            }))
        });
    }
    let unknown = uuid::Uuid::new_v4().to_string();
    let refused = call(
        &fixture.service,
        &tab,
        json!({"action":"cancel","providerId":provider,"startId":unknown}),
    )
    .unwrap_err();
    let receipt: Value = serde_json::from_str(&refused).unwrap();
    assert_eq!(receipt["outcome"], "refused");
    assert_eq!(receipt["endedStartId"], unknown);
    assert!(call(
        &fixture.service,
        &tab,
        json!({"method":"browser","ownerConfirmed":true,"providerId":provider,"startId":unknown})
    )
    .unwrap_err()
    .contains("ended"));
    assert_eq!(writes.load(Ordering::SeqCst), 0);

    let first = uuid::Uuid::new_v4().to_string();
    let second = uuid::Uuid::new_v4().to_string();
    let (entered, registered) = mpsc::sync_channel(0);
    let (release, released) = mpsc::sync_channel(0);
    assert!(fixture
        .service
        .set_ext(engine::ExpectedLaunchCommit {
            stage: "login_start_registered",
            callback: Mutex::new(Some(Box::new(move |_| {
                entered.send(()).unwrap();
                released.recv_timeout(Duration::from_secs(10)).unwrap();
            })))
        })
        .is_ok());
    let mut events = fixture.service.events.subscribe();
    std::thread::scope(|threads| {
        let svc = fixture.service.clone();
        let owner = tab.clone();
        let starting =
            json!({"method":"browser","ownerConfirmed":true,"providerId":provider,"startId":first});
        let first_request = threads.spawn(move || call(&svc, &owner, starting));
        registered.recv_timeout(Duration::from_secs(10)).unwrap();
        assert_eq!(writes.load(Ordering::SeqCst), 0);
        let foreign = {
            let mut mux = fixture.service.mux.write();
            let foreign = mux.create_tab_record();
            let target = mux.get_tab_mut(&foreign).unwrap();
            target.agent_type = Some(provider.clone());
            target.restorable_launch.account_id = Some("other-account".into());
            foreign
        };
        assert!(call(
            &fixture.service,
            &foreign,
            json!({"action":"cancel","providerId":provider,"startId":first})
        )
        .unwrap_err()
        .contains("different account"));
        assert!(active(&fixture.service, &provider, "default", Some(&first)));
        if !replacing {
            let ended = call(
                &fixture.service,
                &tab,
                json!({"action":"cancel","providerId":provider,"startId":first}),
            )
            .unwrap();
            assert_eq!(ended["endedStartId"], first);
        }
        let mut starting = json!({"method":"browser","ownerConfirmed":true,"providerId":provider,"startId":second});
        if replacing {
            starting["action"] = json!("replace");
            starting["replacesStartId"] = json!(first);
        }
        let next = call(&fixture.service, &tab, starting).unwrap();
        assert_eq!(next["startId"], second);
        if !native {
            process_started
                .recv_timeout(Duration::from_secs(10))
                .unwrap();
        }
        let next = super::super::show(&fixture.service, &tab).unwrap();
        let provider_login = next["login"]["loginId"].clone();
        assert_eq!(next["startId"], second);
        assert_eq!(next["login"]["url"], "https://example.test/fixture-B");
        let old_cancel = call(
            &fixture.service,
            &tab,
            json!({"action":"cancel","providerId":provider,"startId":first}),
        )
        .unwrap();
        assert_eq!(old_cancel["endedStartId"], first);
        assert_eq!(old_cancel["startId"], second);
        assert!(call(&fixture.service,&tab,json!({"action":"cancel","providerId":provider,"startId":second,"loginId":"foreign-provider-attempt"})).unwrap_err().contains("ended"));
        assert!(active(
            &fixture.service,
            &provider,
            "default",
            Some(&second)
        ));
        release.send(()).unwrap();
        assert!(first_request.join().unwrap().unwrap_err().contains("ended"));
        assert_eq!(writes.load(Ordering::SeqCst), 1);
        let after = super::super::show(&fixture.service, &tab).unwrap();
        assert_eq!(after["startId"], second);
        assert_eq!(after["login"]["loginId"], provider_login);
        assert_eq!(after["login"]["url"], next["login"]["url"]);
        while let Ok(event) = events.try_recv() {
            if let codeterm_events::SystemEvent::Generic { event_type, data } = event.event {
                if event_type == "agent-runtime-state" {
                    assert_ne!(data["state"]["startId"], first);
                }
            }
        }
        let ended=call(&fixture.service,&tab,json!({"action":"cancel","providerId":provider,"startId":second,"loginId":provider_login})).unwrap();
        assert_eq!(ended["endedStartId"], second);
    });
    if !native {
        release_process.send(()).unwrap();
        fixture
            .service
            .ready_user_send_tasks
            .wait(&tab, Duration::from_secs(10));
        cli::close(&tab);
    }
    let _ = finish_wire.send(());
    if let Some(wire) = wire {
        crate::async_runtime::block_on(wire).unwrap();
    }
    assert_eq!(writes.load(Ordering::SeqCst), 1);
}

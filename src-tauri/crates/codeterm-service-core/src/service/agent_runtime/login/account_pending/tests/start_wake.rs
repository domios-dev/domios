use super::*;
use crate::service::agent_runtime::process::test_ports;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[test]
fn simultaneous_signin_joins_while_wake_has_a_session_without_an_adapter() {
    const SOURCE: &str = r#"module.exports={
      runtimePlan(ctx,op){return {action:{kind:'request',call:{method:op.kind==='initialize'?'fixture/initialize':'fixture/control',params:op}},state:null};},
      runtimeResponse(ctx,op){return op.kind==='initialize'
        ?{kind:'complete',result:{kind:'initialized'},events:[{kind:'auth',state:'signedOut'}]}
        :{kind:'complete',result:{kind:'done'},events:[{kind:'authLogin',login:{status:'pending',method:'device',loginId:'own-attempt'}}]};},
      runtimeReduce(){return {state:null,events:[]};}
    };"#;
    let (fixture, tab, _peer, _cleanup) =
        engine::test_support::runtime_fixture_for_login(SOURCE, false);
    fixture.install_seeded_storage_desk();
    crate::async_runtime::block_on(engine::stop(&fixture.service, &tab)).unwrap();
    {
        let mut mux = fixture.service.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.agent_session_id = None;
        target.reported_session_binding_nonce = None;
        target.restored_from_snapshot = true;
        target.frozen = true;
        if let crate::multiplexer::types::TabBacking::ChatBackend { session_id, .. } =
            &mut target.backing
        {
            session_id.clear();
        }
    }
    let calls = Arc::new(AtomicUsize::new(0));
    let count = calls.clone();
    let _ports = test_ports::register(&tab, move || {
        let (process, peer) = test_ports::connected();
        let count = count.clone();
        drop(crate::async_runtime::spawn(async move {
            let mut peer = BufReader::new(peer);
            loop {
                let mut line = String::new();
                if peer.read_line(&mut line).await.unwrap_or_default() == 0 {
                    break;
                }
                let request: Value = serde_json::from_str(&line).unwrap();
                if request["method"] == "fixture/control" {
                    assert_eq!(request["params"]["action"], "login");
                    count.fetch_add(1, Ordering::SeqCst);
                }
                let reply = json!({"id":request["id"],"result":{}});
                if peer
                    .get_mut()
                    .write_all(format!("{reply}\n").as_bytes())
                    .await
                    .is_err()
                {
                    break;
                }
            }
        }));
        process
    });
    let binding =
        super::super::super::show(&fixture.service, &tab).unwrap()["loginBinding"].clone();
    let request = || {
        serde_json::from_value::<LoginRequest>(json!({"method":"device",
        "startId":uuid::Uuid::new_v4().to_string(),"binding":binding}))
        .unwrap()
    };
    let first = request();
    let second = request();
    let (entered, boundary) = std::sync::mpsc::sync_channel(0);
    let (release, released) = std::sync::mpsc::sync_channel(0);
    let target = tab.clone();
    assert!(fixture
        .service
        .set_ext(engine::ExpectedLaunchCommit {
            stage: "runtime_before_adapter",
            callback: Mutex::new(Some(Box::new(move |svc| {
                let session = engine::for_tab(&target).unwrap();
                assert!(session.adapter.lock().is_none());
                let key = (session.provider.clone(), session.account.lock().clone());
                let permits = accounts(svc)
                    .gates
                    .lock()
                    .get(&key)
                    .map(|gate| gate.available_permits())
                    .unwrap_or(1);
                entered.send(permits).unwrap();
                released.recv_timeout(Duration::from_secs(2)).unwrap();
            }))),
        })
        .is_ok());
    std::thread::scope(|scope| {
        let first = scope.spawn(|| {
            crate::async_runtime::block_on(crate::service::agent_runtime::login::operate(
                &fixture.service,
                &tab,
                first,
            ))
        });
        let held = boundary.recv_timeout(Duration::from_secs(2)).unwrap();
        let second = scope.spawn(|| {
            crate::async_runtime::block_on(crate::service::agent_runtime::login::operate(
                &fixture.service,
                &tab,
                second,
            ))
        });
        release.send(()).unwrap();
        assert_eq!(
            held, 0,
            "wake initialization must belong to the account start gate"
        );
        let first = first.join().unwrap().unwrap();
        let second = second.join().unwrap().unwrap();
        assert_eq!(first["login"]["loginId"], "own-attempt");
        assert_eq!(second["login"]["loginId"], first["login"]["loginId"]);
    });
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    crate::async_runtime::block_on(engine::stop(&fixture.service, &tab)).unwrap();
}

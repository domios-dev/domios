use super::super::*;
use super::sync_send::runtime_fixture_with;
use crate::service::agent_runtime::{login, transport};
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[path = "sign_in/remote_environments.rs"]
mod remote_environments;

const SOURCE: &str = r#"
module.exports = {
  runtimePlan(ctx, op) {
    const method = {initialize:'fixture/initialize',openThread:'fixture/open',resumeThread:'fixture/resume',readHistory:'fixture/history',control:'fixture/control'}[op.kind];
    return {action:{kind:'request',call:{method,params:op}},state:null};
  },
  runtimeResponse(ctx, op, state, reply) {
    if (op.kind === 'initialize') return {kind:'complete',result:{kind:'initialized'},events:[{kind:'auth',state:'signedOut'}]};
    if (op.kind === 'control') {
      if (op.action === 'auth') return {kind:'complete',result:{kind:'done'},events:[{kind:'auth',state:reply.value.auth}]};
      const value = op.value;
      const login = value.action === 'cancel' ? {status:'canceled',loginId:value.loginId}
        : value.method === 'apiKey' ? {status:'completed',method:'apiKey'}
        : {status:'pending',method:value.method,loginId:'opaque-login',url:'https://example.invalid/opaque',...(value.method === 'device' ? {userCode:'opaque-code'} : {})};
      return {kind:'complete',result:{kind:'done'},events:[{kind:'authLogin',login}]};
    }
    if (op.kind === 'openThread' || op.kind === 'resumeThread') return {kind:'complete',result:{kind:'threadLoaded',threadId:op.threadId || 'opaque-new-thread',settings:op.settings}};
    return {kind:'complete',result:{kind:'historyPage',threadId:op.threadId,items:[],openItems:[],order:op.order}};
  },
  runtimeReduce(ctx, state, frames) { return {state:null,events:[]}; }
};
"#;

fn login_peer(
    peer: tokio::io::DuplexStream,
    account: Arc<AtomicBool>,
) -> tokio::task::JoinHandle<()> {
    crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        loop {
            let mut line = String::new();
            match peer.read_line(&mut line).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            let request: Value = serde_json::from_str(&line).unwrap();
            let response = json!({"id":request["id"],"result":{"auth":if account.load(Ordering::Acquire) { "signedIn" } else { "signedOut" }}});
            if peer
                .get_mut()
                .write_all(format!("{response}\n").as_bytes())
                .await
                .is_err()
            {
                break;
            }
        }
    })
}

#[test]
fn signed_out_launch_attaches_cancel_retires_and_login_resumes_current_epoch() {
    for method in [
        RuntimeLoginMethod::Browser,
        RuntimeLoginMethod::Device,
        RuntimeLoginMethod::ApiKey,
    ] {
        for fresh in [false, true] {
            exercise_login(method.clone(), fresh, None);
        }
    }
    for outcome in ["empty", "many", "error"] {
        exercise_login(RuntimeLoginMethod::Browser, false, Some(outcome));
    }
}

fn exercise_login(method: RuntimeLoginMethod, fresh: bool, outcome: Option<&str>) {
    let (fixture, id, peer, _cleanup) = test_support::runtime_fixture_for_login(SOURCE, false);
    let remote = outcome.map(|outcome| remote_environments::register(&fixture, outcome));
    let mut session = for_tab(&id).unwrap();
    session.state.lock().phase = RuntimePhase::Loading;
    session.thread_loaded.store(false, Ordering::Release);
    if fresh {
        session.state.lock().thread_id = None;
        session.context.lock().thread_id = None;
        fixture
            .service
            .mux
            .write()
            .get_tab_mut(&id)
            .unwrap()
            .agent_session_id = None;
    }
    fixture.install_seeded_storage_desk();
    let signed_in = Arc::new(AtomicBool::new(false));
    let servers = Arc::new(parking_lot::Mutex::new(vec![login_peer(
        peer,
        signed_in.clone(),
    )]));
    let restarted = servers.clone();
    let account = signed_in.clone();
    let _ports = crate::service::agent_runtime::process::test_ports::register(&id, move || {
        let (process, peer) = crate::service::agent_runtime::process::test_ports::connected();
        restarted.lock().push(login_peer(peer, account.clone()));
        process
    });
    transport::launch(&fixture.service, &session.provider, &id, json!({})).unwrap();
    let mut epoch = session.context.lock().epoch;
    assert_eq!(session.state.lock().snapshot().state, "loginPending");
    assert!(session.state.lock().snapshot().reason.is_none());
    assert_ne!(
        fixture.service.mux.read().get_tab(&id).unwrap().boot_stage,
        Some(codeterm_types::pty::BootStage::SpawnFailed)
    );
    let (attached, items) = transport::snapshot(&fixture.service, &id).unwrap();
    assert!(Arc::ptr_eq(&session, &attached));
    assert!(items.is_empty());
    crate::async_runtime::block_on(async {
        let start = || login::LoginRequest {
            start_id: None,
            replaces_start_id: None,
            owner_confirmed: false,
            binding: None,
            login_id: None,
            method_id: None,
            provider_id: None,
            account: None,
            code: None,
            action: None,
            method: Some(method.clone()),
            api_key: (method == RuntimeLoginMethod::ApiKey).then(|| "opaque-secret".into()),
        };
        if method != RuntimeLoginMethod::ApiKey {
            let value = login::operate(&fixture.service, &id, start())
                .await
                .unwrap();
            assert_eq!(value["login"]["status"], "pending");
            assert_eq!(login::show(&fixture.service, &id).unwrap(), value);
            let own_nonce = fixture
                .service
                .mux
                .write()
                .get_tab_mut(&id)
                .unwrap()
                .session_binding_nonce
                .replace("foreign-nonce".into());
            let stale = login::show(&fixture.service, &id).unwrap();
            assert!(stale["login"].is_null());
            assert!(stale["codeSubmission"].is_null());
            assert!(stale["startId"].is_null());
            assert!(!stale.to_string().contains("https://example.invalid/opaque"));
            assert!(!stale.to_string().contains("opaque-code"));
            fixture
                .service
                .mux
                .write()
                .get_tab_mut(&id)
                .unwrap()
                .session_binding_nonce = own_nonce;
            assert!(value["login"]["expiresAtMs"].as_u64().unwrap() > login::now_ms());
            session.login.lock().phone_notification = Some("opaque-notification".into());
            let notification = login::operate(
                &fixture.service,
                &id,
                login::LoginRequest {
                    start_id: None,
                    replaces_start_id: None,
                    owner_confirmed: false,
                    binding: None,
                    login_id: None,
                    method_id: None,
                    provider_id: None,
                    account: None,
                    code: None,
                    action: Some("notify".into()),
                    method: None,
                    api_key: None,
                },
            )
            .await
            .unwrap();
            assert_eq!(
                notification,
                json!({"notificationId":"opaque-notification"})
            );
            assert_eq!(value["login"]["url"], "https://example.invalid/opaque");
            if method == RuntimeLoginMethod::Device {
                assert_eq!(value["login"]["userCode"], "opaque-code");
            }
            login::operate(
                &fixture.service,
                &id,
                login::LoginRequest {
                    start_id: None,
                    replaces_start_id: None,
                    owner_confirmed: false,
                    binding: None,
                    login_id: None,
                    method_id: None,
                    provider_id: None,
                    account: None,
                    code: None,
                    action: Some("cancel".into()),
                    method: None,
                    api_key: None,
                },
            )
            .await
            .unwrap();
            let canceled = login::show(&fixture.service, &id).unwrap();
            assert!(canceled["login"].get("url").is_none());
            assert!(canceled["login"].get("userCode").is_none());
            assert!(for_tab(&id).is_none());
            assert!(session.gate.is_closed());
            assert_eq!(
                session.login.lock().login.as_ref().unwrap().status,
                RuntimeLoginStatus::Canceled
            );
            let retired = session.clone();
            let resumed = ensure(&fixture.service, &id).await;
            assert!(
                matches!(resumed, Err(RuntimeFailure::SignInRequired)),
                "the canceled sign-in must retain authority for the next launch: {:?}",
                resumed.err()
            );
            session = for_tab(&id).unwrap();
            assert!(!Arc::ptr_eq(&retired, &session));
            assert!(session.context.lock().epoch > epoch);
            epoch = session.context.lock().epoch;
            assert_eq!(session.state.lock().snapshot().state, "loginPending");
            if let Some(remote) = &remote {
                remote_environments::assert_calls(remote, 0);
                login::operate(&fixture.service, &id, start())
                    .await
                    .unwrap();
                let mut failure = session.login.lock().login.clone().unwrap();
                failure.status = RuntimeLoginStatus::Failed;
                let mut changes = session.control_changes.subscribe();
                login::apply(&fixture.service, &session, epoch, failure);
                tokio::time::timeout(Duration::from_secs(2), async {
                    loop {
                        if session.login.lock().login.as_ref().unwrap().status
                            == RuntimeLoginStatus::Failed
                        {
                            break;
                        }
                        changes.changed().await.unwrap();
                    }
                })
                .await
                .unwrap();
                remote_environments::assert_calls(remote, 0);
            }
        }
        signed_in.store(true, Ordering::Release);
        let started = login::operate(&fixture.service, &id, start())
            .await
            .unwrap();
        session = for_tab(&id).expect("the current sign-in owns a live runtime");
        epoch = session.context.lock().epoch;
        let mut changes = session.control_changes.subscribe();
        if method != RuntimeLoginMethod::ApiKey {
            assert_eq!(started["login"]["status"], "pending");
            assert_eq!(started["loginBinding"]["epoch"], epoch);
            let mut completion = session.login.lock().login.clone().unwrap();
            completion.status = RuntimeLoginStatus::Completed;
            login::apply(&fixture.service, &session, epoch, completion);
        }
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if matches!(session.state.lock().phase, RuntimePhase::Ready) {
                    break;
                }
                changes.changed().await.unwrap();
            }
        })
        .await
        .unwrap();
    });
    assert_eq!(session.context.lock().epoch, epoch);
    if let Some(remote) = &remote {
        remote_environments::assert_calls(remote, 1);
        remote_environments::assert_snapshot(&fixture, outcome.unwrap());
    }
    assert_eq!(
        session.context.lock().thread_id.as_deref(),
        Some(if fresh {
            "opaque-new-thread"
        } else {
            "own-thread"
        })
    );
    assert_eq!(
        fixture.service.mux.read().get_tab(&id).unwrap().boot_stage,
        Some(codeterm_types::pty::BootStage::AgentReady)
    );
    *session.auth.lock() = RuntimeAuthState::SignedOut;
    session
        .state
        .lock()
        .degrade(epoch, &RuntimeFailure::SignInRequired);
    crate::async_runtime::block_on(ensure(&fixture.service, &id)).unwrap();
    assert_eq!(session.context.lock().epoch, epoch);
    assert_eq!(session.state.lock().snapshot().state, "loaded");
    for server in servers.lock().drain(..) {
        server.abort();
    }
}

#[test]
fn cold_and_slept_envelopes_hold_without_access_then_write_once_when_credentials_appear() {
    for asleep in [false, true] {
        exercise_cold_envelope(asleep, false);
    }
}

#[test]
fn explicit_cli_signin_wakes_the_sleeping_runtime_before_starting_its_helper() {
    use std::sync::atomic::AtomicUsize;
    let (fixture, tab, _peer, _cleanup) = test_support::runtime_fixture_for_login(SOURCE, true);
    fixture.install_seeded_storage_desk();
    crate::async_runtime::block_on(stop(&fixture.service, &tab)).unwrap();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .frozen = true;
    let spawns = Arc::new(AtomicUsize::new(0));
    let observed = spawns.clone();
    let servers = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let restarted = servers.clone();
    let _ports = crate::service::agent_runtime::process::test_ports::register(&tab, move || {
        observed.fetch_add(1, Ordering::SeqCst);
        let (process, peer) = crate::service::agent_runtime::process::test_ports::connected();
        restarted
            .lock()
            .push(login_peer(peer, Arc::new(AtomicBool::new(false))));
        process
    });
    let (started, release) = login::test_support::controlled_cli(&fixture.service);
    let empty = login::show(&fixture.service, &tab).unwrap();
    assert_eq!(empty["loginBinding"]["epoch"], 0);
    assert!(fixture.service.mux.read().get_tab(&tab).unwrap().frozen);
    let pending = crate::async_runtime::block_on(login::operate(&fixture.service, &tab,
        serde_json::from_value(json!({"method":"browser","ownerConfirmed":true,"binding":empty["loginBinding"],"startId":uuid::Uuid::new_v4().to_string()})).unwrap()
    )).unwrap();
    let (target, id) = started.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(target, tab);
    assert_eq!(pending["login"]["loginId"], id);
    assert_eq!(pending["login"]["status"], "pending");
    assert!(!fixture.service.mux.read().get_tab(&tab).unwrap().frozen);
    assert_eq!(spawns.load(Ordering::SeqCst), 1);
    assert_eq!(
        pending["loginBinding"]["epoch"],
        for_tab(&tab).unwrap().context.lock().epoch
    );
    crate::async_runtime::block_on(login::operate(&fixture.service, &tab,
        serde_json::from_value(json!({"action":"cancel","startId":pending["startId"],"loginId":pending["login"]["loginId"]})).unwrap()
    )).unwrap();
    release.send(()).unwrap();
    fixture
        .service
        .ready_user_send_tasks
        .wait(&tab, Duration::from_secs(10));
    crate::async_runtime::block_on(stop(&fixture.service, &tab)).unwrap();
    for server in servers.lock().drain(..) {
        server.abort();
    }
}

#[test]
fn completed_cli_history_cannot_block_a_woken_siblings_first_signin_or_replay_its_held_message() {
    exercise_cold_envelope(true, true);
}

fn exercise_cold_envelope(asleep: bool, cli_history: bool) {
    use crate::multiplexer::{state::MultiplexerState, types::TabBacking};
    use crate::service::{
        message_gateway::DeliveryClass,
        messenger::{Delivery, MessageEnvelope},
        test_fixture::ServiceFixture,
    };
    use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
    use std::sync::atomic::AtomicUsize;

    const PROVIDER: &str = "stale-auth-fixture";
    const STALE_AUTH_SOURCE: &str = r#"
module.exports = {
  runtimePlan(ctx, op) {
    const method = {
      initialize: 'fixture/initialize',
      openThread: 'fixture/open',
      resumeThread: 'fixture/resume',
      readHistory: 'fixture/history',
      control: 'fixture/control',
      submitTurn: 'fixture/submit',
    }[op.kind];
    return { action: { kind: 'request', call: { method, params: op } }, state: null };
  },
  runtimeResponse(ctx, op, state, reply) {
    if (op.kind === 'initialize') {
      return {
        kind: 'complete',
        result: { kind: 'initialized' },
        events: [{ kind: 'auth', state: reply.value.auth, ...(reply.value.authDetail ? {detail:JSON.stringify(reply.value.authDetail)} : {}) }],
      };
    }
    if (op.kind === 'control') {
      if (op.action === 'auth') {
        return {
          kind: 'complete',
          result: { kind: 'done' },
          events: [{ kind: 'auth', state: reply.value.auth }],
        };
      }
      const value = op.value;
      const login = value.action === 'cancel'
        ? { status: 'canceled', loginId: value.loginId }
        : {
            status: 'pending',
            method: value.method,
            loginId: 'opaque-login',
            url: 'https://example.invalid/opaque',
            ...(value.method === 'device' ? { userCode: 'opaque-code' } : {}),
          };
      return { kind: 'complete', result: { kind: 'done' }, events: [{ kind: 'authLogin', login }] };
    }
    if (op.kind === 'openThread' || op.kind === 'resumeThread') {
      return {
        kind: 'complete',
        result: { kind: 'threadLoaded', threadId: op.threadId || 'opaque-thread', settings: op.settings },
      };
    }
    if (op.kind === 'submitTurn') {
      return {
        kind: 'complete',
        result: { kind: 'turnAccepted', threadId: op.threadId, sendId: op.sendId, turnId: reply.value.turnId },
      };
    }
    return { kind: 'complete', result: { kind: 'historyPage', threadId: op.threadId, items: [], openItems: [], order: op.order } };
  },
  runtimeReduce() { return { state: null, events: [] }; }
};
"#;

    struct Stop(String);
    impl Drop for Stop {
        fn drop(&mut self) {
            test_support::stop_test(&self.0);
        }
    }

    let home = tempfile::tempdir().unwrap();
    let (mut mux, tab_id) = MultiplexerState::new();
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.cwd = Some(
            crate::test_support::fixture_manifest_dir()
                .to_string_lossy()
                .into_owned()
                .into(),
        );
        tab.backing = TabBacking::ChatBackend {
            plugin_id: PROVIDER.into(),
            session_id: "opaque-thread".into(),
        };
        tab.agent_type = Some(PROVIDER.into());
        tab.agent_session_id = Some("opaque-thread".into());
        tab.agent_runtime_config = Some(json!({"unusedThreadId":"opaque-thread"}));
        tab.restored_from_snapshot = true;
        tab.frozen = asleep;
        tab.slept_at_ms = asleep.then_some(42);
    }
    let fixture = ServiceFixture::new(mux);
    let _storage = fixture.install_seeded_storage_desk();
    let binary = std::env::current_exe().unwrap();
    let manifest = PluginManifest::from_json_str(
        &json!({
            "id": PROVIDER,
            "version": "1.0.0",
            "displayName": "Stale Auth Fixture",
            "cliLogin": cli_history.then(|| json!({
                "methods":[{"id":"api","label":"Account","args":["auth","login"]}],
                "urlPattern":"(https://example\\.test/[^\\s]+)\\s", "timeoutMs":60000,"codeInput":true
            })),
            "accounts": {
                "homeEnvironment": "FIXTURE_STALE_AUTH_HOME",
                "defaultHome": home.path().to_string_lossy(),
                "secretEnvironment": [],
                "isolatedPaths": ["auth.json"],
                "credentialFiles": ["auth.json"],
                "sharedPaths": [],
                "continuation": "unverified"
            },
            "capabilities": {
                "agentProvider": true,
                "chatBackend": { "spawnable": true, "sessionConfig": true, "agentTasks": true },
                "agentRuntime": {
                    "runtime": "stdio-jsonrpc",
                    "command": { "binary": binary, "args": [] },
                    "login": { "methods": ["browser", "device", "apiKey"] },
                    "requestMethods": {
                        "control": ["fixture/control"],
                        "initialize": ["fixture/initialize"],
                        "openThread": ["fixture/open"],
                        "resumeThread": ["fixture/resume"],
                        "readHistory": ["fixture/history"],
                        "submitTurn": ["fixture/submit"]
                    },
                    "notificationMethods": []
                }
            },
            "permissions": { "subprocess": { "allow": [binary] } }
        })
        .to_string(),
    )
    .unwrap();
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(JsProvider::new(
            manifest,
            Arc::new(PluginVm::from_source(PROVIDER, STALE_AUTH_SOURCE.into()).unwrap()),
        )));

    let spawns = Arc::new(AtomicUsize::new(0));
    let writes = Arc::new(parking_lot::Mutex::new(Vec::<(String, String)>::new()));
    let observed_writes = writes.clone();
    let spawn_count = spawns.clone();
    let cred_file = home.path().join("auth.json");
    let _ports = crate::service::agent_runtime::process::test_ports::register(&tab_id, move || {
        spawn_count.fetch_add(1, Ordering::SeqCst);
        let cached_signed_in = cred_file.exists();
        let (process, peer) = crate::service::agent_runtime::process::test_ports::connected();
        let observed_writes = observed_writes.clone();
        crate::async_runtime::spawn(async move {
            let mut peer = BufReader::new(peer);
            loop {
                let mut line = String::new();
                match peer.read_line(&mut line).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
                let request: Value = serde_json::from_str(&line).unwrap();
                let result = if request["method"] == "fixture/submit" {
                    observed_writes.lock().push((
                        request["params"]["sendId"].as_str().unwrap().into(),
                        request["params"]["input"]["text"].as_str().unwrap().into(),
                    ));
                    json!({ "turnId": "accepted-turn" })
                } else {
                    json!({ "auth": if cached_signed_in { "signedIn" } else { "signedOut" },
                        "authDetail": cli_history.then(|| json!({"kind":"auth_authority","version":1,
                            "cliAuth":if cached_signed_in {"authenticated"} else {"signed_out"},
                            "sdkAuth":if cached_signed_in {"authorized"} else {"missing"},"billingMode":"api"})) })
                };
                let response = json!({ "id": request["id"], "result": result });
                if peer
                    .get_mut()
                    .write_all(format!("{response}\n").as_bytes())
                    .await
                    .is_err()
                {
                    break;
                }
            }
        });
        process
    });
    let _stop = Stop(tab_id.clone());
    let history =
        cli_history.then(|| login::test_support::completed_history(&fixture.service, PROVIDER));
    let cli = cli_history.then(|| login::test_support::controlled_cli(&fixture.service));

    fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .tab(&tab_id)
        .running
        .store(true, Ordering::Release);
    assert!(for_tab(&tab_id).is_none());
    assert_eq!(spawns.load(Ordering::SeqCst), 0);
    let envelope = MessageEnvelope::from_codeterm().id(Some("tok-held-access".into()));
    let deliver = || {
        fixture.service.gateway_deliver(
            &tab_id,
            envelope.clone(),
            "opaque held body",
            DeliveryClass::AgentTraffic,
        )
    };
    let Delivery::Pending { delivery_id } = deliver().unwrap() else {
        panic!("cold envelope must be held before provider access");
    };
    let session = for_tab(&tab_id).unwrap();
    let initial_epoch = session.context.lock().epoch;
    assert_eq!(spawns.load(Ordering::SeqCst), 1);
    assert_eq!(session.state.lock().snapshot().state, "loginPending");
    assert!(!fixture.service.mux.read().get_tab(&tab_id).unwrap().frozen);
    let status = fixture
        .service
        .chat_send_ledger
        .status(&delivery_id)
        .unwrap();
    assert_eq!(
        status.state,
        crate::service::chat_send_transaction::ChatSendState::Pending
    );
    assert_eq!(
        status.pending_reason,
        Some(RuntimeFailure::SignInRequired.to_string())
    );
    assert!(!fixture
        .service
        .chat_send_ledger
        .user_payload_may_have_been_written(&delivery_id));
    assert!(writes.lock().is_empty());
    assert!(
        matches!(deliver().unwrap(), Delivery::Pending { delivery_id: id } if id == delivery_id)
    );
    assert_eq!(
        fixture
            .service
            .pending_delivery_payloads
            .user_sends
            .records(&tab_id)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(spawns.load(Ordering::SeqCst), 1);

    if let Some((started, release)) = cli.as_ref() {
        let shown = login::show(&fixture.service, &tab_id).unwrap();
        assert!(shown["login"].is_null());
        assert!(shown["startId"].is_null());
        assert_eq!(shown["loginBinding"]["epoch"], initial_epoch);
        let mut stale = shown["loginBinding"].clone();
        stale["epoch"] = json!(3);
        let signed_in = crate::async_runtime::block_on(login::operate(
            &fixture.service,
            &tab_id,
            serde_json::from_value(json!({"method":"browser","ownerConfirmed":true,
                "startId":uuid::Uuid::new_v4().to_string(),"binding":stale}))
            .unwrap(),
        ))
        .unwrap();
        let (target, id) = started
            .recv_timeout(std::time::Duration::from_secs(10))
            .unwrap();
        assert_eq!(target, tab_id);
        assert_eq!(signed_in["loginBinding"]["epoch"], initial_epoch);
        std::fs::write(home.path().join("auth.json"), b"opaque-credential").unwrap();
        fixture
            .service
            .pending_delivery_payloads
            .user_sends
            .tab(&tab_id)
            .running
            .store(false, Ordering::Release);
        login::test_support::complete(&fixture.service, &tab_id, &id);
        release.send(()).unwrap();
        fixture
            .service
            .ready_user_send_tasks
            .wait(&tab_id, std::time::Duration::from_secs(10));
        crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab_id);
        assert_eq!(writes.lock().len(), 1);
    } else {
        crate::async_runtime::block_on(login::operate(
            &fixture.service,
            &tab_id,
            login::LoginRequest {
                start_id: None,
                replaces_start_id: None,
                owner_confirmed: false,
                binding: None,
                login_id: None,
                method_id: None,
                provider_id: None,
                account: None,
                code: None,
                action: None,
                method: Some(RuntimeLoginMethod::Device),
                api_key: None,
            },
        ))
        .unwrap();
        std::fs::write(home.path().join("auth.json"), b"opaque-credential").unwrap();

        assert!(matches!(
            crate::async_runtime::block_on(ensure(&fixture.service, &tab_id)),
            Err(RuntimeFailure::SignInRequired)
        ));
        assert_eq!(spawns.load(Ordering::SeqCst), 1);

        crate::async_runtime::block_on(login::operate(
            &fixture.service,
            &tab_id,
            login::LoginRequest {
                start_id: None,
                replaces_start_id: None,
                owner_confirmed: false,
                binding: None,
                login_id: None,
                method_id: None,
                provider_id: None,
                account: None,
                code: None,
                action: Some("cancel".into()),
                method: None,
                api_key: None,
            },
        ))
        .unwrap();

        fixture.service.drain_user_owner(&tab_id).unwrap();
    }
    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&delivery_id)
            .unwrap()
            .state,
        crate::service::chat_send_transaction::ChatSendState::Written
    );
    let delivered = deliver().unwrap();
    assert!(matches!(delivered, Delivery::ChatBackend { message_id } if message_id == delivery_id));
    assert!(
        matches!(deliver().unwrap(), Delivery::ChatBackend { message_id } if message_id == delivery_id)
    );
    let observed = writes.lock();
    assert_eq!(observed.len(), 1);
    assert_eq!(observed[0].0, delivery_id);
    assert!(observed[0].1.contains("opaque held body"));
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .queued(&tab_id)
        .unwrap()
        .is_empty());
    assert_eq!(spawns.load(Ordering::SeqCst), 2);
    let resumed = for_tab(&tab_id).unwrap();
    assert_eq!(Arc::ptr_eq(&session, &resumed), cli_history);
    assert_eq!(session.gate.is_closed(), !cli_history);
    assert!(resumed.context.lock().epoch > initial_epoch);
    assert_eq!(
        resumed.context.lock().thread_id.as_deref(),
        Some("opaque-thread")
    );
    assert_eq!(resumed.state.lock().snapshot().state, "loaded");
    drop(observed);
    if let (Some(history), Some((started, release))) = (history, cli) {
        let old = login::show(&fixture.service, &history).unwrap();
        assert!(old["login"].is_null());
        let mut binding = old["loginBinding"].clone();
        binding["epoch"] = json!(3);
        crate::async_runtime::block_on(login::operate(
            &fixture.service,
            &history,
            serde_json::from_value(json!({"method":"browser","ownerConfirmed":true,
                "startId":uuid::Uuid::new_v4().to_string(),"binding":binding}))
            .unwrap(),
        ))
        .unwrap();
        let (target, id) = started
            .recv_timeout(std::time::Duration::from_secs(10))
            .unwrap();
        assert_eq!(target, history);
        let pending = login::show(&fixture.service, &history).unwrap();
        assert_eq!(pending["loginBinding"]["epoch"], 0);
        assert_ne!(id, "own-login");
        release.send(()).unwrap();
        fixture
            .service
            .ready_user_send_tasks
            .wait(&history, std::time::Duration::from_secs(10));
        login::test_support::close_history(&history);
        login::test_support::close_history(&tab_id);
        assert_eq!(writes.lock().len(), 1);
    }
}

#[test]
fn remote_task_bound_runtime_launch_refuses_signed_out_provider_instead_of_login_pending() {
    let (fixture, id, peer, _cleanup) = runtime_fixture_with(SOURCE);
    let session = for_tab(&id).unwrap();
    session.state.lock().phase = RuntimePhase::Loading;
    session.thread_loaded.store(false, Ordering::Release);
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.report_target_mesh_peer = Some("origin-peer".into());
        tab.task_binding = Some(crate::multiplexer::types::TaskBinding {
            plan_id: Some("plan-remote".into()),
            task_id: Some("task-remote".into()),
            attempt_id: Some("attempt-remote".into()),
            spawn_handle: None,
            bound_at: 1,
        });
    }
    // Resume persists the desk; without installed storage that barrier parks until its deadline.
    fixture.install_seeded_storage_desk();
    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        loop {
            let mut line = String::new();
            if peer.read_line(&mut line).await.unwrap() == 0 {
                break;
            }
            let request: Value = serde_json::from_str(&line).unwrap();
            let response = json!({"id":request["id"],"result":{"auth":"signedOut"}});
            peer.get_mut()
                .write_all(format!("{response}\n").as_bytes())
                .await
                .unwrap();
        }
    });
    let error = transport::launch_with_context(
        &fixture.service,
        &session.provider,
        &id,
        json!({}),
        transport::LaunchContext {
            require_signed_in: true,
            ..Default::default()
        },
    )
    .expect_err("remote task-bound runtime launch must refuse signed-out provider");
    assert!(
        transport::is_sign_in_required_launch_error(&error),
        "unexpected error: {error}"
    );
    transport::launch(&fixture.service, &session.provider, &id, json!({}))
        .expect("ordinary relaunch can attach the signed-out worker");
    assert_eq!(session.state.lock().snapshot().state, "loginPending");
    server.abort();
}

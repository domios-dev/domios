use super::*;
use crate::multiplexer::{state::MultiplexerState, types::TabBacking};

fn authentication(state: &str) -> RuntimeAuthentication {
    serde_json::from_value(
        json!({"state":state,"methods":[{"id":"opaque-method","name":"Method","available":true}]}),
    )
    .unwrap()
}

fn kept_tab(
    svc: &ServiceContext,
    provider: &str,
    account: &str,
    namespace: Option<&str>,
    live: bool,
    asleep: bool,
) -> String {
    let mut mux = svc.mux.write();
    let workspace = mux.list_workspaces()[0].id.clone();
    let id = mux.create_tab(&workspace).unwrap();
    let target = mux.get_tab_mut(&id).unwrap();
    target.agent_type = Some(provider.into());
    target.restorable_launch.account_id = Some(account.into());
    target.restorable_launch.account_namespace = namespace.map(str::to_owned);
    target.session_binding_nonce = Some(format!("nonce-{id}"));
    target.agent_session_id = live.then(|| format!("thread-{id}"));
    target.backing = TabBacking::ChatBackend {
        plugin_id: provider.into(),
        session_id: target.agent_session_id.clone().unwrap_or_default(),
    };
    target.frozen = asleep;
    let mut state = json!({"state":"degraded","epoch":1,"auth":"unknown","authentication":authentication("needs_auth"),
        "reason":"opaque other startup failure","loginBinding":{"providerId":provider,"account":account}});
    crate::multiplexer::types::retain_runtime_signin_requirement(
        None, &mut state, provider, account, namespace, true,
    );
    target.agent_runtime_state = Some(state);
    id
}

#[tokio::test]
async fn a_known_account_answer_clears_cold_sleeping_and_unknown_sibling_requirements_without_grants(
) {
    for (live, asleep) in [(false, false), (false, true), (true, false)] {
        let (fixture, a, _peer, _cleanup) = engine::test_support::runtime_fixture();
        let source = engine::for_tab(&a).unwrap();
        let provider = source.provider.clone();
        let b = kept_tab(&fixture.service, &provider, "default", None, live, asleep);
        let c = kept_tab(
            &fixture.service,
            &provider,
            "another-account",
            None,
            false,
            false,
        );
        let d = kept_tab(
            &fixture.service,
            &provider,
            "default",
            Some("another-namespace"),
            false,
            false,
        );
        let e = kept_tab(
            &fixture.service,
            "another-provider",
            "default",
            None,
            false,
            false,
        );
        let _runtime = live.then(|| {
            let tab = fixture.service.mux.read().get_tab(&b).unwrap().clone();
            let runtime = engine::test_support::loaded_runtime(&tab, source.adapter.lock().clone());
            let session = engine::for_tab(&b).unwrap();
            session.maps.lock().authentication = Some(authentication("unknown"));
            *session.auth.lock() = RuntimeAuthState::Unknown;
            let epoch = session.context.lock().epoch;
            session.state.lock().degrade(
                epoch,
                &RuntimeFailure::Refused("opaque other startup failure".into()),
            );
            runtime
        });
        let epoch = source.context.lock().epoch;
        super::super::super::subscriber::publish_events(
            &fixture.service,
            &source,
            epoch,
            vec![AgentRuntimeEvent::Authentication {
                authentication: authentication("unknown"),
            }],
            now_ms(),
        )
        .await
        .unwrap();
        assert!(fixture
            .service
            .mux
            .read()
            .get_tab(&b)
            .unwrap()
            .agent_runtime_state
            .as_ref()
            .unwrap()
            .get("signInRequirement")
            .is_some());
        super::super::super::subscriber::publish_events(
            &fixture.service,
            &source,
            epoch,
            vec![AgentRuntimeEvent::Authentication {
                authentication: authentication("authenticated"),
            }],
            now_ms(),
        )
        .await
        .unwrap();
        let owner = super::super::account_pending::show(&fixture.service, &b).unwrap();
        assert_eq!(owner["state"]["authentication"]["state"], "unknown");
        assert_ne!(owner["auth"], "signedIn");
        assert!(owner["login"].is_null());
        assert!(owner["state"].get("signInRequirement").is_none());
        assert!(owner["state"].get("authAuthority").is_none());
        assert!(fixture
            .ui
            .0
            .lock()
            .iter()
            .any(|(event, value)| event == "agent-runtime-state"
                && value["tab_id"] == b
                && value["state"].get("signInRequirement").is_none()
                && value["state"]["auth"] != "signedIn"));
        if let Some(session) = engine::for_tab(&b) {
            assert_eq!(*session.auth.lock(), RuntimeAuthState::Unknown);
            engine::publish(&fixture.service, &b, &session);
        }
        let snapshot = fixture.service.mux.read().to_session_snapshot();
        let encoded = serde_json::to_vec(&snapshot).unwrap();
        let restored =
            MultiplexerState::from_session_snapshot(&serde_json::from_slice(&encoded).unwrap());
        let saved = restored
            .get_tab(&b)
            .unwrap()
            .agent_runtime_state
            .as_ref()
            .unwrap();
        assert_eq!(saved["authentication"]["state"], "unknown");
        assert!(saved.get("signInRequirement").is_none());
        assert_ne!(saved["auth"], "signedIn");
        assert!(saved["reason"]
            .as_str()
            .unwrap()
            .contains("opaque other startup failure"));
        for id in [&c, &d, &e] {
            let state = restored
                .get_tab(id)
                .unwrap()
                .agent_runtime_state
                .as_ref()
                .unwrap();
            assert_eq!(state["authentication"]["state"], "needs_auth");
            assert!(state.get("signInRequirement").is_some());
        }
        if live {
            let session = engine::for_tab(&b).unwrap();
            let epoch = session.context.lock().epoch;
            super::super::super::subscriber::publish_events(
                &fixture.service,
                &session,
                epoch,
                vec![AgentRuntimeEvent::Authentication {
                    authentication: authentication("needs_auth"),
                }],
                now_ms(),
            )
            .await
            .unwrap();
            let owner = super::super::account_pending::show(&fixture.service, &b).unwrap();
            assert_eq!(owner["state"]["authentication"]["state"], "needs_auth");
        }
        assert_eq!(
            fixture.service.mux.read().get_tab(&b).unwrap().frozen,
            asleep
        );
    }
}

#[tokio::test]
async fn sign_in_rechecks_an_external_login_and_does_not_start_another_authentication() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    const SOURCE: &str = r#"module.exports={
        runtimePlan(ctx,op){if(op.action!=='auth')throw new Error('Unexpected authentication start');return {action:{kind:'request',call:{method:'fixture/control',params:op}},state:null};},
        runtimeResponse(ctx,op,state,reply){return {kind:'complete',result:{kind:'done'},events:[{kind:'authentication',authentication:{state:'authenticated',methods:[{id:'opaque-method',name:'Method',available:true}]}}]};},
        runtimeReduce(){return {state:null,events:[]};}
    };"#;
    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_for_login(SOURCE, false);
    let session = engine::for_tab(&tab).unwrap();
    session.maps.lock().authentication = Some(authentication("needs_auth"));
    *session.auth.lock() = RuntimeAuthState::SignedOut;
    engine::publish(&fixture.service, &tab, &session);
    let server = tokio::spawn(async move {
        let mut peer = BufReader::new(peer);
        let mut line = String::new();
        peer.read_line(&mut line).await.unwrap();
        let request: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(request["params"]["action"], "auth");
        peer.get_mut()
            .write_all(format!("{}\n", json!({"id":request["id"],"result":{}})).as_bytes())
            .await
            .unwrap();
        peer
    });
    let owner = super::super::operate(
        &fixture.service,
        &tab,
        serde_json::from_value(
            json!({"methodId":"opaque-method","startId":uuid::Uuid::new_v4().to_string()}),
        )
        .unwrap(),
    )
    .await
    .unwrap();
    assert!(owner["login"].is_null());
    assert!(session.login.lock().login.is_none());
    assert_eq!(owner["state"]["authentication"]["state"], "authenticated");
    let _peer = server.await.unwrap();
}

use super::*;

const SIGNED_OUT_SOURCE: &str = r#"
module.exports = {
  runtimePlan(ctx, op) {
    return {action:{kind:'request',call:{method:op.kind,params:op}},state:null};
  },
  runtimeResponse(ctx, op) {
    return {kind:'complete',result:{kind:op.kind === 'initialize' ? 'initialized' : 'done'},events:[{kind:'auth',state:'signedOut',detail:'opaque-auth-detail'}]};
  },
  runtimeReduce() { return {state:null,events:[]}; }
};
"#;

#[test]
fn signed_out_restart_is_accepted_pending_without_latching_launch_failure() {
    for fresh in [false, true] {
        let fixture = RuntimeFixture::with_source(SIGNED_OUT_SOURCE);
        let outcome = fixture
            .service
            .agent_restart_observed_with_options(
                &fixture.tab,
                RestartOptions {
                    fresh,
                    force: true,
                    ..Default::default()
                },
            )
            .unwrap();
        assert!(outcome.restart_accepted);
        assert!(!outcome.agent_ready);
        assert!(!outcome.binding_restored);
        let session = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
        assert_eq!(session.state.lock().snapshot().state, "loginPending");
        assert!(session.state.lock().snapshot().reason.is_none());
        assert_ne!(
            fixture
                .service
                .mux
                .read()
                .get_tab(&fixture.tab)
                .unwrap()
                .boot_stage,
            Some(codeterm_types::pty::BootStage::SpawnFailed)
        );
        assert!(!fixture
            .requests()
            .iter()
            .any(|request| request["method"] == "submitTurn"));
    }
}

#[test]
fn missing_profile_secret_projects_login_pending_and_normal_restart_binds_after_key_added() {
    let fixture = RuntimeFixture::prepared_with_profile(SOURCE, true, true);
    crate::async_runtime::block_on(async {
        *fixture.service.secrets.write().await = Arc::new(crate::secrets::mock::MockStore::new());
    });
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&fixture.tab).unwrap();
        tab.agent_session_id = None;
        tab.reported_session_binding_nonce = None;
        if let TabBacking::ChatBackend { session_id, .. } = &mut tab.backing {
            session_id.clear();
        }
    }
    agent_runtime::transport::launch(
        &fixture.service,
        PROVIDER,
        &fixture.tab,
        json!({"launchProfile":"credential","systemPrompt":PROMPT,"model":"supplied-model"}),
    )
    .unwrap();
    let pending = || {
        fixture
            .service
            .mux
            .read()
            .get_tab(&fixture.tab)
            .unwrap()
            .agent_runtime_state
            .clone()
            .unwrap()
    };
    assert_eq!(pending()["state"], "loginPending");
    assert_eq!(pending()["auth"], "unknown");
    assert_eq!(
        pending()["requiredSecrets"],
        json!(["domios:provider:restart-fixture:key"])
    );
    assert!(fixture.requests().is_empty());
    let still_pending = fixture
        .service
        .agent_restart(&fixture.tab, false, 0)
        .unwrap();
    assert!(still_pending.session_id.is_none());
    assert!(!still_pending.agent_ready);
    crate::async_runtime::block_on(async {
        fixture
            .service
            .secrets
            .read()
            .await
            .clone()
            .save(crate::secrets::SaveRequest {
                name: "domios:provider:restart-fixture:key".into(),
                value: crate::secrets::SecretString::new("opaque-test-key".into()),
                notes: None,
                folder: None,
                organization: None,
                collection: None,
                overwrite: false,
            })
            .await
            .unwrap();
    });
    let outcome = fixture
        .service
        .agent_restart(&fixture.tab, false, 0)
        .unwrap();
    assert!(outcome.agent_ready);
    assert!(outcome
        .session_id
        .as_deref()
        .is_some_and(|id| !id.is_empty()));
    assert_eq!(pending()["state"], "loaded");
    assert!(pending().get("requiredSecrets").is_none());
    assert_eq!(
        fixture
            .requests()
            .iter()
            .filter(|request| request["method"] == "openThread")
            .count(),
        1
    );
}

const KEYED_AUTH_SOURCE: &str = r#"
let signedIn = false;
const declared = state => ({kind:'authentication',authentication:{state,
  methods:[{id:'opaque-key-method',name:'Opaque key',available:true}]}});
module.exports = {
  runtimePlan(ctx, op) {
    return {action:{kind:'request',call:{method:op.kind,params:op}},state:null};
  },
  runtimeResponse(ctx, op, state, reply) {
    const auth = {kind:'auth',state:signedIn ? 'signedIn' : 'signedOut'};
    if (op.kind === 'initialize')
      return {kind:'complete',result:{kind:'initialized'},events:[declared(signedIn ? 'authenticated' : 'needs_auth'),auth]};
    if (op.kind === 'control' && op.action === 'login') {
      if (op.value.methodId !== 'opaque-key-method' || reply.value.authKey !== 'opaque-test-key')
        return {kind:'refused',reason:{code:'authentication_required',message:'fixture key missing'},beforeAcceptance:true};
      signedIn = true;
      return {kind:'complete',result:{kind:'done'},events:[declared('authenticated'),{kind:'auth',state:'signedIn'}]};
    }
    if (op.kind === 'control') return {kind:'complete',result:{kind:'done'},events:[auth]};
    if (!signedIn && (op.kind === 'openThread' || op.kind === 'resumeThread'))
      return {kind:'refused',reason:{code:'authentication_required',message:'fixture sign-in required'},beforeAcceptance:true};
    let result = {kind:'done'};
    if (op.kind === 'openThread' || op.kind === 'resumeThread')
      result = {kind:'threadLoaded',threadId:op.threadId || ctx.bindingNonce,settings:op.settings};
    if (op.kind === 'readHistory') result = {kind:'historyPage',threadId:op.threadId,items:[],openItems:[]};
    if (op.kind === 'submitTurn') result = {kind:'turnAccepted',threadId:op.threadId,sendId:op.sendId,turnId:'turn'};
    return {kind:'complete',result};
  },
  runtimeReduce() { return {state:null,events:[]}; }
};
"#;

const CLIENT_BRIDGE: &str = r#"{"fsRead":true,"fsWrite":false,"terminal":false}"#;

#[test]
fn restart_retires_the_old_epoch_client_bridge_before_relaunching() {
    let fixture = RuntimeFixture::prepared_with_runtime(
        SOURCE,
        true,
        json!({"clientBridges": serde_json::from_str::<Value>(CLIENT_BRIDGE).unwrap()}),
    );
    agent_runtime::transport::launch(
        &fixture.service,
        PROVIDER,
        &fixture.tab,
        json!({"systemPrompt":PROMPT,"model":"supplied-model"}),
    )
    .unwrap();
    let outcome = fixture.service.agent_restart(&fixture.tab, false, 0);
    assert!(
        outcome.as_ref().is_ok_and(|outcome| outcome.agent_ready),
        "{outcome:?}"
    );
}

#[test]
fn declared_key_sign_in_stores_the_key_injects_it_and_authenticates_before_loading() {
    const SECRET: &str = "domios:provider:restart-fixture:auth";
    // The bridge makes the sign-in restart retire the running epoch's bridge, as live ACP does.
    let fixture = RuntimeFixture::prepared_with_runtime(
        KEYED_AUTH_SOURCE,
        true,
        json!({
            "launchProfiles": {"keyed":{"binary":"node","args":[],
                "authEnv":{"OPAQUE_AUTH_KEY":{"secret":SECRET,"methods":["opaque-key-method"]}}}},
            "clientBridges": serde_json::from_str::<Value>(CLIENT_BRIDGE).unwrap()
        }),
    );
    crate::async_runtime::block_on(async {
        *fixture.service.secrets.write().await = Arc::new(crate::secrets::mock::MockStore::new());
    });
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&fixture.tab).unwrap();
        tab.agent_session_id = None;
        tab.reported_session_binding_nonce = None;
        if let TabBacking::ChatBackend { session_id, .. } = &mut tab.backing {
            session_id.clear();
        }
    }
    agent_runtime::transport::launch(
        &fixture.service,
        PROVIDER,
        &fixture.tab,
        json!({"launchProfile":"keyed","systemPrompt":PROMPT,"model":"supplied-model"}),
    )
    .unwrap();
    let state = || {
        fixture
            .service
            .mux
            .read()
            .get_tab(&fixture.tab)
            .unwrap()
            .agent_runtime_state
            .clone()
            .unwrap()
    };
    assert_eq!(state()["state"], "loginPending");
    assert_eq!(state()["apiKeyMethods"], json!(["opaque-key-method"]));
    let injected = || {
        agent_runtime::process::test_ports::spawned_env(&fixture.tab)
            .get("OPAQUE_AUTH_KEY")
            .cloned()
    };
    assert_eq!(
        injected(),
        None,
        "an absent optional key never refuses launch"
    );

    let refused = crate::async_runtime::block_on(agent_runtime::login::operate(
        &fixture.service,
        &fixture.tab,
        serde_json::from_value(json!({"methodId":"opaque-key-method"})).unwrap(),
    ));
    assert!(
        refused.is_err(),
        "authentication without the key is refused"
    );
    assert_eq!(state()["state"], "loginPending");

    let signing_in = agent_runtime::login::operate(
        &fixture.service,
        &fixture.tab,
        serde_json::from_value(
            json!({"methodId":"opaque-key-method","apiKey":" opaque-test-key\n"}),
        )
        .unwrap(),
    );
    assert!(
        std::mem::size_of_val(&signing_in) <= 64 * 1024,
        "the public sign-in future must not inline runtime launch and retirement state"
    );
    let signed_in = crate::async_runtime::block_on(signing_in);
    assert!(signed_in.is_ok(), "{signed_in:?}");
    let stored = crate::async_runtime::block_on(async {
        let store = fixture.service.secrets.read().await.clone();
        store.get(SECRET).await.unwrap().value.into_inner()
    });
    assert_eq!(stored, "opaque-test-key");
    assert_eq!(injected().as_deref(), Some("opaque-test-key"));
    assert_eq!(state()["state"], "loaded");
    let requests = fixture.requests();
    let login = requests
        .iter()
        .rposition(|request| {
            request["params"]["action"] == "login"
                && request["params"]["value"]["methodId"] == "opaque-key-method"
        })
        .expect("the declared method was authenticated");
    assert!(requests[login..]
        .iter()
        .any(|request| request["method"] == "openThread"));
    assert!(!requests
        .iter()
        .any(|request| request.to_string().contains("opaque-test-key")));
}

#[test]
fn bound_runtime_with_missing_tab_identity_keeps_normal_restart_refusal_without_consuming_cooldown()
{
    let fixture = RuntimeFixture::new();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&fixture.tab)
        .unwrap()
        .agent_session_id = None;
    let request_count = fixture.requests().len();
    for _ in 0..2 {
        let error = fixture
            .service
            .agent_restart(&fixture.tab, false, 0)
            .unwrap_err();
        assert!(
            matches!(error, AgentRestartError::RuntimeThreadIdentityMissing),
            "{error:?}"
        );
        assert_eq!(
            error.to_string(),
            "Runtime thread identity missing; an explicit --fresh action is required"
        );
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&error.command_error()).unwrap()["code"],
            "restart_conversation_missing"
        );
    }
    assert_eq!(fixture.requests().len(), request_count);
    assert!(!fixture
        .service
        .ext::<crate::service::agent_restart::RestartTracker>()
        .lock()
        .last_restart
        .contains_key(&fixture.tab));
}

#[test]
fn explicit_restart_rechecks_a_fenced_unbound_login_child_before_starting_another_agent() {
    const LOGIN: &str = r#"module.exports = {
      runtimePlan(ctx,op){return {action:{kind:'request',call:{method:op.kind,params:op}},state:null};},
      runtimeResponse(ctx,op){
        if(op.kind==='initialize') return {kind:'complete',result:{kind:'initialized'},events:[{kind:'auth',state:'signedOut'}]};
        if(op.kind==='control' && op.action==='login') return {kind:'complete',result:{kind:'done'},events:[{kind:'authLogin',login:{status:'pending',method:'browser',loginId:'owned-login'}}]};
        return {kind:'complete',result:{kind:'done'},events:[{kind:'auth',state:'signedOut'}]};
      },runtimeReduce(){return {state:null,events:[]};}
    };"#;
    let fixture = RuntimeFixture::prepared(LOGIN, true);
    let stack = agent_runtime::engine::stack_budget::Observation::install(&fixture.tab);
    agent_runtime::engine::stack_budget::record(&fixture.tab, "restart.fixture.enter");
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&fixture.tab).unwrap();
        tab.agent_session_id = None;
        tab.reported_session_binding_nonce = None;
        if let TabBacking::ChatBackend { session_id, .. } = &mut tab.backing {
            session_id.clear();
        }
    }
    let fixture = fixture.launch();
    let session = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let (child, exited) = agent_runtime::process::test_ports::retain_child(&process);
    crate::async_runtime::block_on(async {
        let started = agent_runtime::login::operate(
            &fixture.service,
            &fixture.tab,
            serde_json::from_value(json!({"method":"browser"})).unwrap(),
        )
        .await
        .unwrap();
        let canceled = agent_runtime::login::operate(
            &fixture.service,
            &fixture.tab,
            serde_json::from_value(json!({"action":"cancel","startId":started["startId"],
                "loginId":started["login"]["loginId"],"binding":started["loginBinding"]}))
            .unwrap(),
        )
        .await;
        assert!(canceled.unwrap_err().contains("Restart this tab"));
    });
    assert!(!*exited.borrow());
    assert!(session.gate.is_closed());
    assert!(Arc::ptr_eq(
        &session,
        &agent_runtime::engine::for_tab(&fixture.tab).unwrap()
    ));
    assert!(!agent_runtime::authority::verifies(
        &fixture.service,
        &fixture.tab,
        PROVIDER,
        "own-nonce"
    ));
    let epoch = session.context.lock().epoch;
    session.state.lock().degrade(
        epoch,
        &agent_runtime::model::RuntimeFailure::OwnedCleanupPending("retained child".into()),
    );
    agent_runtime::engine::publish(&fixture.service, &fixture.tab, &session);
    child.end_on_next_recheck();
    let restarted = fixture
        .service
        .agent_restart(&fixture.tab, false, 0)
        .unwrap();
    assert!(
        *exited.borrow(),
        "Restart must reach the owned cleanup before its new launch"
    );
    assert!(restarted.restart_accepted);
    assert!(!restarted.agent_ready);
    let current = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
    assert!(!Arc::ptr_eq(&current, &session));
    assert!(!current.gate.is_closed());
    assert_eq!(current.state.lock().snapshot().state, "loginPending");
    crate::async_runtime::block_on(async {
        let next = agent_runtime::login::operate(
            &fixture.service,
            &fixture.tab,
            serde_json::from_value(json!({"method":"browser"})).unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(next["login"]["loginId"], "owned-login");
    });
    assert!(!fixture
        .requests()
        .iter()
        .any(|request| request["method"] == "submitTurn"));
    let samples = stack.samples();
    eprintln!("fenced sign-in Restart stack: {samples:?}");
    #[cfg(any(windows, target_os = "linux"))]
    {
        assert!(
            samples
                .iter()
                .any(|sample| sample.stage == "ensure.recovery"),
            "{samples:?}"
        );
        assert!(
            samples.iter().all(|sample| sample.used < 1024 * 1024),
            "{samples:?}"
        );
    }
}

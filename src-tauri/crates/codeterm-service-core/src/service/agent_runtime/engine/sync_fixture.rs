use super::*;
use crate::multiplexer::{state::MultiplexerState, types::TabBacking};
use crate::service::test_fixture::ServiceFixture;
use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
use serde_json::json;

pub struct Cleanup(String);
impl Drop for Cleanup {
    fn drop(&mut self) {
        test_support::stop_test(&self.0);
    }
}

pub const RUNTIME_FIXTURE_SOURCE: &str = r#"
module.exports = {
  runtimePlan(ctx, op) {
    const method = {initialize:'fixture/initialize',resumeThread:'fixture/resume',readHistory:'fixture/history',submitTurn:'fixture/submit'}[op.kind];
    return {action:{kind:'request',call:{method,params:op}},state:null};
  },
  runtimeResponse(ctx, op, state, reply) {
    if (op.kind === 'initialize') return {kind:'complete',result:{kind:'initialized'}};
    if (op.kind === 'resumeThread') return {kind:'complete',result:{kind:'threadLoaded',threadId:op.threadId,settings:op.settings}};
    if (op.kind === 'readHistory') return {kind:'complete',result:{kind:'historyPage',threadId:op.threadId,items:[],openItems:[],order:op.order}};
    return {kind:'complete',result:{kind:'turnAccepted',threadId:op.threadId,sendId:op.sendId,turnId:reply.value.turnId}};
  },
  runtimeReduce(ctx, state, frames) { return {state:null,events:[]}; }
};
"#;

pub fn runtime_fixture() -> (ServiceFixture, String, tokio::io::DuplexStream, Cleanup) {
    runtime_fixture_with(RUNTIME_FIXTURE_SOURCE)
}

pub fn runtime_fixture_with(
    source: &str,
) -> (ServiceFixture, String, tokio::io::DuplexStream, Cleanup) {
    runtime_fixture_with_notifications(source, &[])
}

pub fn runtime_fixture_with_notifications(
    source: &str,
    notifications: &[&str],
) -> (ServiceFixture, String, tokio::io::DuplexStream, Cleanup) {
    runtime_fixture_options(source, notifications, false, true, false, false)
}

pub fn runtime_fixture_host_approvals() -> (ServiceFixture, String, tokio::io::DuplexStream, Cleanup)
{
    runtime_fixture_host_approvals_with(RUNTIME_FIXTURE_SOURCE)
}

pub fn runtime_fixture_host_approvals_with(
    source: &str,
) -> (ServiceFixture, String, tokio::io::DuplexStream, Cleanup) {
    runtime_fixture_options(source, &[], false, true, false, true)
}

pub fn runtime_fixture_with_stored_history(
    source: &str,
) -> (ServiceFixture, String, tokio::io::DuplexStream, Cleanup) {
    runtime_fixture_options(source, &[], true, true, false, false)
}

pub fn runtime_fixture_without_remote_history(
    source: &str,
) -> (ServiceFixture, String, tokio::io::DuplexStream, Cleanup) {
    runtime_fixture_options(source, &[], true, false, false, false)
}

pub fn runtime_fixture_turn_scoped(
    source: &str,
) -> (ServiceFixture, String, tokio::io::DuplexStream, Cleanup) {
    runtime_fixture_options(source, &[], false, true, true, false)
}

#[derive(Clone, Copy, Default)]
pub struct FixtureCapabilities {
    pub turn_scoped: bool,
    pub holds_busy_sends: bool,
    pub tool_boundary: bool,
    pub mid_turn_input: bool,
    pub mid_turn_reply: Option<&'static str>,
    pub proves_withdrawal: bool,
    pub async_compaction: bool,
    pub compact_method: Option<&'static str>,
    pub no_before_first_turn: bool,
    pub notifications: &'static [&'static str],
}

pub fn runtime_fixture_with_capabilities(
    source: &str,
    caps: FixtureCapabilities,
) -> (ServiceFixture, String, tokio::io::DuplexStream, Cleanup) {
    runtime_fixture_with_manifest_caps(
        source,
        caps.notifications,
        false,
        true,
        false,
        caps,
        Default::default(),
    )
}

pub fn runtime_fixture_for_login(
    source: &str,
    cli_login: bool,
) -> (ServiceFixture, String, tokio::io::DuplexStream, Cleanup) {
    runtime_fixture_with_manifest_caps(
        source,
        &[],
        false,
        true,
        false,
        FixtureCapabilities::default(),
        FixtureLaunch {
            resolvable_command: true,
            cli_login,
        },
    )
}

fn runtime_fixture_options(
    source: &str,
    notifications: &[&str],
    stored_history: bool,
    remote_history: bool,
    turn_scoped: bool,
    host_approvals: bool,
) -> (ServiceFixture, String, tokio::io::DuplexStream, Cleanup) {
    runtime_fixture_with_manifest_caps(
        source,
        notifications,
        stored_history,
        remote_history,
        host_approvals,
        FixtureCapabilities {
            turn_scoped,
            ..Default::default()
        },
        Default::default(),
    )
}

#[derive(Default)]
struct FixtureLaunch {
    resolvable_command: bool,
    cli_login: bool,
}

fn runtime_fixture_with_manifest_caps(
    source: &str,
    notifications: &[&str],
    stored_history: bool,
    remote_history: bool,
    host_approvals: bool,
    caps: FixtureCapabilities,
    launch: FixtureLaunch,
) -> (ServiceFixture, String, tokio::io::DuplexStream, Cleanup) {
    const PROVIDER: &str = "sync-send-fixture";
    let (mut mux, tab_id) = MultiplexerState::new();
    let nonce = uuid::Uuid::new_v4().to_string();
    let tab = mux.get_tab_mut(&tab_id).unwrap();
    tab.agent_type = Some(PROVIDER.into());
    tab.agent_session_id = Some("own-thread".into());
    tab.session_binding_nonce = Some(nonce.clone());
    tab.reported_session_binding_nonce = Some(nonce.clone());
    tab.cwd = Some(
        crate::test_support::fixture_manifest_dir()
            .to_string_lossy()
            .into_owned()
            .into(),
    );
    tab.backing = TabBacking::ChatBackend {
        plugin_id: PROVIDER.into(),
        session_id: "own-thread".into(),
    };
    let fixture = ServiceFixture::new(mux);

    let mut manifest = json!({
        "id":PROVIDER,"version":"1.0.0","displayName":"Fixture",
        "capabilities":{"agentProvider":true,"chatBackend":{"spawnable":true,"sessionConfig":true,"agentTasks":true},
            "agentRuntime":{"runtime":"stdio-jsonrpc","storedHistory":stored_history,"command":{"binary":"fixture-cli","args":[]},
                "login":{"methods":["browser","device","apiKey"]},
                "requestMethods":{"control":["fixture/control"],"initialize":["fixture/initialize"],"interrupt":["fixture/interrupt"],"openThread":["fixture/open"],"resumeThread":["fixture/resume"],"readHistory":["fixture/history"],"submitTurn":["fixture/submit"]},"notificationMethods":notifications}},
        "permissions":{"subprocess":{"allow":["fixture-cli"]}}
    });
    if launch.resolvable_command {
        let binary = std::env::current_exe().unwrap();
        manifest["capabilities"]["agentRuntime"]["command"] =
            json!({"binary":binary,"args":["--list"]});
        manifest["permissions"]["subprocess"]["allow"] = json!([binary]);
    }
    if launch.cli_login {
        manifest["cliLogin"] = json!({"methods":[{"id":"subscription","label":"Subscription","args":["auth","login"]}],
            "urlPattern":"(https://example\\.test/[^\\s]+)\\s","timeoutMs":60000,"codeInput":true});
    }
    if caps.turn_scoped {
        manifest["capabilities"]["agentRuntime"]["turnScopedRequests"] = json!(["submitTurn"]);
        manifest["capabilities"]["agentRuntime"]["interrupt"] = json!({"beforeFirstTurn":true});
        manifest["capabilities"]["agentRuntime"]["requestMethods"]["interrupt"] =
            json!(["fixture/cancel", "fixture/interrupt"]);
    }
    if caps.holds_busy_sends {
        manifest["capabilities"]["agentRuntime"]["holdsBusySends"] = json!(true);
        if !caps.no_before_first_turn {
            manifest["capabilities"]["agentRuntime"]["interrupt"] = json!({"beforeFirstTurn":true});
        }
    }
    if caps.tool_boundary {
        manifest["capabilities"]["agentRuntime"]["toolBoundary"] = json!(true);
    }
    if caps.mid_turn_input {
        manifest["capabilities"]["agentRuntime"]["midTurnInput"] = json!(true);
        manifest["capabilities"]["agentRuntime"]["requestMethods"]["submitTurn"] =
            json!(["fixture/submit", "fixture/steer"]);
    }
    if let Some(reply) = caps.mid_turn_reply {
        manifest["capabilities"]["agentRuntime"]["midTurnReply"] = json!(reply);
    }
    if caps.proves_withdrawal {
        manifest["capabilities"]["agentRuntime"]["provesWithdrawal"] = json!(true);
    }
    if caps.async_compaction {
        manifest["capabilities"]["agentRuntime"]["asyncCompaction"] = json!(true);
    }
    if let Some(method) = caps.compact_method {
        manifest["capabilities"]["agentRuntime"]["requestMethods"]["control"] =
            json!(["fixture/control", method]);
    }
    if host_approvals {
        manifest["capabilities"]["agentRuntime"]["hostApprovals"] = json!(true);
    }
    if !remote_history {
        manifest["capabilities"]["agentRuntime"]["requestMethods"]
            .as_object_mut()
            .unwrap()
            .remove("readHistory");
    }
    let manifest = PluginManifest::from_json_str(&manifest.to_string()).unwrap();
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(JsProvider::new(
            manifest,
            Arc::new(PluginVm::from_source(PROVIDER, source.into()).unwrap()),
        )));
    let (peer, cleanup) = attach_runtime_peer(&fixture, &tab_id);
    (fixture, tab_id, peer, cleanup)
}

pub fn attach_runtime_peer(
    fixture: &ServiceFixture,
    tab_id: &str,
) -> (tokio::io::DuplexStream, Cleanup) {
    let tab = fixture.service.mux.read().get_tab(tab_id).unwrap().clone();
    let provider = tab.agent_type.unwrap();
    let nonce = tab.session_binding_nonce.unwrap();
    let thread = tab.agent_session_id.unwrap();
    super::super::authority::record_spawn(&fixture.service, tab_id, &provider, &nonce).unwrap();
    let adapter = fixture
        .service
        .agent_registry
        .provider_arc(&provider)
        .unwrap();
    let (process, peer) = {
        let (host, peer) = tokio::io::duplex(65536);
        let (reader, writer) = tokio::io::split(host);
        (
            Arc::new(Process::for_test(super::super::rpc::Client::attach(
                reader, writer,
            ))),
            peer,
        )
    };
    let mut state = RuntimeState::unloaded(Some(thread.clone()));
    let epoch = state.begin();
    assert!(state.load(epoch, &thread));
    let session = Arc::new(Session {
        account: TimedMutex::new("session.account", "default".into()),
        invocation: Mutex::new(None),
        recovery: Default::default(),
        update_generation: std::sync::atomic::AtomicU64::new(0),
        update_recovery_available: std::sync::atomic::AtomicBool::new(false),
        publication_seq: std::sync::atomic::AtomicU64::new(0),
        publish_commit: TimedMutex::new("publish_commit", (0, 0)),
        provider,
        adapter: Mutex::new(Some(adapter)),
        context: TimedMutex::new(
            "session.context",
            RuntimeContext {
                restricted_cli: None,
                host_owned: Default::default(),
                epoch,
                tab_id: tab_id.into(),
                binding_nonce: nonce,
                thread_id: Some(thread),
                cwd: crate::test_support::fixture_manifest_dir()
                    .to_string_lossy()
                    .into_owned()
                    .into(),
                host_version: codeterm_build_info::version().into(),
                provider_settings: json!({}),
                ..Default::default()
            },
        ),
        completions: Mutex::new(Default::default()),
        state: TimedMutex::new("session.state", state),
        cache: Mutex::new(Default::default()),
        host_publisher: Default::default(),
        login: TimedMutex::new("session.login", Default::default()),
        auth: Mutex::new(RuntimeAuthState::SignedIn),
        credential_stamp: Mutex::new(None),
        thread_loaded: std::sync::atomic::AtomicBool::new(true),
        stream_progress: tokio::sync::watch::channel(0).0,
        turn_requests: Mutex::new(HashMap::new()),
        hook_state: Mutex::new(Value::Null),
        maps: Mutex::new(super::super::events::RuntimeMaps::default()),
        bookkeeping: Default::default(),
        transcript_io: Default::default(),
        prompts: Mutex::new(HashMap::new()),
        prompts_cancelled: std::sync::atomic::AtomicBool::new(false),
        process: crate::service::agent_runtime::process_slot::ProcessSlot::new(Some(process)),
        gate: tokio::sync::Semaphore::new(1),
        initialization: Default::default(),
        compaction: Mutex::new(Default::default()),
        abort_note: Mutex::new(None),
        history_retry: Mutex::new(None),
        older_history: Default::default(),
        pending_store_binding: Mutex::new(None),
        capacity_retry: Mutex::new(Default::default()),
        controls_confirmation: Mutex::new(None),
        control_changes: tokio::sync::watch::channel(()).0,
        reverted_thread: Mutex::new(None),
    });
    SESSIONS.lock().insert(tab_id.into(), session);
    let cleanup = Cleanup(tab_id.into());
    (peer, cleanup)
}

pub fn sdk_subscription_general_fixture(
    source: &str,
) -> (ServiceFixture, String, tokio::io::DuplexStream, Cleanup) {
    const PROVIDER: &str = "sdk-sub-general-fixture";
    let (mut mux, tab_id) = MultiplexerState::new();
    let nonce = uuid::Uuid::new_v4().to_string();
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some(PROVIDER.into());
        tab.agent_session_id = Some("own-thread".into());
        tab.session_binding_nonce = Some(nonce.clone());
        tab.reported_session_binding_nonce = Some(nonce.clone());
        tab.cwd = Some(
            crate::test_support::fixture_manifest_dir()
                .to_string_lossy()
                .into_owned()
                .into(),
        );
        tab.backing = TabBacking::ChatBackend {
            plugin_id: PROVIDER.into(),
            session_id: "own-thread".into(),
        };
        crate::service::general_agent::identity::apply_general_agent_kind(tab);
    }
    let fixture = ServiceFixture::new(mux);
    let root = fixture.temp.path().join("accounts");
    let config_path = fixture.temp.path().join("config.toml");
    crate::service::provider_accounts::test_support::configure(&fixture.service, root, config_path)
        .expect("configure provider accounts");

    let manifest = json!({
        "id": PROVIDER,
        "version": "1.0.0",
        "displayName": "SDK Subscription Fixture",
        "capabilities": {
            "agentProvider": true,
            "chatBackend": { "spawnable": true, "sessionConfig": true, "agentTasks": true },
            "agentRuntime": {
                "runtime": "stdio-jsonrpc",
                "storedHistory": false,
                "command": { "binary": "node", "args": [] },
                "sdkRuntime": {
                    "bundleScript": "sdk-host/index.mjs",
                    "sdkPackage": "@fixture/runtime-sdk",
                    "sdkVersion": "0.3.321",
                    "minHostRuntimeVersion": "18.14.0",
                    "executableEnv": "DOMIOS_FIXTURE_EXECUTABLE",
                    "requiredCliBinary": "runtime-engine",
                    "nativeLocalOwnerSubscription": true
                },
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
        "permissions": { "subprocess": { "allow": ["node"] } }
    });
    let manifest = PluginManifest::from_json_str(&manifest.to_string()).unwrap();
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(JsProvider::new(
            manifest,
            Arc::new(PluginVm::from_source(PROVIDER, source.into()).unwrap()),
        )));
    let (peer, cleanup) = attach_runtime_peer(&fixture, &tab_id);
    let inst = super::super::login::local_installation_id(&fixture.service);
    let auth = json!({
        "targetInstallationId": inst,
        "targetAccount": "default",
        "billingMode": "subscription",
        "confirmedBillingMethod": null,
        "billingConfirmationRequired": false,
        "cliAuth": "authenticated",
        "sdkAuth": "authorized",
        "entitlement": "not_required",
        "skipLogin": true,
        "allowedForInference": true
    });
    {
        let mut guard = fixture.service.mux.write();
        guard.get_tab_mut(&tab_id).unwrap().agent_runtime_state = Some(json!({
            "state": "loaded",
            "auth": "signedIn",
            "authAuthority": auth.clone(),
        }));
    }
    for_tab(&tab_id)
        .expect("attached session")
        .login
        .lock()
        .auth_authority = Some(auth);
    (fixture, tab_id, peer, cleanup)
}

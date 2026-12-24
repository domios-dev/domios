use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::agent_restart::RestartOptions;
use crate::service::test_fixture::ServiceFixture;
use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
use serde_json::{json, Value};
use std::sync::Arc;

mod account;
mod account_integration;
mod clear;
mod failed_start;
mod launch_directory;
mod model_selection;
mod provider_switch;
mod rebind;
mod recovery;
mod restore;
mod sign_in;

#[test]
fn restart_routing_requires_runtime_capability_and_chat_backing() {
    let chat = TabBacking::ChatBackend {
        plugin_id: "opaque-provider".into(),
        session_id: "thread".into(),
    };
    assert_eq!(restart_route(true, &chat), RestartRoute::Runtime);
    assert_eq!(restart_route(false, &chat), RestartRoute::Pty);
    assert_eq!(restart_route(true, &TabBacking::Pty), RestartRoute::Pty);
    assert_eq!(restart_route(false, &TabBacking::Pty), RestartRoute::Pty);
}

const PROVIDER: &str = "restart-fixture";
const PROMPT: &str = "opaque supplied identity";
const SOURCE: &str = r#"
module.exports = {
  runtimePlan(ctx, op) {
    const method = op.kind === 'control' && op.action === 'restoreContext' ? 'thread/inject_items' : op.kind;
    return {action:{kind:'request',call:{method,params:op}},state:null};
  },
  runtimeResponse(ctx, op, state, reply) {
    if ((op.kind === 'resumeThread' && op.instructions.includes('opaque refused identity')) ||
        (op.kind === 'openThread' && op.settings.model === 'refused-model'))
      return {kind:'refused',reason:{code:'provider_refused',message:'fixture load refused'},beforeAcceptance:true};
    let result = {kind:'done'};
    if (op.kind === 'initialize') result = {kind:'initialized',binaryVersion:'fixture-runtime'};
    if (op.kind === 'resumeThread' || op.kind === 'openThread')
      result = {kind:'threadLoaded',threadId:op.threadId || ctx.bindingNonce,settings:op.settings};
    if (op.kind === 'readHistory') result = {kind:'historyPage',threadId:op.threadId,
      items:[{id:op.threadId+'-history',seq:0,type:'assistant',content:op.threadId+' history'}],openItems:[]};
    if (op.kind === 'submitTurn') result = {kind:'turnAccepted',threadId:op.threadId,sendId:op.sendId,turnId:'turn'};
    return {kind:'complete',result};
  },
  runtimeReduce(ctx, state, frames) { return {state:null,events:[]}; }
};
"#;

struct RuntimeFixture {
    fixture: ServiceFixture,
    tab: String,
    requests: Arc<parking_lot::Mutex<Vec<Value>>>,
    request_events: tokio::sync::watch::Receiver<usize>,
    exits: Arc<parking_lot::Mutex<Vec<tokio::sync::oneshot::Sender<()>>>>,
    _process_ports: Option<agent_runtime::process::test_ports::Registration>,
    _storage: Option<crate::storage::Storage>,
    extra_processes: Vec<(String, agent_runtime::process::test_ports::Registration)>,
}
impl std::ops::Deref for RuntimeFixture {
    type Target = ServiceFixture;
    fn deref(&self) -> &Self::Target {
        &self.fixture
    }
}
impl Drop for RuntimeFixture {
    fn drop(&mut self) {
        for (tab, _) in &self.extra_processes {
            agent_runtime::engine::stop_blocking(&self.fixture.service, tab).unwrap();
        }
        agent_runtime::engine::stop_blocking(&self.fixture.service, &self.tab).unwrap();
        crate::service::session_persist::stop_worker(&self.fixture.service).unwrap();
    }
}
fn register_duplex_process(
    tab: &str,
    captured: Arc<parking_lot::Mutex<Vec<Value>>>,
    request_changed: tokio::sync::watch::Sender<usize>,
    server_exits: Arc<parking_lot::Mutex<Vec<tokio::sync::oneshot::Sender<()>>>>,
) -> agent_runtime::process::test_ports::Registration {
    let env_tab = tab.to_owned();
    agent_runtime::process::test_ports::register(tab, move || {
        crate::async_runtime::block_on(async {
            use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
            // Replies report the key the host injected, so a fixture can require it.
            let spawned = agent_runtime::process::test_ports::spawned_env(&env_tab);
            let auth_key = spawned.get("OPAQUE_AUTH_KEY").cloned();
            let account_home = spawned.get("ACCOUNT_ORACLE_HOME").cloned();
            let (process, peer) = agent_runtime::process::test_ports::connected();
            let (peer_reader, mut peer_writer) = tokio::io::split(peer);
            let captured = captured.clone();
            let request_changed = request_changed.clone();
            let (exit, mut exiting) = tokio::sync::oneshot::channel();
            server_exits.lock().push(exit);
            crate::async_runtime::spawn(async move {
                let mut lines = BufReader::new(peer_reader).lines();
                loop {
                    let line = tokio::select! {
                        _ = &mut exiting => break,
                        line = lines.next_line() => line.unwrap(),
                    };
                    let Some(line) = line else { break };
                    let frame: Value = serde_json::from_str(&line).unwrap();
                    captured.lock().push(frame.clone());
                    request_changed.send_modify(|count| *count += 1);
                    let reply = json!({"id":frame["id"],"result":{"params":frame["params"],"authKey":auth_key,"accountHome":account_home}});
                    if peer_writer
                        .write_all(format!("{reply}\n").as_bytes())
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
            });
            process
        })
    })
}

fn fixture_request_methods() -> serde_json::Map<String, Value> {
    [
        "initialize",
        "openThread",
        "resumeThread",
        "readHistory",
        "submitTurn",
        "control",
    ]
    .into_iter()
    .map(|kind| (kind.to_string(), json!([kind])))
    .collect::<serde_json::Map<String, Value>>()
}

impl RuntimeFixture {
    fn new() -> Self {
        Self::with_source(SOURCE)
    }
    fn with_source(source: &str) -> Self {
        Self::prepared(source, true).launch()
    }
    fn launch(self) -> Self {
        agent_runtime::transport::launch(
            &self.service,
            PROVIDER,
            &self.tab,
            json!({"systemPrompt":PROMPT,"model":"supplied-model"}),
        )
        .unwrap();
        self
    }
    fn prepared(source: &str, storage: bool) -> Self {
        Self::prepared_with_profile(source, storage, false)
    }
    fn prepared_with_profile(source: &str, storage: bool, secret_profile: bool) -> Self {
        Self::prepared_with_launch_profiles(
            source,
            storage,
            secret_profile.then(|| json!({"credential":{"binary":"node","args":[],"secretEnv":{"OPAQUE_KEY":"domios:provider:restart-fixture:key"}}})),
        )
    }
    fn prepared_with_launch_profiles(
        source: &str,
        storage: bool,
        launch_profiles: Option<Value>,
    ) -> Self {
        Self::prepared_with_runtime(
            source,
            storage,
            launch_profiles
                .map_or_else(|| json!({}), |profiles| json!({"launchProfiles": profiles})),
        )
    }
    /// `runtime` fields are set on the fixture's `agentRuntime` declaration.
    fn prepared_with_runtime(source: &str, storage: bool, runtime: Value) -> Self {
        Self::prepared_with_manifest(source, storage, runtime, None)
    }
    fn prepared_with_manifest(
        source: &str,
        storage: bool,
        runtime: Value,
        accounts: Option<Value>,
    ) -> Self {
        let (mut mux, tab) = MultiplexerState::new();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.agent_type = Some(PROVIDER.into());
        target.agent_session_id = Some("own-thread".into());
        target.session_binding_nonce = Some("own-nonce".into());
        target.reported_session_binding_nonce = Some("own-nonce".into());
        target.agent_runtime_config = Some(json!({"systemPrompt":PROMPT,"model":"supplied-model"}));
        target.backing = TabBacking::ChatBackend {
            plugin_id: PROVIDER.into(),
            session_id: "own-thread".into(),
        };
        target.cwd = Some(
            crate::test_support::fixture_manifest_dir()
                .to_string_lossy()
                .into_owned()
                .into(),
        );
        target.role = Some(crate::multiplexer::types::AgentRole::Worker);
        let fixture = ServiceFixture::new(mux);
        fixture.set_agent_full_access(false);
        let storage = storage.then(|| fixture.install_seeded_storage_desk());
        let requests = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let (request_changed, request_events) = tokio::sync::watch::channel(0);
        let exits = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let process_ports =
            register_duplex_process(&tab, requests.clone(), request_changed, exits.clone());
        let methods = fixture_request_methods();
        let mut raw_manifest = json!({
            "id":PROVIDER,"version":"1.0.0","displayName":"Fixture","binaryName":"node",
            "commands":{"modelSwitch":"restart_resume"},
            "capabilities":{"agentProvider":true,"chatBackend":{"spawnable":true,"sessionConfig":true,"agentTasks":true},
                "agentRuntime":{"runtimeModes":[{"id":"auto-accept-edits","displayName":"Auto accept edits"}],"runtime":"stdio-jsonrpc","command":{"binary":"node","args":[]},"requestMethods":methods,"notificationMethods":[],"login":{"methods":["browser"]}}},
            "spawn":{"readinessStrategy":{"kind":"poll_shell_prompt","timeoutSecs":1},
                "taskDelivery":"inline_flag","systemPromptDelivery":{"kind":"cli_flag","flag":"--opaque-system"},
                "verifySubmit":{"kind":"none"}},
            "permissions":{"subprocess":{"allow":["node"]}}
        });
        for (field, value) in runtime.as_object().cloned().unwrap_or_default() {
            raw_manifest["capabilities"]["agentRuntime"][field] = value;
        }
        if let Some(accounts) = accounts {
            raw_manifest["accounts"] = accounts;
        }
        let manifest = PluginManifest::from_json_str(&raw_manifest.to_string()).unwrap();
        fixture
            .service
            .agent_registry
            .register_provider(Box::new(JsProvider::new(
                manifest,
                Arc::new(PluginVm::from_source(PROVIDER, source.into()).unwrap()),
            )));
        Self {
            fixture,
            tab,
            requests,
            request_events,
            exits,
            _process_ports: Some(process_ports),
            _storage: storage,
            extra_processes: Vec::new(),
        }
    }
    fn requests(&self) -> Vec<Value> {
        self.requests.lock().clone()
    }
    fn prompt(&self) -> String {
        let mux = self.service.mux.read();
        let prompt = mux
            .get_tab(&self.tab)
            .unwrap()
            .agent_runtime_config
            .as_ref()
            .unwrap()["systemPrompt"]
            .as_str()
            .unwrap()
            .to_string();
        assert_eq!(prompt.matches(PROMPT).count(), 1);
        assert_eq!(
            prompt
                .matches(crate::service::orchestrator::ROLE_AUTHORITY)
                .count(),
            1
        );
        prompt
    }
}

#[test]
fn sleeping_runtime_restart_resumes_its_thread_before_reporting_ready() {
    let fixture = RuntimeFixture::new();
    let prior = fixture
        .service
        .mux
        .read()
        .get_tab(&fixture.tab)
        .unwrap()
        .clone();
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&fixture.tab).unwrap();
        tab.frozen = true;
        tab.restored_from_snapshot = true;
        tab.boot_stage = Some(codeterm_types::pty::BootStage::SpawnFailed);
    }
    let count = fixture.requests().len();
    let outcome = fixture
        .service
        .agent_restart(&fixture.tab, false, 0)
        .unwrap();
    assert!(outcome.agent_ready);
    assert_eq!(outcome.session_id, prior.agent_session_id);
    assert_eq!(outcome.session_action(), "resumed");
    let requests = fixture.requests();
    assert_eq!(
        requests[count..]
            .iter()
            .map(|frame| frame["method"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["initialize", "resumeThread", "readHistory"]
    );
    assert_eq!(requests[count + 1]["params"]["threadId"], "own-thread");
    let mux = fixture.service.mux.read();
    let tab = mux.get_tab(&fixture.tab).unwrap();
    assert!(!tab.frozen);
    assert!(tab.pty_id.is_none());
    assert_eq!(tab.agent_session_id.as_deref(), Some("own-thread"));
    assert_eq!(
        tab.boot_stage,
        Some(codeterm_types::pty::BootStage::AgentReady)
    );
    assert_ne!(tab.session_binding_nonce, prior.session_binding_nonce);
    assert_eq!(
        tab.session_binding_nonce,
        tab.reported_session_binding_nonce
    );
}

#[test]
fn runtime_resume_keeps_thread_rotates_nonce_and_never_replays_uncertain_input() {
    let fixture = RuntimeFixture::new();
    let prompt = fixture.prompt();
    let session = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
    let prior = session.context.lock().clone();
    let pending = fixture
        .service
        .chat_send_ledger
        .try_start(&fixture.tab, "opaque input", None)
        .unwrap();
    agent_runtime::transport::send(
        &fixture.service,
        &fixture.tab,
        &crate::service::messenger::AgentInput::Human(
            crate::service::messenger::HumanInput::composer("opaque input"),
        ),
        Some(&pending.send_id),
    )
    .unwrap();
    fixture
        .service
        .chat_send_ledger
        .mark_rpc_uncertain(&pending.send_id);
    let count = fixture.requests().len();
    let mut bootstrap = crate::multiplexer::types::PendingDeliveryRecord::new(
        "already-written-digest".into(),
        crate::multiplexer::types::PendingDeliveryChannel::InteractiveInput,
    )
    .with_send_id("already-claimed-bootstrap".into());
    bootstrap
        .begin_attempt(crate::service::launch_delivery::next_attempt())
        .unwrap();
    bootstrap.mark_unconfirmed();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&fixture.tab)
        .unwrap()
        .pending_delivery = Some(bootstrap);
    let outcome = fixture
        .service
        .agent_restart(&fixture.tab, false, 0)
        .unwrap();
    assert!(outcome.agent_ready && outcome.binding_restored);
    assert!(outcome.old_pty_id.is_none() && outcome.new_pty_id.is_none());
    assert_eq!(outcome.session_id.as_deref(), Some("own-thread"));
    assert_eq!(outcome.session_action(), "resumed");
    let current = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
    assert!(Arc::ptr_eq(&session, &current));
    let context = current.context.lock().clone();
    assert!(context.epoch > prior.epoch);
    assert_ne!(context.binding_nonce, prior.binding_nonce);
    assert_eq!(context.thread_id, prior.thread_id);
    assert!(current
        .thread_loaded
        .load(std::sync::atomic::Ordering::Acquire));
    let requests = fixture.requests();
    assert_eq!(
        requests[count..]
            .iter()
            .map(|request| request["method"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["initialize", "resumeThread", "readHistory"]
    );
    assert_eq!(requests[count + 1]["params"]["instructions"], prompt);
    let mux = fixture.service.mux.read();
    let tab = mux.get_tab(&fixture.tab).unwrap();
    assert_eq!(tab.agent_session_id.as_deref(), Some("own-thread"));
    assert_eq!(
        tab.reported_session_binding_nonce,
        Some(context.binding_nonce)
    );
    assert_eq!(
        tab.restorable_launch
            .runtime_launch_options
            .as_ref()
            .unwrap()
            .binding_nonce,
        tab.session_binding_nonce.as_deref().unwrap()
    );
}

#[test]
fn runtime_fresh_opens_new_thread_with_same_identity_and_requires_authorization() {
    let fixture = RuntimeFixture::new();
    let prompt = fixture.prompt();
    let tab = fixture
        .service
        .mux
        .read()
        .get_tab(&fixture.tab)
        .unwrap()
        .clone();
    let session = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
    let prior = session.context.lock().clone();
    let count = fixture.requests().len();
    let outcome = fixture
        .service
        .agent_restart_observed_with_options(
            &fixture.tab,
            RestartOptions {
                fresh: true,
                force: true,
                ..Default::default()
            },
        )
        .unwrap();
    assert!(outcome.agent_ready);
    assert_ne!(outcome.session_id, tab.agent_session_id);
    assert_eq!(outcome.session_action(), "fresh_launch");
    let current = session.context.lock().clone();
    assert!(current.epoch > prior.epoch);
    assert_ne!(current.binding_nonce, prior.binding_nonce);
    let requests = fixture.requests();
    assert_eq!(requests[count + 1]["method"], "openThread");
    assert_eq!(requests[count + 1]["params"]["instructions"], prompt);
    assert_eq!(
        requests[count + 1]["params"]["settings"]["model"],
        "supplied-model"
    );
    assert!(requests[count..]
        .iter()
        .all(|request| request["method"] != "submitTurn"));
    let mux = fixture.service.mux.read();
    let current = mux.get_tab(&fixture.tab).unwrap();
    assert_eq!(current.role, tab.role);
    assert_eq!(current.agent_runtime_config, tab.agent_runtime_config);
    assert!(
        matches!(&current.backing,TabBacking::ChatBackend{session_id,..} if Some(session_id)==outcome.session_id.as_ref())
    );
}

#[test]
fn runtime_load_failure_never_reports_ready_and_remains_visibly_degraded() {
    let fixture = RuntimeFixture::new();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&fixture.tab)
        .unwrap()
        .agent_runtime_config = Some(json!({"systemPrompt":"opaque refused identity"}));
    let failure = fixture
        .service
        .agent_restart_observed(&fixture.tab, false, 0)
        .unwrap_err();
    assert!(
        matches!(failure,RestartAttemptError::Failed{outcome,..} if !outcome.agent_ready && outcome.restart_accepted)
    );
    let session = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
    assert!(!session
        .thread_loaded
        .load(std::sync::atomic::Ordering::Acquire));
    let mux = fixture.service.mux.read();
    let tab = mux.get_tab(&fixture.tab).unwrap();
    assert_eq!(
        tab.agent_runtime_state.as_ref().unwrap()["state"],
        "degraded"
    );
    assert!(!tab.agent_booting);
    assert_ne!(
        tab.boot_stage,
        Some(codeterm_types::pty::BootStage::AgentReady)
    );
}

#[test]
fn runtime_provider_handoff_has_a_typed_refusal_before_any_restart() {
    let fixture = RuntimeFixture::new();
    assert!(matches!(
        fixture
            .service
            .require_restart_provider_handoff(PROVIDER, "other-provider"),
        Err(AgentRestartError::RuntimeProviderHandoffUnsupported)
    ));
    assert!(matches!(
        fixture
            .service
            .require_restart_provider_handoff("other-provider", PROVIDER),
        Err(AgentRestartError::RuntimeProviderHandoffUnsupported)
    ));
    assert!(fixture
        .service
        .require_restart_provider_handoff(PROVIDER, PROVIDER)
        .is_ok());
    let count = fixture.requests().len();
    assert!(matches!(
        fixture.service.agent_restart_observed_with_options(
            &fixture.tab,
            RestartOptions {
                target_provider: Some("other-provider".into()),
                ..Default::default()
            }
        ),
        Err(RestartAttemptError::Request(
            AgentRestartError::RuntimeProviderHandoffUnsupported
        ))
    ));
    assert_eq!(fixture.requests().len(), count);
}

#[test]
fn task_bound_runtime_worker_preserves_attempt_and_ack_across_resume_and_fresh() {
    use crate::plan::{OrchestratorRef, Plan, PlanMode};
    use crate::service::plan::{task_assignment::AssignmentRuntimeBinding, NewTask};
    for fresh in [false, true] {
        let fixture = RuntimeFixture::new();
        let store = &fixture.service.plan_store;
        let mut plan = Plan::new(
            "runtime restart".into(),
            fixture.temp.path().display().to_string(),
            OrchestratorRef::from_tab("orchestrator"),
        );
        plan.mode = PlanMode::Execution;
        store.save(&mut plan, 1).unwrap();
        let task_id = store
            .add_task(
                &plan.id,
                NewTask {
                    name: "supplied task".into(),
                    kind: "implement".into(),
                    ..Default::default()
                },
                2,
            )
            .unwrap();
        store
            .assign_task_with_runtime_binding(
                &plan.id,
                &task_id,
                &fixture.tab,
                None,
                Some("worker"),
                Some(&AssignmentRuntimeBinding {
                    session_id: "own-thread".into(),
                    session_binding_nonce: "own-nonce".into(),
                    provider: Some(PROVIDER.into()),
                    model: None,
                    session_model: None,
                    reasoning_effort: None,
                }),
                None,
                3,
            )
            .unwrap();
        assert!(fixture
            .service
            .clear_conversation(&fixture.tab, None)
            .is_err());
        let before = store.inspect_task_for_test(&task_id).unwrap().task;
        let attempt = before.execution_attempts[0].id.clone();
        store
            .acknowledge_task_attempt(&plan.id, &task_id, &fixture.tab, &attempt, 4)
            .unwrap();
        let before = store.inspect_task_for_test(&task_id).unwrap().task;
        fixture
            .service
            .mux
            .write()
            .get_tab_mut(&fixture.tab)
            .unwrap()
            .task_binding = Some(crate::multiplexer::types::TaskBinding {
            plan_id: Some(plan.id.clone()),
            task_id: Some(task_id.clone()),
            attempt_id: Some(attempt.clone()),
            spawn_handle: None,
            bound_at: 3,
        });
        let outcome = fixture
            .service
            .agent_restart_observed_with_options(
                &fixture.tab,
                RestartOptions {
                    fresh,
                    force: fresh,
                    ..Default::default()
                },
            )
            .unwrap();
        assert!(outcome.agent_ready && outcome.binding_restored);
        let after = store.inspect_task_for_test(&task_id).unwrap().task;
        assert_eq!(after.execution_attempts.len(), 1);
        let old = &before.execution_attempts[0];
        let current = &after.execution_attempts[0];
        assert_eq!(current.id, old.id);
        assert_eq!(current.acknowledged_at, old.acknowledged_at);
        assert_eq!(current.closed_at, old.closed_at);
        assert_eq!(current.retired_at, old.retired_at);
        assert_eq!(after.status, before.status);
        assert_eq!(
            after.interruption.owner_epoch,
            before.interruption.owner_epoch
        );
        assert_eq!(current.session_id, outcome.session_id);
        assert_eq!(after.interruption.owner_session_id, outcome.session_id);
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&fixture.tab).unwrap();
        assert_eq!(current.session_binding_nonce, tab.session_binding_nonce);
        assert_eq!(
            tab.task_binding.as_ref().unwrap().attempt_id.as_deref(),
            Some(attempt.as_str())
        );
        drop(mux);
        let reopened = crate::service::plan::PlanStore::new_for_test(fixture.temp.path());
        let persisted = reopened.inspect_task_for_test(&task_id).unwrap().task;
        assert_eq!(
            persisted.execution_attempts[0].session_id,
            current.session_id
        );
        assert_eq!(
            persisted.execution_attempts[0].session_binding_nonce,
            current.session_binding_nonce
        );
    }
}

#[test]
fn fresh_runtime_restart_without_force_is_refused_before_rotating_live_binding() {
    let fixture = RuntimeFixture::new();
    let before = fixture
        .service
        .mux
        .read()
        .get_tab(&fixture.tab)
        .unwrap()
        .clone();
    assert!(matches!(
        fixture.service.agent_restart_observed_with_options(
            &fixture.tab,
            RestartOptions {
                fresh: true,
                ..Default::default()
            }
        ),
        Err(RestartAttemptError::Request(AgentRestartError::BadRequest(
            _
        )))
    ));
    let mux = fixture.service.mux.read();
    let tab = mux.get_tab(&fixture.tab).unwrap();
    assert_eq!(tab.session_binding_nonce, before.session_binding_nonce);
    assert_eq!(tab.agent_session_id, before.agent_session_id);
}

#[test]
fn provider_update_idle_now_busy_after_turn_preserves_thread_without_input() {
    let fixture = RuntimeFixture::new();
    let session = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
    let original = session.context.lock().clone();
    let count = fixture.requests().len();
    crate::service::provider_runtime_update::completed(
        &fixture.service,
        PROVIDER,
        "1",
        "fixture-runtime",
    );
    crate::async_runtime::block_on(async {
        let mut changes = session.control_changes.subscribe();
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                changes.borrow_and_update();
                let context = session.context.lock().clone();
                if context.binding_nonce != original.binding_nonce
                    && session
                        .thread_loaded
                        .load(std::sync::atomic::Ordering::Acquire)
                    && matches!(
                        session.state.lock().phase,
                        agent_runtime::model::RuntimePhase::Ready
                    )
                {
                    break;
                }
                changes.changed().await.unwrap();
            }
        })
        .await
        .unwrap();
    });
    let idle = session.context.lock().clone();
    assert_eq!(idle.thread_id, original.thread_id);
    session.context.lock().active_turn_id = Some("busy-turn".into());
    let count_busy = fixture.requests().len();
    let deferred = crate::async_runtime::block_on(agent_runtime::restart::restart_idle(
        &fixture.service,
        &fixture.tab,
        PROVIDER,
        &idle.binding_nonce,
    ))
    .unwrap();
    assert!(deferred.is_none());
    assert_eq!(fixture.requests().len(), count_busy);
    crate::service::provider_runtime_update::completed(
        &fixture.service,
        PROVIDER,
        "2",
        "fixture-runtime",
    );
    session.context.lock().active_turn_id = None;
    agent_runtime::engine::publish(&fixture.service, &fixture.tab, &session);
    crate::async_runtime::block_on(async {
        let mut changes = session.control_changes.subscribe();
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                changes.borrow_and_update();
                if session.context.lock().binding_nonce != idle.binding_nonce
                    && session
                        .thread_loaded
                        .load(std::sync::atomic::Ordering::Acquire)
                    && matches!(
                        session.state.lock().phase,
                        agent_runtime::model::RuntimePhase::Ready
                    )
                {
                    break;
                }
                changes.changed().await.unwrap();
            }
        })
        .await
        .unwrap();
    });
    assert_eq!(session.context.lock().thread_id, original.thread_id);
    assert!(fixture.requests()[count..]
        .iter()
        .all(|request| request["method"] != "submitTurn"));
}

#[test]
fn provider_update_version_mismatch_recovers_once_then_reports_failure() {
    let fixture = RuntimeFixture::new();
    let session = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
    let count = fixture.requests().len();
    let thread = session.context.lock().thread_id.clone();
    crate::service::provider_runtime_update::completed(&fixture.service, PROVIDER, "old", "wanted");
    crate::async_runtime::block_on(async {
        let mut changes = session.control_changes.subscribe();
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                changes.borrow_and_update();
                if fixture
                    .service
                    .mux
                    .read()
                    .get_tab(&fixture.tab)
                    .unwrap()
                    .agent_runtime_state
                    .as_ref()
                    .is_some_and(|state| state["state"] == "degraded")
                {
                    break;
                }
                changes.changed().await.unwrap();
            }
        })
        .await
        .unwrap();
    });
    let requests = fixture.requests();
    assert_eq!(
        requests[count..]
            .iter()
            .filter(|request| request["method"] == "initialize")
            .count(),
        2
    );
    assert_eq!(
        requests[count..]
            .iter()
            .filter(|request| request["method"] == "resumeThread")
            .count(),
        2
    );
    assert!(requests[count..]
        .iter()
        .all(|request| request["method"] != "submitTurn"));
    assert_eq!(session.context.lock().thread_id, thread);
    let tab = fixture
        .service
        .mux
        .read()
        .get_tab(&fixture.tab)
        .unwrap()
        .clone();
    assert_eq!(
        tab.agent_runtime_state.as_ref().unwrap()["state"],
        "degraded"
    );
    assert_eq!(
        tab.agent_runtime_state.as_ref().unwrap()["binaryVersion"],
        "fixture-runtime"
    );
}

#[test]
fn locked_tab_refuses_restart_switch_runtime_and_shared_launch_before_side_effects() {
    let (mut mux, _) = MultiplexerState::new();
    let workspace = mux.list_workspaces()[0].id.clone();
    let mut access = codeterm_entitlements::compiled_free();
    access.limits.agent_tabs.max = Some(0);
    mux.set_limit_gate(crate::service::billing::LimitGate::new(access, true));
    let tab = mux.create_tab(&workspace).unwrap();
    let fixture = ServiceFixture::new(mux);
    let svc = &fixture.service;
    for result in [
        svc.agent_restart_observed_with_options(&tab, RestartOptions::default()),
        svc.restart_runtime_agent(&tab, true, false, true),
    ] {
        assert!(
            matches!(result, Err(RestartAttemptError::Request(AgentRestartError::BadRequest(ref message))) if message.starts_with("plan_limit_locked: "))
        );
    }
    assert!(svc
        .switch_provider_in_place(&tab, "opaque-provider", None, None, None, true)
        .err()
        .unwrap()
        .starts_with("plan_limit_locked: "));
    assert!(svc
        .accept_provider_switch(
            &tab,
            super::super::provider_switch::ProviderSwitchRequest {
                provider: "opaque-provider".into(),
                model: None,
                launch_profile: None,
                resume_session_id: None,
                expect_latest: false,
                expected_source: None,
                reasoning_effort: None,
                force: true,
            },
            None,
            None,
        )
        .err()
        .unwrap()
        .starts_with("plan_limit_locked: "));
    let (tx, mut rx) = tokio::sync::oneshot::channel();
    assert!(crate::service::launch_agent_in_background_with_env(
        svc.clone(),
        tab.clone(),
        String::from("must-not-run"),
        String::from("opaque-provider"),
        crate::service::AgentLaunchOrigin::RestoredSnapshot,
        false,
        None,
        None,
        None,
        Default::default(),
        None,
        Some(tx),
        None,
    )
    .is_none());
    assert!(rx
        .try_recv()
        .unwrap()
        .unwrap_err()
        .starts_with("plan_limit_locked: "));
    assert!(svc.mux.read().get_tab(&tab).unwrap().pty_id.is_none());
    assert!(svc
        .ext::<super::super::RestartTracker>()
        .lock()
        .in_progress
        .is_empty());
}

#[test]
fn provider_switch_profile_runtime_validates_resolves_and_persists_launch_profile() {
    let fixture = RuntimeFixture::prepared(SOURCE, true);
    let source_transcript = fixture.temp.path().join("source-thread.jsonl");
    std::fs::write(&source_transcript, []).unwrap();
    fixture.service.agent_registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::with_session_file(
            "source-provider",
            source_transcript,
        ),
    ));
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&fixture.tab).unwrap();
        tab.agent_type = Some("source-provider".into());
        tab.agent_session_id = Some("source-thread".into());
        tab.session_binding_nonce = Some("source-nonce".into());
        tab.reported_session_binding_nonce = Some("source-nonce".into());
        tab.backing = TabBacking::Pty;
        tab.pty_id = Some("source-pty-generation".into());
        tab.lifecycle_epoch = Some(1);
        tab.agent_booting = false;
    }
    let target = format!("profile-switch-{}", uuid::Uuid::new_v4());
    let manifest = PluginManifest::from_json_str(
        &json!({
            "id": target,
            "version": "1.0.0",
            "displayName": "Profile fixture",
            "binaryName": "nonexistent-placeholder-binary",
            "capabilities": {
                "agentProvider": true,
                "chatBackend": {"spawnable": true, "sessionConfig": true, "agentTasks": true},
                "agentRuntime": {
                    "runtimeModes": [{"id": "auto-accept-edits", "displayName": "Auto accept edits"}],
                    "runtime": "stdio-jsonrpc",
                    "command": {"binary": "nonexistent-placeholder-binary", "args": []},
                    "launchProfiles": {"installed": {"binary": "node", "args": []}},
                    "requestMethods": fixture_request_methods(),
                    "notificationMethods": []
                }
            },
            "spawn": {
                "readinessStrategy": {"kind": "poll_shell_prompt", "timeoutSecs": 1},
                "taskDelivery": "inline_flag",
                "systemPromptDelivery": {"kind": "cli_flag", "flag": "--opaque-system"},
                "verifySubmit": {"kind": "none"}
            },
            "permissions": {
                "subprocess": {"allow": ["nonexistent-placeholder-binary", "node"]}
            }
        })
        .to_string(),
    )
    .unwrap();
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(JsProvider::new(
            manifest,
            Arc::new(PluginVm::from_source(&target, SOURCE.into()).unwrap()),
        )));
    agent_runtime::profile_options::seed_catalogue_for_test(
        &fixture.service,
        &target,
        "installed",
        json!({"configOptions": [
            {
                "id": "model",
                "name": "Model",
                "category": "model",
                "currentValue": "wire-model",
                "options": [{"value": "wire-model", "name": "Friendly Model"}]
            },
            {
                "id": "effort",
                "name": "Effort",
                "category": "thought_level",
                "currentValue": "high",
                "options": [{"value": "high", "name": "High Effort"}]
            }
        ]}),
    );
    let before =
        serde_json::to_value(fixture.service.mux.read().get_tab(&fixture.tab).unwrap()).unwrap();
    assert!(fixture
        .service
        .switch_provider_in_place(
            &fixture.tab,
            &target,
            Some("unknown-model".into()),
            None,
            Some("installed".into()),
            true,
        )
        .err()
        .unwrap()
        .contains("offered choices"));
    assert_eq!(
        serde_json::to_value(fixture.service.mux.read().get_tab(&fixture.tab).unwrap()).unwrap(),
        before
    );
    let outcome = fixture
        .service
        .switch_provider_in_place(
            &fixture.tab,
            &target,
            Some("Friendly Model".into()),
            Some("High Effort".into()),
            Some("installed".into()),
            true,
        )
        .unwrap();
    assert!(outcome.binding_restored && outcome.handoff_delivered);
    let open = fixture
        .requests()
        .into_iter()
        .find(|frame| frame["method"] == "openThread")
        .unwrap();
    assert_eq!(open["params"]["settings"]["model"], "wire-model");
    assert_eq!(open["params"]["settings"]["effort"], "high");
    let tab = fixture
        .service
        .mux
        .read()
        .get_tab(&fixture.tab)
        .cloned()
        .unwrap();
    assert_eq!(
        agent_runtime::launch_profile::of_tab(&tab).as_deref(),
        Some("installed")
    );
    assert_eq!(
        tab.agent_runtime_config
            .as_ref()
            .and_then(|config| config["launchProfile"].as_str()),
        Some("installed")
    );
    assert_eq!(tab.agent_requested_model.as_deref(), Some("Friendly Model"));
    assert_eq!(
        tab.agent_provider_resolved_model.as_deref(),
        Some("wire-model")
    );
    assert_eq!(
        tab.restorable_launch.requested_model.as_deref(),
        Some("Friendly Model")
    );
    assert_eq!(tab.restorable_launch.model.as_deref(), Some("wire-model"));
    assert_eq!(
        tab.restorable_launch.requested_reasoning_effort.as_deref(),
        Some("High Effort")
    );
    assert_eq!(
        tab.restorable_launch.resolved_reasoning_effort.as_deref(),
        Some("high")
    );
}

#[test]
fn chat_restart_refuses_fresh_and_a_removed_backend_without_pty_or_session_mutation() {
    let (mut mux, tab_id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&tab_id).unwrap();
    tab.backing = TabBacking::ChatBackend {
        plugin_id: "legacy-fixture".into(),
        session_id: "own-session".into(),
    };
    tab.agent_type = Some("legacy-fixture".into());
    tab.agent_session_id = Some("own-session".into());
    tab.session_binding_nonce = Some("own-nonce".into());
    tab.pty_id = None;
    let fixture = ServiceFixture::new(mux);
    for fresh in [false, true] {
        let result = fixture.service.agent_restart_observed_with_options(
            &tab_id,
            RestartOptions {
                return_on_admission: true,
                retry_refused_start: true,
                fresh,
                force: true,
                ..Default::default()
            },
        );
        let expected = if fresh {
            "cannot start fresh"
        } else {
            "chat_backend_plugin_removed"
        };
        assert!(
            matches!(result, Err(RestartAttemptError::Request(AgentRestartError::BadRequest(ref message)))
            if message.contains(expected)),
            "{result:?}"
        );
    }
    let mux = fixture.service.mux.read();
    let tab = mux.get_tab(&tab_id).unwrap();
    assert!(
        matches!(&tab.backing, TabBacking::ChatBackend { plugin_id, session_id }
        if plugin_id == "legacy-fixture" && session_id == "own-session")
    );
    assert_eq!(tab.agent_session_id.as_deref(), Some("own-session"));
    assert_eq!(tab.session_binding_nonce.as_deref(), Some("own-nonce"));
    assert!(tab.pty_id.is_none());
}

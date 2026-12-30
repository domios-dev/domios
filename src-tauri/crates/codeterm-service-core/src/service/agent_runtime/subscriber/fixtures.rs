use super::*;
use crate::agent::provider::*;
use crate::lock_hold::TimedMutex;
use crate::service::test_fixture::ServiceFixture;
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::{collections::HashMap, path::PathBuf, time::Duration};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream};

#[derive(Default)]
pub(super) struct Probe {
    pub reduces: Mutex<Vec<Vec<RuntimeFrame>>>,
    pub bridges: std::sync::atomic::AtomicBool,
    pub native_prompt: std::sync::atomic::AtomicBool,
    pub fail_next: std::sync::atomic::AtomicU32,
    pub reduce_failures: std::sync::atomic::AtomicU32,
    pub history: Mutex<Vec<String>>,
    pub history_orders: Mutex<Vec<Option<HistoryOrder>>>,
    pub history_thread: Mutex<Option<String>>,
    pub history_events: Mutex<Vec<Value>>,
}

fn params(frame: &RuntimeFrame) -> &Value {
    match frame {
        RuntimeFrame::Request { params, .. } | RuntimeFrame::Notification { params, .. } => params,
    }
}

struct Adapter(Arc<Probe>);

impl Adapter {
    fn history_page(
        &self,
        thread_id: &str,
        cursor: Option<&str>,
        order: Option<HistoryOrder>,
    ) -> RuntimeResult {
        self.0.history_orders.lock().push(order);
        let mut ids = self.0.history.lock().clone();
        if order == Some(HistoryOrder::Desc) {
            ids.reverse();
        }
        let index = cursor.and_then(|cursor| cursor.parse().ok()).unwrap_or(0);
        RuntimeResult::HistoryPage {
            thread_id: self
                .0
                .history_thread
                .lock()
                .clone()
                .unwrap_or_else(|| thread_id.into()),
            items: ids
                .get(index)
                .map(|id| codeterm_types::agent::chat_types::ChatMsg {
                    id: id.clone(),
                    ..Default::default()
                })
                .into_iter()
                .collect(),
            next_cursor: (index + 1 < ids.len()).then(|| (index + 1).to_string()),
            open_items: Vec::new(),
            questions: None,
            order,
        }
    }
}

#[async_trait::async_trait]
impl AgentProvider for Adapter {
    fn id(&self) -> &str {
        "runtime-subscriber-fixture"
    }
    fn display_name(&self) -> &str {
        self.id()
    }
    fn build_launch_command(&self, _: &AgentLaunchParams) -> String {
        String::new()
    }
    fn readiness_strategy(&self) -> ReadinessStrategy {
        ReadinessStrategy::FixedDelay {
            duration: Duration::ZERO,
        }
    }
    fn task_delivery(&self) -> TaskDelivery {
        TaskDelivery::PtyInput
    }
    fn system_prompt_delivery(&self) -> SystemPromptDelivery {
        SystemPromptDelivery::External
    }
    fn detect_from_title(&self, _: &str) -> bool {
        false
    }
    fn detect_from_output(&self, _: &str) -> bool {
        false
    }
    fn session_file_path(&self, _: &str, _: &str) -> Option<PathBuf> {
        None
    }
    fn build_resume_command(&self, _: &str, _: bool) -> Option<String> {
        None
    }
    fn detect_session_id(&self, _: &str, _: &[String], _: Option<Duration>) -> Option<String> {
        None
    }
    fn agent_runtime(&self) -> Option<AgentRuntimeCapability> {
        Some(AgentRuntimeCapability {
            sdk_runtime: None,
            http_sse: None,
            local_image_paths: false,
            mcp_config: false,
            host_mcp: None,
            envelope: None,
            interrupt: None,
            client_bridges: self
                .0
                .bridges
                .load(std::sync::atomic::Ordering::SeqCst)
                .then_some(RuntimeClientBridges {
                    fs_read: true,
                    fs_write: true,
                    terminal: true,
                }),
            launch_profiles: None,
            registry_defaults: Default::default(),
            restricted_cli: None,
            runtime_modes: Vec::new(),
            host_approvals: false,
            service_tiers: Vec::new(),
            background_processes: false,
            infrastructure_processes: Vec::new(),
            goals: None,
            thread_history: None,
            stored_history: false,
            usage: false,
            reset_credits_min_version: None,
            runtime: AgentRuntimeProtocol::StdioJsonrpc,
            command: AgentRuntimeCommand {
                binary: "unused".into(),
                args: Vec::new(),
            },
            inherited_environment_exclusions: Vec::new(),
            store_environment: Vec::new(),
            login: None,
            turn_scoped_requests: Vec::new(),
            holds_busy_sends: false,
            tool_boundary: false,
            mid_turn_input: false,
            mid_turn_reply: Default::default(),
            proves_withdrawal: false,
            async_compaction: false,
            unwritten_refusal_codes: Vec::new(),
            max_message_bytes: None,
            request_methods: std::collections::BTreeMap::from([
                (
                    "control".into(),
                    vec!["fixture/restore".into(), "thread/inject_items".into()],
                ),
                ("resumeThread".into(), vec!["thread/resume".into()]),
                ("readHistory".into(), vec!["thread/read".into()]),
            ]),
            notification_methods: vec!["fixture/compacted".into()],
        })
    }
    async fn runtime_plan(
        &self,
        _: &RuntimeContext,
        operation: &RuntimeOperation,
    ) -> Result<RuntimePlan, codeterm_plugin::agent_runtime::RuntimeFailure> {
        let (method, params) = match operation {
            RuntimeOperation::Control { action, value, .. } => {
                assert_eq!(action, "restoreContext");
                ("fixture/restore", value.clone())
            }
            RuntimeOperation::ResumeThread { .. } => ("thread/resume", json!({})),
            RuntimeOperation::ReadHistory { .. } => ("thread/read", json!({})),
            _ => panic!("unexpected operation"),
        };
        Ok(RuntimePlan {
            action: RuntimeAction::Request {
                call: RpcCall {
                    target: None,
                    method: method.into(),
                    params,
                },
            },
            state: Value::Null,
        })
    }
    async fn runtime_response(
        &self,
        _: &RuntimeContext,
        operation: &RuntimeOperation,
        _: &Value,
        reply: &RpcReply,
    ) -> Result<RuntimeStep, codeterm_plugin::agent_runtime::RuntimeFailure> {
        Ok(match reply {
            RpcReply::Success { .. } => RuntimeStep::Complete {
                result: match operation {
                    RuntimeOperation::ResumeThread {
                        thread_id,
                        settings,
                        ..
                    } => RuntimeResult::ThreadLoaded {
                        thread_id: thread_id.clone(),
                        settings: settings.clone(),
                    },
                    RuntimeOperation::ReadHistory {
                        thread_id,
                        cursor,
                        order,
                    } => self.history_page(thread_id, cursor.as_deref(), *order),
                    _ => RuntimeResult::Done,
                },
                events: matches!(operation, RuntimeOperation::ReadHistory { .. }).then(|| {
                    let events = self.0.history_events.lock();
                    events
                        .iter()
                        .map(|event| serde_json::from_value(event.clone()).unwrap())
                        .collect()
                }),
                notification: None,
            },
            RpcReply::Error { .. } => RuntimeStep::Refused {
                reason: codeterm_plugin::agent_runtime::RuntimeFailure::new(
                    RuntimeFailureCode::ProviderRefused,
                    "fixture refusal",
                ),
                before_acceptance: true,
            },
        })
    }
    async fn runtime_reduce(
        &self,
        ctx: &RuntimeContext,
        _: &Value,
        frames: &[RuntimeFrame],
    ) -> Result<RuntimeReduction, codeterm_plugin::agent_runtime::RuntimeFailure> {
        use std::sync::atomic::Ordering;
        self.0.reduces.lock().push(frames.to_vec());
        let armed = self
            .0
            .fail_next
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1));
        let poisoned = frames.iter().any(|frame| params(frame)["poison"] == true);
        if armed.is_ok() || poisoned {
            self.0.reduce_failures.fetch_add(1, Ordering::SeqCst);
            return Err(codeterm_plugin::agent_runtime::RuntimeFailure::new(
                RuntimeFailureCode::ProviderRefused,
                "fixture reduce failure",
            ));
        }
        Ok(RuntimeReduction {
            state: Value::Null,
            events: if self.0.native_prompt.load(Ordering::SeqCst) {
                frames.iter().filter_map(|frame| match frame {RuntimeFrame::Request {request_id,..} => Some(AgentRuntimeEvent::Prompt {thread_id:ctx.thread_id.clone().unwrap(),request_id:request_id.clone(),prompt:serde_json::from_value(json!({"question":"opaque","options":[{"label":"Allow","value":"yes"}]})).unwrap(),permission:None,file_diffs:None,elicitation:None,outlives_turn:None}),_ => None}).collect()
            } else {
                frames
                    .iter()
                    .filter_map(|frame| params(frame).get("event"))
                    .map(|event| serde_json::from_value(event.clone()).unwrap())
                    .collect()
            },
        })
    }
}

pub(super) struct Scene {
    pub fixture: ServiceFixture,
    pub session: Arc<Session>,
    pub peer: BufReader<DuplexStream>,
    pub probe: Arc<Probe>,
}

pub(super) fn scene() -> Scene {
    let (mut mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let workspace = mux.create_workspace("Fixture".into(), None).id;
    let tab = mux.create_tab(&workspace).unwrap();
    {
        let target = mux.get_tab_mut(&tab).unwrap();
        target.agent_type = Some("runtime-subscriber-fixture".into());
        target.agent_session_id = Some("thread".into());
        target.session_binding_nonce = Some("nonce".into());
        target.agent_runtime_config = Some(json!({"systemPrompt":"opaque instructions"}));
        target.cwd = Some(
            crate::test_support::fixture_manifest_dir()
                .to_string_lossy()
                .into_owned()
                .into(),
        );
    }
    let probe = Arc::new(Probe::default());
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(Adapter(probe.clone())));
    let adapter = fixture
        .service
        .agent_registry
        .provider_arc("runtime-subscriber-fixture")
        .unwrap();
    let (host, peer) = tokio::io::duplex(65536);
    let (read, write) = tokio::io::split(host);
    let client = super::super::rpc::Client::attach(read, write);
    let process = Arc::new(Process::for_test(client));
    let mut state = super::super::model::RuntimeState::unloaded(Some("thread".into()));
    let epoch = state.begin();
    state.load(epoch, "thread");
    let session = Arc::new(Session {
        account: TimedMutex::new("session.account", "default".into()),
        invocation: Mutex::new(None),
        recovery: Default::default(),
        update_generation: std::sync::atomic::AtomicU64::new(0),
        update_recovery_available: std::sync::atomic::AtomicBool::new(false),
        publication_seq: std::sync::atomic::AtomicU64::new(0),
        publish_commit: TimedMutex::new("publish_commit", (0, 0)),
        provider: "runtime-subscriber-fixture".into(),
        adapter: Mutex::new(Some(adapter)),
        context: TimedMutex::new(
            "session.context",
            RuntimeContext {
                restricted_cli: None,
                host_owned: Default::default(),
                epoch,
                tab_id: tab,
                binding_nonce: "nonce".into(),
                thread_id: Some("thread".into()),
                cwd: crate::test_support::fixture_manifest_dir()
                    .to_string_lossy()
                    .into_owned()
                    .into(),
                host_version: codeterm_build_info::version().into(),
                ..Default::default()
            },
        ),
        completions: Mutex::new(Default::default()),
        state: TimedMutex::new("session.state", state),
        cache: Mutex::new(Default::default()),
        host_publisher: Default::default(),
        login: TimedMutex::new("session.login", Default::default()),
        auth: Mutex::new(RuntimeAuthState::Unknown),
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
    validate_runtime_context(&session.context.lock()).unwrap();
    Scene {
        fixture,
        session,
        peer: BufReader::new(peer),
        probe,
    }
}

pub(super) async fn read(peer: &mut BufReader<DuplexStream>) -> Value {
    let mut line = String::new();
    tokio::time::timeout(Duration::from_millis(500), peer.read_line(&mut line))
        .await
        .unwrap()
        .unwrap();
    serde_json::from_str(&line).unwrap()
}

pub(super) async fn write(peer: &mut BufReader<DuplexStream>, value: Value) {
    peer.get_mut()
        .write_all(format!("{value}\n").as_bytes())
        .await
        .unwrap();
}

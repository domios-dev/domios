use super::*;

pub struct OutstandingRequest {
    pub request: PendingRuntimeRequest,
    pub prompt: Option<codeterm_types::pty::PendingPrompt>,
    pub permission: Option<codeterm_plugin::agent_runtime::RuntimePermission>,
    pub outlives_turn: bool,
}

pub struct Session {
    pub(in crate::service::agent_runtime) recovery: super::recovery::Control,
    pub(in crate::service::agent_runtime) capacity_retry:
        Mutex<super::super::capacity_retry::RetryState>,
    pub(in crate::service::agent_runtime) update_generation: std::sync::atomic::AtomicU64,
    pub(in crate::service::agent_runtime) update_recovery_available: std::sync::atomic::AtomicBool,
    pub(in crate::service::agent_runtime) publication_seq: std::sync::atomic::AtomicU64,
    /// Lock order: `publish_commit -> mux -> ...` (see `codeterm_util::lock_hold::order`).
    /// Taken only in `publication::publish_state` and `publication::publish_questions` after
    /// the test gate, dropped before `release_lost_turn`, and never held across `.await`.
    pub(in crate::service::agent_runtime) publish_commit: TimedMutex<(u64, u64)>,
    pub provider: String,
    pub(in crate::service::agent_runtime) account: TimedMutex<String>,
    pub(in crate::service::agent_runtime) invocation:
        Mutex<Option<Arc<codeterm_plugin::provider_account::InvocationContext>>>,
    pub adapter: Mutex<Option<Arc<dyn crate::agent::provider::AgentProvider>>>,
    pub context: TimedMutex<RuntimeContext>,
    pub(in crate::service::agent_runtime) controls_confirmation: Mutex<Option<RuntimeSettings>>,
    pub control_changes: tokio::sync::watch::Sender<()>,
    pub(in crate::service::agent_runtime) reverted_thread: Mutex<Option<String>>,
    pub(in crate::service::agent_runtime) completions:
        Mutex<super::super::completions::Completions>,
    pub state: TimedMutex<RuntimeState>,
    pub cache: Mutex<ItemCache>,
    pub(in crate::service::agent_runtime) host_publisher:
        Mutex<super::super::host_transcript::Publisher>,
    pub auth: Mutex<RuntimeAuthState>,
    pub(in crate::service::agent_runtime) credential_stamp:
        Mutex<Option<super::credential_stamp::CredentialStamp>>,
    pub(in crate::service::agent_runtime) login: TimedMutex<super::super::login::LoginState>,
    pub thread_loaded: std::sync::atomic::AtomicBool,
    pub hook_state: Mutex<Value>,
    pub(in crate::service::agent_runtime) stream_progress: tokio::sync::watch::Sender<u64>,
    pub(in crate::service::agent_runtime) turn_requests:
        Mutex<HashMap<String, Arc<super::super::turn_requests::PendingTurn>>>,
    pub maps: Mutex<super::super::events::RuntimeMaps>,
    pub(in crate::service::agent_runtime) bookkeeping:
        Mutex<super::super::subscriber::BookkeepingGap>,
    pub(in crate::service::agent_runtime) transcript_io: super::super::transcript::TranscriptIo,
    pub prompts: Mutex<HashMap<RpcId, OutstandingRequest>>,
    pub(in crate::service::agent_runtime) prompts_cancelled: std::sync::atomic::AtomicBool,
    pub process: ProcessSlot<Arc<Process>>,
    pub gate: tokio::sync::Semaphore,
    pub(in crate::service::agent_runtime) initialization: super::super::initialize::Initialization,
    pub(in crate::service::agent_runtime) compaction:
        Mutex<super::super::subscriber::CompactionState>,
    pub(in crate::service::agent_runtime) abort_note: Mutex<Option<String>>,
    pub(in crate::service::agent_runtime) history_retry: Mutex<Option<backfill::FailedReplay>>,
    pub(in crate::service::agent_runtime) older_history: backfill::older::OlderHistory,
    pub(in crate::service::agent_runtime) pending_store_binding:
        Mutex<Option<crate::multiplexer::types::SessionStoreBinding>>,
}

impl Session {
    pub(crate) fn account_id(&self) -> String {
        self.account.lock().clone()
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn new(
        tab: &str,
        provider: String,
        account: String,
        invocation: Option<Arc<codeterm_plugin::provider_account::InvocationContext>>,
        nonce: String,
        thread: Option<String>,
        cwd: String,
        config: &Value,
        state: RuntimeState,
    ) -> Arc<Self> {
        Arc::new(Self {
            capacity_retry: Mutex::new(Default::default()),
            recovery: Default::default(),
            update_generation: std::sync::atomic::AtomicU64::new(0),
            update_recovery_available: std::sync::atomic::AtomicBool::new(false),
            publication_seq: std::sync::atomic::AtomicU64::new(0),
            publish_commit: TimedMutex::new("publish_commit", (0, 0)),
            provider,
            account: TimedMutex::new("session.account", account),
            invocation: Mutex::new(invocation),
            adapter: Mutex::new(None),
            controls_confirmation: Mutex::new(None),
            control_changes: tokio::sync::watch::channel(()).0,
            reverted_thread: Mutex::new(None),
            completions: Mutex::new(Default::default()),
            context: TimedMutex::new(
                "session.context",
                RuntimeContext {
                    restored_row_ordinal: None,
                    stream_window: None,
                    host_mcp: None,
                    client_bridges: None,
                    restricted_cli: None,
                    epoch: 0,
                    tab_id: tab.into(),
                    binding_nonce: nonce,
                    host_owned: crate::agent::DOMIOS_HOST_OWNED_CAPABILITIES,
                    thread_id: thread,
                    active_turn_id: None,
                    settings: super::super::model::settings_from_config(config),
                    provider_settings: super::super::model::public_provider_settings(config),
                    cwd,
                    host_version: codeterm_build_info::version().into(),
                    claimed_sends: Vec::new(),
                    active_turns: Vec::new(),
                    thread_parents: Vec::new(),
                    pending_request: None,
                },
            ),
            state: TimedMutex::new("session.state", state),
            cache: Mutex::new(ItemCache::default()),
            host_publisher: Default::default(),
            auth: Mutex::new(RuntimeAuthState::Unknown),
            login: TimedMutex::new("session.login", Default::default()),
            credential_stamp: Mutex::new(None),
            thread_loaded: std::sync::atomic::AtomicBool::new(false),
            stream_progress: tokio::sync::watch::channel(0).0,
            turn_requests: Mutex::new(HashMap::new()),
            hook_state: Mutex::new(Value::Null),
            maps: Mutex::new(super::super::events::RuntimeMaps::default()),
            bookkeeping: Default::default(),
            transcript_io: Default::default(),
            prompts: Mutex::new(HashMap::new()),
            prompts_cancelled: std::sync::atomic::AtomicBool::new(false),
            process: ProcessSlot::new(None),
            gate: tokio::sync::Semaphore::new(1),
            initialization: super::super::initialize::Initialization::default(),
            compaction: Mutex::new(Default::default()),
            abort_note: Mutex::new(None),
            history_retry: Mutex::new(None),
            older_history: Default::default(),
            pending_store_binding: Mutex::new(None),
        })
    }

    pub(in crate::service) fn has_completed_turn(&self, thread_id: &str, turn_id: &str) -> bool {
        self.completions.lock().contains(thread_id, turn_id)
    }
}
